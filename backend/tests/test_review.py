"""Review mode (opt-in selective redaction): the agent's side."""

from app import main
from app.prompts import ACTOR_SYSTEM
from app.schemas import ClientMessage
from app.tools import ACTION_TOOL_NAMES

from test_graph import SEARCH_PAGE, fake, send, snap  # noqa: F401  (fake is a fixture)


def _state(graph):
    return graph.get_state({"configurable": {"thread_id": "s1"}}).values


def test_prompt_explains_placeholders_and_tool_exists():
    assert "[EMAIL_1]" in ACTOR_SYSTEM and "Never ask to reveal them" in ACTOR_SYSTEM
    assert "request_review" in ACTION_TOOL_NAMES


def test_request_review_reaches_client_and_is_limited(fake):
    ask = ("request_review", {"reason": "I need to read the masked order email"})
    llm, graph = fake(actions=[
        ask,
        ask,                                            # same page again: refused ...
        ("click", {"target_id": 1, "reason": "go on"}),  # ... the retry acts instead
    ])
    page = snap("https://shop.com/orders", SEARCH_PAGE)
    r = send("start", page, task="find my order email")
    assert r.action.type == "request_review" and "masked order email" in r.action.reason
    assert _state(graph)["review_requests"] == [_state(graph)["page_sig"]]

    r = main._run(ClientMessage(type="step", session_id="s1", review_outcome="declined", snapshot=page))
    assert r.action.type == "click"
    retry = llm.actor_calls[-1]
    assert retry[-1]["role"] == "tool" and "already asked" in retry[-1]["content"]
    prompt = retry[1]["content"][0]["text"]
    assert "user declined to reveal redacted data" in prompt


def test_reviewed_outcome_is_journaled_once(fake):
    llm, _ = fake(actions=[
        ("click", {"target_id": 1, "reason": "a"}),
        ("type_text", {"target_id": 0, "text": "[EMAIL_1]", "reason": "b"}),
        ("click", {"target_id": 2, "reason": "c"}),
    ])
    send("start", snap("https://x.com/", SEARCH_PAGE), task="t")
    r = main._run(ClientMessage(type="step", session_id="s1", review_outcome="reviewed",
                                snapshot=snap("https://x.com/a", SEARCH_PAGE)))
    # Placeholders pass through the backend untouched
    assert r.action.type == "type_text" and r.action.text == "[EMAIL_1]"
    assert "user reviewed the page" in llm.actor_calls[-1][1]["content"][0]["text"]
    send("step", snap("https://x.com/b", SEARCH_PAGE))
    assert llm.actor_calls[-1][1]["content"][0]["text"].count("user reviewed the page") == 1
