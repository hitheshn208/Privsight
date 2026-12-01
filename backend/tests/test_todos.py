"""Todo-list planner, mid-task goal change, multi-tab compare, memory."""

from app import main
from app.graph.nodes._common import clean_plan, current_index
from app.graph.nodes.todo_step import tab_action
from app.schemas import ClientMessage

from test_graph import RESULTS_PAGE, SEARCH_PAGE, el, fake, send, snap  # noqa: F401  (fake is a fixture)


def _state(graph):
    return graph.get_state({"configurable": {"thread_id": "s1"}}).values


def test_clean_plan_normalises_todos():
    plan = clean_plan([
        {"id": 7, "goal": "open site", "done_when": "loaded", "kind": "weird", "tab": "Amazon!", "url": "amazon.com", "depends_on": [9]},
        {"id": 9, "goal": "read price", "done_when": "price", "kind": "read", "depends_on": [7, 9]},
        {"goal": ""},
    ] + [{"goal": f"g{i}"} for i in range(10)])
    assert len(plan) == 7 and [p["id"] for p in plan] == list(range(1, 8))
    assert plan[0]["kind"] == "act" and plan[0]["tab"] == "amazon" and plan[0]["url"] is None
    assert plan[0]["depends_on"] == []          # forward reference dropped
    assert plan[1]["depends_on"] == [1]         # self reference dropped, 7 -> 1
    assert all(p["status"] == "pending" and p["result"] is None for p in plan)

    plan[0]["status"] = "done"
    assert current_index(plan) == 1


def test_current_todo_respects_dependencies():
    plan = [
        {"id": 1, "status": "pending", "depends_on": [2]},
        {"id": 2, "status": "pending", "depends_on": []},
    ]
    assert current_index(plan) == 1
    plan[1]["status"] = "done"
    assert current_index(plan) == 0


def test_plan_is_sent_to_client_and_ticks_with_results(fake):
    llm, _ = fake(
        plan=[{"id": 1, "goal": "search", "done_when": "results", "kind": "search"},
              {"id": 2, "goal": "open result", "done_when": "article", "kind": "act"}],
        actions=[
            ("type_text", {"target_id": 0, "text": "x", "submit": True, "reason": "s"}),
            ("click", {"target_id": 0, "reason": "open", "subgoal_done": True, "note": "12 results"}),
        ],
    )
    r = send("start", snap("https://en.wikipedia.org/", SEARCH_PAGE), task="find x")
    assert [t.status for t in r.plan] == ["active", "pending"]
    prompt = llm.actor_calls[-1][1]["content"][0]["text"]
    r = send("step", snap("https://en.wikipedia.org/search?q=x", RESULTS_PAGE))
    assert [t.status for t in r.plan] == ["done", "active"] and r.plan[0].result == "12 results"
    prompt = llm.actor_calls[-1][1]["content"][0]["text"]
    assert "→ 1. search (done when: results)" in prompt and "  2. open result" in prompt


def test_trivial_task_skips_planner(fake):
    llm, _ = fake(actions=[("open_url", {"url": "https://youtube.com", "reason": "go"})])
    r = send("start", snap("https://google.com/", SEARCH_PAGE), task="open youtube.com")
    assert r.action.type == "open_url" and llm.counts["planner"] == 0


def test_read_todo_reads_without_actor_call(fake):
    llm, _ = fake(
        plan=[{"id": 1, "goal": "go to article", "done_when": "article open", "kind": "navigate"},
              {"id": 2, "goal": "read the birth year", "done_when": "year known", "kind": "read"}],
        actions=[
            ("click", {"target_id": 0, "reason": "provisional"}),                     # parallel first-turn actor
            ("click", {"target_id": 0, "reason": "open", "subgoal_done": True}),      # finishes todo 1
        ],
        reader={"notes": "Born 1912", "subgoal_done": True, "answer": "1912"},
    )
    send("start", snap("https://en.wikipedia.org/", RESULTS_PAGE), task="birth year of turing")
    send("step", snap("https://en.wikipedia.org/wiki/Alan_Turing", RESULTS_PAGE))
    calls = len(llm.actor_calls)
    r = send("step", snap("https://en.wikipedia.org/wiki/Turing_bio", [el(0, "a", "Bio"), el(1, "a", "Works"), el(2, "a", "Life")]))
    assert r.action.type == "read_page" and len(llm.actor_calls) == calls
    r = send("page_text", page_text="Alan Turing was born in 1912.")
    assert r.status == "done" and r.summary == "1912"


