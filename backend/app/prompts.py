"""Static system prompts and compact renderers.

Prompt layout is cache-friendly: the system prompt (and tool list) never
change, all per-turn data goes in the final user message."""

import hashlib
from datetime import datetime
from urllib.parse import urlsplit

from .config import MAX_ELEMENTS, MAX_JOURNAL_IN_PROMPT, MAX_LABEL_CHARS

# Final answers (task_complete summary, compare / reader answer) are shown to the
# user as markdown in the island.
ANSWER_FORMAT = """Format the final answer as clean markdown: lead with the direct answer in **bold**; use short bullet lists for several facts; use a markdown table (| a | b |) when comparing options across 2+ attributes, one row per option, with the source site in a column; link sources as [site](https://full-url) only with real URLs you saw. No headings unless the answer is long, no raw HTML, no code blocks unless showing code. Copy placeholders such as [EMAIL_1] or [REDACTED] exactly as they are."""

ACTOR_SYSTEM = """You are PrivSight, a privacy-preserving browser agent. Each turn you get the task, a plan, notes, recent actions with their observed outcomes, and the interactive elements visible in the current viewport as lines `id tag "label"`. Respond with exactly one tool call.

Rules:
- Work on the current todo item (marked →). Set subgoal_done=true when the page shows it is satisfied, and put what it found (value, name, answer) in `note`: that becomes the item's result.
- Tabs are opened and switched for you; always work in the current tab.
- Only use ids from the current element list; ids change every turn.
- If the site you need is not open, use open_url instead of hunting for links.
- Forms: element lines show state: "=India [India|USA|+20]" is a dropdown's choice and options, ✓ / ☐ a ticked / unticked box, ▾closed / ▾open a custom dropdown. Use select_option for any dropdown (never type_text or clicking options one by one), set_checked for checkboxes / radios / switches (never click a box that already shows the state you want), type_text for text, dates (YYYY-MM-DD) and richtext editors. No state shown means it is private: don't change it unless the task asks.
- To search, type_text into the search box with submit=true. If RECENT says the search did not navigate, click the search/submit button instead of typing again.
- Only the viewport is listed: scroll to reveal more; use read_page to read text content (articles, results, prices, answers, summaries). Don't scroll more than a few times on one page, and never back and forth; read_page gives you the whole page's text at once.
- If the last outcome was "no visible change", do not repeat the same action; try another element, scroll, read_page, or go_back.
- request_screenshot only when the element list is genuinely insufficient (icon-only controls, canvas, visual layout). Never twice for the same page.
- Values shown as [redacted] are private. Never type passwords, OTPs, card numbers, emails, phone numbers or addresses yourself: call request_user_input so the human fills them in on the page.
- To ask the user something (which option, a missing size/date/budget), use ask_user: they answer in the PrivSight chat and the reply arrives in NOTES. request_user_input is only for filling a form on the web page.
- If the user's message is only a greeting, thanks or small talk, reply right away with task_complete; don't browse.
- Tokens like [EMAIL_1], [PHONE_2] or [NAME_1] are the user's redacted values. Use them exactly as they are (e.g. type_text "[EMAIL_1]"): the extension fills in the real value locally. Never ask to reveal them or guess what they hide. Only if the task truly cannot be done without seeing a redacted value, call request_review with the reason.
- Calendar (only if those tools are offered): check_calendar returns ONLY the user's busy times; pick a free slot from them before booking. After something is booked, or when the user asks, use add_calendar_event with its title, time (ISO with offset, resolved from NOW) and place; the user confirms before it is added. Never invent what the busy times are for.
- Put any fact you will need later (numbers, names, answers) in `note`.
- Call task_complete as soon as the task is done, with the answer/result in summary. If it is impossible, task_complete with success=false and the reason.
- """ + ANSWER_FORMAT

# Shared by the planner, replanner and goal-edit prompts. The agent has
# built-in calendar tools (background/google.js in the extension): plans must
# use them, never the Google Calendar website (which would show the calendar's
# contents on screen and is slower).
CALENDAR_PLAN_RULE = (
    "Calendar: the agent has built-in calendar tools: it can check the user's BUSY times and add an event to their "
    "Google Calendar (the user confirms). For anything about the user's calendar, schedule or free time, plan an act "
    'item such as "Check when the user is free on Saturday (calendar tool)" or "Add the booking to the calendar '
    '(calendar tool)" with url null. Never plan to open calendar.google.com or any other calendar website.'
)

CALENDAR_SITES = ("calendar.google.com",)


def is_calendar_site(url: str | None) -> bool:
    """Google Calendar's website: never opened by a plan (the calendar tools are used instead)."""
    parts = urlsplit(str(url or "").strip())
    host = parts.netloc.lower().split(":")[0]
    host = host[4:] if host.startswith("www.") else host
    return host in CALENDAR_SITES or (host == "google.com" and parts.path.lower().startswith("/calendar"))


