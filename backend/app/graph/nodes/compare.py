"""Finishes a `compare` todo from results already collected -- one cheap
text-only call, no page needed."""

from ...llm import add_usage, call_json
from ...prompts import COMPARE_SCHEMA, COMPARE_SYSTEM
from ._common import complete_todo, current_todo


def _collected(state: dict, todo: dict) -> str:
    plan = state.get("plan", [])
    wanted = set(todo.get("depends_on") or []) or {t["id"] for t in plan if t.get("status") == "done"}
    lines = []
    for item in plan:
        if item["id"] in wanted:
            tab = f" [{item['tab']}]" if item.get("tab") else ""
            lines.append(f"- {item['goal']}{tab}: {item.get('result') or '(no result recorded)'}")
    return "\n".join(lines) or "(none)"


def compare(state: dict) -> dict:
    todo = current_todo(state)
    if not todo:
        return {}
    notes = "\n".join(f"- {m}" for m in state.get("memory", [])) or "(none)"
    messages = [
        {"role": "system", "content": COMPARE_SYSTEM},
        {
            "role": "user",
            "content": f"TASK: {state['task']}\nTHIS STEP: {todo['goal']}\n\nRESULTS:\n{_collected(state, todo)}\n\nNOTES:\n{notes}",
        },
    ]
    data, usage = call_json("reader", messages, COMPARE_SCHEMA, name="compare", meta={"session": state["session_id"]})
    answer = (data.get("answer") or "").strip()
    update = {"usage": add_usage(state.get("usage"), usage), "plan": complete_todo(state, answer or None)}
    if answer and all(t.get("status") == "done" for t in update["plan"]):
        update.update(status="done", summary=answer, pending_action={"type": "task_complete", "summary": answer, "success": True})
    return update
