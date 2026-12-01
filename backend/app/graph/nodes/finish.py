import logging
import re

from ...config import MAX_TOTAL_STEPS

log = logging.getLogger("privsight")

_MD_LINK = re.compile(r"\[([^\]\n]+)\]\((?:[^)\s]+)\)")
_MD_MARKS = re.compile(r"(\*\*|__|~~|`|^#{1,6}\s+|^\s*[-*+]\s+|^\s*>\s?)", re.M)
_MD_TABLE_SEP = re.compile(r"^\s*\|?[\s:|-]+\|?\s*$", re.M)


def plain_text(markdown: str) -> str:
    """One-line plain text of a markdown answer (for cross-task memory)."""
    text = _MD_TABLE_SEP.sub("", markdown or "")
    text = _MD_LINK.sub(r"\1", text)
    text = _MD_MARKS.sub("", text)
    lines = []
    for line in text.splitlines():
        if "|" in line:
            line = "; ".join(c.strip() for c in line.strip().strip("|").split("|") if c.strip())
        if line.strip():
            lines.append(line.strip())
    return " ".join(" ".join(lines).split())


def finish(state: dict) -> dict:
    status = state.get("status", "running")
    summary = state.get("summary")
    if status == "running":
        status = "failed"
        summary = f"Stopped after {MAX_TOTAL_STEPS} steps without finishing the task."

    # The extension treats any task_complete action as success, so failures
    # carry no action -- only status + summary.
    pending = None
    if status == "done":
        pending = state.get("pending_action") or {"type": "task_complete", "summary": summary, "success": True}

    # Cross-task memory, built without an LLM call; the extension stores it.
    remember = []
    if status == "done" and not state.get("chat_only"):   # small talk isn't worth remembering
        remember = [f"preference: {p}" for p in state.get("preferences", [])]
        if summary:
            remember.append(f"{state.get('task', '')[:120]} -> {plain_text(summary)[:200]}")

    log.info("session %s finished: %s | usage=%s", state.get("session_id"), status, state.get("usage"))
    return {"status": status, "summary": summary, "pending_action": pending, "remember": remember}