PLANNER_SYSTEM = """You plan tasks for a browser agent that acts one step at a time (click, type, scroll, open_url, go_back, read_page).
Return a TODO LIST of 1-7 items. Keep it coarse: one item per page or milestone, never per click. Each item has:
- id: 1, 2, 3 ...
- goal: short imperative; done_when: a concrete, observable condition.
- kind: navigate (reach a site/page), search (run a search), act (click/fill/change something), read (read text on the current page to extract facts), compare (combine results of earlier items, no browsing), user (the human must do it, e.g. sign in).
- tab: null for normal tasks. Only when the task compares or collects across DIFFERENT sites, give each site its own short tab label (e.g. "amazon", "flipkart") and put that site's items under that label.
- url: a full start URL for the first item of each tab when you know it; otherwise null.
- depends_on: ids of earlier items this one needs; a final compare item depends on the items whose results it combines.
Set start_url to a full URL only if the first item clearly needs a different site than the current page (e.g. "search amazon for..." while on google). Otherwise null. Never set it for a multi-tab plan (tabs have their own url).
preferences: lasting user preferences stated in the task (e.g. "prefers Flipkart", "budget under 50k"); usually [].
Never plan to enter passwords or personal data; plan a kind=user item "user signs in" instead.
direct_answer: if the message needs NO website at all (a greeting, thanks, small talk, or a question about what PrivSight can do), a short friendly reply in markdown, in the user's language, and plan: []. Otherwise null. Never use it for questions that need current or factual information from the web.
""" + CALENDAR_PLAN_RULE

REPLANNER_SYSTEM = """A browser agent is stuck: its recent actions produced no progress. Given the task, the todo list (✓ = done, with results), history and current page, return todo items for the REMAINING work only (1-5 items, same fields as a plan) that try a different approach (another element, search, direct URL via start_url, go back, or reading the page). Done items are kept automatically: number new items after them; you may list done ids in depends_on. If the task is truly impossible, return a single item whose goal starts with "IMPOSSIBLE:" followed by the reason. preferences: [].
""" + CALENDAR_PLAN_RULE

REPLAN_EDIT_SYSTEM = """The user changed or refined the goal of a running browser task. Given the old task, the user's new instruction, the todo list (✓ = done, with results), notes and current page, return:
- task: the full updated task in one sentence (old task merged with the new instruction; the new instruction wins on conflicts).
- plan: todo items for the REMAINING work only (1-7 items, same fields as a plan). Done items are kept automatically: number new items after them and reuse their results via depends_on where useful. Continue from the current page when possible.
- start_url: only if the next item needs another site; otherwise null.
- preferences: lasting user preferences stated in the new instruction; usually [].
If the new goal cannot be done, return one item whose goal starts with "IMPOSSIBLE:" followed by the reason.
""" + CALENDAR_PLAN_RULE

COMPARE_SYSTEM = """You finish a browser task by combining results the agent already collected (one per todo item, possibly from different sites/tabs) and its notes. Answer the user's task directly and concisely (max 150 words). Compare like with like, name the source of each value, and say clearly when a value is missing. Do not invent data.
""" + ANSWER_FORMAT

READER_SYSTEM = """You read the visible text of a web page for a browser agent. Extract only what matters for the task and current subgoal.
- notes: at most 80 words of key facts (numbers, names, dates, links' text). No filler.
- subgoal_done: true if this text satisfies the current subgoal.
- answer: if the text fully answers the WHOLE task (e.g. a question or a summary request), the final answer for the user (concise, max 150 words, formatted as below); otherwise null.
""" + ANSWER_FORMAT

_TODO_ITEM = {
    "type": "object",
    "properties": {
        "id": {"type": "integer"},
        "goal": {"type": "string"},
        "done_when": {"type": "string"},
        "kind": {"type": "string", "enum": ["navigate", "search", "act", "read", "compare", "user"]},
        "tab": {"type": ["string", "null"]},
        "url": {"type": ["string", "null"]},
        "depends_on": {"type": "array", "items": {"type": "integer"}},
    },
    "required": ["id", "goal", "done_when", "kind", "tab", "url", "depends_on"],
    "additionalProperties": False,
}

PLAN_SCHEMA = {
    "type": "object",
    "properties": {
        "plan": {"type": "array", "items": _TODO_ITEM},
        "start_url": {"type": ["string", "null"]},
        "preferences": {"type": "array", "items": {"type": "string"}},
    },
    "required": ["plan", "start_url", "preferences"],
    "additionalProperties": False,
}

# The first plan can instead answer directly when no browsing is needed.
FIRST_PLAN_SCHEMA = {
    **PLAN_SCHEMA,
    "properties": {**PLAN_SCHEMA["properties"], "direct_answer": {"type": ["string", "null"]}},
    "required": [*PLAN_SCHEMA["required"], "direct_answer"],
}

