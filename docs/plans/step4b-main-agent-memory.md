# Plan: ROADMAP §16 step 4b, "Memory and sessions" (GitHub issue #83)

> **Done (2026-12-08).** All 23 commits are built (D-325 to D-352). The spec and `STATUS.md` describe the code as it
> is now; this plan is history. Deviations are in each commit's D-row; the line criterion is missed (D-352).

> Working plan for the implementation of step 4b (branch `main-agent-memory`, on top of `main` at `329500f`). Built
> from a read of the code the issue's "Where things are" section names, on 2026-12-08. Each commit below must
> typecheck and pass the whole suite on its own. Decisions taken while implementing get a `D-xx` row in
> `DECISIONS.md` in the same commit, numbered sequentially from **D-325**; the numbers below are indicative.

> The branch ships as one PR and is never deployed between commits: from commit 3 to commit 7 replies to people are
> still written by Claude through `action_submit`.

**Done when** (ROADMAP row 4b): a thread opened on a later day continues from yesterday without the owner restating
it; the issue's acceptance tests pass in CI and its recall, continuity and voice evals pass on a live re-record.

**Effort:** 23 commits, about 18 days [ASSUMPTION] (the issue says 13.5, ROADMAP row 4b says 10; see F12).

## What the code says (where the issue and the code differ)

- F1. **`orch/stages.ts` and `orch/deadline.ts` cannot be deleted whole.** `stages.ts` holds `normalizeStage`,
  `routeStage` and `qreadStage`, which stay. `deadline.ts` is imported by `orch/brief.ts`, `orch/notifier.ts`,
  `orch/memory.ts`, `orch/support.ts`, `cockpit/commands.ts` and `cli/eval/run.ts`; it stays as it is.
- F2. **The deletable code is about 3.3k lines, not 8–10k.** `sbrain/src` is 35,398 lines, 2,258 of them vendored
  Codex protocol types. Whole files that go: `orch/cases.ts` (667), `gate/consult.ts` (383), `serve/consulter.ts`
  (226), `orch/outcomes.ts` (116), `harness/lead.ts` (115), `cockpit/control.ts` (52), `harness/turn.ts` (33),
  `orch/scope.ts` (28), `runner/steps/cos.ts` (13): 1,633 lines. Partial deletions (the consult and case tools in
  `gate/mcp.ts`, the case paths of `gate/gateway.ts`, `orch/control.ts`, `orch/agenttools.ts`, `cli/trace.ts`,
  `harness/fixture.ts`, `harness/prompt.ts`, `core/protocol.ts`, `orch/heartbeat.ts`) add about 1.7k [ASSUMPTION].
  The lane picker is `llmproxy/picker.ts` + `pool.ts`, 331 lines, and every remaining route needs it: only the `cos`
  and `checker` routes and the Writer's Opus rungs go. See "Line budget".
- F3. **`sources.activated_at` does not exist.** `sources.authorized_at` does, but `addSource` (`gate/sources.ts`)
  resets it on every re-add. The closest fact is the `_first_run` cursor that `stampFirstRun` (`conn/main.ts`) writes
  once. Commit 19 adds the column and backfills it from that cursor.
- F4. **`sbrain/src/serve/portability.ts` does not exist**: the export is `gate/portability.ts`. Its `exportQueries()`
  exports only the `messages` rows cited by claim evidence, so "every `messages` row" changes what an export is
  (version 2).
- F5. **`session_reads` (D-10) exists in no migration and no code.** Pack and recall ids go into
  `runs.context_manifest` only; the plan adds no table for it.
- F6. **The Writer falls back to Claude today.** `system/models.yaml` gives the `writer` route the ladder Gemini →
  Opus on a plan → Opus on the Console key (D-311), `draftStage` sets `fallOverOnFailure`, and `draftMessage`
  (`runner/steps/writer.ts`) falls back to the CoS's plain draft. The issue forbids all three; commit 6 removes them
  and amends D-311 and ARCHITECTURE §12.3.
- F7. **The pack cannot travel on argv, and the live tail cannot live in the system prompt.** `claudeArgs`
  (`harness/claude.ts`) passes the system addition as `--append-system-prompt <text>`; Linux refuses one argument
  over 128 KiB, and a pack holds `MEMORY.md` whole plus notes with no cap. The pack goes through
  `--append-system-prompt-file` [UNVERIFIED on the pinned 2.1.332; if it lacks the flag, the pin is bumped, which is
  a deploy]. A newer CLI's `--help` also says the system prompt is recorded on a conversation's
  first request and re-sent as recorded on every resume, "even when a later launch passes different text"
  (`--system-prompt-snapshot`, default on) [UNVERIFIED on the pinned 2.1.332]. Today `agentSessionSystemAppend`
  (`harness/prompt.ts`) puts the mode card and the directives in the system addition of a resumed session, so a
  `/mode` switch or a new directive may never reach it. The plan puts the frozen pack in the system addition and the
  live tail (mode card, directives) at the head of each user turn.
- F8. **A crash test on `message_draft` → send needs a re-run, and D-281 forbids one.** Background sessions are never
  run a second time once attempted (`activationState`, `orch/support.ts`). The plan re-runs an inbound session once
  after a crash, never after a halt, as `leadTurnStage` does for owner turns (D-284 (3)); see A5 and Q4.
- F9. **The halt design is built on cases.** `syncControl` (`orch/control.ts`) parks cases `halted`, then `paused`,
  and the paused-cases card (`cockpit/control.ts`, D-198) lets the owner restart or close each. With cases gone, an
  inbound session a halt killed is never re-run and the owner gets one list of what was stopped (A6, Q8).
- F10. **`messages` still has size caps** that D-319 missed: `CHECK (length(text) BETWEEN 1 AND 100000)` and a `tsv`
  over `left(text, 20000)` (migration 0006), and `appendMessage` (`orch/threads.ts`) slices the text to 100,000
  characters. Search over messages would miss the end of long turns; commit 8 removes all three.
