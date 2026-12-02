# PrivSight backend -- privacy-preserving browser agent

## Setup

```bash
python -m venv .venv
source .venv/Scripts/activate      # Windows Git Bash; .venv/bin/activate elsewhere
pip install -r requirements.txt
cp .env.example .env               # fill in OPENAI_API_KEY (or LLM_PROVIDER=mistral/deepseek + its API key)
uvicorn app.main:app --host 0.0.0.0 --port 8000
```

Redis is optional but recommended. `langgraph-checkpoint-redis` needs the
RedisJSON + RediSearch modules, so use Redis Stack:

```bash
docker run -d --name privsight-redis -p 6379:6379 redis/redis-stack-server:latest
```

If Redis is unreachable (or `USE_REDIS=0`) the server logs a warning and uses
an in-memory checkpointer. `GET /health` shows which one is active.

Tests (fake LLM, no network): `pip install pytest && python -m pytest tests -q`

## Monitoring (Prometheus + Grafana)

One command starts Redis, Prometheus and Grafana (needs Docker Desktop):

```bash
docker compose up -d
```

Then run the backend with metrics on (same app, same port, plus `GET /metrics`):

```bash
uvicorn app.serve:app --host 0.0.0.0 --port 8000
```

| What | Where |
|---|---|
| Live dashboard (no login, read-only) | http://localhost:3000 opens "PrivSight — Live Monitoring" |
| Grafana admin | `admin` / `admin` (or set `GRAFANA_ADMIN_PASSWORD` before `up`) |
| Prometheus (check target is **UP**) | http://localhost:9090/targets |
| Raw metrics | http://localhost:8000/metrics |

Dashboard panels: requests/min (by message type), failed requests and error
rate, average / P95 / P99 latency (by type, and LLM share), active devices and
tasks (last 5 min), open connections, agent actions and task outcomes. Prometheus
scrapes every 5 s and the dashboard refreshes every 5 s.

All values come from real traffic. [app/observability.py](app/observability.py)
wraps the app and counts every message on `/ws/task` and every HTTP request, and
times each one until its reply. `main.py` and the graph are unchanged. Only
message types, results and timings are recorded: no task text, URLs or page
content, and session ids / addresses are never labels.

- Everything runs on the backend computer (172.1.58.61): the backend on the host
  (`source startserver.sh`), Redis + Prometheus + Grafana in Docker. Prometheus
  scrapes `host.docker.internal:8000`, i.e. this same computer.
- Backend moved to another machine: put its address (`<ip>:8000`) in
  [monitoring/prometheus.yml](monitoring/prometheus.yml) and run `docker compose restart prometheus`.
- Judges / teammates on other machines: open `http://172.1.58.61:3000` (allow port 3000 in the Windows firewall).
- Stop everything: `docker compose down` (add `-v` to also delete stored metrics).

### Troubleshooting

- **`No supported WebSocket library detected` / `GET /ws/task 404`**: uvicorn is
  running from a Python that doesn't have `requirements.txt` installed (plain
  `uvicorn` has no WebSocket support). Activate `.venv` and reinstall;
  `uvicorn[standard]` provides it.
- **`Redis unavailable ... falling back to in-memory`** on every start: set
  `USE_REDIS=0` unless Redis Stack is running.
- **WebSocket closed with code 1008**: the connecting origin isn't allowed. Only
  `chrome-extension://` origins (or the ones in `ALLOWED_ORIGINS`) may connect,
  so web pages can't drive the agent or spend your API key.

## How it works

The extension talks to `ws://<host>:8000/ws/task` (protocol in
[WEBSOCKET_API.md](WEBSOCKET_API.md)). Every message runs the LangGraph once
(thread = `session_id`, state checkpointed in Redis) and returns exactly one
action.

| Node | LLM | Role |
|---|---|---|
| `observe` | -- | Compacts the DOM, computes a page signature, judges the last action's outcome (navigated / page updated / no change), tracks "stuck" level. |
| `planner` | nano | Once per task: 1-5 subgoals, optional `start_url` (emitted directly as `open_url`). |
| `actor` | mini | One tool call per step. Also marks subgoals done and saves notes. |
| `reader` | nano | Turns `read_page` text into short notes, or a final answer. |
| `replanner` | nano | Only after 3 no-progress actions; max `MAX_REPLANS`, then fails cleanly. |
| `request_vision` | -- | Vision gate: asks for a screenshot on icon-only/near-empty pages or at stuck level 2, once per page state. |

### Token budget
- Static system prompt + tools first, per-turn data last, so OpenAI's prompt caching applies.
- Compact element lines (`12 a "Sign in"`), unlabeled icons collapsed, labels clipped.
- Screenshots: only on request, used for one call, downscaled to 768px JPEG and never checkpointed.
- Page text goes to the cheap reader; the actor only sees its notes.
- Per-call usage is appended to `logs/usage.jsonl` (`node`, `prompt`, `completion`, `cached`, `image`).
#This is an extra test line added