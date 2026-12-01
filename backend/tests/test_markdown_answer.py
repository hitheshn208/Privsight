from app.graph.nodes.finish import plain_text
from app.prompts import ACTOR_SYSTEM, ANSWER_FORMAT, COMPARE_SYSTEM, READER_SYSTEM


def test_final_answer_prompts_ask_for_markdown():
    for prompt in (ACTOR_SYSTEM, COMPARE_SYSTEM, READER_SYSTEM):
        assert ANSWER_FORMAT in prompt
    assert "[EMAIL_1]" in ANSWER_FORMAT  # placeholders must be copied as-is


def test_memory_keeps_plain_text():
    md = "**Cheapest: Flipkart**\n\n| Site | Price |\n|---|---:|\n| [Amazon](https://a.in) | 4500 |\n- free for [EMAIL_1]"
    assert plain_text(md) == "Cheapest: Flipkart Site; Price Amazon; 4500 free for [EMAIL_1]"
    assert plain_text("just text") == "just text"
    assert plain_text("") == ""
