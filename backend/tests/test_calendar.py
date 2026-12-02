"""Google Calendar: the agent's side (tools, validation, results into NOTES)."""

from app import main
from app.prompts import ACTOR_SYSTEM, now_line
from app.schemas import ClientMessage

from test_graph import SEARCH_PAGE, actor_mod, fake, snap  # noqa: F401  (fake is a fixture)


def _state(graph):
    return graph.get_state({"configurable": {"thread_id": "s1"}}).values


def _record_tools(monkeypatch, llm):
    """Wraps the fake actor call to remember which tools were offered."""
    offered = []
    inner = llm.call_tools

    def call_tools(messages, tools, *, node, meta=None):
        offered.append({t["function"]["name"] for t in tools})
        return inner(messages, tools, node=node, meta=meta)

    monkeypatch.setattr(actor_mod, "call_tools", call_tools)
    return offered


def start(task, connected=False, now="2026-12-02T14:03:00+05:30", tz="Asia/Kolkata"):
    return main._run(ClientMessage(type="start", session_id="s1", task=task, calendar_connected=connected,
                                   client_now=now, time_zone=tz, snapshot=snap("https://x.com/", SEARCH_PAGE)))


def step(**kw):
    return main._run(ClientMessage(type="step", session_id="s1", snapshot=snap("https://x.com/", SEARCH_PAGE), **kw))


CHECK = ("check_calendar", {"from_date": "2026-12-05", "to_date": "2026-12-06", "reason": "find a free slot"})
ADD = ("add_calendar_event", {"title": "Haircut", "start": "2026-12-05T16:00:00+05:30",
                              "end": "2026-12-05T16:30:00+05:30", "location": "[ADDRESS_1]", "reason": "booked"})


def test_calendar_tools_only_when_connected_or_relevant(fake, monkeypatch):
    llm, _ = fake(actions=[("click", {"target_id": 1, "reason": "x"})])
    offered = _record_tools(monkeypatch, llm)
    start("find the cheapest phone")
    assert "check_calendar" not in offered[-1] and "add_calendar_event" not in offered[-1]

    llm, _ = fake(actions=[("click", {"target_id": 1, "reason": "x"})])
    offered = _record_tools(monkeypatch, llm)
    start("book a haircut when I'm free this weekend")
    assert {"check_calendar", "add_calendar_event"} <= offered[-1]

    llm, _ = fake(actions=[("click", {"target_id": 1, "reason": "x"})])
    offered = _record_tools(monkeypatch, llm)
    start("find the cheapest phone", connected=True)
    assert "check_calendar" in offered[-1]


def test_calendar_actions_reach_the_client_with_their_fields(fake):
    llm, graph = fake(actions=[CHECK, ADD, ("task_complete", {"summary": "done", "reason": "done"})])
    r = start("book a haircut when I'm free this weekend", connected=True)
    assert r.action.type == "check_calendar"
    assert (r.action.from_date, r.action.to_date) == ("2026-12-05", "2026-12-06")
    assert _state(graph)["calendar_calls"] == ["check:2026-12-05:2026-12-06"]

    r = step(tool_result="Busy (Asia/Kolkata): Sat 5 Dec 10:00–12:00. Free otherwise 08:00–21:00.")
    assert r.action.type == "add_calendar_event"
    assert r.action.title == "Haircut" and r.action.location == "[ADDRESS_1]"   # tokens pass through untouched
    assert r.action.start == "2026-12-05T16:00:00+05:30"
    prompt = llm.actor_calls[-1][1]["content"][0]["text"]
    assert "calendar: Busy (Asia/Kolkata): Sat 5 Dec 10:00–12:00" in prompt     # in NOTES
    assert "calendar → Busy" in prompt                                         # and RECENT

    step(tool_result="event added: Haircut Sat 5 Dec 16:00–16:30")
    prompt = llm.actor_calls[-1][1]["content"][0]["text"]
    assert prompt.count("calendar: Busy") == 1, "a result is noted exactly once"
    assert "event added: Haircut" in prompt


def test_calendar_validation(fake):
    bad = [
        ("check_calendar", {"from_date": "tomorrow", "to_date": "2026-12-06", "reason": "x"}),
        ("check_calendar", {"from_date": "2026-12-01", "to_date": "2027-02-01", "reason": "x"}),
        ("add_calendar_event", {"title": "X", "start": "2026-12-05T16:00:00", "end": "2026-12-05T17:00:00", "reason": "x"}),
        ("add_calendar_event", {"title": "X", "start": "2026-12-05T17:00:00+05:30", "end": "2026-12-05T16:00:00+05:30", "reason": "x"}),
        ("add_calendar_event", {"title": " ", "start": "2026-12-05T16:00:00+05:30", "end": "2026-12-05T17:00:00+05:30", "reason": "x"}),
    ]
    for call in bad:
        llm, _ = fake(actions=[call, ("click", {"target_id": 1, "reason": "fallback"})])
        r = start("schedule it in my calendar", connected=True)
        assert r.action.type == "click", f"{call} should be refused"
        assert llm.actor_calls[-1][-1]["role"] == "tool"