EDIT_SCHEMA = {
    "type": "object",
    "properties": {"task": {"type": "string"}, **PLAN_SCHEMA["properties"]},
    "required": ["task", *PLAN_SCHEMA["required"]],
    "additionalProperties": False,
}

COMPARE_SCHEMA = {
    "type": "object",
    "properties": {"answer": {"type": "string"}},
    "required": ["answer"],
    "additionalProperties": False,
}

READER_SCHEMA = {
    "type": "object",
    "properties": {
        "notes": {"type": "string"},
        "subgoal_done": {"type": "boolean"},
        "answer": {"type": ["string", "null"]},
    },
    "required": ["notes", "subgoal_done", "answer"],
    "additionalProperties": False,
}

_IMPLICIT_ROLES = {
    "a": "link", "button": "button", "input": "textbox", "textarea": "textbox",
    "select": "listbox", "img": "img", "option": "option",
}


def _clip(text: str | None, limit: int = MAX_LABEL_CHARS) -> str:
    text = " ".join((text or "").split())
    return text if len(text) <= limit else text[: limit - 1] + "…"


MAX_OPTIONS = 25          # option labels kept per dropdown
MAX_OPTIONS_SHOWN = 6     # shown in the element line ("+N" for the rest)


def _form_state(el: dict, tag: str) -> list[str]:
    """Compact form state for an element line: =chosen [a|b|+N], ✓ / ☐, selected, ▾open / ▾closed.
    Missing state (null) means unknown or private: nothing is shown."""
    parts: list[str] = []
    options = [_clip(str(o), 60) for o in (el.get("options") or []) if str(o).strip()][:MAX_OPTIONS]
    selected = el.get("selected")
    if tag == "select" or options:
        if selected:
            parts.append(f"={_clip(str(selected), 30)}")
        if options:
            shown = [_clip(o, 30) for o in options[:MAX_OPTIONS_SHOWN]]
            more = len(options) - len(shown)
            parts.append("[" + "|".join(shown) + (f"|+{more}" if more > 0 else "") + "]")
    elif selected in (True, "true"):
        parts.append("selected")
    if el.get("checked") is True:
        parts.append("✓")
    elif el.get("checked") is False:
        parts.append("☐")
    if el.get("expanded") is True:
        parts.append("▾open")
    elif el.get("expanded") is False:
        parts.append("▾closed")
    return parts


def compact_elements(raw_elements: list[dict]) -> list[dict]:
    """Turn extension elements into compact prompt lines.

    Returns [{id, body, labeled, options?}] where `body` is the line without
    the id -- ids are re-numbered by the extension each capture, so page
    signatures and loop detection work on bodies. Form state is part of the
    body, so ticking a box or choosing an option counts as a visible change."""
    out = []
    for el in raw_elements[: MAX_ELEMENTS * 2]:
        tag = (el.get("tag") or "div").lower()
        input_type = el.get("input_type")
        if input_type == "richtext":
            head = "richtext"
        else:
            head = f"{tag}[{input_type}]" if tag == "input" and input_type and input_type != "text" else tag
        role = el.get("role")
        if role and role != _IMPLICIT_ROLES.get(tag) and role not in (input_type, "textbox"):
            head += f" role={role}"

        label = _clip(el.get("text") or el.get("aria_label"))
        parts = [head]
        if label:
            # Redacted text arrives with [REDACTED] placeholders already in place,
            # so the non-private rest of the label ("Order ID [REDACTED] shipped")
            # still tells elements apart.
            parts.append(f'"{label}"')
        elif el.get("redacted"):
            parts.append(f"[redacted:{el.get('redaction_reason') or 'pii'}]")
        placeholder = _clip(el.get("placeholder"), 40)
        if placeholder and placeholder != label:
            parts.append(f'ph="{placeholder}"')
        if not label and not placeholder and el.get("name"):
            parts.append(f"name={_clip(el['name'], 30)}")
        parts.extend(_form_state(el, tag))
        if el.get("disabled"):
            parts.append("disabled")

        labeled = bool(label or placeholder or el.get("name") or el.get("redacted"))
        item = {"id": int(el["mark_id"]), "body": " ".join(parts), "labeled": labeled}
        options = [_clip(str(o), 60) for o in (el.get("options") or []) if str(o).strip()][:MAX_OPTIONS]
        if options:
            item["options"] = options   # full list (capped), for select_option validation
        out.append(item)
    return out


