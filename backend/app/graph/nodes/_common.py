from ...config import LLM_VISION, MAX_JOURNAL_STORED, MAX_MEMORY_NOTES, MAX_SCREENSHOTS
from ...prompts import _clip, is_calendar_site, short_url, strip_fragment

MAX_SCROLL_DOWNS_PER_PAGE = 5


def element_body(state: dict, target_id) -> str:
    for el in state.get("elements", []):
        if el["id"] == target_id:
            return el["body"]
    return f"[{target_id}]"


def describe_action(action: dict, state: dict) -> str:
    """One-line, id-free description -- ids are re-numbered every capture,
    so journal lines and loop fingerprints use element bodies instead."""
    kind = action["type"]
    if kind == "click":
        return f"click {element_body(state, action.get('target_id'))}"
    if kind == "type_text":
        suffix = " +Enter" if action.get("submit") else ""
        return f'type "{_clip(action.get("text"), 30)}" into {element_body(state, action.get("target_id"))}{suffix}'
    if kind == "select_option":
        return f'select "{_clip(action.get("option"), 30)}" in {element_body(state, action.get("target_id"))}'
    if kind == "set_checked":
        verb = "tick" if action.get("checked") else "untick"
        return f"{verb} {element_body(state, action.get('target_id'))}"
    if kind == "scroll":
        return f"scroll {action.get('direction') or 'down'}"
    if kind == "open_url":
        return f"open {short_url(action.get('url'))}"
    if kind == "go_back":
        return "go back"
    if kind == "new_tab":
        return f"open tab {action.get('tab')} at {short_url(action.get('url'))}"
    if kind == "switch_tab":
        return f"switch to tab {action.get('tab')}"
    if kind == "request_user_input":
        return "asked user to complete the form"
    return kind


def append_journal(state: dict, line: str) -> list[str]:
    return [*state.get("journal", []), line][-MAX_JOURNAL_STORED:]


def append_memory(state: dict, note: str | None) -> list[str]:
    memory = list(state.get("memory", []))
    note = _clip(note, 200)
    if note and note not in memory:
        memory.append(note)
    return memory[-MAX_MEMORY_NOTES:]




def fingerprint(state: dict, desc: str) -> str:
    """Loop-detection key. Uses the URL, not page_sig: only viewport elements
    are sent, so page_sig changes on every scroll/dropdown and a page_sig key
    never repeats even when the agent does the same thing over and over."""
    return f"{strip_fragment(state.get('url'))}|{desc}"


def loop_error(state: dict, action: dict, desc: str) -> str | None:
    """Why this action would repeat a loop on the current page, or None."""
    fps = state.get("recent_fps", [])
    key = fingerprint(state, desc)
    if action["type"] == "scroll":
        down, up = fingerprint(state, "scroll down"), fingerprint(state, "scroll up")
        if action.get("direction", "down") == "down":
            if fps.count(down) >= MAX_SCROLL_DOWNS_PER_PAGE:
                return (f"You already scrolled this page {MAX_SCROLL_DOWNS_PER_PAGE} times. Use read_page to read "
                        "all of its text, or act on the elements you can see.")
            return None
        if fps[-2:] == [down, down] or fps.count(up) >= 2:
            return "Don't scroll back and forth. Use read_page to read the whole page, or click something."
        return None
    if action["type"] == "type_text" and action.get("submit") and key in fps:
        return ("You already submitted this exact text on this page. If it didn't navigate, click the "
                "search/submit button instead of typing again.")
    if fps.count(key) >= 2:
        return "You already did exactly this twice on this same page without progress. Choose a different action."
    return None


def read_allowed(state: dict) -> bool:
    return state.get("page_sig") not in state.get("read_sigs", [])


def screenshot_allowed(state: dict) -> bool:
    return (
        LLM_VISION
        and bool(state.get("screenshot_available"))
        and state.get("screenshots_used", 0) < MAX_SCREENSHOTS
        and state.get("page_sig") not in state.get("screenshot_sigs", [])
    )


