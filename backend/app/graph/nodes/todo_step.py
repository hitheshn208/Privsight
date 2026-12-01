"""Deterministic moves driven by the todo list -- no LLM call.

- A `read` todo on a page not yet auto-read for it: emit read_page directly
  (the actor would almost always pick read_page here anyway).
- A todo assigned to another tab: open or switch to that tab.
"""

from ...config import MAX_TABS
from ...prompts import _clip, strip_fragment
from ._common import current_todo, read_allowed


def _auto_read_key(state: dict, todo: dict) -> str:
    return f"{todo['id']}|{strip_fragment(state.get('url'))}"


def tab_action(state: dict, todo: dict | None) -> dict | None:
    """The tab action the current todo needs first, or None."""
    if not todo or not todo.get("tab") or todo["kind"] == "compare":
        return None
    label = todo["tab"]
    if label == state.get("active_tab"):
        return None
    tabs = state.get("tabs") or {}
    if label in tabs:
        return {"type": "switch_tab", "tab": label, "reason": f"Switching to the {label} tab"}
    if len(tabs) >= MAX_TABS:
        return None  # stay on the current tab; the actor can still open_url
    url = todo.get("url") or next((t.get("url") for t in state.get("plan", []) if t.get("tab") == label and t.get("url")), None)
    if not url:
        return None  # no address known: let the actor find the site in the current tab
    return {"type": "new_tab", "tab": label, "url": url, "reason": f"Opening {label} in a new tab"}


def wants_auto_read(state: dict, todo: dict | None) -> bool:
    return bool(
        todo
        and todo["kind"] == "read"
        and state.get("incoming") != "page_text"
        and state.get("stuck_level", 0) == 0
        and read_allowed(state)
        and _auto_read_key(state, todo) not in state.get("auto_reads", [])
    )


def todo_route(state: dict) -> str | None:
    """Which todo-driven node should run instead of the actor, if any."""
    todo = current_todo(state)
    if not todo:
        return None
    if todo["kind"] == "compare":
        return "compare"
    if tab_action(state, todo) or wants_auto_read(state, todo):
        return "todo_step"
    return None


def todo_step(state: dict) -> dict:
    todo = current_todo(state)
    action = tab_action(state, todo)
    if action:
        return {"pending_action": action}
    if wants_auto_read(state, todo):
        return {
            "pending_action": {"type": "read_page", "reason": f"Reading the page for: {_clip(todo['goal'], 60)}"},
            "auto_reads": [*state.get("auto_reads", []), _auto_read_key(state, todo)][-20:],
        }
    return {}
