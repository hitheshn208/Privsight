"""Prometheus metrics for PrivSight, measured from live traffic only.

`instrument(asgi_app)` wraps the FastAPI app as ASGI middleware, so nothing in
main.py or the graph has to change. It watches:

- every message the extension sends on /ws/task (start, step, screenshot,
  page_text, stop) and the server's reply to it: count, result, latency;
- every HTTP request (except the /metrics scrapes themselves);
- open WebSocket connections, devices and tasks seen in the last 5 minutes;
- LLM time per turn, read from the `turn ... llm=...ms` line main.py logs.

and serves it all at GET /metrics for Prometheus to scrape.

Privacy: only the message `type`, the reply's `status`, `error` flag and
`action.type` are read. Task text, pages, URLs and screenshots are never
stored, and session ids / client addresses never become metric labels (they
are only counted, hashed, for the "active" gauges).
"""
import hashlib
import json
import logging
import re
import threading
import time
from typing import get_args

from prometheus_client import CONTENT_TYPE_LATEST, Counter, Gauge, Histogram, disable_created_metrics, generate_latest

from .schemas import ActionType, MessageType

log = logging.getLogger("privsight.observability")
disable_created_metrics()  # drop the *_created timestamp series: not used, just noise

WS_PATH = "/ws/task"
METRICS_PATH = "/metrics"
ACTIVE_WINDOW_SECONDS = 300  # "active" = seen in the last 5 minutes

MESSAGE_TYPES = set(get_args(MessageType))
ACTION_TYPES = set(get_args(ActionType))
HTTP_PATHS = {"/health", "/docs", "/openapi.json"}  # anything else is labelled "other"

# Agent turns call an LLM, so latencies run from ~50 ms to tens of seconds.
LATENCY_BUCKETS = (0.05, 0.1, 0.25, 0.5, 1, 2, 3, 5, 8, 13, 20, 30, 45, 60)

REQUESTS = Counter(
    "privsight_requests_total",
    "Requests handled: WebSocket messages on /ws/task and HTTP requests.",
    ["channel", "type", "result"],
)
LATENCY = Histogram(
    "privsight_request_duration_seconds",
    "Time from receiving a request to sending its response.",
    ["channel", "type"],
    buckets=LATENCY_BUCKETS,
)
LLM_LATENCY = Histogram(
    "privsight_llm_duration_seconds",
    "LLM time inside one agent turn.",
    ["type"],
    buckets=LATENCY_BUCKETS,
)
ERRORS = Counter("privsight_errors_total", "Failed requests by reason.", ["reason"])
ACTIONS = Counter("privsight_agent_actions_total", "Actions the agent sent back to the browser.", ["action"])
TASKS = Counter("privsight_tasks_total", "Agent tasks by outcome (started, done, failed, stopped).", ["outcome"])
CONNECTIONS = Counter("privsight_ws_connections_total", "WebSocket connections accepted.")
OPEN_CONNECTIONS = Gauge("privsight_ws_open_connections", "WebSocket connections open right now.")
ACTIVE_DEVICES = Gauge("privsight_active_devices", "Distinct client devices active in the last 5 minutes.")
ACTIVE_SESSIONS = Gauge("privsight_active_sessions", "Distinct agent tasks active in the last 5 minutes.")

# Create every label combination at 0 up front. Prometheus' increase()/rate()
# can't see the first event of a series that appears already at 1, and the
# dashboard shows 0 instead of "No data" before any traffic.
for _t in MESSAGE_TYPES | {"invalid"}:
    LATENCY.labels("ws", _t)
    for _res in ("ok", "error", "failed"):
        REQUESTS.labels("ws", _t, _res)
REQUESTS.labels("ws", "connect", "error")
for _p in HTTP_PATHS | {"other"}:
    LATENCY.labels("http", _p)
    for _res in ("ok", "client_error", "error"):
        REQUESTS.labels("http", _p, _res)
for _r in ("invalid_message", "missing_snapshot", "agent_failed", "backend_error", "origin_rejected", "http_4xx", "http_5xx"):
    ERRORS.labels(_r)
for _o in ("started", "done", "failed", "stopped"):
    TASKS.labels(_o)
for _a in ACTION_TYPES:
    ACTIONS.labels(_a)
for _t in MESSAGE_TYPES | {"other"}:
    LLM_LATENCY.labels(_t)


class _Recent:
    """Hashed ids last seen within a time window, for the "active" gauges."""

    def __init__(self, window: float):
        self.window = window
        self._seen: dict[str, float] = {}
        self._lock = threading.Lock()

    def touch(self, value: str | None) -> None:
        if not value:
            return
        key = hashlib.sha256(value.encode("utf-8", "replace")).hexdigest()[:16]
        with self._lock:
            self._seen[key] = time.monotonic()

    def count(self) -> int:
        cutoff = time.monotonic() - self.window
        with self._lock:
            for key in [k for k, t in self._seen.items() if t < cutoff]:
                del self._seen[key]
            return len(self._seen)


_devices = _Recent(ACTIVE_WINDOW_SECONDS)
_sessions = _Recent(ACTIVE_WINDOW_SECONDS)
ACTIVE_DEVICES.set_function(_devices.count)
ACTIVE_SESSIONS.set_function(_sessions.count)


def _client_id(scope) -> str:
    client = scope.get("client") or ("", 0)
    # One browser = one address + user agent (several tabs share it)
    agent = ""
    for name, value in scope.get("headers") or []:
        if name == b"user-agent":
            agent = value.decode("latin-1")
            break
    return f"{client[0]}|{agent}"


