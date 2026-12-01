from typing import Literal, Optional, TypedDict


class TodoItem(TypedDict):
    id: int
    goal: str
    done_when: str
    kind: Literal["navigate", "search", "act", "read", "compare", "user"]
    status: Literal["pending", "done", "skipped"]
    tab: Optional[str]
    url: Optional[str]
    depends_on: list[int]
    result: Optional[str]


class AgentState(TypedDict, total=False):
    """Everything here is checkpointed to Redis on every super-step, so it is
    kept deliberately small. Screenshots and page text never live here --
    they travel through config["configurable"] for a single invoke."""

    session_id: str
    task: str
    status: Literal["running", "done", "failed"]

    # Latest client input, set by the API layer before each invoke.
    snapshot: Optional[dict]
    incoming: Literal["start", "step", "screenshot", "page_text"]
    # Why the extension skipped the last action (page changed first), or None.
    discarded: Optional[str]

    plan: list[TodoItem]             # the todo list; the current item is derived, see current_todo()
    preferences: list[str]           # lasting user preferences the planner spotted in the task
    goal_change: Optional[str]       # user's mid-task instruction, consumed by the replanner
    task_history: list[str]          # earlier versions of `task`
    auto_reads: list[str]            # "todo_id|url" already read without an actor call
    long_memory: list[str]           # cross-task memories the extension sent with `start`

    # Multi-tab: label -> {url, title}; "main" is the tab the task started in.
    tabs: dict
    active_tab: str
    start_url: Optional[str]
    memory: list[str]
    journal: list[str]

    url: str
    title: str
    elements: list[dict]      # compact: {id, line, labeled}
    page_sig: str
    screenshot_available: bool

    last_action: Optional[dict]      # {type, submit, desc, url, page_sig, hashes} awaiting an outcome
    recent_fps: list[str]            # url|action, for loop detection
    stuck_level: int                 # consecutive actions with no visible effect

    screenshot_sigs: list[str]
    screenshots_used: int
    read_sigs: list[str]             # page_sigs already sent through read_page
    replan_count: int
    total_steps: int

    pending_action: Optional[dict]
    summary: Optional[str]
    remember: list[str]              # cross-task memory entries, set by finish
    review_requests: list[str]       # page_sigs where the agent asked for review (max 2 per task)
    review_outcome: Optional[str]    # "reviewed" / "declined", set by the API layer for one turn
    calendar_connected: bool         # Google Calendar connected in the extension
    now: Optional[str]               # user's local time (ISO with offset), refreshed each step
    time_zone: Optional[str]         # user's IANA time zone
    calendar_calls: list[str]        # "check:<from>:<to>" / "add", to limit repeats
    tool_result: Optional[str]       # calendar result from the extension, set by the API layer for one turn
    page_pending: bool               # planning-only start: no page seen yet (cleared by the first snapshot)
    chat_only: bool                  # answered directly by the planner (greeting / small talk): nothing to remember
    user_reply: Optional[str]        # answer to ask_user, set by the API layer for one turn
    questions_asked: int             # ask_user calls this task (max 3)
    usage: dict
