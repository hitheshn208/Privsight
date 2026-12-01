import asyncio
import logging
import re
import time

from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from pydantic import ValidationError

from .config import ALLOWED_ORIGINS
from .graph.build_graph import build_graph
from .graph.nodes._common import todo_view
from .llm import reset_turn_llm_ms, turn_llm_ms
from .schemas import AgentResponse, ClientMessage

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
log = logging.getLogger("privsight")

app = FastAPI()
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])

agent_graph, checkpointer = build_graph()


_DOMAIN = re.compile(r"^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$|^localhost$")


def _clean_domain(value: str | None) -> str:
    """A bare host name ("amazon.in") or ''. Never a path, query or anything else."""
    host = str(value or "").strip().lower().rstrip(".")
    return host if _DOMAIN.match(host) else ""


def _initial_state(msg: ClientMessage) -> dict:
    return {
        "session_id": msg.session_id,
        "task": msg.task,
        "status": "running",
        "plan": [],
        "preferences": [],
        "goal_change": None,
        "task_history": [],
        "auto_reads": [],
        "long_memory": [],
        "tabs": {},
        "active_tab": "main",
        "review_requests": [],
        "review_outcome": None,
        "calendar_connected": bool(msg.calendar_connected),
        "now": (msg.client_now or "")[:40] or None,
        "time_zone": (msg.time_zone or "")[:64] or None,
        "calendar_calls": [],
        "tool_result": None,
        "start_url": None,
        "memory": [],
        "journal": [],
        "url": "",
        "title": "",
        "elements": [],
        "page_sig": "",
        "page_pending": False,
        "chat_only": False,
        "user_reply": None,
        "questions_asked": 0,
        "screenshot_available": False,
        "last_action": None,
        "recent_fps": [],
        "stuck_level": 0,
        "screenshot_sigs": [],
        "screenshots_used": 0,
        "read_sigs": [],
        "replan_count": 0,
        "total_steps": 0,
        "pending_action": None,
        "summary": None,
        "usage": {},
        "discarded": None,
    }


def _delete_session(session_id: str) -> None:
    try:
        checkpointer.delete_thread(session_id)
        return
    except (NotImplementedError, AttributeError):
        # AttributeError: older langgraph savers (e.g. MemorySaver with the
        # pinned langgraph 0.2.x) have no delete_thread at all.
        pass
    memory_storage = getattr(checkpointer, "storage", None)
    if isinstance(memory_storage, dict):
        memory_storage.pop(session_id, None)
        return
    redis_client = getattr(checkpointer, "_redis", None)
    if redis_client is None:
        return
    # langgraph-checkpoint-redis 0.0.5 has no delete_thread: remove the
    # thread's checkpoint / blob / write keys directly.
    from langgraph.checkpoint.redis.util import to_storage_safe_id

    safe_id = to_storage_safe_id(session_id)
    for prefix in ("checkpoint", "checkpoint_blob", "checkpoint_write"):
        keys = list(redis_client.scan_iter(match=f"{prefix}:{safe_id}:*", count=500))
        if keys:
            redis_client.delete(*keys)


def _session_exists(session_id: str) -> bool:
    try:
        return checkpointer.get_tuple({"configurable": {"thread_id": session_id}}) is not None
    except Exception:
        return True  # unknown: clear it to be safe


def _session_known(session_id: str) -> bool:
    """True when this session has a started task in the checkpoint."""
    try:
        snapshot = agent_graph.get_state({"configurable": {"thread_id": session_id}})
    except Exception:
        return True   # can't tell (e.g. Redis hiccup): let the graph try
    return bool(snapshot and snapshot.values and snapshot.values.get("task") is not None)


def _run(msg: ClientMessage) -> AgentResponse:
    started = time.perf_counter()
    reset_turn_llm_ms()
    try:
        return _run_turn(msg)
    finally:
        total = (time.perf_counter() - started) * 1000
        llm_ms = turn_llm_ms()
        # other = graph routing + checkpoint reads/writes + image handling
        log.info("turn type=%s session=%s total=%dms llm=%dms other=%dms",
                 msg.type, msg.session_id[:8], total, llm_ms, total - llm_ms)


