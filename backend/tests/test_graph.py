"""Scenario tests for the agent graph with a scripted fake LLM (no network)."""

import base64
import importlib
import json
from io import BytesIO

import pytest
from langgraph.checkpoint.memory import MemorySaver

from app import main
from app.graph.build_graph import build_graph
from app.schemas import ClientMessage

# The nodes package re-exports functions under the module names, so fetch
# the modules themselves for monkeypatching.
actor_mod = importlib.import_module("app.graph.nodes.actor")
planner_mod = importlib.import_module("app.graph.nodes.planner")
reader_mod = importlib.import_module("app.graph.nodes.reader")
replanner_mod = importlib.import_module("app.graph.nodes.replanner")
compare_mod = importlib.import_module("app.graph.nodes.compare")

USAGE = {"prompt": 100, "completion": 10, "cached": 0}


class FakeLLM:
    def __init__(self, actions=(), plan=None, start_url=None, reader=None, replans=(), compare=None):
        self.actions = list(actions)
        self.plan = plan or [{"goal": "do the task", "done_when": "done"}]
        self.start_url = start_url
        self.reader_out = reader
        self.replans = list(replans)
        self.compare_out = compare
        self.actor_calls = []  # messages sent to the actor
        self.json_calls = []   # (name, messages) for planner / reader / replanner / compare
        self.counts = {"planner": 0, "reader": 0, "replanner": 0, "compare": 0}

    def call_tools(self, messages, tools, *, node, meta=None):
        self.actor_calls.append(messages)
        name, args = self.actions.pop(0)
        return {"id": "c1", "name": name, "arguments": args, "raw_arguments": json.dumps(args)}, USAGE

    def call_json(self, role, messages, schema, *, name, meta=None):
        self.counts[name] += 1
        self.json_calls.append((name, messages))
        if name == "compare":
            return {"answer": self.compare_out or ""}, USAGE
        if name == "planner":
            return {"plan": self.plan, "start_url": self.start_url}, USAGE
        if name == "reader":
            return self.reader_out, USAGE
        return (self.replans.pop(0) if self.replans else {"plan": self.plan, "start_url": None}), USAGE


@pytest.fixture
def fake(monkeypatch):
    def install(**kwargs):
        llm = FakeLLM(**kwargs)
        monkeypatch.setattr(actor_mod, "call_tools", llm.call_tools)
        for mod in (planner_mod, reader_mod, replanner_mod, compare_mod):
            monkeypatch.setattr(mod, "call_json", llm.call_json)
        graph, saver = build_graph(MemorySaver())
        monkeypatch.setattr(main, "agent_graph", graph)
        monkeypatch.setattr(main, "checkpointer", saver)
        return llm, graph
    return install


def el(mark_id, tag, text=None, **extra):
    return {"mark_id": mark_id, "tag": tag, "text": text, **extra}


def snap(url, elements, screenshot=False, b64=None):
    return {"session_id": "s1", "url": url, "title": "T", "elements": elements,
            "screenshot_available": screenshot, "screenshot_b64": b64}


def send(type_, snapshot=None, task="", page_text=None):
    return main._run(ClientMessage(type=type_, session_id="s1", task=task, snapshot=snapshot, page_text=page_text))


SEARCH_PAGE = [el(0, "input", aria_label="Search", input_type="search"), el(1, "button", "Go"), el(2, "a", "About")]
RESULTS_PAGE = [el(0, "a", "Alan Turing - Wikipedia"), el(1, "a", "Next"), el(2, "button", "Menu")]


def test_search_flow_navigates_and_completes(fake):
    llm, _ = fake(actions=[
        ("type_text", {"target_id": 0, "text": "Alan Turing", "submit": True, "reason": "search"}),
        ("task_complete", {"summary": "Born 1912", "reason": "done"}),
    ])
    r = send("start", snap("https://en.wikipedia.org/", SEARCH_PAGE), task="Find Alan Turing's birth year")
    assert r.status == "running" and r.action.type == "type_text" and r.action.submit is True

    r = send("step", snap("https://en.wikipedia.org/search?q=turing", RESULTS_PAGE))
    assert r.status == "done" and r.action.type == "task_complete" and r.summary == "Born 1912"
    # The actor saw the observed outcome of its previous action.
    last_prompt = llm.actor_calls[-1][1]["content"][0]["text"]
    assert "navigated to en.wikipedia.org/search" in last_prompt
    assert llm.counts["planner"] == 1 and llm.counts["replanner"] == 0


