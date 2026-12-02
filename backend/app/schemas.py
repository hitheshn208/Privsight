from typing import List, Literal, Optional

from pydantic import BaseModel, ConfigDict


class ElementSnapshot(BaseModel):
    model_config = ConfigDict(extra="ignore")

    mark_id: int
    tag: str
    role: Optional[str] = None
    input_type: Optional[str] = None
    text: Optional[str] = None
    value: Optional[str] = None
    name: Optional[str] = None
    placeholder: Optional[str] = None
    aria_label: Optional[str] = None
    disabled: bool = False
    redacted: bool = False
    redaction_reason: Optional[str] = None
    # Form state (never typed values). null = unknown or private (the extension
    # hides it for fields like gender, health, ID or payment).
    options: Optional[List[str]] = None     # native <select>: option labels (redacted like page text)
    selected: Optional[str] = None          # select: label of the chosen option; option / tab: "true" if selected
    checked: Optional[bool] = None          # checkbox / radio / switch on or off
    expanded: Optional[bool] = None         # combobox / menu / details open or closed


class ClientSnapshot(BaseModel):
    model_config = ConfigDict(extra="ignore")

    session_id: str
    step: int = 0
    url: Optional[str] = None
    title: Optional[str] = None
    elements: List[ElementSnapshot] = []
    # Kept for backward compatibility; the backend computes its own diff.
    changed_since_last_step: List[int] = []
    screenshot_available: bool = False
    # Label of the agent tab this capture came from (multi-tab tasks).
    tab: Optional[str] = None
    # Only populated in reply to a request_screenshot action.
    screenshot_b64: Optional[str] = None


MessageType = Literal["start", "step", "screenshot", "page_text", "stop"]


class ClientMessage(BaseModel):
    model_config = ConfigDict(extra="ignore")

    type: MessageType = "start"
    session_id: str
    task: str = ""
    snapshot: Optional[ClientSnapshot] = None
    # Only populated in reply to a read_page action.
    page_text: Optional[str] = None
    # Request number, echoed back so the client can drop a late reply to an
    # older request instead of acting on it.
    seq: Optional[int] = None
    # Set on a step when the extension did NOT run the previous action because
    # the page changed (reload / navigation / target element changed) while
    # the agent was deciding. The value is a short reason.
    discarded: Optional[str] = None
    # Mid-task goal change typed by the user; rides on the next step /
    # screenshot / page_text message (only one request is ever in flight).
    task_update: Optional[str] = None
    # Cross-task memories the extension picked for this task (start only).
    memories: List[str] = []
    # Review mode: the user reviewed the page and unmasked some values
    # ("reviewed"), or declined the agent's request_review ("declined").
    review_outcome: Optional[Literal["reviewed", "declined"]] = None
    # Result of the previous calendar action (busy times / "event added" /
    # "user declined"), computed in the extension. Never contains the token.
    tool_result: Optional[str] = None
    # The user's typed answer to the agent's ask_user question (next step only).
    user_reply: Optional[str] = None
    # Google Calendar is connected in the extension (start, or later once connected).
    calendar_connected: bool = False
    # The user's local time (ISO 8601 with offset) and IANA time zone, so the
    # agent can resolve "tomorrow" / "next weekend".
    client_now: Optional[str] = None
    time_zone: Optional[str] = None
    # Planning-only start (no snapshot): the bare host of the current tab
    # ("amazon.in"), so the planner doesn't plan to re-open a site you're on.
    domain: Optional[str] = None


ActionType = Literal[
    "click",
    "type_text",
    "select_option",
    "set_checked",
    "scroll",
    "open_url",
    "new_tab",
    "switch_tab",
    "go_back",
    "read_page",
    "request_screenshot",
    "request_user_input",
    "request_review",
    "check_calendar",
    "add_calendar_event",
    "ask_user",
    "observe_page",
    "task_complete",
]


class AgentAction(BaseModel):
    type: ActionType
    target_id: Optional[int] = None
    text: Optional[str] = None
    submit: Optional[bool] = None
    direction: Optional[Literal["up", "down"]] = None
    url: Optional[str] = None
    tab: Optional[str] = None
    message: Optional[str] = None
    summary: Optional[str] = None
    success: Optional[bool] = None
    reason: Optional[str] = None
    # ask_user: the question shown in the PrivSight chat
    question: Optional[str] = None
    # select_option / set_checked
    option: Optional[str] = None
    checked: Optional[bool] = None
    # Calendar actions
    from_date: Optional[str] = None
    to_date: Optional[str] = None
    title: Optional[str] = None
    start: Optional[str] = None
    end: Optional[str] = None
    location: Optional[str] = None
    details: Optional[str] = None


class TodoOut(BaseModel):
    id: int
    goal: str
    kind: str
    status: Literal["pending", "active", "done", "skipped"]
    tab: Optional[str] = None
    result: Optional[str] = None


class AgentResponse(BaseModel):
    session_id: str
    status: Literal["running", "done", "failed"]
    action: Optional[AgentAction] = None
    summary: Optional[str] = None
    seq: Optional[int] = None
    # The live todo list, sent with every reply (at most 7 short items).
    plan: Optional[List[TodoOut]] = None
    # Entries for the extension's cross-task memory; only on the final reply.
    remember: Optional[List[str]] = None
