# WebSocket API

Endpoint: `ws://<host>:8000/ws/task`. One connection per task; one request in flight at a time.

## Client → server

```jsonc
{ "type": "start", "session_id": "abc", "task": "Find Alan Turing's birth year", "snapshot": { ... } }
{ "type": "step", "session_id": "abc", "snapshot": { ... } }          // after executing an action
{ "type": "screenshot", "session_id": "abc", "snapshot": { ..., "screenshot_b64": "..." } } // reply to request_screenshot
{ "type": "page_text", "session_id": "abc", "page_text": "..." }       // reply to read_page
{ "type": "stop", "session_id": "abc" }
```

### Snapshot

```jsonc
{
  "session_id": "abc",
  "step": 3,
  "url": "https://en.wikipedia.org/wiki/Main_Page",   // optional but strongly recommended
  "title": "Wikipedia",
  "screenshot_available": true,
  "elements": [
    { "mark_id": 0, "tag": "input", "input_type": "search", "aria_label": "Search Wikipedia",
      "placeholder": "Search", "name": "search", "disabled": false, "redacted": false }
  ],
  "screenshot_b64": null        // only in "screenshot" messages; JPEG/PNG, data-URL prefix optional
}
```

The backend works out what changed on its own; `changed_since_last_step` is accepted but ignored.

## Server → client

```jsonc
{ "session_id": "abc", "status": "running", "action": { "type": "click", "target_id": 12, "reason": "Open the search results" } }
{ "session_id": "abc", "status": "done", "action": { "type": "task_complete", "summary": "Born 23 June 1912" }, "summary": "Born 23 June 1912" }
{ "session_id": "abc", "status": "failed", "summary": "I got stuck ..." }   // no action on failure
```

| action.type | fields | extension does |
|---|---|---|
| `click` | `target_id` | click element |
| `type_text` | `target_id`, `text`, `submit?` | set value; press Enter if `submit` |
| `scroll` | `direction` (`up`/`down`) | scroll one viewport |
| `open_url` | `url` | navigate current tab |
| `new_tab` | `url`, `tab` | open `url` in a new tab labelled `tab`, continue there (multi-tab tasks) |
| `switch_tab` | `tab` | activate the agent tab with that label, continue there |
| `go_back` | -- | history back |
| `read_page` | -- | reply with `page_text` (redacted visible text, same step) |
| `request_screenshot` | -- | reply with `screenshot` (same step, same element numbering) |
| `request_user_input` | `message` | pause, let user fill form, then send `step` |
| `request_review` | `reason` | ask the user (Yes / No) to review the page and unmask some values; reply on the next `step` with `review_outcome` |
| `task_complete` | `summary`, `success?` | show result |

Every action carries a short `reason` for the UI.

## Page changes while the agent is deciding

The page can reload, navigate or re-render between the snapshot and the action.

- **Request numbers.** Any client message may carry `"seq": <int>`. The server echoes it in its reply (also in error replies). The client ignores a reply whose `seq` isn't the one it is waiting for, so a late answer to an older request is never acted on.
- **Pre-action check (extension only).** Each capture gets a `snapshot_id` that never leaves the extension. Before a `click` / `type_text`, the content script checks that the snapshot is still current (no reload), that the URL is the same apart from the `#fragment`, and that the target element is still attached with the same kind and label (digits ignored, so counters and prices don't count as a change). After two discards in a row, the label check is relaxed.
- **Discarded actions.** If the check fails, the action is not run. The next `step` carries `"discarded": "<reason>"`. The backend logs the action as not run, doesn't count it as stuck or toward loop detection, and the agent decides again on the fresh snapshot:

```jsonc
{ "type": "step", "session_id": "abc", "seq": 9, "discarded": "element 12 changed", "snapshot": { ... } }
```

## Todo list (plan)

Every reply carries the planner's live todo list (at most 7 items) so the UI can show progress:

```jsonc
{ "session_id": "abc", "status": "running", "action": { ... },
  "plan": [
    { "id": 1, "goal": "Find iPhone 16 price on Amazon", "kind": "search", "status": "done", "tab": "amazon", "result": "Amazon: 79,900" },
    { "id": 2, "goal": "Find iPhone 16 price on Flipkart", "kind": "search", "status": "active", "tab": "flipkart", "result": null },
    { "id": 3, "goal": "Compare the prices", "kind": "compare", "status": "pending", "tab": null, "result": null }
  ] }
```

`status` is `pending` / `active` (the item being worked on) / `done` / `skipped`. `kind` is one of `navigate`, `search`, `act`, `read`, `compare`, `user`. Some kinds let the backend skip an LLM call:

- `read`: the backend asks for `read_page` directly.
- `compare`: answered from the results already collected, with no page.
- A todo assigned to another `tab`: the backend sends `new_tab` / `switch_tab` directly.

## Changing the goal mid-task

Only one request is in flight at a time, so a goal change typed by the user rides on the **next** `step`, `screenshot` or `page_text` message:

```jsonc
{ "type": "step", "session_id": "abc", "seq": 12, "task_update": "only phones under 20k", "snapshot": { ... } }
```

The backend merges it into the task and re-plans only the unfinished todos. Finished todos and their results are kept, and the change doesn't count toward the stuck-replan limit. The reply carries the new `plan`.

## Multi-tab tasks

When a task compares across sites, the planner gives each site's todos a `tab` label. The backend sends `new_tab {url, tab}` to open a tab and `switch_tab {tab}` to return to one. Each snapshot should report the label of the tab it was captured from in `snapshot.tab`. Use `null` for the tab the task started in.

## Cross-task memory

The extension owns memory and stores it locally. It can send up to 5 short relevant entries with `start`. They are shown to the planner only:

```jsonc
{ "type": "start", "session_id": "abc", "task": "...", "memories": ["preference: prefers Flipkart"], "snapshot": { ... } }
```

The final `done` reply may carry `remember`: lines worth saving for later tasks. Lines that start with `preference:` are user preferences, and the rest are one-line task results.

## Review mode (opt-in selective redaction)

By default every value is redacted as `[REDACTED]`. When the user reviews a page, the values they kept masked arrive as stable placeholders such as `[EMAIL_1]`, `[PHONE_2]`, `[NAME_1]` or `[CUSTOM_1]`. The same value always gets the same token for the whole task, and values they unmasked arrive as they are.

The token-to-value map exists only in the extension's memory and is never sent. If an action contains a token (`type_text "[EMAIL_1]"`), the extension swaps in the real value locally before running it.

The step after a review, or after the user answers a `request_review`, carries the outcome:

```jsonc
{ "type": "step", "session_id": "abc", "review_outcome": "reviewed", "snapshot": { ... } }   // or "declined"
```

The backend refuses a second `request_review` on the same page state, and allows at most 2 per task.