def test_planner_start_url_overrides_parallel_actor(fake):
    # The first-turn actor runs alongside the planner; a start_url on another
    # host wins and the actor's answer is discarded.
    llm, _ = fake(start_url="https://amazon.com", actions=[("click", {"target_id": 1, "reason": "go"})])
    r = send("start", snap("https://google.com/", SEARCH_PAGE), task="search amazon for socks")
    assert r.action.type == "open_url" and r.action.url == "https://amazon.com"
    assert len(llm.actor_calls) == 1


def test_first_turn_uses_parallel_actor_with_planner_plan(fake):
    llm, graph = fake(
        plan=[{"goal": "search", "done_when": "results"}, {"goal": "open result", "done_when": "article"}],
        actions=[("type_text", {"target_id": 0, "text": "x", "submit": True, "reason": "s",
                                "subgoal_done": True, "note": "remember me"})],
    )
    r = send("start", snap("https://en.wikipedia.org/", SEARCH_PAGE), task="t")
    assert r.action.type == "type_text"
    assert llm.counts["planner"] == 1 and len(llm.actor_calls) == 1
    state = graph.get_state({"configurable": {"thread_id": "s1"}}).values
    assert [p["goal"] for p in state["plan"]] == ["search", "open result"]
    # subgoal_done referred to the provisional plan, so no real todo is done.
    assert all(p["status"] == "pending" for p in state["plan"])
    assert state["memory"] == ["remember me"]
    assert state["usage"]["calls"] == 2


def test_stuck_triggers_screenshot_then_replan_then_fail(fake):
    click = ("click", {"target_id": 1, "reason": "try"})
    other = ("click", {"target_id": 2, "reason": "try other"})
    llm, graph = fake(actions=[click, other, ("scroll", {"direction": "down", "reason": "s"}), other, click, other, click])
    page = snap("https://x.com/", SEARCH_PAGE, screenshot=True)

    assert send("start", page, task="t").action.type == "click"
    assert send("step", page).action.type == "click"                 # stuck 1
    r = send("step", page)                                           # stuck 2 -> vision gate
    assert r.action.type == "request_screenshot"
    actor_calls_before = len(llm.actor_calls)

    r = send("screenshot", {**page, "screenshot_b64": _png_b64()})
    assert r.action.type == "scroll"
    image_parts = [p for p in llm.actor_calls[-1][1]["content"] if p["type"] == "image_url"]
    assert len(image_parts) == 1 and image_parts[0]["image_url"]["url"].startswith("data:image/jpeg")
    assert len(llm.actor_calls) == actor_calls_before + 1

    # Screenshot never lands in checkpointed state.
    values = graph.get_state({"configurable": {"thread_id": "s1"}}).values
    assert "iVBOR" not in json.dumps(values, default=str)

    send("step", page)                                               # stuck 3 -> replan
    assert llm.counts["replanner"] == 1
    send("step", page)                                               # stuck 1
    r = send("step", page)                                           # stuck 2, page already imaged -> actor
    assert r.action.type == "click"
    send("step", page)                                               # stuck 3 -> replan 2
    assert llm.counts["replanner"] == 2


def test_replan_limit_fails_cleanly(fake):
    fake(actions=[("click", {"target_id": 1, "reason": "x"})] * 20)
    page = snap("https://x.com/", SEARCH_PAGE, screenshot=False)
    r = send("start", page, task="t")
    for _ in range(20):
        if r.status != "running":
            break
        r = send("step", page)
    assert r.status == "failed" and r.action is None and "stuck" in r.summary


