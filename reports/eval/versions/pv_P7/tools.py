"""Tool definitions for the actor. The list is static (never reordered or
templated) so it sits in the cacheable prompt prefix."""

# Shared bookkeeping args attached to every action tool.
_COMMON = {
    "reason": {"type": "string", "description": "Why, in at most 12 words."},
    "note": {
        "type": "string",
        "description": "Optional fact worth remembering for later steps (e.g. a value found on the page).",
    },
    "subgoal_done": {
        "type": "boolean",
        "description": "True if the CURRENT subgoal is already satisfied by the page you see now.",
    },
}


def _tool(name: str, description: str, props: dict | None = None, required: list[str] | None = None) -> dict:
    return {
        "type": "function",
        "function": {
            "name": name,
            "description": description,
            "parameters": {
                "type": "object",
                "properties": {**(props or {}), **_COMMON},
                "required": [*(required or []), "reason"],
            },
        },
    }


TOOLS = [
    _tool("click", "Click an element by its id.", {"target_id": {"type": "integer"}}, ["target_id"]),
    _tool(
        "type_text",
        "Replace the content of an input, textarea or rich-text editor (richtext) by id. Set submit=true to press "
        "Enter afterwards (e.g. search boxes). Dates as YYYY-MM-DD, times as HH:MM. Not for dropdowns: use select_option.",
        {"target_id": {"type": "integer"}, "text": {"type": "string"}, "submit": {"type": "boolean"}},
        ["target_id", "text"],
    ),
    _tool(
        "select_option",
        "Pick an option in a dropdown by its label: a native select (its options are listed as [a|b|...]) or a "
        "custom dropdown / combobox (opened for you if it shows ▾closed).",
        {"target_id": {"type": "integer"}, "option": {"type": "string", "description": "The option's label."}},
        ["target_id", "option"],
    ),
    _tool(
        "set_checked",
        "Tick (true) or untick (false) a checkbox, radio button or switch. Does nothing if it is already in that "
        "state, so it never undoes the user's choice by accident.",
        {"target_id": {"type": "integer"}, "checked": {"type": "boolean"}},
        ["target_id", "checked"],
    ),
    _tool(
        "scroll",
        "Scroll one viewport. Only visible elements are listed, so scroll to find things off-screen.",
        {"direction": {"type": "string", "enum": ["up", "down"]}},
        ["direction"],
    ),
    _tool(
        "open_url",
        "Navigate the current tab to a URL. Prefer this over clicking through menus when you know the site.",
        {"url": {"type": "string"}},
        ["url"],
    ),
    _tool("go_back", "Go back to the previous page in history."),
    _tool(
        "read_page",
        "Fetch the page's visible text (redacted). Use to read articles, results, prices, or to answer/summarize. "
        "Much cheaper than a screenshot for text.",
    ),
    _tool(
        "request_screenshot",
        "Ask for a screenshot of the viewport with numbered badges matching element ids. Only when the element "
        "list is ambiguous (icon-only controls, canvas, visual layout). At most once per page state.",
    ),
    _tool(
        "request_user_input",
        "ONLY for a form ON THE WEB PAGE that the human must fill in themselves (login, signup, OTP, payment, "
        "consent or other personal-data fields), then submit. Never for questions to the user: use ask_user. "
        "Never invent passwords, OTPs, emails, phone numbers or addresses.",
        {"message": {"type": "string", "description": "Short instruction about what to fill in on the page."}},
        ["message"],
    ),
    _tool(
        "ask_user",
        "Ask the user a short question in the PrivSight chat (a choice between options, a missing detail such as "
        "size, date or budget) and wait for their typed reply, which arrives in NOTES. Not for filling forms on "
        "the page (request_user_input) and never for asking them to reveal redacted values.",
        {"question": {"type": "string", "description": "One short, clear question."}},
        ["question"],
    ),
    _tool(
        "request_review",
        "Ask the user to review the page and unmask some redacted values for you. ONLY when the task truly cannot "
        "be finished with the data redacted (e.g. you must read a masked value to answer). Never for values you only "
        "need to type: type their [TYPE_N] token instead. The user may say no.",
    ),
    _tool(
        "check_calendar",
        "Get the user's BUSY times from their Google Calendar between two dates (only times, never event details). "
        "Use before booking or suggesting a time when the user wants a slot they are free for. The result arrives in NOTES.",
        {
            "from_date": {"type": "string", "description": "First day, YYYY-MM-DD."},
            "to_date": {"type": "string", "description": "Last day, YYYY-MM-DD (at most 31 days after from_date)."},
        },
        ["from_date", "to_date"],
    ),
    _tool(
        "add_calendar_event",
        "Add an event to the user's Google Calendar. Only after something was booked or the user asked for it; "
        "the user confirms before it is added. Use [TYPE_N] tokens as they are.",
        {
            "title": {"type": "string"},
            "start": {"type": "string", "description": "ISO 8601 with UTC offset, e.g. 2026-12-05T16:00:00+05:30."},
            "end": {"type": "string", "description": "ISO 8601 with UTC offset, after start."},
            "location": {"type": "string"},
            "details": {"type": "string", "description": "Short description (booking reference, link)."},
        },
        ["title", "start", "end"],
    ),
    _tool(
        "task_complete",
        "Finish. Put the answer or a short result summary in `summary`, as markdown (see the answer format rule). success=false if the task is impossible.",
        {"summary": {"type": "string"}, "success": {"type": "boolean"}},
        ["summary"],
    ),
]

ACTION_TOOL_NAMES = {t["function"]["name"] for t in TOOLS}
