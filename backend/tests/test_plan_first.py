"""Planning-only start: the first message carries only the prompt (+ bare
domain); the page comes with the next step."""

from app import main
from app.schemas import ClientMessage

from test_graph import SEARCH_PAGE, fake, snap  # noqa: F401  (fake is a fixture)


def _state(graph):
    return graph.get_state({"configurable": {"thread_id": "s1"}}).values


def plan_start(task, domain="shop.example"):
    return main._run(ClientMessage(type="start", session_id="s1", task=task, domain=domain))


def test_first_call_plans_only_then_asks_for_the_page(fake):
    llm, graph = fake(
        actions=[("click", {"target_id": 1, "reason": "go"})],
        plan=[{"goal": "Search for shoes", "done_when": "results shown", "kind": "search"}],
    )
    r = plan_start("find running shoes under 3000")
    assert r.action.type == "observe_page"
    assert llm.counts["planner"] == 1
    assert llm.actor_calls == [], "no actor call before the page is seen"
    planner_prompt = [m for name, m in llm.json_calls if name == "planner"][0][1]["content"]
    assert "CURRENT SITE: shop.example" in planner_prompt
    assert "CURRENT PAGE" not in planner_prompt and "ELEMENTS" not in planner_prompt
    assert _state(graph)["page_pending"] is True
    assert r.plan and r.plan[0].goal == "Search for shoes"

    # Second message: the page; the actor works on it
    r = main._run(ClientMessage(type="step", session_id="s1", snapshot=snap("https://shop.example/", SEARCH_PAGE)))
    assert r.action.type == "click"
    assert _state(graph)["page_pending"] is False
    assert "ELEMENTS:" in llm.actor_calls[-1][1]["content"][0]["text"]
    assert llm.counts["planner"] == 1, "planned once"


def test_plan_needs_another_site_opens_it_directly(fake):
    llm, _ = fake(actions=[], plan=[{"goal": "Search amazon", "done_when": "results", "kind": "search"}],
                  start_url="https://www.amazon.in/")
    r = plan_start("search amazon for a kettle", domain="www.google.com")
    assert r.action.type == "open_url" and r.action.url == "https://www.amazon.in/"
    assert llm.actor_calls == []


def test_already_on_the_site_does_not_reopen_it(fake):
    llm, _ = fake(actions=[], plan=[{"goal": "Search amazon", "done_when": "results", "kind": "search"}],
                  start_url="https://amazon.in/")
    r = plan_start("search amazon for a kettle", domain="amazon.in")
    assert r.action.type == "observe_page"


def test_multi_tab_plan_opens_its_tabs_first(fake):
    llm, _ = fake(actions=[], plan=[
        {"goal": "Price on Amazon", "done_when": "price", "kind": "search", "tab": "amazon", "url": "https://www.amazon.in/"},
        {"goal": "Price on Flipkart", "done_when": "price", "kind": "search", "tab": "flipkart", "url": "https://www.flipkart.com/"},
        {"goal": "Compare", "done_when": "compared", "kind": "compare", "depends_on": [1, 2]},
    ])
    r = plan_start("compare iphone 15 price on amazon and flipkart")
    assert r.action.type == "new_tab" and r.action.tab == "amazon"
    assert llm.actor_calls == []


def test_trivial_task_also_waits_for_the_page(fake):
    llm, _ = fake(actions=[("open_url", {"url": "https://youtube.com", "reason": "open"})])
    r = plan_start("open youtube.com")
    assert r.action.type == "observe_page" and llm.counts["planner"] == 0
    r = main._run(ClientMessage(type="step", session_id="s1", snapshot=snap("https://shop.example/", SEARCH_PAGE)))
    assert r.action.type == "open_url"


def test_domain_is_only_ever_a_bare_host(fake):
    fake(actions=[])
    for bad in ("https://shop.example/orders?email=a@b.com", "shop.example/path", "a@b.com", "x" * 300, "<script>"):
        assert main._clean_domain(bad) == ""
    assert main._clean_domain("WWW.Amazon.IN.") == "www.amazon.in"
    llm, graph = fake(actions=[], plan=[{"goal": "g", "done_when": "d", "kind": "act"}])
    plan_start("do something", domain="https://shop.example/orders?email=a@b.com")
    planner_prompt = [m for name, m in llm.json_calls if name == "planner"][0][1]["content"]
    assert "email" not in planner_prompt and "CURRENT SITE: (none)" in planner_prompt


def test_old_start_with_page_still_works(fake):
    llm, _ = fake(actions=[("click", {"target_id": 1, "reason": "go"})])
    r = main._run(ClientMessage(type="start", session_id="s1", task="click go",
                                snapshot=snap("https://shop.example/", SEARCH_PAGE)))
    assert r.action.type == "click"


def test_step_for_unknown_session_fails_cleanly(fake):
    """Server restarted mid-task: no crash, a clear 'start again' reply."""
    llm, _ = fake(actions=[])
    r = main._run(ClientMessage(type="step", session_id="never-started", snapshot=snap("https://x.com/", SEARCH_PAGE)))
    assert r.status == "failed" and r.action is None
    assert "start the task again" in r.summary
    assert llm.counts["planner"] == 0 and llm.actor_calls == []


def test_full_flow_over_the_real_websocket(fake):
    """Through the actual /ws/task handler (not just _run): a start without a
    page is accepted, then the page step continues the same task."""
    from fastapi.testclient import TestClient

    llm, _ = fake(
        actions=[("click", {"target_id": 1, "reason": "go"})],
        plan=[{"goal": "Search for shoes", "done_when": "results shown", "kind": "search"}],
    )
    with TestClient(main.app).websocket_connect("/ws/task", headers={"origin": "chrome-extension://abc"}) as ws:
        ws.send_json({"type": "start", "session_id": "ws1", "task": "find running shoes", "domain": "shop.example", "seq": 1})
        first = ws.receive_json()
        assert "error" not in first, first
        assert first["action"]["type"] == "observe_page" and first["seq"] == 1

        ws.send_json({"type": "step", "session_id": "ws1", "seq": 2,
                      "snapshot": snap("https://shop.example/", SEARCH_PAGE) | {"session_id": "ws1"}})
        second = ws.receive_json()
        assert second["status"] == "running", second
        assert second["action"]["type"] == "click"

        # A step without a page is still refused
        ws.send_json({"type": "step", "session_id": "ws1", "seq": 3})
        assert "snapshot is required" in ws.receive_json()["error"]