def test_goal_change_replans_remaining_work_only(fake):
    llm, graph = fake(
        plan=[{"id": 1, "goal": "search phones", "done_when": "results", "kind": "search"},
              {"id": 2, "goal": "pick cheapest", "done_when": "picked", "kind": "act"}],
        actions=[
            ("type_text", {"target_id": 0, "text": "phones", "submit": True, "reason": "s"}),
            ("click", {"target_id": 1, "reason": "filter", "subgoal_done": True, "note": "50 phones"}),
            ("click", {"target_id": 2, "reason": "sort"}),
        ],
        replans=[{"task": "find the cheapest phone under 20k", "start_url": None, "preferences": ["budget under 20k"],
                  "plan": [{"id": 2, "goal": "filter under 20k", "done_when": "filtered", "kind": "act", "depends_on": [1]}]}],
    )
    send("start", snap("https://shop.com/", SEARCH_PAGE), task="find the cheapest phone")
    send("step", snap("https://shop.com/s?q=phones", RESULTS_PAGE))
    r = main._run(ClientMessage(type="step", session_id="s1", task_update="only under 20k",
                                snapshot=snap("https://shop.com/s?q=phones&p=2", SEARCH_PAGE)))
    state = _state(graph)
    assert llm.counts["replanner"] == 1 and state["replan_count"] == 0
    assert state["task"] == "find the cheapest phone under 20k"
    assert state["task_history"] == ["find the cheapest phone"]
    assert [(t["goal"], t["status"]) for t in state["plan"]] == [("search phones", "done"), ("filter under 20k", "pending")]
    assert state["plan"][0]["result"] == "50 phones" and state["plan"][1]["depends_on"] == [1]
    assert not state.get("goal_change") and "budget under 20k" in state["preferences"]
    assert r.action.type == "click" and [t.status for t in r.plan] == ["done", "active"]


def test_multi_tab_compare_flow(fake):
    llm, _ = fake(
        plan=[
            {"id": 1, "goal": "find price on amazon", "done_when": "price seen", "kind": "search", "tab": "amazon", "url": "https://amazon.in"},
            {"id": 2, "goal": "find price on flipkart", "done_when": "price seen", "kind": "search", "tab": "flipkart", "url": "https://flipkart.com"},
            {"id": 3, "goal": "compare prices", "done_when": "compared", "kind": "compare", "depends_on": [1, 2]},
        ],
        actions=[
            ("click", {"target_id": 0, "reason": "provisional"}),   # parallel first-turn actor (discarded)
            ("click", {"target_id": 0, "reason": "found", "subgoal_done": True, "note": "Amazon: 79,900"}),
            ("click", {"target_id": 0, "reason": "found", "subgoal_done": True, "note": "Flipkart: 77,999"}),
        ],
        compare="Flipkart is cheaper (77,999 vs 79,900 on Amazon).",
    )
    r = send("start", snap("https://google.com/", SEARCH_PAGE), task="compare iphone price on amazon and flipkart")
    assert r.action.type == "new_tab" and r.action.tab == "amazon" and r.action.url == "https://amazon.in"
    calls = len(llm.actor_calls)

    r = send("step", {**snap("https://amazon.in/", RESULTS_PAGE), "tab": "amazon"})
    assert r.action.type == "click" and len(llm.actor_calls) == calls + 1

    r = send("step", {**snap("https://amazon.in/p/1", SEARCH_PAGE), "tab": "amazon"})
    assert r.action.type == "new_tab" and r.action.tab == "flipkart"   # no LLM call to switch
    assert len(llm.actor_calls) == calls + 1

    r = send("step", {**snap("https://flipkart.com/", RESULTS_PAGE), "tab": "flipkart"})
    assert r.action.type == "click"
    r = send("step", {**snap("https://flipkart.com/p/1", SEARCH_PAGE), "tab": "flipkart"})
    assert r.status == "done" and r.action.type == "task_complete" and "Flipkart is cheaper" in r.summary
    compare_prompt = [m for n, m in llm.json_calls if n == "compare"][0][1]["content"]
    assert "Amazon: 79,900" in compare_prompt and "Flipkart: 77,999" in compare_prompt
    assert r.remember and any("Flipkart is cheaper" in m for m in r.remember)


def test_switch_back_to_open_tab():
    todo = {"id": 1, "kind": "act", "tab": "amazon", "url": None}
    assert tab_action({"active_tab": "flipkart", "tabs": {"amazon": {}, "flipkart": {}}, "plan": []}, todo)["type"] == "switch_tab"
    assert tab_action({"active_tab": "amazon", "tabs": {"amazon": {}}, "plan": []}, todo) is None
    assert tab_action({"active_tab": "main", "tabs": {}, "plan": []}, todo) is None  # no url known


def test_memories_reach_planner_only(fake):
    llm, _ = fake(actions=[("click", {"target_id": 1, "reason": "go"})])
    main._run(ClientMessage(type="start", session_id="s1", task="buy socks", memories=["preference: prefers Flipkart"],
                            snapshot=snap("https://x.com/", SEARCH_PAGE)))
    planner_prompt = [m for n, m in llm.json_calls if n == "planner"][0][1]["content"]
    assert "KNOWN FROM PAST TASKS" in planner_prompt and "prefers Flipkart" in planner_prompt
    assert "prefers Flipkart" not in llm.actor_calls[0][1]["content"][0]["text"]
