import time
from concurrent.futures import ThreadPoolExecutor

from langchain_core.runnables import RunnableConfig

from ...llm import add_turn_llm_ms, add_usage, call_json, turn_llm_ms
from ...prompts import FIRST_PLAN_SCHEMA, PLANNER_SYSTEM, host_of, is_calendar_site, now_line, short_url
from ._common import clean_plan

# The first turn used to run planner then actor back to back (two sequential
# LLM round trips). The actor now runs alongside the planner against a
# provisional one-goal plan; its action is used unless the planner decides to
# open a different site (or tabs) first.
_pool = ThreadPoolExecutor(max_workers=4, thread_name_prefix="first-actor")

_TRIVIAL_VERBS = ("open", "go", "goto", "visit", "navigate", "launch")


def _provisional_plan(state: dict) -> list[dict]:
    return clean_plan([{"goal": state["task"], "done_when": "the task is complete", "kind": "act"}])


def _is_trivial(task: str) -> bool:
    """One-step tasks like "open youtube.com" need no planner call."""
    words = task.strip().lower().split()
    return 0 < len(words) <= 4 and words[0] in _TRIVIAL_VERBS


def _actor_would_run(state: dict) -> bool:
    """Mirror route_after_plan: the actor only runs after the planner when the
    vision gate doesn't ask for a screenshot first."""
    from ..router import vision_gate  # local import: router imports this package

    return not vision_gate(state)


def _planner_input(state: dict) -> str:
    lines = [f"TASK: {state['task']}"]
    now = now_line(state)
    if now:
        lines.append(f"NOW: {now}")
    known = state.get("long_memory") or []
    if known:
        lines.append("KNOWN FROM PAST TASKS (may be outdated):")
        lines.extend(f"- {m}" for m in known)
    if state.get("page_pending"):
        # Planning-only start: just the bare domain, no page content yet
        lines.append(f"CURRENT SITE: {host_of(state.get('url')) or '(none)'}")
    else:
        lines.append(f"CURRENT PAGE: {state.get('title') or '(untitled)'} | {short_url(state.get('url'))}")
    return "\n".join(lines)


# Planning-only start: once the plan exists, ask the extension for the page.
_OBSERVE = {"type": "observe_page", "reason": "Looking at the page"}


def planner(state: dict, config: RunnableConfig) -> dict:
    """Runs once per task, text only. Produces the todo list."""
    from .actor import actor  # local import keeps module load order simple

    if _is_trivial(state["task"]):
        update = {"plan": _provisional_plan(state)}
        if state.get("page_pending"):
            update["pending_action"] = dict(_OBSERVE)
        return update

    early = None
    # The actor can only start early when it has a page to look at
    if not state.get("page_pending") and _actor_would_run(state):
        early = _pool.submit(actor, {**state, "plan": _provisional_plan(state)}, config)

    messages = [
        {"role": "system", "content": PLANNER_SYSTEM},
        {"role": "user", "content": _planner_input(state)},
    ]
    section_start = time.perf_counter()
    llm_before = turn_llm_ms()
    data, usage = call_json("planner", messages, FIRST_PLAN_SCHEMA, name="planner", meta={"session": state["session_id"]})

    direct = str(data.get("direct_answer") or "").strip()
    if direct:
        # Greeting / small talk / "what can you do": answered right away, no
        # browsing, and (on a planning-only start) no page is ever sent
        total = usage
        if early is not None:
            total = add_usage(early.result().get("usage"), usage)
        return {
            "plan": [],
            "status": "done",
            "summary": direct[:2000],
            "pending_action": {"type": "task_complete", "summary": direct[:2000], "success": True},
            "chat_only": True,
            "usage": add_usage(state.get("usage"), total),
        }

    plan = clean_plan(data.get("plan")) or _provisional_plan(state)
    update = {
        "plan": plan,
        "preferences": [str(p)[:120] for p in (data.get("preferences") or []) if str(p).strip()][:3],
        "usage": add_usage(state.get("usage"), usage),
    }

    # Multi-tab plans open their own tabs (todo_step). Otherwise skip the
    # actor's answer when the planner already knows where to go.
    tabbed = any(item.get("tab") for item in plan)
    start_url = "" if tabbed else (data.get("start_url") or plan[0].get("url") or "").strip()
    if is_calendar_site(start_url):
        start_url = ""   # calendar tools, not the calendar website
    navigate = bool(start_url and host_of(start_url) != host_of(state.get("url")))

    if early is not None:
        acted = early.result()
        # Both calls overlap, so this whole section is LLM wall time.
        planner_ms = turn_llm_ms() - llm_before
        add_turn_llm_ms(max(0.0, (time.perf_counter() - section_start) * 1000 - planner_ms))
        # The actor's tokens were spent either way.
        update["usage"] = add_usage(acted.get("usage"), usage)
        if not navigate and not tabbed:
            for key in ("memory", "status", "summary", "pending_action", "review_requests", "calendar_calls", "questions_asked"):
                if key in acted:
                    update[key] = acted[key]
            # The plan stays untouched: subgoal_done referred to the provisional plan.

    if navigate:
        update["pending_action"] = {"type": "open_url", "url": start_url, "reason": "Opening the site needed for this task"}
    elif state.get("page_pending") and not tabbed:
        # Multi-tab plans open their own tabs first (todo_step); otherwise the
        # extension now sends the page it captured while this plan was made
        update["pending_action"] = dict(_OBSERVE)
    return update
