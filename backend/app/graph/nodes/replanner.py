from ...config import MAX_REPLANS
from ...llm import add_usage, call_json
from ...prompts import (
    EDIT_SCHEMA,
    PLAN_SCHEMA,
    REPLAN_EDIT_SYSTEM,
    REPLANNER_SYSTEM,
    _clip,
    host_of,
    is_calendar_site,
    render_elements,
    render_plan,
    short_url,
)
from ._common import append_journal, current_index, merge_plan


def _context(state: dict) -> str:
    plan = state.get("plan", [])
    memory = "\n".join(f"- {m}" for m in state.get("memory", [])) or "(none)"
    history = "\n".join(f"- {j}" for j in state.get("journal", [])[-8:]) or "(none)"
    return (
        f"TODO LIST:\n{render_plan(plan, current_index(plan))}\n\n"
        f"HISTORY:\n{history}\n\n"
        f"NOTES:\n{memory}\n\n"
        f"PAGE: {state.get('title') or '(untitled)'} | {short_url(state.get('url'))}\n"
        f"ELEMENTS:\n{render_elements(state.get('elements', []))}"
    )


def _apply_plan(state: dict, data: dict, update: dict, journal_prefix: str, reason: str) -> dict:
    new_items = data.get("plan") or []
    first_goal = str((new_items[0] or {}).get("goal", "")) if new_items and isinstance(new_items[0], dict) else ""
    if first_goal.upper().startswith("IMPOSSIBLE"):
        update.update(status="failed", summary=first_goal.split(":", 1)[-1].strip() or "The task isn't possible here.")
        return update

    plan = merge_plan(state.get("plan", []), new_items)
    if any(item["status"] != "done" for item in plan):
        update["plan"] = plan
    remaining = [p["goal"] for p in update.get("plan", state.get("plan", [])) if p["status"] != "done"]
    update["journal"] = append_journal(state, journal_prefix + "; ".join(remaining))

    prefs = [str(p)[:120] for p in (data.get("preferences") or []) if str(p).strip()]
    if prefs:
        update["preferences"] = list(dict.fromkeys([*state.get("preferences", []), *prefs]))[-5:]

    start_url = (data.get("start_url") or "").strip()
    if start_url and not is_calendar_site(start_url) and host_of(start_url) != host_of(state.get("url")):
        update["pending_action"] = {"type": "open_url", "url": start_url, "reason": reason}
    return update


def _edit_goal(state: dict) -> dict:
    """The user changed the goal mid-task: keep finished todos and their
    results, re-plan only the rest. Doesn't count as a stall replan."""
    instruction = _clip(state["goal_change"], 300)
    messages = [
        {"role": "system", "content": REPLAN_EDIT_SYSTEM},
        {"role": "user", "content": f"OLD TASK: {state['task']}\nNEW INSTRUCTION: {instruction}\n\n{_context(state)}"},
    ]
    data, usage = call_json("planner", messages, EDIT_SCHEMA, name="replanner", meta={"session": state["session_id"], "mode": "edit"})
    new_task = (data.get("task") or "").strip() or f"{state['task']} ({instruction})"
    update = {
        "usage": add_usage(state.get("usage"), usage),
        "goal_change": None,
        "task": new_task,
        "task_history": [*state.get("task_history", []), state["task"]][-5:],
        "stuck_level": 0,
        "recent_fps": [],
    }
    state = {**state, "journal": append_journal(state, f"goal changed: {_clip(instruction, 80)}")}
    return _apply_plan(state, data, update, "re-planned for new goal: ", "Opening the site needed for the new goal")


def replanner(state: dict) -> dict:
    """Reached after the observer detects a real stall (and a screenshot was
    already tried when available), or when the user changed the goal."""
    if state.get("goal_change"):
        return _edit_goal(state)

    if state.get("replan_count", 0) >= MAX_REPLANS:
        return {
            "status": "failed",
            "summary": "I got stuck on this page and couldn't find a way forward. Last steps: "
            + "; ".join(state.get("journal", [])[-3:]),
        }

    messages = [
        {"role": "system", "content": REPLANNER_SYSTEM},
        {"role": "user", "content": f"TASK: {state['task']}\n\n{_context(state)}"},
    ]
    data, usage = call_json("planner", messages, PLAN_SCHEMA, name="replanner", meta={"session": state["session_id"]})
    update = {
        "usage": add_usage(state.get("usage"), usage),
        "replan_count": state.get("replan_count", 0) + 1,
        "stuck_level": 0,
        "recent_fps": [],
    }
    return _apply_plan(state, data, update, "replanned: ", "Trying a different route")