- F11. **The recap charter and step are written for Project Leads only** (`system/agents/recap.md`: "between the
  owner and a Project Lead"), and the replay harness scripts agent sessions with a fixture that can only answer a
  consult or return a text (`harness/fixture.ts`). Inbound sessions need a fixture that calls MCP tools (commit 3).
- F12. **Effort.** The issue's estimate does not count the tests bound to cases and consults: `orch.pipeline.test.ts`
  (989 lines), `crash.test.ts` (532), `consult.test.ts` (401), `control.test.ts` (328), the five case scenarios under
  `fixtures/scenarios/` and the crash flow (`test/support/crash-flow.ts`), all rewritten in commits 3 to 5.

## Resolved questions

Defaults taken where the issue leaves a choice. Each becomes a decision row in the commit that applies it.

**Agents and inbound**
- A1. The main agent's id is `main` (`system/agents/main.md`, role `main`, workdir `knowledge`, route `lead`). Its
  charter merges `cos-session.md`, `lead-pro.md` and `lead-perso.md`. The `agents` rows `lead:pro` and `lead:perso`
  become `retired` in migration 0029 and `cos` in 0031 (sessions and runs reference them, so they are not deleted);
  their threads, missions, undelivered notifications and queued jobs move to `main` in 0029, the `cos` topic row is
  renamed `main`, and the `lead:pro` and `lead:perso` topic rows are deleted (Q2).
- A2. Scope values become `main | project:<slug>`. `pro` and `perso` rows are rewritten to `main`; `scope_valid`,
  `domain_scope` and `memory_import_rows` follow (an older export's `pro`/`perso` imports as `main`). A source's
  `domain` stays `work | personal | synthetic`, a data label that only splits synthetic from real (D-257).
- A3. Triage keeps the Q-reader and `triage()` (`orch/stages.ts`). An ask it marks for action (`triage: 'case'`,
  renamed `'act'`; old stage records read as `act`) enqueues one `inbound` job per event, not per ask.
- A4. An inbound session is a background run of `main`: `runStep` with `triggerKind: 'inbound'`, `triggerRef` the
  event id, the `agentRun` port with a new purpose `inbound`, cwd the knowledge root. Sessions on one `thread_key`
  run one at a time: a job whose thread has an earlier inbound job running is deferred (`DeferJobError`), and when it
  runs it is a no-op if a finished inbound run's manifest (`thread_seen`) already lists its event.
- A5. Re-run: once after a crash (`maxAttempts: 2`), never after a halt (`haltedActivation`). The re-run's seed lists
  what the dead attempt already did (drafts, actions with their status, notifications, missions), read from the
  sessions of the runs with that trigger.
- A6. Halt: the session's tree is killed as today; after the resume one `system` notification lists the inbound
  items the halt stopped. Nothing restarts them; the owner tells the main agent which ones to handle.
- A7. A queued send keeps a `thread_key` without a case: `ActionSpec` gains `threadKey(params)`, `propose` stores it
  on the proposal, and `invalidateByInboundTx` (`gate/gateway.ts`) keeps killing unstarted sends on a thread that
  got a newer inbound message, from commit 3 on.
- A8. `proposalTier` (`orch/cases.ts`) is pure and the triage eval uses it (`cli/eval/run.ts`): it moves to
  `orch/stages.ts` as `suggestedTier` and the inbound seed carries it. The eval and its cassettes do not change.
- A9. Consults go without a replacement tool. The main agent reads `knowledge/projects/<slug>/` itself, starts a
  mission on the repo (`mission_start`, unchanged), or hands off (P7).

**Writer**
- W1. `message_drafts` (gate-owned): `id`, `session_id`, `agent_id`, `activation`, `slot`, `version`, `conversation`
  (the connector's conversation key), `thread_key`, `reply_to` (event id or null), `brief`, `feedback`, `text`,
  `text_hash`, `seen_at` (the newest inbound event of the thread when the draft was made), `run_id`, `created_at`.
  Unique on `(agent_id, activation, slot, version)`.
- W2. A draft slot is `(agent, activation, conversation, reply_to, idem)`, the activation being `activationOf`
  (`gate/activation.ts`). `message_draft` without `redo_of` returns the slot's latest stored draft when one exists,
  whatever the brief says, so a re-run after a crash never makes a second draft. `redo_of` + `feedback` makes the
  next version.
- W3. The Writer call is a step: `runStep` with agent `writer`, `triggerKind: 'draft'`, `triggerRef` the draft id
  (derived from the slot and version), through an `AgentTools.draftMessage` hook that orch fills (the gate calls no
  model). Its input: the brief, the conversation (`threadMessages`, whole), the recipient's `people/` file, `STYLE.md`,
  the owner's own messages in that conversation (`direction = 'out'`, `origin = 'owner'`), the previous version and the
  feedback. `ContentSpec`, `plain_draft` and `StyleHints` go.
- W4. `message_send({ draft_id })` proposes one action of the conversation's type (`slack.message.reply` or
  `slack.message.send`, `telegram.message.send`, `chat.send` for the sim) with idem `send:<slot>`: one send per slot.
  Where the reply goes is computed by the gate from `reply_to`, with the code `buildBundle`, `slackReplyOf` and
  `telegramReplyOf` (`orch/cases.ts`) use today.
- W5. Binding: the four send types take `draft_id` next to `text`; `execute` loads the draft and refuses
  (`NotSentError('not_a_writer_draft')`) unless `sha256` of the text as the Writer wrote it (Slack: `slackUnescape`
  of `params.text`) equals `text_hash`. `action_submit` refuses these types (`use_message_send`). `params.text`
  stays, because the own-echo match (`unsettledSendWithText`, `orch/stages.ts`) and both reconcilers read it.
- W6. Newer inbound: `message_send` takes the thread lock (`lockThread`) and refuses with `newer_inbound` and the
  new event ids when the thread has an inbound event after `seen_at`; the agent reads it and calls `message_draft`
  with `redo_of`. A send queued and then killed by `invalidateByInboundTx` after the session ended is picked up by
  the newer message's own inbound session, whose seed says the earlier reply was stopped.
- W7. Failures: the `writer` ladder is `[gemini-api]` only. A Writer error fails the tool call; the step's own retry
  and the job's attempts apply; nothing else writes the text. A send that ends `failed` or `unknown` produces one
  `system` notification by code (the part of `outcomes.ts` worth keeping, about 40 lines).
- W8. `notify_owner`, cockpit replies and the brief never call the Writer. GitHub text stays with Claude
  [ASSUMPTION, Q1]. `slack.reaction.add` stays on `action_submit`.

**Search and layout**
- S1. `memory_search` adds two hit types: `message` (owner↔agent `messages`, joined to `threads` for the domain) and
  `file` (a section of a `knowledge/` file). `memory_get` reads both. Inbound messages are already `event` hits.
- S2. `knowledge_files` (orch-owned): `path`, `section` (ordinal), `heading`, `text`, `tsv`, `entity_id`, `scope`,
  `commit`. Files are split at `##` headings by code. It is reindexed from the diff `commit..HEAD` after every
  knowledge commit and rebuilt on import. Instance cache: not exported, not in `COUNTED_TABLES`.
- S3. Ranking: today's `ts_rank × status × recency`, times a scope boost of 1.5 for the session's project
  [ASSUMPTION, a tuning default], times `1 + ln(1 + use_count)` for claims. Ten hits stays the default of
  `MEMORY_SEARCH_DEFAULT`; `limit` has no maximum.
- K1. `ensureKnowledgeRepo` (`harness/knowledge.ts`) creates the issue's layout and never overwrites.
  `sbrain knowledge migrate` moves an instance's `pro/LEAD.md` and `perso/LEAD.md` to `topics/work.md` and
  `topics/personal.md` with `git mv`, once.
- K2. A person's file is found by code, not by name: `ensurePersonFile(entityId)` creates
  `people/<slug>.md` (a numeric suffix on a collision) with a first line `sbrain-entity: <uuid>`; the index stores
  it as `knowledge_files.entity_id`. A project's folder is `projects/<its project alias>/`.
- K3. Auto-memory is off for every session: `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` in `sessionEnv`
  (`harness/claude.ts`) and `claudeEnv` (`runner/claude-cli.ts`) [UNVERIFIED on the pinned CLI]; a test runs the fake
  CLI and a live check looks for a memory directory under the config dir. Codex: none found [UNVERIFIED].

**Pack, sessions, recall**
- P1. `orch/pack.ts` is pure code over git and SQL: it reads `knowledge/` at `HEAD` (`git cat-file --batch`), so a
  half-written file of a running session never enters a pack. `threads` gains `pack`, `pack_hash`, `pack_commit`.
- P2. The frozen part is written to `<dataDir>/packs/<thread id>.md` after the charter and passed with
  `--append-system-prompt-file`; Codex takes it in `developerInstructions`; the fixture driver receives it in `open`.
- P3. The live tail (mode card body, `l0Directives`) is the head of every user turn, then `<recalled>`, then the
  owner's message. The mode-card redo instruction stays where it is, at the end of the turn.
- P4. Pack order is the issue's. One addition: the turns of any main thread whose note is not committed, closed or
  still open on another surface, so a conversation moved from the web to Telegram is known (Q3).
- P5. An inbound session has no `threads` row: its pack is built at activation and its ids are in the run's
  `context_manifest`.
- P6. Every agent resumes `threads.engine_session_id` inside a thread. `runLeadTurn` and its one-off session go; a
  Lead's turn uses `runAgentTurn` (`harness/session.ts`) in its worktree. When `leaseLeadWorktree` hands out a side
  worktree (D-274) the resume finds no transcript and `runAgentTurn` already falls back to a fresh seeded session.
- P7. Handoff: an MCP tool `handoff({ to: 'pl:<slug>', note })` writes a `handoffs` row (the calling thread, the
  note) and posts one line in the Lead's topic. The next thread opened for that Lead, on any surface, consumes the
  row: its pack carries the note and the main thread so far. No model call at handoff.
- P8. `/new` is an alias of `/done` in the cockpit, the web cockpit and `sbrain chat`. The 45 min idle close
  (`TOPIC_THREAD_IDLE_MS`) is unchanged.
- P9. Recall: `leadTurnStage` runs `memorySearch` on the owner's message; hits whose id is in no earlier
  `context_manifest.recalled` of the thread's runs and not in the pack go into `<recalled>`. An inbound session gets
  recall on the item's text once.

**Notes, commits, rollover, curator**
- N1. One commit path: `commitPaths(dir, paths, message)` in `orch/knowledge.ts`, behind one in-process mutex (serve
  holds the single-instance lock), run by the `knowledge.commit` job. An `index.lock` error defers the job without
  spending an attempt. Boot recovery removes a stale `knowledge/.git/index.lock`. `git` children are registered in
  `core/children.ts`, so a halt kills them.
- N2. Per-turn commits use the paths of the turn's Edit, Write and NotebookEdit calls: `DriverEvent` `tool_call`
  gains `paths` (metadata), `StreamState` fills it. Edits made through the shell are picked up by the curator's
  "commit pending edits" step.
- N3. The recap output becomes v2: `captures` plus `summary`, `follow_ups` (`text`, `due_text`),
  `learned_about_owner`, `learned_about_people`. Follow-ups are inserted as `commitments` in the transaction that
  stores the captures, with `idem_key = sha256('thread:<id>:followup:<n>')` and a due date from `resolveDeadline`.
- N4. One `note` job for the three kinds (`thread`, `inbound`, `mission`), keyed `<kind>:<id>:note`, enqueued in the
  transaction that stores the run's output. The path is derived from the kind, the id and the owner-local date. A
  mission's note goes under `projects/<slug>/notes/` when its owner is `pl:<slug>`.
- N5. Missions and inbound sessions return the note's fields through `outputSchema` (`DriverOpen`, both engines);
  `MissionReport.summary` is the object's `report` field.
- R1. Context size is read from the proxy's ledger: the last `settle` row of the thread's latest run's session,
  `input_tokens + cache_read_input_tokens + cache_creation_input_tokens`. Window sizes sit next to the prices in
  `llmproxy/prices.ts`. The threshold is the owner setting `rollover_ratio`, default 0.6: a quality trigger.
- R2. Part notes are a `threads.parts` jsonb array (`upto_seq`, `note`, `reason`, `at`), exported with the thread.
  A context rollover runs the recap step on the turns since the last part; a lane switch writes no part.
- R3. A compaction is detected in the stream (`StreamState`) and recorded as a `DriverEvent` `compacted`, a log line
  and `context_manifest.compactions` [UNVERIFIED: the stream-json line of the pinned CLI].
- C1. The watermarks live in git, not in Postgres: `knowledge/.sbrain/watermarks.json`, written by code in the same
  commit as the merge it describes. A watermark therefore cannot pass an unmerged note, and it round-trips with the
  bundle.
- C2. The curator is an agent session (`system/agents/curator.md`, route `curator`: Opus 5.5 at high effort
  [ASSUMPTION]) in a worktree `<dataDir>/curator/<root>` on branch `curator/<root>`. A crashed or halted run is
  dropped with its worktree and redone from the watermark (its effects are confined to the worktree).
- C3. After the run, code restores `SOUL.md` from `HEAD` if the session changed it, commits the worktree and the
  watermark, commits pending edits in the main checkout, and merges. A conflict aborts the merge and reruns once on
  the new head; a second conflict leaves the notes for the next night and adds a line under "To check".
- C4. "Small edits only" is measured, not enforced: the run's tool names and `git diff --numstat` go into the run's
  manifest; a rewritten file is listed under "To check" and in the brief.

**History**
- H1. `sources.activated_at timestamptz NOT NULL DEFAULT '-infinity'`. `addSource` sets `now()` on insert and keeps
  it on a re-add, except from `revoked`, which sets it again [ASSUMPTION, Q5]. The `sim` source and rows inserted by
  tests keep `-infinity`: everything is triaged, as today.
- H2. `routeStage` sends an event to `absorb` instead of `qread` when `occurred_at < activated_at`, the owner's own
  messages included. One pending `absorb` job per `(source, conversation key)`.
- H3. The absorb pass reuses the curator's machinery (worktree, commit, merge, watermark in git). It takes a
  conversation in order, a slice per activation, and re-enqueues itself until the conversation is done: everything
  is read, nothing is skipped.
- H4. `STYLE.md` is written by one more job per source, after its conversation jobs, so that hundreds of concurrent
  sessions do not all edit one file.
- H5. Commitments and unanswered asks come back through `outputSchema`; code inserts the commitments (idem key
  `absorb:<event>:<n>`), keeps an ask only if SQL finds no later message from the owner in its thread, and stores
  the asks in `event_stages` (stage `absorb`) for the brief.

## Line budget (acceptance: the diff removes more lines from `sbrain/src` than it adds)

| | Removed | Added |
|---|---|---|
| Commits 1–5 (one main agent, cases, consults, scopes) | about 3,150 | about 390 |
| Commits 6–7 (Writer path) | about 60 | about 390 |
| Commits 8–12 (search, layout, pack, Leads, recall) | about 120 | about 760 |
| Commits 13–17 (commits, notes, rollover, curator) | 0 | about 990 |
| Commits 18–21 (export, absorb, migration) | 0 | about 550 |
| Commit 22 (eval recording) | 0 | about 150 |
| **Total** [ASSUMPTION] | **about 3,330** | **about 3,230** |

The margin is about 100 lines on an estimate good to ±500, so the criterion is at risk. Each commit message states
its `git diff --shortstat -- sbrain/src`, and commit 23 states the total. If it comes out short, see Q9.

## Commits

| # | Commit | Main files | Days |
|---|---|---|---|
| 1 | The main agent replaces the CoS session, Lead Pro and Lead Perso | `system/agents/*`, `core/agents.ts`, heartbeat, cockpit topics, chat, migration 0029 | 0.75 |
| 2 | Scopes and routes: `main \| project:<slug> \| mute` | migration 0030, `orch/routing.ts`, `cli/source.ts`, `gate/sources.ts` | 0.5 |
| 3 | Inbound sessions replace cases on the dispatch path | `orch/inbound.ts`, `orch/stages.ts`, `harness/fixture.ts`, scenarios, crash flow | 1.5 |
| 4 | Delete the case pipeline | `orch/cases.ts` and friends, `gate/gateway.ts`, `gate/mcp.ts`, `cli/trace.ts`, migration 0031 | 0.75 |
| 5 | Delete consults | `gate/consult.ts`, `serve/consulter.ts`, `harness/lead.ts`, migration 0032 | 0.5 |
| 6 | Writer drafts: `message_draft` | migration 0033, `gate/drafts.ts`, `runner/steps/writer.ts`, `system/models.yaml` | 0.75 |
| 7 | `message_send`, draft-bound executors, newer inbound at send, crash tests | `gate/drafts.ts`, `gate/slack.ts`, `gate/telegram.ts`, `gate/actions.ts` | 0.75 |
| 8 | `messages` and `knowledge/` files in `memory_search` | migration 0034, `gate/memory.ts`, `orch/knowledge.ts` | 1.0 |
| 9 | Memory layout; auto-memory off | `harness/knowledge.ts`, `orch/projects.ts`, `harness/claude.ts`, `runner/claude-cli.ts` | 0.5 |
| 10 | Frozen pack and live tail for the main agent and inbound sessions | migration 0035, `orch/pack.ts`, `harness/prompt.ts`, `orch/ownerturn.ts` | 1.0 |
| 11 | One thread is one session for Leads too; handoff; `/new` | `serve/ownerturn.ts`, `cli/chat.ts`, `harness/turn.ts` (deleted), migration 0036 | 0.75 |
| 12 | Recall on every turn | `orch/ownerturn.ts`, `orch/inbound.ts` | 0.5 |
| 13 | The commit queue and per-turn commits | `orch/knowledge.ts`, `orch/jobs.ts`, `harness/driver.ts`, `harness/claude.ts` | 0.75 |
| 14 | Notes at thread close; follow-ups as commitments | migration 0037, `orch/threads.ts`, `orch/notes.ts`, `system/agents/recap.md` | 0.75 |
| 15 | Notes for inbound sessions and missions | `orch/inbound.ts`, `orch/missions.ts`, `core/protocol.ts` | 0.5 |
| 16 | Rollover: threshold, part notes, lane switch, compaction log | migration 0038, `orch/ownerturn.ts`, `llmproxy/prices.ts`, `harness/claude.ts` | 1.0 |
| 17 | The knowledge curator | `orch/curator.ts`, `system/agents/curator.md`, `system/models.yaml`, `orch/brief.ts` | 1.5 |
| 18 | Export and import of `knowledge/` and every message; forget reaches notes | `gate/portability.ts`, `cli/memory-ops.ts`, `gate/forget.ts`, migration 0039 | 0.75 |
| 19 | `sources.activated_at`; history is routed to `absorb` | migration 0040, `gate/sources.ts`, `orch/stages.ts` | 0.5 |
| 20 | The absorb pass | `orch/absorb.ts`, `orch/brief.ts` | 1.0 |
| 21 | Live-instance migration of the queued `qread` jobs | `cli/absorb.ts`, `deploy/README.md` | 0.5 |
| 22 | Evals and the live re-record | `fixtures/scenarios/*`, `cli/replay/*`, `evals/` | 1.0 |
| 23 | Docs: as built | `STATUS.md`, `ROADMAP.md`, `AGENTS.md`, `DECISIONS.md` | 0.25 |

### 1. The main agent replaces the CoS session, Lead Pro and Lead Perso

- **Changes.** New `system/agents/main.md` (A1). Delete `cos-session.md`, `lead-pro.md`, `lead-perso.md`. `cos.md`
  becomes a step definition (`runtime: step`, no `session_charter`) with its body unchanged, so the `cos` cassettes
  keep their keys until commit 4. `core/agents.ts`: role enum `main | lead | mission | step`; the `session_charter`
  field and its file handling go. `orch/heartbeat.ts`: `cosHeartbeatStage` → `heartbeatStage` on agent `main`; task
  `cos.heartbeat` → `heartbeat` in `orch/jobs.ts` `TASKS` and `orch/start.ts` `BACKGROUND_TASKS`.
  `orch/agenttools.ts`: the fallback owner `'cos'` → `'main'`. `orch/ownerturn.ts`: `ownerConversationDomain` loses
  its scope argument, `agentConversationDomain` goes. `cockpit/topics.ts`: `FIXED_TOPICS` is `main` alone and
  `topicThreadOf` falls back to it; `cockpit/cockpit.ts`: the `'cos'` fallbacks of `deliveryTarget` and of the
  topic-to-agent lookup. `cli/chat.ts`: `sbrain chat
  [main | pl:<project>]`, default `main`. Migration `0029_main_agent.sql` (A1), contracting: stop serve first.
- **Tests.** `agents.load.test.ts`, `cockpit.topics.test.ts`, `chat.test.ts`, `heartbeat.test.ts`, `project.test.ts`
  on `main`; `migrate.test.ts`: a database with `cos` threads, a `cos` topic and a queued `cos.heartbeat` job
  migrates to `main`. Scenarios: `turnReply` and `agentRunReply` keyed on `main`.
- **Docs.** ORGANIZATION §4.1, §4.2 (catalogue: main agent, Project Leads, Writer, Q-reader, recap); ARCHITECTURE
  §5.6; INTERFACE §11 (topics).
- **D.** D-325: one main agent; supersedes D-277 (the CoS session) and D-279 (1) (a topic per agent).

### 2. Scopes and routes: `main | project:<slug> | mute`

- **Changes.** Migration `0030_scope_main.sql` (A2): rewrite `pro`/`perso` to `main` on `events`, `cases`,
  `threads`, `commitments`, `claims` (the `cases_transition` trigger disabled as in 0016); `sources.default_scope`
  `pro`/`perso` → NULL; replace `scope_valid`, `domain_scope`, and `memory_import_rows` (carrying the 0014, 0016 and
  0017 changes). Delete `orch/scope.ts`; `isScope` and `projectScope` move into `orch/routing.ts`.
  `resolveRouteTarget` accepts `main`, `project:<name>` or a bare project name. `cli/source.ts`: `route set
  <conversation> main|project:<name>`; `source add --scope` accepts `project:<name>` only. `gate/sources.ts`
  `ScopeValue` and `core/agents.ts` `AgentDef.scope` follow. `fixtures/synthetic/world/routing.json`.
- **Tests.** `source.test.ts` (`route set` accepts `main`, a project and `mute`; refuses `pro`), the route tests of
  `orch.pipeline.test.ts`, `migrate.test.ts` (backfill), `memory.ops.test.ts` (an export with `pro` imports as
  `main`).
- **Docs.** ARCHITECTURE §7.5; MEMORY §8.7; INTERFACE (routes).
- **D.** D-326: scopes `main | project:<slug>`; amends D-261.

### 3. Inbound sessions replace cases on the dispatch path

- **Changes.** New `orch/inbound.ts`: `inboundStage(deps, eventId, signal)` (A4, A5), its seed (the item, the
  Q-reader's reading with deadlines resolved by `resolveDeadline`, `suggestedTier`, the conversation from
  `threadMessages`, what an earlier attempt did), and `stoppedByHalt` (A6). `orch/stages.ts` `qreadStage` enqueues
  `inbound` (`event:<id>:inbound`) instead of `case.open`; `proposalTier` moves here (A8). `orch/jobs.ts`: task
  `inbound`; `orch/start.ts`: its handler, in `BACKGROUND_TASKS`. `orch/ports.ts` `AgentRunPurpose` and
  `harness/prompt.ts` `BACKGROUND_PURPOSE` gain `inbound`. `gate/registry.ts` `ActionSpec.threadKey`, implemented by
  the four send types; `propose` stores it (A7). `orch/brief.ts` `briefTap`: `[handle]` enqueues `inbound`.
  `orch/heartbeat.ts`: digest v2 without `cases` and `proposals`, with `stopped`. `harness/fixture.ts`:
  `agentRunScript` (a list of MCP tool calls, then the final text), run over the real MCP endpoint with the code
  `runFixture` uses. `cases.ts` and its handlers stay registered but nothing enqueues them: the case and consult
  crash points are no longer reachable, so the crash test's "every point is reached" check gets an explicit
  `RETIRING` list, emptied by commits 4 and 5. The scenarios' `cos` and `writer` cassettes are deleted here (an
  unused cassette fails a replay).
- **Tests.** New `inbound.test.ts`: one session per event; two messages on one thread run in order and the second is
  a no-op when the first saw it; a crashed session re-runs once and its seed lists the first attempt's effects; a
  halted one never re-runs and is listed. Scenarios `main-flow`, `s-stale`, `s-audit`, `s-halt` and `s-focus` re-cut
  on inbound sessions (the reply through `action_submit` until commit 7); `s-stale` asserts the queued send dies and
  the follow-up's session sends once. `test/support/crash-flow.ts` and `crash.test.ts` re-cut on Q-read → inbound →
  outbox (both executor paths); `core/crash.ts` gains `orch.inbound.after_run`.
- **Docs.** ARCHITECTURE §7.6 (dispatch), §7.8 (replaced by "Inbound sessions"); ROADMAP §15.1 scenarios;
  `fixtures/scenarios/README.md`.
- **D.** D-327: inbound sessions (A3 to A5, A7); amends D-281 for the re-run. D-328: what a halt stopped is listed,
  never restarted by code; replaces D-198's paused-cases card.

### 4. Delete the case pipeline

- **Changes.** Whole files deleted: `orch/cases.ts`, `orch/outcomes.ts`, `runner/steps/cos.ts`,
  `cockpit/control.ts`, `system/agents/cos.md`, and `system/agents/checker.md` (no step runs it and it is not in the
  issue's catalogue). Removed from the files that stay:
  - `orch/control.ts`: `syncControl`, `restartCase`, `closeCase`, `pausedCases`, `PRE_PROPOSAL` (`HALT_TASKS`,
    `PAUSE_TASKS`, `claimableTasks` and `setAgentStatus` stay);
  - `orch/support.ts`: `CaseState`, `transitionCase`, `NextJob`, `cardLine`, `StepRunSpec.caseId`, the `cos` entry
    of `STEP_CRASH`;
  - `orch/agenttools.ts`: `caseGet`, `caseUpdate`, `closeSilently`; `gate/mcp.ts`: `case_get`, `case_update`;
  - `gate/gateway.ts`: `ProposeInput.caseId`, `seen` and `content`, `newerUnseen`, the `content_specs` insert,
    `OpenSessionInput.caseId`; `invalidateByInboundTx` compares with `p.created_at`;
  - `gate/control.ts`: `cancelCaseConsults`; `orch/jobs.ts`: tasks `case.open`, `consult`, `cos.case`, `draft`,
    `propose`, `notify`; `orch/start.ts`: their handlers, `syncCases`, `lateConsultTick`, `outcomeTick`, and
    `consult` in `SESSION_TASKS`; `orch/ports.ts` and `runner/ports.ts`: `CosStep`, `CosCaseInput`;
  - `core/protocol.ts`: `CosCaseOutput`, `ContentSpec`, `CardLine`; `core/crash.ts`: the eleven points of
    `cases.ts` (case, consult stage, CoS step, propose, outcome, recheck);
  - `cli/control.ts` (`case`), `cli/trace.ts` (case roots and rows), `cli/replay/expect.ts` and `scenario.ts`
    (`CaseCheck`), `cockpit/cockpit.ts` (`onCaseControl`), `ops/backup.ts` `COUNTED_TABLES`;
  - `system/models.yaml` routes `cos` and `checker`, with `runner/models.ts` `STEP_ROUTES` and `RouteNeeds`.

  Migration `0031_no_cases.sql`, contracting: drop `cases`, `case_transitions`, `case_state_edges`, `content_specs`
  and the `case_id` columns of `sessions`, `proposals` and `commitments`; retire agent `cos`; replace `forget_scope`
  and `memory_forget` so that an event reaches what it produced through `runs.trigger_ref` → the run's session →
  proposals, actions and executions, instead of through its case.
- **Tests.** Delete `outcomes.test.ts`, `cockpit.control.test.ts` and the case parts of `orch.pipeline.test.ts`,
  `control.test.ts`, `crash.recovery.test.ts`, `trace.test.ts`. `forget.test.ts`: forgetting an event erases the
  text of the send its inbound session made. A guard test greps `sbrain/src` and `system/` for `cos`, `case.open`,
  `lead:pro`, `lead:perso` (acceptance 1, with commit 5).
- **Docs.** ARCHITECTURE §7.8, §13.2 (crash points); ACTIONS §9.5 (newer inbound), §9.8 (halt); INTERFACE §11.2
  (kinds `proposal`, `paused_cases`, `done`, `consult_late` no longer written).
- **D.** D-329: the case pipeline is deleted; supersedes D-52, D-198, D-258 (the `done` report), D-259 (the `seen`
  check), D-263.

### 5. Delete consults

- **Changes.** Delete `gate/consult.ts`, `serve/consulter.ts`, `harness/lead.ts` (`runLead`; `driverFor` and the
  `LeadEngine` type move to `harness/driver.ts`). `harness/fixture.ts`: `runFixture`, `reply`, `CONSULT_TOOLS`.
  `harness/prompt.ts`: `leadSystemAppend`, `leadUserPrompt`, the consult line of `TOOL_LINES`. `gate/mcp.ts`:
  `consult_request`, `consult_reply`, `ConsultToRun`, `runConsult`, `onConsultReply`. `gate/activation.ts`
  `consultActivation`. `gate/claims.ts` `viaConsultReply`. `core/protocol.ts`: `ConsultRequest`, `ConsultReply`,
  `ConsultReplyInput`. `orch/ports.ts` `LeadConsulter`, `ConsultInput`. `orch/start.ts` `expireConsults`.
  `serve.ts` wiring. `system/agents/pl-template.md`: no consult section, `wake.consult: false`. `core/crash.ts`:
  `gate.consult_reply.after_store`. Migration `0032_no_consults.sql`,
  contracting: drop `agent_messages`.
- **Tests.** Delete `consult.test.ts`; the consult parts of `attention.test.ts`, `lanes.wire.test.ts`,
  `project.test.ts`, `trace.test.ts`, `gate.test.ts`. `gate.lifecycle.test.ts`: the tool list is `memory_search`,
  `memory_get`, `memory_propose`, `action_submit`, `mission_start`, `notify_owner`.
- **Docs.** ORGANIZATION §6 (reduced to missions and handoff); ARCHITECTURE §5.1.
- **D.** D-330: consults are deleted (A9); supersedes D-14, D-15 and the consult parts of D-277.

### 6. Writer drafts: `message_draft`

- **Changes.** Migration `0033_message_drafts.sql` (W1). New `gate/drafts.ts`: `draftMessage(sql, deps, input)`
  (slot lookup, W2; target resolution moved from `cases.ts`, W4) and the `message_draft` tool in `gate/mcp.ts`, which
  calls `AgentTools.draftMessage`; orch's hook in `orch/agenttools.ts` runs the Writer step (W3). `runner/steps/
  writer.ts`: the new `WriterStepInput`; `draftMessage`'s fallback and `StyleHints` go. `orch/ports.ts`
  `WriterInput`. `system/agents/writer.md` rewritten for a brief. `system/models.yaml`: `writer` ladder
  `[gemini-api]`; `StepPick.fallOverOnFailure` and `laneFailed` go from `orch/support.ts` (W7). Crash point
  `gate.draft.after_store`.
- **Tests.** New `drafts.test.ts`: the Writer's input holds the brief, the conversation, the people file,
  `STYLE.md` and the owner's own messages; the same call twice returns one draft and makes one Writer run; another
  brief in the same slot returns the stored draft; `redo_of` makes version 2 with the feedback; a Gemini error fails
  the call and no draft is stored; a halt refuses the call. `models.test.ts`: the `writer` route has no Anthropic
  rung. Writer cassettes of the scenarios are hand-written until commit 22 (as D-263 did).
- **Docs.** ORGANIZATION §4.2 (Writer); ARCHITECTURE §12.3; ACTIONS §9.3.
- **D.** D-331: the Writer writes from a brief; Gemini only; amends D-118, D-311.

### 7. `message_send`, draft-bound executors, newer inbound at send, crash tests

- **Changes.** `gate/drafts.ts`: `sendDraft` (W4, W6) and the `message_send` tool. `gate/slack.ts`,
  `gate/telegram.ts`, `gate/actions.ts` (`chat.send`): `draft_id` in the params and the hash check in `execute`
  (W5). `gate/mcp.ts`: `action_submit` refuses the four types and its description loses their text params.
  `orch/inbound.ts`: the seed line for a reply a newer message stopped. A `sendOutcomes` pass in `outboxTick` (W7).
  `system/agents/main.md` and `pl-template.md`: "decide what to say, ask for the draft, read it, send it or ask for
  another; never edit it". Crash point `gate.send.after_propose`.
- **Tests.** `slack.send.test.ts`, `telegram.send.test.ts`, `gate.test.ts`: a send without a draft, or whose text
  differs from the draft, is refused and nothing is posted; the posted text's hash equals `text_hash` (acceptance
  2). `crash.test.ts`: a crash at `gate.draft.after_store` and at `gate.send.after_propose`, then the re-run, sends
  the stored draft once (acceptance 3). `drafts.test.ts`: an inbound event after `seen_at` makes `message_send`
  answer `newer_inbound`, and the redo's Writer input holds the new message (acceptance 4). `agenttools.test.ts`:
  `notify_owner` and a cockpit reply make no `writer` run (acceptance 5). `slack.outbox.property.test.ts` and
  `echo-contract.test.ts` on the new params. Scenarios re-cut to `message_draft` + `message_send`.
- **Docs.** ACTIONS §9.1, §9.3, §9.5, §9.6.
- **D.** D-332: sends to people carry a Writer draft, bound by hash; the newer-inbound rule lives in the send path.
  D-333: code reports only sends that failed or are unknown.

### 8. `messages` and `knowledge/` files in `memory_search`

- **Changes.** Migration `0034_memory_search.sql`: `knowledge_files` (S2); `messages`: drop the length check, `tsv`
  over the whole text (F10). `orch/threads.ts` `appendMessage`: no slice. `gate/memory.ts`: `memorySearch` gains the
  two branches and the ranking terms (S1, S3), `memoryGet` reads a message id and a `path#section`; `MemoryScope`
  gains the session's project. New `orch/knowledge.ts`: `splitSections`, `reindex(sql, dir)`. `gate/mcp.ts`: the
  tool descriptions.
- **Tests.** New `memory.search.test.ts`: "what did we say about X" returns the owner's exact
  message (acceptance 10); a file section is found and `memory_get` returns it; a synthetic session never sees a
  real thread's message; a project session ranks its project's hits first; a 150,000-character message is stored
  whole and its last word is found. `knowledge.test.ts`: `reindex` is idempotent and follows a rename and a delete.
- **Docs.** MEMORY §8.6, §8.7.
- **D.** D-334: search covers messages and files; ranking; the `messages` caps go (amends D-319).

### 9. Memory layout; auto-memory off

- **Changes.** `harness/knowledge.ts`: `ensureKnowledgeRepo` creates `SOUL.md`, `USER.md`, `MEMORY.md` (`## Now`,
  `## Dormant`), `STYLE.md`, `notes/`, `people/`, `topics/`, `procedures/`, `research/`, `.sbrain/watermarks.json`;
  `KNOWLEDGE_DOSSIERS` goes; `ensurePersonFile` (K2). `orch/projects.ts` `addProject`: `projects/<slug>/PROJECT.md`.
  `cli/ops.ts`: `sbrain knowledge migrate` (K1). `harness/claude.ts` `sessionEnv` and `runner/claude-cli.ts`
  `claudeEnv`: auto-memory off (K3). `gate/drafts.ts`: the recipient's file by entity. `deploy/provision.sh`
  comment.
- **Tests.** `knowledge.test.ts`: a fresh directory gets the layout and one commit; an existing repository is left
  alone; `migrate` moves the two dossiers once. `harness.test.ts` and `runner.test.ts`: the env snapshot has the
  variable; the fake CLI run leaves no memory directory under the config dir for the `knowledge/` path (acceptance
  15, CI half).
- **Docs.** MEMORY §8.1, §8.2; ARCHITECTURE §5.2; `STATUS.md` live check (no auto-memory directory on the VPS).
- **D.** D-335: the layout; `knowledge/` is the only memory folder; amends D-16, D-245, D-279 (6).

### 10. Frozen pack and live tail for the main agent and inbound sessions

- **Changes.** Migration `0035_thread_pack.sql`: `threads.pack`, `pack_hash`, `pack_commit`. New `orch/pack.ts`:
  `buildPack(deps, { agent, projectId, inbound? })` returning the text and the item ids (P1, P4, P5).
  `orch/threads.ts` `openThread` stores it. `harness/claude.ts`: `LeadLaunchOptions.systemAppendFile`, written under
  `<dataDir>/packs/` (P2). `harness/prompt.ts`: `agentSessionSystemAppend` and `backgroundSystemAppend` take the
  pack and drop the mode card and directives; new `liveTail(card, directives)` (P3). `orch/ownerturn.ts`
  `leadTurnStage` and `cli/chat.ts`: the tail at the head of the turn; the manifest gains `pack_hash` and `pack`.
  `orch/inbound.ts`: its pack. `gate/portability.ts`: the thread line strips the three columns.
  `system/agents/main.md`: the continuity line.
- **Tests.** New `pack.test.ts`: the order; `MEMORY.md` whole; each project's `## Now`; notes past the watermark
  plus today's and yesterday's; an uncommitted file is not in it; thread 2 on a later day holds thread 1's turns
  while its note is missing (acceptance 6, first half). `sessions.test.ts` with the fake CLI: the file passed on
  turn 1, turn 2 and after `/mode` is byte-identical and `threads.pack_hash` does not change (acceptance 7, CI
  half); the mode card is in the user turn. `driver.test.ts` snapshots. A 300 KiB pack launches.
- **Docs.** ARCHITECTURE P7, §5.3, §5.5; `STATUS.md` live check: `cache_read_input_tokens` of a second turn within
  5 min covers the pack (acceptance 7, live half).
- **D.** D-336: frozen pack by file, live tail in the user turn; amends D-10, D-12 (directives), D-73.

### 11. One thread is one session for Leads too; handoff; `/new`

- **Changes.** Delete `harness/turn.ts`. `serve/ownerturn.ts` `turn` and `cli/chat.ts`: one path through
  `runAgentTurn` for every agent, a Lead's in its leased worktree (P6); `leadOwnerSystemAppend` takes the pack.
  `orch/pack.ts`: the Lead pack and the handoff block. Migration `0036_handoffs.sql`; `gate/mcp.ts` tool `handoff`
  and `orch/agenttools.ts` hook (P7); `orch/ownerturn.ts` `TelegramTarget.message_id` nullable for a line with no
  message to answer. `cockpit/cockpit.ts`, `cockpit/web/server.ts`, `cli/chat.ts`: `/new` (P8).
  `system/agents/pl-template.md`: memory is `knowledge/projects/<project>/`.
- **Tests.** `sessions.test.ts`: a Lead's second turn resumes; a side worktree falls back to a fresh seeded
  session. `agenttools.test.ts`: `handoff` twice in one activation writes one row; the Lead's next thread has the
  main thread's turns in its pack and consumes the row. `cockpit.topics.test.ts`: `/new` closes the thread.
- **Docs.** ARCHITECTURE §5.5, §5.6; ORGANIZATION §6.
- **D.** D-337: one thread, one engine session, every agent; amends D-12, D-273. D-338: handoff.

### 12. Recall on every turn

- **Changes.** `orch/ownerturn.ts`: `recallFor(sql, thread, text)` (P9) and the `<recalled>` block;
  `context_manifest.recalled`. `orch/inbound.ts`: recall on the item. `cli/chat.ts`: the same call.
- **Tests.** `recall.test.ts`: turn 5 of a main thread that turns to `acme-api` gets `acme-api` hits (acceptance 9);
  a hit shown on turn 2 is not shown again on turn 4; a hit already in the pack is not shown; the block comes after
  the tail and before the message; nothing to recall means no block.
- **Docs.** ARCHITECTURE §5.3; MEMORY §8.6.
- **D.** D-339: recall is code, every turn.

### 13. The commit queue and per-turn commits

- **Changes.** `orch/knowledge.ts`: `commitPaths` and the mutex (N1), `reindex` after the commit. `orch/jobs.ts`:
  task `knowledge.commit`, a worker of its own in `orch/start.ts`; it is in `PAUSE_TASKS` (an owner turn under a
  pause still gets its commit) and not in `HALT_TASKS`. `harness/driver.ts` `DriverEvent.paths` and
  `harness/claude.ts` `StreamState` (N2); the Codex driver maps `fileChange` items. `orch/ports.ts`: a turn's result
  gains `touched`; `leadTurnStage` and `inboundStage` enqueue the commit (`thread <id> turn <n>`) in the transaction
  that stores the reply. `serve.ts` `recoverOrphans`: the stale lock. Crash point `orch.commit.after_git_commit`.
- **Tests.** `knowledge.test.ts`: only the turn's paths are committed, another session's edits stay unstaged; two
  commits at once both land (acceptance 12, first half); an `index.lock` defers without spending an attempt;
  nothing to commit is a success. `crash.test.ts`: a crash after `git commit` re-runs to a no-op and the index is
  current. `halt.drill.test.ts`: a `git` child dies with the halt and no `knowledge.commit` job is claimed.
- **Docs.** ARCHITECTURE §5.2; MEMORY §8.2.
- **D.** D-340: agents edit, orch commits, one queue.

### 14. Notes at thread close; follow-ups as commitments

- **Changes.** Migration `0037_thread_notes.sql`: `threads.note_committed_at`. `core/protocol.ts`: `RecapOutput` v2
  (N3). `system/agents/recap.md`: any agent's conversation, the new fields. `orch/threads.ts` `closeThread`: the
  follow-up commitments and the `note` job in the capture transaction. New `orch/notes.ts`: `renderNote` (pure:
  "Decisions" and "Open loops" from the kept captures with claim ids, the rest from the stored output),
  `noteStage` (temp file, rename, `commitPaths`, then `note_committed_at`). Task `note`, in `PAUSE_TASKS` next to
  `thread.close`, not in `HALT_TASKS`. Crash points `orch.note.after_write`, `orch.note.after_commit`.
- **Tests.** `recap.test.ts`: the rendered note is byte-stable; a follow-up becomes one `commitments` row and is in
  the next brief (acceptance 11); a second close adds nothing. New `notes.test.ts`: two threads closed together
  give two files and two commits (acceptance 12); the next pack lists the note and drops the thread's turns
  (acceptance 6). `crash.test.ts`: both points, no duplicate file, no second commit (acceptance 13, note half).
  Recap cassettes hand-written until commit 22.
- **Docs.** ARCHITECTURE §5.7; MEMORY §8.1.
- **D.** D-341: a closed thread leaves a note; amends D-13.

### 15. Notes for inbound sessions and missions

- **Changes.** `core/protocol.ts`: `SessionNote` (N5). `orch/inbound.ts` and `orch/missions.ts`
  (`missionRunStage`): `outputSchema`, the `note` job in the transaction that stores the output; `MissionReport.
  summary` from `report`. `orch/notes.ts`: the two kinds and the project path (N4). `orch/pack.ts`: a project's
  notes in the Lead pack. `harness/fixture.ts`: a scripted run may return an object.
- **Tests.** `missions.test.ts`: a mission on `acme-api` commits `knowledge/projects/acme-api/notes/<date>/
  mission-<id>.md` and the next Lead pack lists it (acceptance 8); a Codex-pinned mission does the same on the fake
  app-server; a mission whose final message is not the object fails its note job and still reports.
  `inbound.test.ts`: one note per inbound session.
- **Docs.** ARCHITECTURE §10.1; MEMORY §8.1.
- **D.** D-342: every session leaves a note.

### 16. Rollover: threshold, part notes, lane switch, compaction log

- **Changes.** Migration `0038_thread_parts.sql`: `threads.parts`. `llmproxy/prices.ts`: window sizes;
  `llmproxy/store.ts`: `contextOf(sessionId)` (R1). `gate/settings.ts`: `rollover_ratio`. `orch/ownerturn.ts`:
  before the turn, `rolloverDue` (the ratio, or `resumableOn` false), the part note through the recap step (R2),
  `engine_session_id` cleared, and the seed (`pack`, parts, turns since the last part) as `prompts.fresh`.
  `harness/claude.ts` `StreamState`: compaction (R3). Crash point `orch.rollover.after_part`.
- **Tests.** `sessions.test.ts`: a ledger row at 61% makes the next turn a fresh session whose prompt holds the
  part note and only the later turns; at 59% it resumes; a lane switch starts fresh with no new part; in both the
  fake CLI's transcript has no compaction entry and `pack_hash` is unchanged (acceptance 14). A crash after the
  part is stored does not write a second part. A compaction line is logged and counted.
- **Docs.** ARCHITECTURE §5.5; ACTIONS §9.10 (the ratio is not a budget).
- **D.** D-343: rollover replaces D-12's rolling summary and its 85% mid-activation rotation.

### 17. The knowledge curator

- **Changes.** `system/agents/curator.md`; `system/models.yaml` route `curator` and `runner/models.ts`
  `RouteNeeds` (C2). New `orch/curator.ts`: `curatorTick` (once per owner-local night, setting `curator_time`,
  default 03:30 [ASSUMPTION]; a root with no note past its watermark gets no job), `curatorStage` (worktree, the
  session, C3, C4), `mergeWorktree` (shared with commit 20). Its prompt lists the notes to merge, the day's
  messages the owner sent (for `STYLE.md`), and the rules: small edits, `## Now` current, fronts untouched for weeks
  to `## Dormant`, superseded facts dated, contradictions under "To check", "learned about the owner" into
  `USER.md`. `orch/brief.ts`: a "To check" line read from `HEAD`. Task `curator`, in `BACKGROUND_TASKS`. Crash
  points `orch.curator.before_merge`, `orch.curator.after_merge`.
- **Tests.** New `curator.test.ts` (fixture script editing files): notes are merged, the watermark moves in the
  merge commit; no new note means no job; an edit to `SOUL.md` is undone; a conflict with a per-turn commit reruns
  once, a second one flags and leaves the watermark; a project root runs apart from the main root. `crash.test.ts`:
  a crash before the merge drops the worktree and the rerun merges once; a crash after it changes nothing
  (acceptance 13, curator half). `halt.drill.test.ts`: the session dies, nothing is merged.
- **Docs.** MEMORY §8.5; ORGANIZATION §4.2; INTERFACE §11.5.
- **D.** D-344: the curator; watermarks in git; amends D-16 (dossier merges).

### 18. Export and import of `knowledge/` and every message; forget reaches notes

- **Changes.** `gate/portability.ts`: `EXPORT_VERSION = 2`; every thread and message of the domain (F4), with the
  sessions and agents they name; the header carries the bundle's sha and `HEAD`. `cli/memory-ops.ts`: `export
  --out <dir>` writes `memory.jsonl` and `knowledge.bundle` (`git bundle create --all`); `import` verifies the sha,
  fetches the bundle into an empty or ancestor repository, then `reindex`. Migration `0039_forget_notes.sql`:
  `memory_import_rows` for version 2 (and still version 1), `memory_forget` covering `message_drafts`.
  `gate/forget.ts`: after the SQL forget, `redactNotes` replaces the lines of `notes/` that hold a forgotten
  fragment (`forget_fragments`) and commits through the queue.
- **Tests.** `memory.ops.test.ts`: export → import into an empty instance → export gives the same lines and the
  same `HEAD`; every message is there; `pack` is not; `knowledge_files` is rebuilt; a version 1 export still
  imports (acceptance 16). `forget.test.ts`: a note that quotes a forgotten message loses the line at `HEAD`; a
  draft made for it loses its text. `ops.test.ts` (backup) unchanged.
- **Docs.** MEMORY §8.8; `deploy/README.md` (restore).
- **D.** D-345: export version 2; forget reaches notes at `HEAD` (Q7).

### 19. `sources.activated_at`; history is routed to `absorb`

- **Changes.** Migration `0040_source_activation.sql` (H1): the column; backfill of real sources from the
  `_first_run` cursor, else `authorized_at`. `gate/sources.ts`: `addSource` and `listSources`; `cli/source.ts`:
  `source add --activated-at <iso>`, `source list` shows it. `orch/stages.ts` `routeStage`: `next: 'absorb'` (H2)
  and the job; `orch/jobs.ts` task `absorb`, with no handler until commit 20 (a worker claims only the tasks it has
  handlers for, so the jobs wait).
  `gate/portability.ts`: the source line. `cli/replay/scenario.ts`: a scenario may set the sim source's activation.
- **Tests.** `orch.pipeline.test.ts`: an event one second before activation gets no `qread` job, no `inbound` job
  and one `absorb` job; one second after is triaged; the owner's own old message records no commitment; an edit of
  an old message is absorbed. `source.test.ts`: a re-add keeps the date. `migrate.test.ts`: the backfill.
- **Docs.** ARCHITECTURE §7.2, §7.5, §7.6.
- **D.** D-346: history is absorbed, not triaged; supersedes the "triaged like any other" part of D-321.

### 20. The absorb pass

- **Changes.** New `orch/absorb.ts`: `absorbStage(source, conversation)` (H3): the slice after the conversation's
  watermark, the transcript written to `<dataDir>/absorb/<job>/`, `ensurePersonFile` for every sender, the session
  (agent `curator`, purpose `absorb`, `outputSchema`), `mergeWorktree`, then the commitments and asks (H5); the
  per-source `STYLE.md` job (H4). `orch/brief.ts` `selectBrief`: unanswered asks from `event_stages` stage `absorb`,
  in the first brief after the pass. Crash point `orch.absorb.after_merge`.
- **Tests.** New `absorb.test.ts` (fixture script): a conversation is absorbed oldest first; its sender has a
  `people/` file; a rerun is a no-op; a later slice starts after the watermark; no `qread` job, no proposal and no
  execution exists afterwards (acceptance 17); an ask the owner answered later is not listed; a commitment is
  inserted once. `crash.test.ts`: a crash after the merge inserts the commitments once. A second source added later
  absorbs only its own history.
- **Docs.** MEMORY §8.5; ARCHITECTURE §7.6; INTERFACE §11.5.
- **D.** D-347: the absorb pass.

### 21. Live-instance migration of the queued `qread` jobs

- **Changes.** New `cli/absorb.ts`: `sbrain absorb migrate [--dry-run] [--activated-at <iso>]`, one transaction,
  idempotent: for every queued `qread` job whose event is older than its source's activation, set the route record's
  `next` to `absorb`, delete the job, and enqueue the conversation's `absorb` job; print the counts. `sbrain absorb
  status`. `orch/control.ts`: `PAUSE_TASKS` gains `absorb` (`inbound`, `qread`, `heartbeat` and `curator` still
  wait under a pause); when the last `absorb` job of a migration ends, the pause it recorded is cleared
  (`clearPause`, actor `system:absorb`; Q6). `deploy/README.md` runbook: stop serve → `migrate` → `sbrain absorb
  migrate --dry-run` → `sbrain absorb migrate` → start serve (still paused) → the absorb pass → the pause ends →
  the first brief.
- **Tests.** `absorb.test.ts`: 3,100 queued `qread` jobs over 40 conversations become 40 `absorb` jobs and no
  `qread` job; events newer than the activation keep theirs; a second run changes nothing; under a pause the absorb
  jobs run and `qread` does not; the pause clears after the last one. `control.test.ts`: a hard halt still stops
  all of them.
- **Docs.** `deploy/README.md`; `STATUS.md` (the owner's step on the VPS) [UNVERIFIED until run there].
- **D.** D-348: the migration and the pause rule.

### 22. Evals and the live re-record

- **Changes.** `cli/replay/run.ts`: `--agents live|record` runs agent sessions on Claude Code instead of the
  fixture and records each session's tool calls and final message under `cassettes/<name>/agents/`; CI replays them
  through `agentRunScript`. New scenarios: `s-continuity` (three threads over three days: yesterday's decision used
  unprompted, a reply 50 min after an idle close, a handoff), `s-voice` (an ask from a known person answered in the
  owner's voice), `s-curator` (a week of notes), `s-absorb`. `cli/eval/`: a `voice` suite scored by a judge step
  against the owner's past messages to that person in the synthetic world (route `judge`, the other vendor than the
  Writer). Live re-record of the `writer` and `recap` cassettes and of every scenario (`--llm record --agents
  record`), with the owner's dev credentials.
- **Tests.** `replay.test.ts` runs the ten scenarios on cassettes; `eval.test.ts` the three suites. `s-curator`
  asserts the recorded tool log holds only Edit calls on existing files. The guard test on cassette models covers
  the new cassettes.
- **Docs.** ARCHITECTURE §13.2, §13.3; `fixtures/scenarios/README.md`; `evals/README.md`.
- **D.** D-349: the evals, their scores, what was recorded live.

### 23. Docs: as built

- **Changes.** `STATUS.md` (step 4b built, measured numbers, owner live checks), ROADMAP §16 row 4b and step 7
  (what moved), `AGENTS.md` project state, DECISIONS: the amended rows marked (D-10, D-12, D-13, D-16, D-245,
  D-273, D-279) and the superseded ones (D-14, D-15, D-52, D-198, D-277). The total `sbrain/src` diff stat.
- **D.** D-350: step 4b as built; the owner's answers to the questions below.

**Invariants every commit keeps:** at most once through the outbox with an idem key (now also `message_send`, one
per draft slot); `unknown` reconciled, never retried blindly (the send reconcilers are untouched); halt within a
second without the DB, with the drill extended to an inbound session, a Writer call, a `git` child, a curator and
an absorb session; nothing a halt stopped restarts by code; export → import round trip (version 2 from commit 18;
new thread columns stripped before that); every crash point in `core/crash.ts` reached by the crash flow; replay
and the crash harness never call a live model.

## Acceptance criteria → commits

| Criterion (issue order) | Commit |
|---|---|
| No CoS, Lead Pro, Lead Perso or consult; `route set` | 1, 2, 4, 5 |
| No free-text send; hash equals the draft's | 7 |
| Crash between draft and send | 7 |
| Newer inbound re-drafts | 7 |
| Messages to the owner never call the Writer | 7 |
| Thread 2 has thread 1's note or turns | 10, 14 |
| `pack_hash` stable; cache read | 10 (live half in `STATUS.md`) |
| Mission note under the project; next Lead pack | 15 |
| Turn 5 recall | 12 |
| "What did we say about X" | 8 |
| Follow-up → commitment → brief | 14 |
| Two closes, two commits, no `index.lock` error | 13, 14 |
| Crash points: note job, curator merge | 14, 17 |
| Rollover and lane switch without compaction | 16 |
| No auto-memory directory | 9 |
| Export → import | 18 |
| History never triaged, absorbed once, `people/` file | 19, 20 |
| The diff removes more than it adds | 23 (tracked from 1) |
| Evals | 22 |

## Open questions for the owner

- Q1. **GitHub text.** Issues, PR text and commit messages stay with Claude (the issue's assumption). Should text
  that a person reads on GitHub (an issue comment answering someone) go through the Writer too?
- Q2. **Telegram layout.** Default: one `Main` topic, plus General and the bot's private chat, all reaching the
  main agent; one topic per project; System. The `Pro` and `Perso` topics are removed from `telegram_topics` and
  left in the forum for the owner to delete. Where should inbound-session reports land: the `Main` topic (default)
  or a topic of their own?
- Q3. **One conversation across surfaces.** Default: one open main thread per surface, and a new thread's pack
  carries the turns of any other main thread still open (P4). The alternative is one open main thread for all
  surfaces, a larger change to `postTopicMessage` and `openAppThread`.
- Q4. **Inbound re-run.** Default: once after a crash, never after a halt (F8). The alternative is never: an ask
  whose session crashed is listed for the owner like one a halt stopped.
- Q5. **Activation date.** Default for the live sources: the `_first_run` cursor. A re-add of a revoked source sets
  a new date; a paused one keeps it. Is there a source whose date should be set by hand (`--activated-at`)?
- Q6. **End of the pause.** Default: cleared by code when the migration's last absorb job ends. The alternative is
  the owner's `/unpause` after reading the first brief.
- Q7. **Forget and git history.** A forget rewrites the note at `HEAD`; the text stays in the repository's history
  and in older bundles. Rewriting history is not in this plan (it breaks `git revert` of older commits). Wanted?
- Q8. **What a halt stopped.** Default: a list, and the owner tells the main agent what to handle. The alternative
  is a card with a button per item, as the paused-cases card had.
- Q9. **The line criterion.** The budget's margin is about 100 lines. If the diff ends up adding more than it
  removes, is a small overshoot accepted, or should the plan also delete code that is dead since D-318 (card
  rendering in `gate/gateway.ts`, the `notify` kinds no longer written), with its own decision row?
- Q10. **"Recent" unanswered asks.** Default: asks from the 30 days before activation go to the first brief
  [ASSUMPTION]; older ones are in memory only. Another window?
- Q11. **Recap cards.** Unchanged in this plan: captures are still confirmed by a card, while the curator applies
  its edits without asking. Keep both?
- Q12. **Absorb sessions and tools.** They run with full tools like every session (D-315). "Nothing is sent from
  history" holds by routing and by charter, and is tested on the scripted path; no code refuses a send from an
  absorb session. Noted here as AGENTS.md asks, not built.
- Q13. **Seen on the way.** `orch/brief.ts` cuts the brief at `BRIEF_MAX_LINES = 12` and counts what did not fit.
  A format, or a cap to remove under D-322? Not touched by this plan.

## Answers (2026-12-08)

Chosen by Claude under the owner's "fais pour le mieux" (D-324); the owner may override any of them.

- A1. GitHub text stays with Claude, the default. Only Telegram and Slack messages to people (and email when it
  exists) go through the Writer.
- A2. The default layout; inbound-session reports land in `Main`.
- A3. One open main thread per surface, the default.
- A4. Once after a crash, never after a halt, the default.
- A5. The `_first_run` cursor, the default. No source is set by hand.
- A6. Cleared by code when the last absorb job ends, the default. The owner was told the pause ends after the absorb pass.
- A7. No history rewrite.
- A8. A list, the default.
- A9. Also delete the code dead since D-318 (card rendering in `gate/gateway.ts`, unused `notify` kinds), with its
  own D-row, so the line criterion holds.
- A10. 30 days, the default.
- A11. Keep both: recap confirmation is memory truthfulness (owner-confirmation labels are on the keep list of the
  no-limits removal), not an approval of work.
- A12. An absorb run is a memory job, not an inbound session: it launches like the knowledge curator (knowledge/
  files and memory tools), so it has nothing to send with. This is the job's design, not a refusal or a permission
  check.
- A13. Keep: the brief's line count is owner-facing display formatting (keep list of the no-limits removal).
