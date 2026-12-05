# Replay scenarios (`sbrain replay`)

Acceptance scenarios for the replay harness (ARCHITECTURE.md §13.2; issue #16; D-158). Each `<name>.json`
drives the real `sbrain serve` composition (metering proxy, gate MCP endpoint, orch with the real ports, cockpit, halt
watcher) on a scratch database seeded with the synthetic world (`../synthetic/world/`), and checks what happened.
**Synthetic only**, like everything under `fixtures/`.

| Scenario | Covers | What it asserts |
|---|---|---|
| `main-flow` | §15.1 main flow, with the commitment path | duplicate delivery dropped; Q-read → case (`group_ask_on_owner_project`, deadline Fri 4 Dec 18:00 Paris, respond by Wed 17:30); forced consult answered; bundle `chat.send` + `commitment.record`, approved by the gate and executed at once (D-258: no card, no approval); the draft speaks to Alex, not about him; case `done`, one `sim_outbox` row, one commitment due at the ask's deadline; the owner gets one `done` notification (tier `decide`, the 13:30 window) saying what went out; no open session, audit chain valid; the next morning (Wed 08:30) the daily brief lists "Due from you: … (Alex) · Fri 4 Dec" and the health line (step 13, M3) |
| `s-stale` | §15.1 S-stale (M1) | the reply is queued while the outbox is held; Alex writes again in the thread → the queued bundle is `invalidated`, the case goes to revision 1 and the CoS rechecks (no new case for the follow-up); when the outbox resumes the dead bundle never executes and only the rechecked reply sends, once, with one commitment |
| `s-audit` | D-129 S-audit, synthetic analog (M0 part), D-263 | an intro in a group chat, then Bob forwards the audit file and asks: one case (the intro opens none), the event carries `forwarded` and `attachment` badges and one stored file; the forced Lead consult is answered (any sender's technical ask on a project consults its Lead, D-263); the reply asks which revision was audited, goes out at once and the owner is told. Its CoS and Writer cassettes are hand-written until re-recorded (D-263) |
| `s-own` | §15.1 S-own (M2), the brief half (M3, issue #28) | two owner promises in #runtime become observed owner commitments silently (no case, no card): one due Wed 18:00, one undated with a follow-up Fri 09:30; the daily brief lists both under "New commitments you made" with [ok] [fix]; ok confirms the first, fix rejects the second and drops its commitment; the brief is edited to the outcomes |
| `s-halt` | §15.1 S-halt (M3), D-198 | `/halt` while the Lead is still thinking (`lead_delay_ms`): the sentinel is written, the Lead is killed, the case is parked `halted` with its consult pending and nothing runs; `resume --confirm` brings it back `paused` with one paused-cases card; Restart asks the Lead again at revision 1 and the reply executes once: one send, one commitment |
| `s-focus` | §15.1 S-focus (M3), D-184, D-186, D-188 | with `ask_actions: ["*"]` (cards, D-258), `/focus 2h`; a card made without the Lead (then withdrawn and remade when the Lead answers late), the late-answer line and a system alert are held; an ask due at 13:00 breaks through at its respond_by − 1 h (10:31); at 12:02 one stack line ("3 items held during focus"), then each item |
| `s-async` | §15.1 S-async (M3), D-188, D-258 | the Lead is slower than orch's wait: the no-answer reply (no commitment) goes out at once; the Lead answers late in the background; nothing is withdrawn or re-sent; in the 13:30 window the owner gets what went out, then what the Lead said, with "check it still holds" |
| `s-async-ask` | the same, with `ask_actions: ["*"]` | a no-answer card with no commitment; the late answer withdraws it before the owner saw it, the case is rechecked with the answer, one line says what the Lead said; the new card (with the commitment) sends once |
| `r9-flood` | §15.1 R9 (M3), D-189, D-193, D-260 | 30 asks from an unknown sender in 10 min: three Q-reads, 27 stopped by the sender quota; the three read open cases (no unverified-sender floor, D-260); no consult, no card, nothing sent; the brief counts the rest. Its CoS cassettes are hand-written until re-recorded (D-263), so what the CoS decides is not asserted (D-266) |

Every run also ends with the same invariants: no job failed; one `sim_outbox` row per succeeded `chat.send` execution,
no approval used twice, every executed asked action consumed an approval (exactly once; an auto action has none, D-258); every Telegram card carries
the synthetic label and the three D-121 buttons, bound to one proposal; the audit chain verifies; and, with cassettes,
every cassette of the scenario was used.

## Running

```sh
scripts/dev run replay main-flow              # one scenario, on its cassettes (what CI does)
scripts/dev run replay all --verbose          # every scenario, every check listed
scripts/dev run replay s-stale --keep         # keep the scratch database; prints the `sbrain trace` command per case
cd sbrain && pnpm vitest run test/replay.test.ts   # the CI entry (needs SBRAIN_TEST_DATABASE_URL)
```

`--llm` picks the step traffic (Q-reader, CoS, Writer):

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
- `lead` is the `consult_reply` arguments (`{"reply": {…}}`), a file under `fixtures/` holding them
  (`{"reply_file": …}`, its `leadReply` member if it has one), or `null` when no consult should happen.
- `cassettes` (optional) overrides the cassette directory, relative to `fixtures/`.
- `lead_delay_ms` (optional): the fixture Lead thinks this long on its first consult only, as a killable child, so a
  `/halt` can land mid-consult.
- `consult_timeout_ms` (optional): how long orch waits for the Lead before the CoS goes on without it (default 5 min).
  With a longer `lead_delay_ms`, the Lead answers late in the background (S-async, S-focus).
- Decision cards wait for their window (INTERFACE §11.3): a scenario starting Tue 10:02 Paris moves the clock past the
  13:30 window (`{"clock": "+3h30m"}`) before it expects or taps a card, as §15.1 step 9 does. The synthetic world's
  quiet hours are 19:00–08:00 and weekends.

Steps, run in order; after each one (but `expect`) the harness waits until the system is idle: no job queued or
running, no Telegram update waiting, every tap answered.

| Step | Does |
|---|---|
| `{"say": {"name": "main", "as": "alex", "channel": "runtime", "text": "…", "dup": true}}` | `sim say`. Optional: `thread` (the name of an earlier message: reply in its thread), `type` (`channel` / `group` / `im`), `forwarded_from`, `files` (paths under `fixtures/`), `dup` (a second delivery the raw key must drop; checked), `until` (`"consult"`: go on once the case's Lead consult is running instead of waiting for idle) |
| `{"clock": "+2m"}` | moves the clock, then runs one expiry sweep |
| `{"outbox": "pause"}` / `{"outbox": "resume"}` | holds or releases the outbox: approved and auto-queued actions don't execute while it is held |
| `{"tap": {"case": "main", "button": "approve", "answer": "^Approved"}}` | the owner taps a button (`approve`, `reject`, `not_needed`) on the latest delivered card of the case the named message opened, as the Telegram callback; `answer` checks the cockpit's reply |
| `{"owner": {"text": "yes", "reply_to_case": "main"}}` | the owner types in the private chat (optionally as a reply to that case's card); a command is handled by the cockpit, other text is a turn of the CoS, which the fixture answers `Noted (fixture cos).` (D-279) |
| `{"halt": {"reason": "drill"}}` | the owner sends `/halt` in Telegram |
| `{"resume": {}}` | `sbrain resume --confirm` |
| `{"brief": {}}` | builds today's daily brief at the scenario clock and delivers it now (as `sbrain brief --send` with serve up; once per owner-local date) |
| `{"brief_tap": {"button": "ok 1", "answer": "^Commitment 1"}}` | the owner taps a button of the latest brief by its text (`ok n`, `fix n`, `handle n`, `Confirm k`); `answer` checks the cockpit's reply |
| `{"pause": {"reason": "lunch"}}` / `{"unpause": {}}` | the owner sends `/pause` / `/unpause` in Telegram (the soft pause) |
| `{"lead_reply": {"case": "main"}}` | waits (wall time, up to 60 s) until the Lead's reply for that case has landed: a late answer (S-async) |
| `{"alert": {"what": "…", "why": "…", "critical": false}}` | a system alert written by code through the notifier (S-focus); `critical` makes it system-critical |
| `{"paused_card": {"case": "main", "button": "restart", "answer": "^Restarted"}}` | the owner taps Restart (or `close`) for that case on the latest paused-cases card |
| `{"setting": {"key": "ask_actions", "value": ["*"]}}` | sets an owner setting as `sbrain settings set` would (e.g. `ask_actions`: case replies wait for a card, D-258) |
| `{"expect": {"name": "after Approve", …}}` | checks at this point (below) |

Expectations (every key optional; `of` names the message whose case or event is meant):

| Key | Checks |
|---|---|
| `cases` | how many cases exist |
| `case` | `{of, state, revision, consult_status, deadline, respond_by}` (one or a list) |
| `proposal` | `{of, statuses, status, actions, text_match, text_no_match, card_match}`: every proposal's status oldest first, or the latest one's status, action types, `chat.send` text and card lines (patterns are case-insensitive regular expressions) |
| `qread` | `{of, kind, triage, reason, claimed_urgency}` of a message's Q-read stage |
| `event` | `{of, badges, attachments}` of a message's normalized event |
| `tiers` | the tier of every notification, oldest first |
| `outbox` | `{count, match, no_match}` on `sim_outbox` |
| `commitments` | `{count, due, side}` |
| `approvals`, `open_sessions`, `cards` | counts (cards = Telegram messages that carried buttons) |
| `ledger_rows` | ledger rows, checked with cassettes only (0 = no model was called live) |
| `audit_valid`, `halted` | booleans |
| `bot_replies_match`, `card_edits_match` | patterns over the bot's plain replies and the edited cards |
| `messages_match` | patterns over every message the bot sent (cards and paused-cases cards included) |
| `owner_setting` | `{key: value}` |
| `notified` | `{held, waiting, delivered}`: undelivered notifications held (focus, conversation, quiet hours) or waiting for a window, and the kinds delivered so far in order |
| `routes` | `{<next>: count}`: route-stage outcomes over all events (`qread`, `sender_quota`, …), listed keys only |
| `brief` | `{match, no_match, buttons}` on the daily brief as last shown in the chat (its latest send or edit): patterns on its text, and its buttons in order |

Write the expectations from the spec, record once (`--llm record`), read the run's output and the new cassettes, and
commit both. A scenario that fails on a fresh recording is a finding about the system, not a reason to loosen the
check without saying why in `about`.
