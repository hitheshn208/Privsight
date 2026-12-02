"""The one LLM call per step: pick the next browser action via a tool call."""

import re
from datetime import date, datetime

from langchain_core.runnables import RunnableConfig

from ...config import IMAGE_DETAIL, LLM_VISION
from ...llm import add_usage, call_tools
from ...prompts import ACTOR_SYSTEM, render_actor_context
from ...schemas import AgentAction
from ...tools import ACTION_TOOL_NAMES, TOOLS
from ...vision import compress_image
from ._common import append_memory, complete_todo, describe_action, loop_error, read_allowed, screenshot_allowed

_ACTION_FIELDS = set(AgentAction.model_fields) - {"type"}
MAX_REVIEW_REQUESTS = 2
MAX_QUESTIONS = 3
# Text-only models (LLM_VISION=0) are never offered a screenshot.
_TOOLS = TOOLS if LLM_VISION else [t for t in TOOLS if t["function"]["name"] != "request_screenshot"]

# Calendar tools are offered only when the user connected Google Calendar, or
# the task is about time / scheduling (then the extension offers to connect).
CALENDAR_TOOLS = {"check_calendar", "add_calendar_event"}
_TOOLS_NO_CAL = [t for t in _TOOLS if t["function"]["name"] not in CALENDAR_TOOLS]
_CAL_HINT = re.compile(
    # calendar + its usual misspellings (calender, calandar, calendr), gcal, and time / booking words
    r"\b(cal[ae]nd[ae]?rs?|gcal|schedul\w*|free|busy|available|availability|slots?|meetings?|appointments?"
    r"|events?|remind(?:er|ers)?|agenda|diary)\b", re.I)
MAX_CALENDAR_ADDS = 3
MAX_CALENDAR_DAYS = 31


def calendar_offered(state: dict) -> bool:
    return bool(state.get("calendar_connected")) or bool(_CAL_HINT.search(state.get("task") or ""))


def _tools_for(state: dict) -> list[dict]:
    return _TOOLS if calendar_offered(state) else _TOOLS_NO_CAL


def _day(value) -> date | None:
    try:
        return date.fromisoformat(str(value or "").strip()[:10])
    except ValueError:
        return None


def _moment(value) -> datetime | None:
    text = str(value or "").strip()
    if not text:
        return None
    try:
        moment = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return None
    return moment if moment.tzinfo else None   # needs an offset: no guessing the time zone


def _calendar_error(name: str, args: dict, state: dict) -> str | None:
    calls = state.get("calendar_calls", [])
    if name == "check_calendar":
        first, last = _day(args.get("from_date")), _day(args.get("to_date"))
        if not first or not last or last < first:
            return "check_calendar needs from_date and to_date as YYYY-MM-DD, with to_date not before from_date."
        if (last - first).days > MAX_CALENDAR_DAYS:
            return f"check_calendar covers at most {MAX_CALENDAR_DAYS} days; ask for a shorter range."
        if f"check:{first}:{last}" in calls:
            return "You already checked this range; the busy times are in NOTES. Use them."
        return None
    # add_calendar_event
    if not str(args.get("title") or "").strip():
        return "add_calendar_event needs a title."
    start, end = _moment(args.get("start")), _moment(args.get("end"))
    if not start or not end:
        return "add_calendar_event needs start and end in ISO 8601 with a UTC offset, e.g. 2026-12-05T16:00:00+05:30."
    if end <= start:
        return "add_calendar_event: end must be after start."
    if (end - start).days > 14:
        return "add_calendar_event: that event is too long; check start and end."
    if calls.count("add") >= MAX_CALENDAR_ADDS:
        return "You already added enough calendar events for this task. Finish with task_complete."
    return None


def _calendar_key(action: dict) -> str:
    if action["type"] == "check_calendar":
        return f"check:{_day(action.get('from_date'))}:{_day(action.get('to_date'))}"
    return "add"


def _to_action(call: dict) -> dict:
    args = {k: v for k, v in call["arguments"].items() if k in _ACTION_FIELDS and v is not None}
    try:
        return AgentAction(type=call["name"], **args).model_dump(exclude_none=True)
    except Exception:
        return AgentAction(type=call["name"], reason=args.get("reason")).model_dump(exclude_none=True)


def option_matches(wanted: str, options: list[str]) -> bool:
    """Same loose matching as the extension: exact, then starts-with, then contains (any case)."""
    w = " ".join(str(wanted).split()).lower()
    labels = [" ".join(str(o).split()).lower() for o in options]
    return any(l == w for l in labels) or any(l.startswith(w) for l in labels) or any(w in l for l in labels)


def _option_error(args: dict, state: dict) -> str | None:
    option = str(args.get("option") or "").strip()
    if not option:
        return "select_option needs `option`: the label of the option to pick."
    target = next((el for el in state.get("elements", []) if el["id"] == args.get("target_id")), None)
    options = (target or {}).get("options") or []
    # Custom dropdowns don't list their options until opened: allowed (the extension opens it)
    if options and not option_matches(option, options):
        shown = ", ".join(f'"{o}"' for o in options[:25])
        return f'"{option}" is not an option of that dropdown. Its options are: {shown}.'
    return None