def _short(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8", "replace")).hexdigest()[:8] if value else "-"


# ---- LLM time per turn, from main.py's existing log line --------------------
_TURN_LINE = re.compile(r"turn type=(\w+) session=\S+ total=(\d+)ms llm=(\d+)ms")


class _TurnLogHandler(logging.Handler):
    def emit(self, record: logging.LogRecord) -> None:
        try:
            match = _TURN_LINE.search(record.getMessage())
        except Exception:
            return
        if match:
            kind = match.group(1) if match.group(1) in MESSAGE_TYPES else "other"
            LLM_LATENCY.labels(kind).observe(int(match.group(3)) / 1000)


_turn_handler = _TurnLogHandler(level=logging.INFO)


# ---- WebSocket messages -----------------------------------------------------
class _Pending:
    __slots__ = ("type", "session", "started")

    def __init__(self, kind: str, session: str):
        self.type = kind
        self.session = session
        self.started = time.perf_counter()


def _parse_incoming(text: str | None) -> tuple[str, str]:
    """(message type, session id) of a client frame; ('invalid', '') if unreadable."""
    try:
        data = json.loads(text or "")
    except (TypeError, ValueError):
        return "invalid", ""
    if not isinstance(data, dict):
        return "invalid", ""
    kind = data.get("type")
    session = data.get("session_id")
    return (kind if kind in MESSAGE_TYPES else "invalid"), (session if isinstance(session, str) else "")


def _record_reply(pending: _Pending, text: str | None, device: str) -> None:
    try:
        reply = json.loads(text or "")
    except (TypeError, ValueError):
        reply = {}
    if not isinstance(reply, dict):
        reply = {}

    status = reply.get("status")
    if "error" in reply:
        result = "error"
        error = str(reply.get("error") or "")
        reason = "missing_snapshot" if "snapshot is required" in error else "invalid_message"
    elif status == "failed":
        result = "failed"
        reason = "backend_error" if str(reply.get("summary") or "").startswith("Backend error") else "agent_failed"
    else:
        result, reason = "ok", None

    elapsed = time.perf_counter() - pending.started
    REQUESTS.labels("ws", pending.type, result).inc()
    LATENCY.labels("ws", pending.type).observe(elapsed)
    if reason:
        ERRORS.labels(reason).inc()

    action = reply.get("action")
    if isinstance(action, dict) and action.get("type") in ACTION_TYPES:
        ACTIONS.labels(action["type"]).inc()
    if pending.type == "start" and result != "error":
        TASKS.labels("started").inc()
    if status == "stopped":
        TASKS.labels("stopped").inc()
    elif status in ("done", "failed") and result != "error":
        TASKS.labels(status).inc()

    log.info(
        "ws type=%s result=%s latency=%.2fs action=%s device=%s task=%s",
        pending.type, result, elapsed,
        action.get("type") if isinstance(action, dict) else "-",
        _short(device), _short(pending.session),
    )


async def _websocket(app, scope, receive, send):
    device = _client_id(scope)
    pending: list[_Pending] = []
    state = {"accepted": False}

    async def watched_receive():
        message = await receive()
        if message.get("type") == "websocket.receive" and scope.get("path") == WS_PATH:
            kind, session = _parse_incoming(message.get("text"))
            pending.append(_Pending(kind, session))
            _devices.touch(device)
            _sessions.touch(session)
        return message

    async def watched_send(message):
        kind = message.get("type")
        if kind == "websocket.accept":
            state["accepted"] = True
            CONNECTIONS.inc()
            OPEN_CONNECTIONS.inc()
            _devices.touch(device)
        elif kind == "websocket.send" and pending:
            # The handler answers messages one at a time, in order
            _record_reply(pending.pop(0), message.get("text"), device)
        elif kind == "websocket.close" and not state["accepted"]:
            REQUESTS.labels("ws", "connect", "error").inc()
            ERRORS.labels("origin_rejected").inc()
            log.info("ws connection rejected device=%s", _short(device))
        await send(message)

    try:
        await app(scope, watched_receive, watched_send)
    finally:
        if state["accepted"]:
            OPEN_CONNECTIONS.dec()


# ---- HTTP requests ----------------------------------------------------------
async def _http(app, scope, receive, send):
    path = scope.get("path") or ""
    if path == METRICS_PATH:
        body = generate_latest()
        await send({"type": "http.response.start", "status": 200,
                    "headers": [(b"content-type", CONTENT_TYPE_LATEST.encode())]})
        await send({"type": "http.response.body", "body": body})
        return

    started = time.perf_counter()
    status = {"code": 500}

    async def watched_send(message):
        if message.get("type") == "http.response.start":
            status["code"] = int(message.get("status") or 500)
        await send(message)

    try:
        await app(scope, receive, watched_send)
    finally:
        label = path if path in HTTP_PATHS else "other"
        code = status["code"]
        result = "error" if code >= 500 else ("client_error" if code >= 400 else "ok")
        REQUESTS.labels("http", label, result).inc()
        LATENCY.labels("http", label).observe(time.perf_counter() - started)
        if code >= 500:
            ERRORS.labels("http_5xx").inc()
        elif code >= 400:
            ERRORS.labels("http_4xx").inc()
        _devices.touch(_client_id(scope))


def instrument(app):
    """Wraps an ASGI app so its traffic is measured and /metrics is served."""
    privsight_log = logging.getLogger("privsight")
    if _turn_handler not in privsight_log.handlers:
        privsight_log.addHandler(_turn_handler)
    if privsight_log.getEffectiveLevel() > logging.INFO:
        privsight_log.setLevel(logging.INFO)   # the turn timing lines are INFO

    async def observed(scope, receive, send):
        kind = scope.get("type")
        if kind == "websocket":
            await _websocket(app, scope, receive, send)
        elif kind == "http":
            await _http(app, scope, receive, send)
        else:
            await app(scope, receive, send)

    return observed
