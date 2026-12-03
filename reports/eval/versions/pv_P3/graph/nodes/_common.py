
_FINISHED = ("done", "skipped")


def current_index(plan):
    """Same as backend/app/graph/nodes/_common.py: first unfinished todo whose dependencies are done."""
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
