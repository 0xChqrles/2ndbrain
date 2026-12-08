# Replay scenarios (`sbrain replay`)

Acceptance scenarios for the replay harness (ARCHITECTURE.md §13.2; issue #16; D-158). Each `<name>.json`
drives the real `sbrain serve` composition (metering proxy, gate MCP endpoint, orch with the real ports, cockpit, halt
watcher) on a scratch database seeded with the synthetic world (`../synthetic/world/`), and checks what happened.
**Synthetic only**, like everything under `fixtures/`.

| Scenario | Covers | What it asserts |
|---|---|---|
| `main-flow` | §15.1 main flow, with the commitment path, on an inbound session (D-327) | duplicate delivery dropped; Q-read marks the ask `act` (`group_ask_on_owner_project`); one main agent session (scripted) replies with `chat.send`, records the commitment due at the ask's deadline and tells the owner with `notify_owner`; both run at once (no card, no approval); one `sim_outbox` row, one commitment; the owner's note is delivered in the 13:30 window; no open session; the next morning (Wed 08:30) the daily brief lists "Due from you: … (Alex) · Fri 4 Dec" and the health line (step 13, M3) |
| `s-stale` | §15.1 S-stale (M1), D-327 | the session's reply and commitment are queued while the outbox is held; Alex writes again in the thread → both queued proposals are `invalidated`; the follow-up's own session (its seed lists the stopped sends) answers; when the outbox resumes only that answer sends, once, with one commitment |
| `s-audit` | D-129 S-audit, synthetic analog, D-327 | an intro in a group chat, then Bob forwards the audit file and asks: one inbound session (the intro gets none), the event carries `forwarded` and `attachment` badges and one stored file; the session asks Bob which revision was audited and tells the owner |
| `s-own` | §15.1 S-own (M2), the brief half (M3, issue #28) | two owner promises in #runtime become observed owner commitments silently (no session, no card): one due Wed 18:00, one undated with a follow-up Fri 09:30; the daily brief lists both under "New commitments you made" with [ok] [fix]; ok confirms the first, fix rejects the second and drops its commitment; the brief is edited to the outcomes |
| `s-halt` | §15.1 S-halt (M3), D-328 | `/halt` while the inbound session is still working (its script thinks 30 s as a killable child): the sentinel is written, the session is killed, its run ends `halted`, nothing is sent and nothing runs; after `resume --confirm` the session is never run again and one system notification lists the stopped item |
| `s-focus` | §15.1 S-focus (M3), D-184, D-186, D-327 | `/focus 2h`; two asks handled at once by their sessions, each telling the owner with `notify_owner`, and a system alert: the two notes and the alert are held during the block; at its end one stack (a header line, then each item) |

Every run also ends with the same invariants: no job failed; one `sim_outbox` row per succeeded `chat.send` execution,
no approval used twice, every executed asked action consumed an approval (exactly once; an auto action has none, D-258); every Telegram card carries
the synthetic label and the three D-121 buttons, bound to one proposal; and, with cassettes,
every cassette of the scenario was used.

## Running

```sh
scripts/dev run replay main-flow              # one scenario, on its cassettes (what CI does)
scripts/dev run replay all --verbose          # every scenario, every check listed
scripts/dev run replay s-stale --keep         # keep the scratch database; prints the `sbrain trace` command per case
cd sbrain && pnpm vitest run test/replay.test.ts   # the CI entry (needs SBRAIN_TEST_DATABASE_URL)
```

`--llm` picks the step traffic (the Q-reader; the CoS and Writer steps no longer run on the dispatch path, D-327):

- `cassette` (default, CI): replays `cassettes/<name>/`. A miss **fails the scenario at once**; it never falls through
  to a live call (D-74). A cassette no step asked for fails the run too (it is stale).
- `record`: live models through serve's metering proxy, with the owner's subscription and the Gemini key from
  `~/.config/2ndbrain/dev.env` (loaded into the process, never printed). Rewrites `cassettes/<name>/`. **Spends plan
  tokens: only when asked.**
- `update`: replays the cassettes there are and records only the missing ones live, then deletes the unused ones
  (after a charter edit or a scenario change that touches one step).
- `live`: live models, nothing recorded.

The Lead is always the fixture engine (D-74): it answers through the real MCP endpoint with the scenario's scripted
reply. Telegram is a local mock of the Bot API; nothing is sent to anyone. A refused or missing Lead reply fails the run.

## Writing one

A scenario is one JSON document (D-158: a header plus an ordered list, so JSON rather than JSONL):

```json
{
  "v": 1,
  "about": "What it covers and why (first sentence is the run's title).",
  "refs": ["ROADMAP.md §15.1 S-stale"],
  "start": "2026-12-01T09:02:00Z",
  "lead": { "reply_file": "scenarios/leads/runtime-priority.json" },
  "steps": [ … ],
  "pending": ["what it will also check once the feature lands (shown as todo)"]
}
```

- `start` is the first message's time. Messages are stamped with the scenario's time; the system clock runs one second
  ahead of it (plus the wall time the run takes), and a `clock` step moves both.
- `sessions` (D-327): the scripted inbound sessions, by the name of the message they answer. Each is the MCP tool calls
  the main agent's session makes, in order (`{"tool": "action_submit", "args": {…}}`; `{{channel}}` and `{{thread_key}}`
  in a string stand for the message's), an optional `delay_ms` (thinking time, as a killable child, so a `/halt` can
  land mid-session) and its last message `text`. They run on the fixture engine through the real MCP endpoint; a call
  the gate refuses fails the session. A message marked for action without a script gets a session that does nothing.
  The live re-record replaces them with the model (plan step 4b commit 22).
- `lead` is the `consult_reply` arguments (`{"reply": {…}}`), a file under `fixtures/` holding them
  (`{"reply_file": …}`, its `leadReply` member if it has one), or `null` when no consult should happen.
- `cassettes` (optional) overrides the cassette directory, relative to `fixtures/`.
- `lead_delay_ms` (optional): the fixture Lead thinks this long on its first consult only, as a killable child, so a
  `/halt` can land mid-consult.
  Orch waits for the Lead however long it thinks (D-317: no consult timeout, so no S-async scenario).
- Decision cards wait for their window (INTERFACE §11.3): a scenario starting Tue 10:02 Paris moves the clock past the
  13:30 window (`{"clock": "+3h30m"}`) before it expects or taps a card, as §15.1 step 9 does. The synthetic world's
  quiet hours are 19:00–08:00 and weekends.

Steps, run in order; after each one (but `expect`) the harness waits until the system is idle: no job queued or
running, no Telegram update waiting, every button tap answered.

| Step | Does |
|---|---|
| `{"say": {"name": "main", "as": "alex", "channel": "runtime", "text": "…", "dup": true}}` | `sim say`. Optional: `thread` (the name of an earlier message: reply in its thread), `type` (`channel` / `group` / `im`), `forwarded_from`, `files` (paths under `fixtures/`), `dup` (a second delivery the raw key must drop; checked), `until` (`"session"`: go on once the message's inbound session is running instead of waiting for idle; `"consult"`: once a case's Lead consult is) |
| `{"clock": "+2m"}` | moves the clock, then runs one expiry sweep |
| `{"outbox": "pause"}` / `{"outbox": "resume"}` | holds or releases the outbox: queued actions don't execute while it is held |
| `{"owner": {"text": "yes"}}` | the owner types in the private chat; a command is handled by the cockpit, other text is a turn of the main agent, which the fixture answers `Noted (fixture main).` (D-279, D-325) |
| `{"halt": {"reason": "drill"}}` | the owner sends `/halt` in Telegram |
| `{"resume": {}}` | `sbrain resume --confirm` |
| `{"brief": {}}` | builds today's daily brief at the scenario clock and delivers it now (as `sbrain brief --send` with serve up; once per owner-local date) |
| `{"brief_tap": {"button": "ok 1", "answer": "^Commitment 1"}}` | the owner taps a button of the latest brief by its text (`ok n`, `fix n`, `handle n`, `Confirm k`); `answer` checks the cockpit's reply |
| `{"pause": {"reason": "lunch"}}` / `{"unpause": {}}` | the owner sends `/pause` / `/unpause` in Telegram (the soft pause) |
| `{"lead_reply": {"case": "main"}}` | waits (wall time, up to 60 s) until the Lead's reply for that case has landed |
| `{"alert": {"what": "…", "why": "…", "critical": false}}` | a system alert written by code through the notifier (S-focus); `critical` makes it system-critical |
| `{"paused_card": {"case": "main", "button": "restart", "answer": "^Restarted"}}` | the owner taps Restart (or `close`) for that case on the latest paused-cases card |
| `{"setting": {"key": "mode", "value": "normal"}}` | sets an owner setting as `sbrain settings set` would (`ask_actions` is gone with the approval cards, D-318) |
| `{"expect": {"name": "after Approve", …}}` | checks at this point (below) |

Expectations (every key optional; `of` names the message whose case or event is meant):

| Key | Checks |
|---|---|
| `cases` | how many cases exist |
| `case` | `{of, state, revision, consult_status, deadline, respond_by}` (one or a list) |
| `proposal` | `{of, statuses, status, actions, text_match, text_no_match, card_match}`: the proposals of the message's inbound sessions (one per `action_submit`) or of its case: every one's status oldest first, or the latest one's status; the action types over all of them, the latest `chat.send` text and the latest card lines (patterns are case-insensitive regular expressions) |
| `inbound` | `{of, runs}`: the message's inbound session runs, oldest first, each `status` or `status:error` (`["ok"]`, `["failed:halted"]`, `[]` for none) |
| `qread` | `{of, kind, triage, reason, claimed_urgency}` of a message's Q-read stage |
| `event` | `{of, badges, attachments}` of a message's normalized event |
| `tiers` | the tier of every notification, oldest first |
| `outbox` | `{count, match, no_match}` on `sim_outbox` |
| `commitments` | `{count, due, side}` |
| `approvals`, `open_sessions`, `cards` | counts (cards = Telegram messages that carried buttons) |
| `ledger_rows` | ledger rows, checked with cassettes only (0 = no model was called live) |
| `halted` | boolean |
| `bot_replies_match`, `card_edits_match` | patterns over the bot's plain replies and the edited cards |
| `messages_match` | patterns over every message the bot sent (cards and paused-cases cards included) |
| `owner_setting` | `{key: value}` |
| `notified` | `{held, waiting, delivered}`: undelivered notifications held (focus, conversation, quiet hours) or waiting for a window, and the kinds delivered so far in order |
| `routes` | `{<next>: count}`: route-stage outcomes over all events (`qread`, `muted`, …), listed keys only |
| `brief` | `{match, no_match, buttons}` on the daily brief as last shown in the chat (its latest send or edit): patterns on its text, and its buttons in order |

Write the expectations from the spec, record once (`--llm record`), read the run's output and the new cassettes, and
commit both. A scenario that fails on a fresh recording is a finding about the system, not a reason to loosen the
check without saying why in `about`.