def _run_turn(msg: ClientMessage) -> AgentResponse:
    """One graph invoke per message. Heavy payloads go through configurable
    (not state) so they never hit the Redis checkpoint."""
    snapshot = msg.snapshot.model_dump(exclude={"screenshot_b64"}) if msg.snapshot else None
    configurable = {"thread_id": msg.session_id}

    if msg.type == "start":
        # The extension uses a fresh id per task, so there is usually nothing
        # to clear; the Redis fallback delete scans the whole keyspace.
        if _session_exists(msg.session_id):
            _delete_session(msg.session_id)
        graph_input = {**_initial_state(msg), "snapshot": snapshot, "incoming": "start"}
        graph_input["long_memory"] = [m.strip()[:200] for m in msg.memories if m and m.strip()][:5]
        if snapshot is None:
            # Planning-only start: the prompt (+ bare domain) now, the page on the next step
            domain = _clean_domain(msg.domain)
            graph_input["page_pending"] = True
            graph_input["url"] = f"https://{domain}/" if domain else ""
    else:
        if not _session_known(msg.session_id):
            # No `start` for this session: the server was restarted mid-task
            # (in-memory sessions) or the session expired. Don't run the graph
            # on empty state; tell the extension to start again.
            log.warning("message type=%s for unknown session %s", msg.type, msg.session_id[:8])
            return AgentResponse(
                session_id=msg.session_id,
                status="failed",
                action=None,
                summary="This task's session ended on the server (it was restarted or the session expired). Please start the task again.",
                seq=msg.seq,
            )
        # Always set, so a reason from an earlier turn never lingers in state.
        graph_input = {
            "incoming": msg.type,
            "discarded": msg.discarded if msg.type == "step" else None,
            # Always set, so an outcome is journaled exactly once
            "review_outcome": msg.review_outcome,
            # Always set too: a calendar result is noted exactly once
            "tool_result": (msg.tool_result or "").strip()[:2000] or None,
            "user_reply": (msg.user_reply or "").strip()[:1000] or None,
        }
        if msg.calendar_connected:
            graph_input["calendar_connected"] = True
        if msg.client_now:
            graph_input["now"] = msg.client_now[:40]
        if snapshot:
            graph_input["snapshot"] = snapshot
        if msg.task_update and msg.task_update.strip():
            graph_input["goal_change"] = msg.task_update.strip()[:500]
        if msg.type == "screenshot":
            configurable["screenshot_b64"] = msg.snapshot.screenshot_b64 if msg.snapshot else None
        elif msg.type == "page_text":
            configurable["page_text"] = msg.page_text or ""

    result = agent_graph.invoke(graph_input, config={"configurable": configurable})
    return AgentResponse(
        session_id=msg.session_id,
        status=result.get("status", "failed"),
        action=result.get("pending_action"),
        summary=result.get("summary"),
        seq=msg.seq,
        plan=todo_view(result.get("plan")) or None,
        remember=result.get("remember") or None,
    )


@app.get("/health")
def health():
    return {"status": "ok", "checkpointer": type(checkpointer).__name__}


def _origin_allowed(origin: str | None) -> bool:
    """Web pages can open WebSockets to localhost, so only the extension (or
    non-browser clients, which send no Origin) may use the agent."""
    if not origin:
        return True
    origin = origin.rstrip("/")
    if ALLOWED_ORIGINS:
        return origin in ALLOWED_ORIGINS
    return origin.startswith("chrome-extension://")


@app.websocket("/ws/task")
async def websocket_task(websocket: WebSocket):
    if not _origin_allowed(websocket.headers.get("origin")):
        log.warning("rejected WebSocket from origin %s", websocket.headers.get("origin"))
        await websocket.close(code=1008)
        return
    await websocket.accept()
    try:
        while True:
            try:
                msg = ClientMessage.model_validate_json(await websocket.receive_text())
            except ValidationError as exc:
                await websocket.send_json({"error": f"invalid message: {exc.errors()[:3]}"})
                continue

            if msg.type == "stop":
                _delete_session(msg.session_id)
                await websocket.send_json({"session_id": msg.session_id, "status": "stopped"})
                break

            # `start` may come without a page: the planning-only first call
            if msg.type in ("step", "screenshot") and not msg.snapshot:
                await websocket.send_json({"error": f"snapshot is required for {msg.type}", "seq": msg.seq})
                continue

            try:
                # LLM calls are blocking; keep the event loop free.
                response = await asyncio.to_thread(_run, msg)
                await websocket.send_json(response.model_dump(exclude_none=True))
                if response.status in ("done", "failed"):
                    # Finished: free the checkpoint (MemorySaver never expires it).
                    await asyncio.to_thread(_delete_session, msg.session_id)
            except Exception as exc:
                log.exception("agent turn failed for session %s", msg.session_id)
                await websocket.send_json(
                    {"session_id": msg.session_id, "status": "failed", "summary": f"Backend error: {exc}", "seq": msg.seq}
                )
    except WebSocketDisconnect:
        pass
