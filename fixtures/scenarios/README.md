# Replay scenarios (`sbrain replay`)

Acceptance scenarios for the replay harness (ARCHITECTURE.md §13.2; issue #16; D-158). Each `<name>.json`
drives the real `sbrain serve` composition (metering proxy, gate MCP endpoint, orch with the real ports, cockpit, halt
watcher) on a scratch database seeded with the synthetic world (`../synthetic/world/`), and checks what happened.
**Synthetic only**, like everything under `fixtures/`.

| Scenario | Covers | What it asserts |
|---|---|---|
| `main-flow` | §15.1 main flow, with the commitment path, on an inbound session (D-327) | duplicate delivery dropped; Q-read marks the ask `act` (`group_ask_on_owner_project`); one main agent session (scripted) replies with `chat.send`, records the commitment due at the ask's deadline and tells the owner with `notify_owner`; both run at once (no card, no approval); one `sim_outbox` row, one commitment; the owner's note is delivered in the 13:30 window; no open session; the next morning (Wed 08:30) the daily brief lists "📌 À faire de ton côté (1)" with "• … — Alex · pour le ven. 4 déc." and the health line (step 13, M3; French since D-358) |
| `s-stale` | §15.1 S-stale (M1), D-327 | the session's reply and commitment are queued while the outbox is held; Alex writes again in the thread → both queued proposals are `invalidated`; the follow-up's own session (its seed lists the stopped sends) answers; when the outbox resumes only that answer sends, once, with one commitment |
| `s-audit` | D-129 S-audit, synthetic analog, D-327 | an intro in a group chat, then Bob forwards the audit file and asks: one inbound session (the intro gets none), the event carries `forwarded` and `attachment` badges and one stored file; the session asks Bob which revision was audited and tells the owner |
| `s-own` | §15.1 S-own (M2), the brief half (M3, issue #28) | two owner promises in #runtime become observed owner commitments silently (no session, no card): one due Wed 18:00, one undated with a follow-up Fri 09:30; the daily brief lists both under "✍️ Tes nouveaux engagements, à valider" with [✓] [✗]; ✓ confirms the first, ✗ rejects the second and drops its commitment; the brief is edited to the outcomes ("Fait : 1 confirmé · 2 abandonné") |
| `s-halt` | §15.1 S-halt (M3), D-328 | `/halt` while the inbound session is still working (its script thinks 30 s as a killable child): the sentinel is written, the session is killed, its run ends `halted`, nothing is sent and nothing runs; after `resume --confirm` the session is never run again and one system notification lists the stopped item |
| `s-focus` | §15.1 S-focus (M3), D-184, D-186, D-327 | `/focus 2h`; two asks handled at once by their sessions, each telling the owner with `notify_owner`, and a system alert: the two notes and the alert are held during the block; at its end one stack (a header line, then each item) |
| `s-continuity` | issue #83 "Done when", D-338, D-340, D-343, D-351 | Tue: a decision with the main agent, `/done` → the recap writes the thread's note; Wed: a new thread's frozen pack carries it and the reply uses it unprompted; 50 min of silence closes the thread idle and the next line opens a third thread whose pack carries the second's note; Thu: a handoff to the runtime Lead, one `handoffs` row naming the decision |
| `s-voice` | D-333, D-334, D-351 | the owner's own short lines in the DM with Alex, then Alex's ask: one session drafts with the Writer (whose input carries the owner's messages) and sends once; the voice itself is scored by the `voice` eval |
| `s-curator` | D-344, D-346, D-351 | a week of notes committed under `knowledge/notes/`; that night one curator run merges them into `MEMORY.md` and `USER.md` with file tools (never the shell), new files only under `topics/` or `procedures/`, `SOUL.md` untouched, the watermark moved; a second tick starts nothing |
| `s-absorb` | D-348, D-349, D-351 | the sim source activated on Tue 1 Dec: two older conversations are absorbed (one session each, then the STYLE.md pass), never Q-read; a `people/` file per sender; the owner's old promise becomes one commitment; nothing sent; a message after the activation is Q-read; the first brief lists the unanswered ask from before sbrain |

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
  `~/.config/2ndbrain/dev.env` (loaded into the process, never printed); the Writer runs on the owner's Google plan
  through agy instead when `SBRAIN_AGY_BIN` and `SBRAIN_AGY_HOME` (a signed-in home) are set (D-354, D-355). Rewrites `cassettes/<name>/`. **Spends plan
  tokens: only when asked.**
- `update`: replays the cassettes there are and records only the missing ones live, then deletes the unused ones
  (after a charter edit or a scenario change that touches one step).
- `live`: live models, nothing recorded.

`--agents` picks the agent sessions (inbound sessions, owner turns, the curator, absorb passes; D-351):

- `fixture` (default, CI): each session plays its **agent cassette** (`cassettes/<name>/agents/<key>.json`) when there
  is one, else the scenario's script (`sessions`, `runs`), through the fixture engine and the real MCP endpoint. An
  agent cassette no session asked for fails the run (it is stale).
- `record`: the sessions run on Claude Code (the owner's plan, through serve's metering proxy) and each one's effective
  MCP calls (the reads `memory_search` and `memory_get` left out), the files it changed (whole, from its commit), its
  tool counts and its last message are written to `agents/`, ids of named messages and drafts as placeholders. Use it
  with `--llm record`: the steps after a live session (recap, Writer) see its live text.
- `live`: Claude Code, nothing recorded.

Keys: `inbound-<message name>`, `turn-<n>` (the n-th owner turn), `curator-<n>`, `absorb-<n>`. Telegram is a local
mock of the Bot API; nothing is sent to anyone.

## Writing one

A scenario is one JSON document (D-158: a header plus an ordered list, so JSON rather than JSONL):

```json
{
  "v": 1,
  "about": "What it covers and why (first sentence is the run's title).",
  "refs": ["ROADMAP.md §15.1 S-stale"],
  "start": "2026-12-01T09:02:00Z",
  "steps": [ … ],
  "pending": ["what it will also check once the feature lands (shown as todo)"]
}
```

- `start` is the first message's time. Messages are stamped with the scenario's time; the system clock runs one second
  ahead of it (plus the wall time the run takes), and a `clock` step moves both.
- `sessions` (D-327): the scripted inbound sessions, by the name of the message they answer. Each is the MCP tool calls
  the main agent's session makes, in order (`{"tool": "action_submit", "args": {…}}`; `{{channel}}`, `{{thread_key}}` and
  `{{event}}` in a string stand for the message's, `{{draft_id}}` for the draft the last `message_draft` returned: a
  reply is `message_draft` with `reply_to: "{{event}}"` and a brief, then `message_send` with that draft, D-334; the
  Writer's cassettes were recorded live on 2026-12-08 on the gemini-plan lane, D-355), an optional `delay_ms` (thinking time, as a killable child, so a `/halt` can
  land mid-session) and its last message `text`. They run on the fixture engine through the real MCP endpoint; a call
  the gate refuses fails the session. A message marked for action without a script gets a session that does nothing.
  An inbound session answers with its note (D-344): a plain `text` is taken as its report and summary. `--agents
  record` replaces a script with the model's session, as an agent cassette (D-351).
- `runs` (D-351): the other scripted sessions, by `turn-<n>` (calls, then the reply), `curator-<n>` or `absorb-<n>`
  (whole-file `edits` relative to the session's checkout, an `Edit` when the file exists and a `Write` when it does
  not, calls, and the last message `text`, an object for a structured answer). `{{event:<name>}}` in a string stands
  for a named message's event id. An agent cassette of the same key wins.
- `activated_at` (optional): the sim source's activation (D-348); a message said before it is absorbed, never Q-read.
- `cassettes` (optional) overrides the cassette directory, relative to `fixtures/`.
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
| `{"brief_tap": {"button": "✓ 1", "answer": "^Commitment 1"}}` | the owner taps a button of the latest brief by its text (`✓ n`, `✗ n`, `Je m'en occupe n`, `Tout confirmer (k)`; D-358); `answer` checks the cockpit's reply |
| `{"pause": {"reason": "lunch"}}` / `{"unpause": {}}` | the owner sends `/pause` / `/unpause` in Telegram (the soft pause) |
| `{"alert": {"what": "…", "why": "…", "critical": false}}` | a system alert written by code through the notifier (S-focus); `critical` makes it system-critical |
| `{"note": {"path": "notes/2026-11-23/t.md", "text": "…"}}` | writes and commits a file of `knowledge/`, as the note job would |
| `{"curator": {}}` | tonight's curator, now: `curator_time` set to the scenario's owner-local time, then the tick |
| `{"setting": {"key": "mode", "value": "normal"}}` | sets an owner setting as `sbrain settings set` would (`ask_actions` is gone with the approval cards, D-318) |
| `{"expect": {"name": "after Approve", …}}` | checks at this point (below) |

Expectations (every key optional; `of` names the message whose event is meant; `cases`, `case`, `lead_reply` and
`paused_card` went with the case pipeline, D-329):

| Key | Checks |
|---|---|
| `proposal` | `{of, statuses, status, actions, text_match, text_no_match, card_match}`: the proposals of the message's inbound sessions (one per `action_submit` or `message_send`): every one's status oldest first, or the latest one's status; the action types over all of them, the latest `chat.send` text and the latest card lines (patterns are case-insensitive regular expressions) |
| `inbound` | `{of, runs}`: the message's inbound session runs, oldest first, each `status` or `status:error` (`["ok"]`, `["failed:halted"]`, `[]` for none) |
| `qread` | `{of, kind, triage, reason, claimed_urgency}` of a message's Q-read stage |
| `event` | `{of, badges, attachments}` of a message's normalized event |
| `tiers` | the tier of every notification, oldest first |
| `outbox` | `{count, match, no_match}` on `sim_outbox` |
| `commitments` | `{count, due, side}` |
| `open_sessions`, `cards` | counts (cards = Telegram messages that carried buttons) |
| `ledger_rows` | ledger rows, checked with cassettes only (0 = no model was called live) |
| `halted` | boolean |
| `bot_replies_match`, `card_edits_match` | patterns over the bot's plain replies and the edited cards |
| `messages_match` | patterns over every message the bot sent (cards included) |
| `owner_setting` | `{key: value}` |
| `notified` | `{held, waiting, delivered}`: undelivered notifications held (focus, conversation, quiet hours) or waiting for a window, and the kinds delivered so far in order |
| `routes` | `{<next>: count}`: route-stage outcomes over all events (`qread`, `muted`, …), listed keys only |
| `brief` | `{match, no_match, buttons}` on the daily brief as last shown in the chat (its latest send or edit): patterns on its text, and its buttons in order |
| `knowledge` | `[{path, exists, match, no_match}]` on files of `knowledge/` at `HEAD` |
| `agent_runs` | `{<trigger>: [status, …]}`: agent runs by trigger (`inbound`, `message`, `curator`, `absorb`), oldest first |
| `edits` | `{of, tools, new_under}`: the `curator` or `absorb` runs changed files with these file tools only (never through the shell, from their manifests), and made new files only under these prefixes |
| `pack`, `threads`, `handoffs` | patterns on the latest main thread's frozen pack; the main agent's thread count and closed count; handoff rows and patterns on their notes |

Write the expectations from the spec, record once (`--llm record`), read the run's output and the new cassettes, and
commit both. A scenario that fails on a fresh recording is a finding about the system, not a reason to loosen the
check without saying why in `about`.
