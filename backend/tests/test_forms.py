"""Forms: dropdowns, checkboxes, custom widgets, rich text -- what the model
sees and the new select_option / set_checked actions."""

from app import main
from app.graph.nodes.actor import option_matches
from app.prompts import ACTOR_SYSTEM, compact_elements, page_signature
from app.schemas import ClientMessage
from app.tools import TOOLS

from test_graph import el, fake, snap  # noqa: F401  (fake is a fixture)

COUNTRIES = ["India", "USA", "UK", "Germany", "France", "Japan", "Brazil", "Canada"]
FORM = [
    el(0, "select", aria_label="Country", options=COUNTRIES, selected="USA"),
    el(1, "input", input_type="checkbox", aria_label="Subscribe to offers", checked=True),
    el(2, "div", role="combobox", aria_label="Size", expanded=False),
    el(3, "div", input_type="richtext", aria_label="Message"),
    el(4, "input", input_type="date", aria_label="Departure"),
    el(5, "select", aria_label="Gender"),   # private: no options / state sent
    el(6, "button", "Submit"),
]


def _bodies(elements):
    return {e["id"]: e["body"] for e in compact_elements(elements)}


def test_element_lines_show_form_state_compactly():
    b = _bodies(FORM)
    assert b[0] == 'select "Country" =USA [India|USA|UK|Germany|France|Japan|+2]'
    assert b[1] == 'input[checkbox] "Subscribe to offers" ✓'
    assert b[2] == 'div role=combobox "Size" ▾closed'
    assert b[3] == 'richtext "Message"'
    assert b[4] == 'input[date] "Departure"'
    assert b[5] == 'select "Gender"', "private field: no state, no options"
    unticked = _bodies([el(1, "input", input_type="checkbox", aria_label="x", checked=False)])
    assert unticked[1].endswith("☐")


def test_options_are_capped_and_kept_for_validation():
    many = [f"Option {i}" for i in range(60)]
    [item] = compact_elements([el(0, "select", aria_label="Big", options=many)])
    assert len(item["options"]) == 25
    assert "+19" in item["body"]   # 6 shown of the 25 kept


def test_ticking_a_box_changes_the_page_signature():
    before = compact_elements([el(1, "input", input_type="checkbox", aria_label="I agree", checked=False)])
    after = compact_elements([el(1, "input", input_type="checkbox", aria_label="I agree", checked=True)])
    assert page_signature("https://x.com/", before) != page_signature("https://x.com/", after)


def test_tools_and_rules():
    names = {t["function"]["name"]: t["function"]["description"] for t in TOOLS}
    assert "select_option" in names and "set_checked" in names
    assert "YYYY-MM-DD" in names["type_text"] and "select_option" in names["type_text"]
    assert "set_checked" in ACTOR_SYSTEM and "select_option" in ACTOR_SYSTEM and "private" in ACTOR_SYSTEM


def test_option_matching_is_loose_like_the_extension():
    assert option_matches("india", COUNTRIES)
    assert option_matches("Ger", COUNTRIES)          # starts with
    assert option_matches("nada", COUNTRIES)         # contains (Canada)
    assert not option_matches("Mars", COUNTRIES)


def start(task, elements=FORM):
    return main._run(ClientMessage(type="start", session_id="s1", task=task, snapshot=snap("https://shop.example/form", elements)))


def step(elements=FORM):
    return main._run(ClientMessage(type="step", session_id="s1", snapshot=snap("https://shop.example/form", elements)))


def test_select_option_reaches_the_client_and_unknown_options_are_refused(fake):
    llm, _ = fake(actions=[
        ("select_option", {"target_id": 0, "option": "Mars", "reason": "x"}),     # refused: not an option
        ("select_option", {"target_id": 0, "option": "india", "reason": "pick"}),
    ])
    r = start("set the country to India")
    assert r.action.type == "select_option" and r.action.option == "india" and r.action.target_id == 0
    retry = llm.actor_calls[-1]
    assert retry[-1]["role"] == "tool" and '"Mars" is not an option' in retry[-1]["content"] and '"India"' in retry[-1]["content"]


def test_custom_dropdown_without_listed_options_is_allowed(fake):
    llm, _ = fake(actions=[("select_option", {"target_id": 2, "option": "L", "reason": "size"})])
    assert start("choose size L").action.type == "select_option"


def test_set_checked_needs_a_bool_and_counts_as_progress(fake):
    llm, graph = fake(actions=[
        ("set_checked", {"target_id": 1, "checked": "no", "reason": "x"}),    # refused
        ("set_checked", {"target_id": 1, "checked": False, "reason": "untick"}),
        ("click", {"target_id": 6, "reason": "submit"}),
    ])
    r = start("untick subscribe")
    assert r.action.type == "set_checked" and r.action.checked is False
    assert "needs `checked`" in llm.actor_calls[-1][-1]["content"]
    unticked = [dict(e, checked=False) if e["mark_id"] == 1 else e for e in FORM]
    step(unticked)
    prompt = llm.actor_calls[-1][1]["content"][0]["text"]
    assert 'untick input[checkbox] "Subscribe to offers" ✓ → done' in prompt
    state = graph.get_state({"configurable": {"thread_id": "s1"}}).values
    assert state["stuck_level"] == 0
