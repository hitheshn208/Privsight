"""Chat vs. website: greetings are answered directly (no page), questions to
the user go through ask_user (answered in the chat), and request_user_input
stays for forms on the web page."""

from app import main
from app.prompts import ACTOR_SYSTEM, FIRST_PLAN_SCHEMA, PLAN_SCHEMA, PLANNER_SYSTEM
from app.schemas import ClientMessage
from app.tools import TOOLS

from test_graph import SEARCH_PAGE, fake, snap  # noqa: F401  (fake is a fixture)
from test_plan_first import plan_start


def _state(graph):
    return graph.get_state({"configurable": {"thread_id": "s1"}}).values


def _step(**kw):
    return main._run(ClientMessage(type="step", session_id="s1", snapshot=snap("https://shop.example/", SEARCH_PAGE), **kw))


def test_greeting_is_answered_directly_without_the_page(fake, monkeypatch):
    llm, graph = fake(actions=[])
    original = llm.call_json

    def planner_says_hi(role, messages, schema, *, name, meta=None):
        if name == "planner":
            assert schema is FIRST_PLAN_SCHEMA
            llm.counts["planner"] += 1
            return {"plan": [], "start_url": None, "preferences": [], "direct_answer": "Hi! What can I do for you today?"}, {}
        return original(role, messages, schema, name=name, meta=meta)

    import importlib
    monkeypatch.setattr(importlib.import_module("app.graph.nodes.planner"), "call_json", planner_says_hi)
    r = plan_start("Hii")
    assert r.status == "done"
    assert r.action.type == "task_complete" and r.summary == "Hi! What can I do for you today?"
    assert llm.actor_calls == [], "no actor, no page asked for"
    assert not r.remember, "small talk is not remembered"


def test_ask_user_question_and_reply_reach_the_agent(fake):
    llm, graph = fake(
        actions=[
            ("ask_user", {"question": "Which size do you want: M or L?", "reason": "size needed"}),
            ("click", {"target_id": 1, "reason": "pick L"}),
        ],
        plan=[{"goal": "Buy the shirt", "done_when": "in cart", "kind": "act"}],
    )
    plan_start("buy this shirt")
    r = _step()
    assert r.action.type == "ask_user" and r.action.question == "Which size do you want: M or L?"
    assert _state(graph)["questions_asked"] == 1

    r = _step(user_reply="L please")
    assert r.action.type == "click"
    prompt = llm.actor_calls[-1][1]["content"][0]["text"]
    assert "user answered: L please" in prompt                    # NOTES
    assert "asked the user → they replied: L please" in prompt    # RECENT


def test_ask_user_is_limited_and_needs_a_question(fake):
    ask = ("ask_user", {"question": "More?", "reason": "x"})
    llm, graph = fake(actions=[("ask_user", {"question": " ", "reason": "x"}), ("click", {"target_id": 1, "reason": "go"})],
                      plan=[{"goal": "g", "done_when": "d", "kind": "act"}])
    plan_start("do it")
    assert _step().action.type == "click"
    assert "needs a question" in llm.actor_calls[-1][-1]["content"]

    llm, graph = fake(actions=[ask, ask, ask, ask, ("click", {"target_id": 1, "reason": "decide"})],
                      plan=[{"goal": "g", "done_when": "d", "kind": "act"}])
    plan_start("do it")
    for _ in range(3):
        assert _step(user_reply="ok").action.type == "ask_user"
    r = _step(user_reply="ok")
    assert r.action.type == "click"
    assert "enough questions" in llm.actor_calls[-1][-1]["content"]


def test_tools_and_prompts_separate_chat_from_page_forms():
    by_name = {t["function"]["name"]: t["function"]["description"] for t in TOOLS}
    assert "ON THE WEB PAGE" in by_name["request_user_input"] and "ask_user" in by_name["request_user_input"]
    assert "PrivSight chat" in by_name["ask_user"]
    assert "use ask_user" in ACTOR_SYSTEM and "greeting" in ACTOR_SYSTEM
    assert "direct_answer" in PLANNER_SYSTEM
    assert "direct_answer" in FIRST_PLAN_SCHEMA["required"] and "direct_answer" not in PLAN_SCHEMA["properties"]