def _validate(call: dict | None, state: dict, image_attached: bool) -> str | None:
    """Returns an error message for the model, or None if the call is usable."""
    if call is None:
        return "You must respond with exactly one tool call."
    name, args = call["name"], call["arguments"]
    if name not in ACTION_TOOL_NAMES:
        return f"Unknown tool {name!r}."
    if name in CALENDAR_TOOLS:
        if not calendar_offered(state):
            return "Calendar tools are not available for this task."
        error = _calendar_error(name, args, state)
        if error:
            return error

    if name in ("click", "type_text", "select_option", "set_checked"):
        ids = {el["id"] for el in state.get("elements", [])}
        if args.get("target_id") not in ids:
            return f"Error: id {args.get('target_id')} is not in the current element list. Pick a listed id, or scroll/read_page."
    if name == "type_text" and not isinstance(args.get("text"), str):
        return "type_text needs `text`."
    if name == "select_option":
        error = _option_error(args, state)
        if error:
            return error
    if name == "set_checked" and not isinstance(args.get("checked"), bool):
        return "set_checked needs `checked`: true to tick, false to untick."
    if name == "open_url" and not str(args.get("url") or "").strip():
        return "open_url needs a `url`."
    if name == "request_screenshot" and (image_attached or not screenshot_allowed(state)):
        return "No screenshot is available for this page state. Decide from the element list, or use scroll/read_page/go_back."
    if name == "read_page" and not read_allowed(state):
        return "You already read this page; its content is in NOTES. Act on it, or navigate elsewhere."
    if name == "ask_user":
        if not str(args.get("question") or "").strip():
            return "ask_user needs a question."
        if state.get("questions_asked", 0) >= MAX_QUESTIONS:
            return "You already asked the user enough questions. Decide with what you know, or finish with task_complete."
    if name == "request_review":
        asked = state.get("review_requests", [])
        if state.get("page_sig") in asked or len(asked) >= MAX_REVIEW_REQUESTS:
            return ("You already asked the user to review redacted data. Continue with the [TYPE_N] tokens as they are, "
                    "or finish with task_complete explaining what you could not see.")

    if name not in ("task_complete", "read_page", "request_screenshot", "request_review", "ask_user", *CALENDAR_TOOLS):
        action = _to_action(call)
        return loop_error(state, action, describe_action(action, state))
    return None


def _fallback(state: dict) -> dict:
    if screenshot_allowed(state):
        return {"type": "request_screenshot", "reason": "Element list is ambiguous; checking the screen"}
    # Reading beats blind scrolling, which only feeds scroll loops.
    if read_allowed(state):
        return {"type": "read_page", "reason": "Reading the page to decide what to do next"}
    return {"type": "scroll", "direction": "down", "reason": "Looking for more options"}


def actor(state: dict, config: RunnableConfig) -> dict:
    configurable = (config or {}).get("configurable", {})
    screenshot = configurable.get("screenshot_b64") if state.get("incoming") == "screenshot" else None

    stuck = state.get("stuck_level", 0)
    feedback = f"the last {stuck} action(s) had no visible effect. Do something different." if stuck else None
    text = render_actor_context(state, feedback)
    content: list[dict] = [{"type": "text", "text": text}]

    image_url = compress_image(screenshot)
    if image_url:
        content[0]["text"] += "\n\nScreenshot attached: yellow badges show element ids."
        content.append({"type": "image_url", "image_url": {"url": image_url, "detail": IMAGE_DETAIL}})

    messages = [{"role": "system", "content": ACTOR_SYSTEM}, {"role": "user", "content": content}]
    meta = {"session": state["session_id"], "image": bool(image_url), "step": state.get("total_steps", 0)}

    tools = _tools_for(state)
    call, usage = call_tools(messages, tools, node="actor", meta=meta)
    totals = add_usage(state.get("usage"), usage)

    error = _validate(call, state, bool(image_url))
    if error:
        # One corrective turn, then fall back deterministically.
        if call is None:
            messages.append({"role": "user", "content": error})
        else:
            messages.append({
                "role": "assistant",
                "tool_calls": [{"id": call["id"], "type": "function",
                                "function": {"name": call["name"], "arguments": call["raw_arguments"]}}],
            })
            messages.append({"role": "tool", "tool_call_id": call["id"], "content": error})
        call, usage = call_tools(messages, tools, node="actor_retry", meta=meta)
        totals = add_usage(totals, usage)
        if _validate(call, state, bool(image_url)):
            call = None

    update: dict = {"usage": totals}
    if call is None:
        update["pending_action"] = _fallback(state)
        return update

    args = call["arguments"]
    if args.get("subgoal_done"):
        update["plan"] = complete_todo(state, args.get("note"))
    if args.get("note"):
        update["memory"] = append_memory(state, str(args["note"]))

    action = _to_action(call)
    if action["type"] == "request_review":
        update["review_requests"] = [*state.get("review_requests", []), state.get("page_sig")][-5:]
    if action["type"] == "ask_user":
        update["questions_asked"] = state.get("questions_asked", 0) + 1
    if action["type"] in CALENDAR_TOOLS:
        update["calendar_calls"] = [*state.get("calendar_calls", []), _calendar_key(action)][-20:]
    if action["type"] == "task_complete":
        success = action.get("success") is not False
        update.update(status="done" if success else "failed", summary=action.get("summary") or "Task finished.")
    update["pending_action"] = action
    return update