def test_read_page_reader_answers(fake):
    llm, _ = fake(
        actions=[("read_page", {"reason": "read"})],
        reader={"notes": "Article about X", "subgoal_done": True, "answer": "Summary of X"},
    )
    r = send("start", snap("https://blog.com/post", RESULTS_PAGE), task="summarize this page")
    assert r.action.type == "read_page"
    r = send("page_text", page_text="Long article text " * 100)
    assert r.status == "done" and r.summary == "Summary of X" and r.action.type == "task_complete"
    assert len(llm.actor_calls) == 1  # reader answered without another actor call


def test_hallucinated_id_gets_one_retry(fake):
    llm, _ = fake(actions=[
        ("click", {"target_id": 99, "reason": "bad"}),
        ("click", {"target_id": 1, "reason": "good"}),
    ])
    r = send("start", snap("https://x.com/", SEARCH_PAGE), task="t")
    assert r.action.target_id == 1
    retry_messages = llm.actor_calls[-1]
    assert retry_messages[-1]["role"] == "tool" and "99" in retry_messages[-1]["content"]


def test_second_screenshot_same_page_refused(fake):
    llm, _ = fake(actions=[
        ("request_screenshot", {"reason": "look"}),
        ("request_screenshot", {"reason": "look again"}),
        ("click", {"target_id": 1, "reason": "ok"}),
    ])
    page = snap("https://x.com/", SEARCH_PAGE, screenshot=True)
    assert send("start", page, task="t").action.type == "request_screenshot"
    r = send("screenshot", {**page, "screenshot_b64": _png_b64()})
    assert r.action.type == "click"


def test_icon_only_page_triggers_vision_gate_once(fake):
    icons = [el(i, "button") for i in range(8)]
    llm, _ = fake(actions=[("click", {"target_id": 3, "reason": "icon"})])
    page = snap("https://app.com/", icons, screenshot=True)
    r = send("start", page, task="open settings")
    assert r.action.type == "request_screenshot" and llm.actor_calls == []
    r = send("screenshot", {**page, "screenshot_b64": _png_b64()})
    assert r.action.type == "click"


def _png_b64() -> str:
    from PIL import Image
    buf = BytesIO()
    Image.new("RGB", (1600, 900), (200, 200, 200)).save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode()


# --- Page changed while the agent was deciding --------------------------------

def test_discarded_action_is_recorded_as_skipped_and_redecided(fake):
    llm, graph = fake(actions=[
        ("click", {"target_id": 1, "reason": "go"}),
        ("click", {"target_id": 1, "reason": "go again"}),
        ("task_complete", {"summary": "ok", "reason": "done"}),
    ])
    send("start", snap("https://x.com/", SEARCH_PAGE), task="t")

    # The page reloaded before the click ran: the extension skipped it.
    r = main._run(ClientMessage(type="step", session_id="s1", snapshot=snap("https://x.com/", SEARCH_PAGE),
                                discarded="the page was reloaded or re-rendered"))
    prompt = llm.actor_calls[-1][1]["content"][0]["text"]
    assert "not run: the page changed first (the page was reloaded or re-rendered)" in prompt
    # Re-choosing the same click is not a loop (it never ran) and needs no retry.
    assert r.action.type == "click" and r.action.target_id == 1 and len(llm.actor_calls) == 2
    state = graph.get_state({"configurable": {"thread_id": "s1"}}).values
    assert state["stuck_level"] == 0
    assert len(state["recent_fps"]) == 1  # only the click that is now pending

    # The reason doesn't linger: the next normal step is judged as usual.
    send("step", snap("https://x.com/next", RESULTS_PAGE))
    prompt = llm.actor_calls[-1][1]["content"][0]["text"]
    assert "navigated to x.com/next" in prompt
    assert prompt.count("not run") == 1


def test_reply_echoes_request_seq(fake):
    fake(actions=[("click", {"target_id": 1, "reason": "go"})])
    r = main._run(ClientMessage(type="start", session_id="s1", task="t", seq=7,
                                snapshot=snap("https://x.com/", SEARCH_PAGE)))
    assert r.seq == 7
