"""The Prometheus metrics come from real traffic through the wrapped app."""
from fastapi.testclient import TestClient
from prometheus_client import REGISTRY
from starlette.websockets import WebSocketDisconnect

import pytest

from app import main
from app.observability import instrument
from test_graph import SEARCH_PAGE, fake, snap  # noqa: F401  (fake is a fixture)

ORIGIN = {"origin": "chrome-extension://abc"}


def value(name, **labels):
    return REGISTRY.get_sample_value(name, labels) or 0.0


def test_metrics_follow_websocket_and_http_traffic(fake):
    fake(actions=[("click", {"target_id": 1, "reason": "go"})],
         plan=[{"goal": "Search for shoes", "done_when": "results shown", "kind": "search"}])
    client = TestClient(instrument(main.app))

    before = {
        "start": value("privsight_requests_total", channel="ws", type="start", result="ok"),
        "step": value("privsight_requests_total", channel="ws", type="step", result="ok"),
        "bad": value("privsight_requests_total", channel="ws", type="invalid", result="error"),
        "nosnap": value("privsight_errors_total", reason="missing_snapshot"),
        "click": value("privsight_agent_actions_total", action="click"),
        "lat": value("privsight_request_duration_seconds_count", channel="ws", type="step"),
        "llm": value("privsight_llm_duration_seconds_count", type="step"),
        "health": value("privsight_requests_total", channel="http", type="/health", result="ok"),
        "rejected": value("privsight_errors_total", reason="origin_rejected"),
        "conns": value("privsight_ws_connections_total"),
    }

    with client.websocket_connect("/ws/task", headers=ORIGIN) as ws:
        assert value("privsight_ws_open_connections") >= 1
        ws.send_json({"type": "start", "session_id": "obs1", "task": "find running shoes", "domain": "shop.example", "seq": 1})
        assert "error" not in ws.receive_json()
        ws.send_json({"type": "step", "session_id": "obs1", "seq": 2,
                      "snapshot": snap("https://shop.example/", SEARCH_PAGE) | {"session_id": "obs1"}})
        assert ws.receive_json()["action"]["type"] == "click"
        ws.send_json({"type": "step", "session_id": "obs1", "seq": 3})        # no snapshot -> error reply
        assert "error" in ws.receive_json()
        ws.send_text("not json")                                               # invalid -> error reply
        assert "error" in ws.receive_json()

    assert client.get("/health").status_code == 200
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect("/ws/task", headers={"origin": "https://evil.example"}):
            pass

    assert value("privsight_requests_total", channel="ws", type="start", result="ok") == before["start"] + 1
    assert value("privsight_requests_total", channel="ws", type="step", result="ok") == before["step"] + 1
    assert value("privsight_requests_total", channel="ws", type="invalid", result="error") == before["bad"] + 1
    assert value("privsight_errors_total", reason="missing_snapshot") == before["nosnap"] + 1
    assert value("privsight_agent_actions_total", action="click") == before["click"] + 1
    assert value("privsight_request_duration_seconds_count", channel="ws", type="step") == before["lat"] + 2
    assert value("privsight_llm_duration_seconds_count", type="step") == before["llm"] + 1
    assert value("privsight_requests_total", channel="http", type="/health", result="ok") == before["health"] + 1
    assert value("privsight_errors_total", reason="origin_rejected") == before["rejected"] + 1
    assert value("privsight_ws_connections_total") == before["conns"] + 1
    assert value("privsight_ws_open_connections") == 0
    assert value("privsight_active_devices") >= 1 and value("privsight_active_sessions") >= 1

    # /metrics serves the Prometheus text format and is not itself counted
    scrape = client.get("/metrics")
    assert scrape.status_code == 200 and "privsight_requests_total" in scrape.text
    assert value("privsight_requests_total", channel="http", type="other", result="ok") == 0
    # Nothing from the task leaks into the metrics
    assert "running shoes" not in scrape.text and "shop.example" not in scrape.text and "obs1" not in scrape.text
