from ...prompts import element_hashes
from ._common import describe_action, fingerprint


def request_vision(state: dict) -> dict:
    """Vision gate fired in the router: ask for a screenshot without spending
    an actor call on deciding to."""
    return {"pending_action": {"type": "request_screenshot", "reason": "Page is hard to read from elements; checking the screen"}}


def emit(state: dict) -> dict:
    """Book-keeping for the action about to be sent; the graph then ends and
    resumes at `observe` when the extension reports back."""
    action = state["pending_action"]
    update: dict = {"total_steps": state.get("total_steps", 0) + 1}

    if action["type"] in ("request_review", "check_calendar", "add_calendar_event", "observe_page", "ask_user"):
        pass  # nothing on the page changes; the next step reports the user's choice / the result
    elif action["type"] == "request_screenshot":
        update["screenshot_sigs"] = [*state.get("screenshot_sigs", []), state.get("page_sig")][-20:]
        update["screenshots_used"] = state.get("screenshots_used", 0) + 1
    elif action["type"] in ("new_tab", "switch_tab"):
        label = action.get("tab") or "main"
        tabs = dict(state.get("tabs") or {})
        tabs.setdefault(label, {"url": action.get("url") or "", "title": ""})
        update["tabs"] = tabs
        update["active_tab"] = label
        # Treated like a navigation: the next observe compares URLs.
        desc = describe_action(action, state)
        update["last_action"] = {"type": action["type"], "submit": False, "desc": desc, "url": state.get("url"),
                                 "page_sig": state.get("page_sig"), "hashes": element_hashes(state.get("elements", []))}
    elif action["type"] == "read_page":
        update["read_sigs"] = [*state.get("read_sigs", []), state.get("page_sig")][-20:]
    else:
        desc = describe_action(action, state)
        update["last_action"] = {
            "type": action["type"],
            "submit": bool(action.get("submit")),
            "desc": desc,
            "url": state.get("url"),
            "page_sig": state.get("page_sig"),
            "hashes": element_hashes(state.get("elements", [])),
        }
        update["recent_fps"] = [*state.get("recent_fps", []), fingerprint(state, desc)][-10:]
    return update