TODO_KINDS = ("navigate", "search", "act", "read", "compare", "user")
MAX_TODOS = 7
_FINISHED = ("done", "skipped")


def _tab_label(raw) -> str | None:
    label = "".join(ch for ch in str(raw or "").strip().lower() if ch.isalnum() or ch in "-_")[:20]
    return label or None


def _todo_url(raw) -> str | None:
    url = str(raw or "").strip()
    if is_calendar_site(url):
        return None   # the calendar tools are used instead of the calendar website
    return url[:300] if url.startswith(("http://", "https://")) else None


def clean_plan(raw, start_id: int = 1, known_ids: dict | None = None) -> list[dict]:
    """Normalise the planner's todo list. Ids are renumbered from start_id;
    depends_on may only point at earlier items (no cycles) or at `known_ids`
    (raw id -> kept id, for items carried over from an older plan)."""
    known_ids = dict(known_ids or {})
    plan: list[dict] = []
    id_map: dict = {}
    for step in raw or []:
        if len(plan) >= MAX_TODOS:
            break
        if not isinstance(step, dict) or not str(step.get("goal", "")).strip():
            continue
        new_id = start_id + len(plan)
        deps = []
        for dep in step.get("depends_on") or []:
            target = id_map.get(dep, known_ids.get(dep))
            if target is not None and target != new_id and target not in deps:
                deps.append(target)
        kind = str(step.get("kind") or "act").strip().lower()
        plan.append({
            "id": new_id,
            "goal": _clip(step["goal"], 120),
            "done_when": _clip(step.get("done_when") or "done", 120),
            "kind": kind if kind in TODO_KINDS else "act",
            "status": "pending",
            "tab": _tab_label(step.get("tab")),
            "url": _todo_url(step.get("url")),
            "depends_on": deps,
            "result": None,
        })
        if step.get("id") is not None:
            id_map[step["id"]] = new_id
    return plan


def merge_plan(old_plan: list[dict], raw_new) -> list[dict]:
    """Keep finished todos (and their results), replace the rest with the
    new raw items. Kept items are renumbered 1..k and new ones follow."""
    kept, id_map = [], {}
    for item in old_plan or []:
        if item.get("status") == "done":
            new_id = len(kept) + 1
            id_map[item["id"]] = new_id
            kept.append({**item, "id": new_id, "depends_on": [id_map[d] for d in item.get("depends_on", []) if d in id_map]})
    return kept + clean_plan(raw_new, start_id=len(kept) + 1, known_ids=id_map)[: MAX_TODOS - len(kept)]


def current_index(plan: list[dict]) -> int | None:
    """First unfinished todo whose dependencies are all finished."""
    # .get: plans saved before todo ids existed have no id / status
    finished = {item.get("id") for item in plan if item.get("status") in _FINISHED}
    first_open = None
    for i, item in enumerate(plan):
        if item.get("status") in _FINISHED:
            continue
        if first_open is None:
            first_open = i
        if all(dep in finished for dep in item.get("depends_on", [])):
            return i
    return first_open


def current_todo(state: dict) -> dict | None:
    plan = state.get("plan") or []
    idx = current_index(plan)
    return plan[idx] if idx is not None else None


def complete_todo(state: dict, result: str | None = None) -> list[dict]:
    """Mark the current todo done, keeping what it found as its result."""
    plan = [dict(item) for item in state.get("plan") or []]
    idx = current_index(plan)
    if idx is not None:
        plan[idx]["status"] = "done"
        plan[idx]["result"] = _clip(result, 120) if result else plan[idx].get("result")
    return plan


def todo_view(plan: list[dict] | None) -> list[dict]:
    """What the client renders: the current todo is reported as active."""
    plan = plan or []
    idx = current_index(plan)
    view = []
    for i, item in enumerate(plan):
        status = "active" if i == idx else item.get("status", "pending")
        view.append({k: item.get(k) for k in ("id", "goal", "kind", "tab", "result")} | {"status": status})
    return view