def test_same_range_twice_and_too_many_adds_are_refused(fake):
    llm, _ = fake(actions=[CHECK, CHECK, ("click", {"target_id": 1, "reason": "go on"})])
    start("when am I free this weekend", connected=True)
    r = step(tool_result="Busy: none")
    assert r.action.type == "click"
    assert "already checked this range" in llm.actor_calls[-1][-1]["content"]

    llm, graph = fake(actions=[ADD, ADD, ADD, ADD, ("task_complete", {"summary": "ok", "reason": "done"})])
    start("add my bookings to my calendar", connected=True)
    for _ in range(2):
        step(tool_result="event added")
    r = step(tool_result="event added")
    assert r.action.type == "task_complete"
    assert _state(graph)["calendar_calls"].count("add") == 3


def test_not_offered_tool_is_refused(fake):
    llm, _ = fake(actions=[CHECK, ("click", {"target_id": 1, "reason": "x"})])
    r = start("find the cheapest phone")
    assert r.action.type == "click"
    assert "not available" in llm.actor_calls[-1][-1]["content"]


def test_now_line_and_prompt_rule():
    assert now_line({"now": "2026-12-02T14:03:00+05:30", "time_zone": "Asia/Kolkata"}) == "Wed 2 Dec 2026 14:03 (Asia/Kolkata, UTC+05:30)"
    assert now_line({"now": "garbage"}) == ""
    assert now_line({}) == ""
    assert "check_calendar returns ONLY the user's busy times" in ACTOR_SYSTEM


def test_now_reaches_planner_and_actor(fake):
    llm, _ = fake(actions=[("click", {"target_id": 1, "reason": "x"})])
    start("book a table for tomorrow evening")
    assert "NOW: Wed 2 Dec 2026 14:03" in llm.actor_calls[-1][1]["content"][0]["text"]
    planner_prompt = [m for name, m in llm.json_calls if name == "planner"][0][1]["content"]
    assert "NOW: Wed 2 Dec 2026 14:03" in planner_prompt


def test_planners_know_the_calendar_tools():
    from app.prompts import PLANNER_SYSTEM, REPLAN_EDIT_SYSTEM, REPLANNER_SYSTEM
    for prompt in (PLANNER_SYSTEM, REPLANNER_SYSTEM, REPLAN_EDIT_SYSTEM):
        assert "calendar tool" in prompt and "Never plan to open calendar.google.com" in prompt


def test_calendar_website_is_never_opened_by_a_plan(fake):
    from app.prompts import is_calendar_site
    assert is_calendar_site("https://calendar.google.com/calendar/r")
    assert is_calendar_site("https://www.google.com/calendar/render")
    assert not is_calendar_site("https://www.google.com/search?q=calendar")
    assert not is_calendar_site("https://bookmyshow.com/")

    llm, graph = fake(
        actions=[("check_calendar", {"from_date": "2026-12-05", "to_date": "2026-12-06", "reason": "free time"})],
        plan=[{"goal": "Open Google Calendar", "done_when": "calendar open", "kind": "navigate",
               "url": "https://calendar.google.com/calendar/r"}],
        start_url="https://calendar.google.com/",
    )
    r = start("when am I free this weekend", connected=True)
    assert r.action.type == "check_calendar", "the tool is used, not the website"
    assert all(item.get("url") is None for item in _state(graph)["plan"])


def test_calendar_misspellings_and_wording_offer_the_tools(fake, monkeypatch):
    for task in ("Can you add to calender to buy Zebronics Transformer-M from amazon on 15 of this month",
                 "put it in my calandar", "add an event for friday", "remind me to pay rent on the 1st",
                 "Can't you add to google calender"):
        llm, _ = fake(actions=[("click", {"target_id": 1, "reason": "x"})])
        offered = _record_tools(monkeypatch, llm)
        start(task)
        assert "add_calendar_event" in offered[-1], task
    llm, _ = fake(actions=[("click", {"target_id": 1, "reason": "x"})])
    offered = _record_tools(monkeypatch, llm)
    start("compare keyboard prices")
    assert "add_calendar_event" not in offered[-1]