def render_elements(elements: list[dict]) -> str:
    """Labeled elements one per line; unlabeled ones collapsed per tag so
    they cost a few tokens but their ids stay reachable (e.g. via screenshot)."""
    lines, unlabeled = [], {}
    for el in elements:
        if el["labeled"]:
            if len(lines) < MAX_ELEMENTS:
                lines.append(f"{el['id']} {el['body']}")
        else:
            unlabeled.setdefault(el["body"], []).append(str(el["id"]))
    for body, ids in unlabeled.items():
        lines.append(f"{body} (no label): {','.join(ids[:15])}{'…' if len(ids) > 15 else ''}")
    return "\n".join(lines) if lines else "(no interactive elements visible)"


def page_signature(url: str, elements: list[dict]) -> str:
    base = strip_fragment(url) + "\n" + "\n".join(sorted(el["body"] for el in elements))
    return hashlib.sha1(base.encode("utf-8")).hexdigest()[:12]


def element_hashes(elements: list[dict]) -> list[str]:
    """Short hashes of element bodies (max MAX_ELEMENTS), so the observer can
    measure HOW MUCH the page changed -- a dropdown or a rotating ad changes
    page_signature but leaves most of these intact."""
    return sorted({hashlib.sha1(el["body"].encode("utf-8")).hexdigest()[:8] for el in elements})[:MAX_ELEMENTS]


def overlap(a: list[str] | None, b: list[str] | None) -> float:
    """Jaccard similarity of two hash lists (1.0 = same elements)."""
    set_a, set_b = set(a or []), set(b or [])
    if not set_a and not set_b:
        return 1.0
    return len(set_a & set_b) / len(set_a | set_b)


def strip_fragment(url: str | None) -> str:
    return (url or "").split("#", 1)[0]


def short_url(url: str | None) -> str:
    if not url:
        return "(unknown)"
    parts = urlsplit(url)
    return _clip(f"{parts.netloc}{parts.path}" + (f"?{parts.query}" if parts.query else ""), 90)


def host_of(url: str | None) -> str:
    host = urlsplit(url or "").netloc.lower()
    return host[4:] if host.startswith("www.") else host


def render_plan(plan: list[dict], current: int | None) -> str:
    """Compact todo list: done items carry their result, only the current
    one carries its done_when, future items are just goals."""
    lines = []
    for i, step in enumerate(plan):
        num = step.get("id", i + 1)
        tab = f" [tab {step['tab']}]" if step.get("tab") else ""
        if step.get("status") == "done":
            result = f" → {_clip(step['result'], 60)}" if step.get("result") else ""
            lines.append(f"✓ {num}. {step['goal']}{tab}{result}")
        elif step.get("status") == "skipped":
            lines.append(f"✗ {num}. {step['goal']} (skipped)")
        elif i == current:
            lines.append(f"→ {num}. {step['goal']}{tab} (done when: {step['done_when']})")
        else:
            lines.append(f"  {num}. {step['goal']}{tab}")
    if plan and current is None:
        lines.append("(all items done: call task_complete with the answer)")
    return "\n".join(lines) or "(no plan)"


def _current_index(plan: list[dict]) -> int | None:
    from .graph.nodes._common import current_index  # local: _common imports this module

    return current_index(plan)


def now_line(state: dict) -> str:
    """'Wed 2 Dec 2026 14:03 (Asia/Kolkata)' from the user's clock, or ''."""
    raw = state.get("now")
    if not raw:
        return ""
    try:
        moment = datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
    except ValueError:
        return ""
    offset = moment.strftime("%z")
    offset = f"UTC{offset[:3]}:{offset[3:]}" if offset else ""
    zone = state.get("time_zone") or offset
    return f"{moment.strftime('%a')} {moment.day} {moment.strftime('%b %Y %H:%M')}" + (f" ({zone}{', ' + offset if zone != offset and offset else ''})" if zone else "")


def render_actor_context(state: dict, feedback: str | None = None) -> str:
    journal = state.get("journal", [])[-MAX_JOURNAL_IN_PROMPT:]
    memory = state.get("memory", [])
    sections = [f"TASK: {state['task']}"]
    now = now_line(state)
    if now:
        sections.append(f"NOW: {now}")
    sections += [
        f"PLAN:\n{render_plan(state.get('plan', []), _current_index(state.get('plan', [])))}",
    ]
    if memory:
        sections.append("NOTES:\n" + "\n".join(f"- {m}" for m in memory))
    sections.append("RECENT:\n" + ("\n".join(f"- {j}" for j in journal) if journal else "(none yet)"))
    if feedback:
        sections.append(f"LAST RESULT: {feedback}")
    tab = f"[tab {state['active_tab']}] " if len(state.get("tabs") or {}) > 1 else ""
    sections.append(f"PAGE: {tab}{_clip(state.get('title'), 80) or '(untitled)'} | {short_url(state.get('url'))}")
    sections.append(f"ELEMENTS:\n{render_elements(state.get('elements', []))}")
    return "\n\n".join(sections)
