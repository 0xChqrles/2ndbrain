# M0 runtime contract (build plan for M0 + M1)

This note fixes the seams between the M0 modules so they can be built in parallel. It is kept current where the code
moved (the step-2 notes below). The spec (§7, §6, §9, §11,
§15.1, §15.6) stays the contract for behaviour; this file only fixes module boundaries, interfaces and names.
Decisions taken while building go to `DECISIONS.md` as usual. Threat model: D-113 and D-130 (no
confidentiality machinery); since spec v2, efficiency first (D-239). Synthetic world for tests and the demo; real data may flow from M0 (D-113).

## Process model (D-113)

One process, `sbrain serve`, composes the modules below with one Postgres pool. The existing unit entrypoints
(`sbrain gate|orch|cockpit|llmproxy|conn`) stay for development and tests. `serve` is built in the integration
wave; each module exposes a `start(deps): Stoppable` function so `serve` only wires them.

As built (D-153, -5): `src/serve.ts` `startServe(opts)` composes the proxy, the gate MCP endpoint, `startOrch`
with the real ports, the cockpit and one halt watcher around one shared `GateDeps`; the LeadConsulter is
`src/serve/consulter.ts` (project `repo` → mirror `<SBRAIN_MIRRORS_DIR>/<owner>/<name>` → `consultRequest` →
`prepareRepo` → `runLead` in docker → `awaitConsultReply` → `closeSession`; since step 2: `ensureWorktree` → `runLead`
on the host, D-273). `sbrain dev up` (or `scripts/dev up`)
starts Postgres, migrates, seeds the synthetic world and its repo mirror, and runs `serve` on the host. `serve` holds
a single-instance advisory lock on its database and, at boot, recovers what a dead process left in flight (jobs,
runs, sessions, open consults, `executing` executions; D-164; ARCHITECTURE.md §13.2 "Crash points").

| Module | Directory | Owns (writes) | Must not |
|---|---|---|---|
| Gate | `src/gate/` | sessions, agent_messages, proposals, actions, approvals, approval_uses, executions, audit_log, system_flags, owner_settings, sim_outbox, commitments (via executor), sources (`sbrain source add`, D-260; revocation, M3) | call a model |
| Metering proxy | `src/llmproxy/` | ledger, plan_windows | |
| Orchestrator | `src/orch/` | jobs, events, event_stages, cases, case_transitions, entities, entity_aliases, agents (definitions loaded at boot, D-275; status, M3), notifications (decision side), briefs, brief_items, runs, threads, messages, missions (D-277), heartbeats (D-281) | write gate tables (use gate functions) |
| Step runner | `src/runner/` | nothing (no DB import) | import `postgres` |
| Lead harness | `src/harness/` | nothing directly (the Lead writes through the gate's MCP endpoint) | (M0: hold sbrain credentials in the child; withdrawn by D-242: agents may read them) |
| Cockpit | `src/cockpit/`, `src/cockpit/web/` | notifications (delivery fields only), notification_feedback, the `web_*` tables (paired devices, pairing codes, push subscriptions), telegram_topics (D-279) | take message text as approval (D-121; still true in step 2) |
| Halt | `src/halt/` | the sentinel file; `system_flags` only through a gate function | |
| CLI | `src/cli/` | `sim_clock` (dev only) and `raw_inbound` for `sim` (through `conn/`) | |

## Jobs (orch)

Own table `jobs` (no graphile-worker dependency): `id bigserial`, `task text`, `payload jsonb`, `job_key text`,
`run_at`, `status queued|running|done|failed`, `attempts`, `max_attempts`, `lease_until`, `last_error`,
timestamps. A partial unique index on `job_key` where status in (queued, running) collapses pending work only
(D-72); idempotency comes from domain state (`event_stages` primary key, guarded case transitions). Claim with
`FOR UPDATE SKIP LOCKED`, lease 60 s; an expired lease is claimable again (crash recovery, #17). Handlers are
registered by task name (allowlist).

As built (`src/orch/jobs.ts`, migration 0005, D-142): leases and `run_at` use the database clock; `attempts`
fences a stale attempt; a heartbeat extends the lease while a handler runs; retries back off 1 s × 2^n (≤ 5 min);
`PermanentJobError` fails at once. `normalize` is enqueued by an `AFTER INSERT` trigger on `raw_inbound`, so
connectors (and `sbrain sim say`) only write raw rows. A state change and the job it hands the case to commit
together (`transitionCase(…, { then })`, D-168).

## Pipeline (task names)

1. `normalize {raw_id}`: connector normalizer (`sim`, `slack` = `normalizeSlack`, `telegram_user` =
   `normalizeTelegram`) → `events` row + stage; inbound messages with a thread call `gate.invalidateByInbound`.
2. `route {event_id}`: routing rules (channel → project, sender → person entity) from the synthetic world
   (`fixtures/synthetic/world/`); for real conversations, the conversation entity's `attrs.scope` / `attrs.project_id`
   set with `sbrain route set` (instance data, D-261). The prefilter drops muted conversations and the owner's own
   echo (D-262, D-264) and Telegram bots (D-265). (`system/routing.yaml` was never built.)
3. `qread {event_id}`: step `qreader` (runner) → stage result; `deadline.ts` resolves `due_text`; the triage rule
   opens a case for a request addressed to the owner.
4. `case.open` → case row, `respond_by`; forced-consult rule (technical topic + project has a Lead) →
   `consult`, else `cos.case`.
5. `consult {case_id}`: gate opens the Lead session and writes the consult request; the harness runs the Lead;
   the Lead answers with the `consult_reply` MCP tool; the reply enqueues `cos.case`.
6. `cos.case {case_id}`: step `cos` → ContentSpec + action plan → `draft`.
7. `draft {case_id}`: step `writer` (Gemini) → text.
8. `propose {case_id}`: `gate.propose` bundle (the reply: `slack.message.reply` for a Slack source, D-267, `telegram.message.send` for the owner's Telegram
   account, D-271, else the sim's `chat.send`; optional `github.issue.create` when configured; `commitment.record`) → `notify`.
9. `notify {proposal_id}`: tier rule (interrupt only for `interrupt_senders`; otherwise `decide`; M0 delivers
   immediately, batching windows are M3) → `notifications` row → cockpit `deliver()`.
10. Owner taps Approve in Telegram or the web cockpit → cockpit → `gate.approve(channel: 'telegram' | 'web')` → outbox loop executes →
    outcome: case `done`, commitment recorded.

    *Since step 2 (D-258):* step 8 approves the bundle at once and queues it (`authorization_kind = 'auto'`), there is
    no `notify` job and no card, and the outbox runs it on its next pass. Once it has finished, orch's outcome pass
    writes one `done` notification ("Replied to Alex in #runtime: …") for the next decision window. Steps 9 and 10
    happen only when the owner's `ask_actions` setting names a type in the bundle.

Timers in orch: `gate.runOutbox` (1 s), `expirePending`, `expireApprovals`, `reconcileStuck` (60 s).

As built (D-143 to -5): case jobs carry the revision they were made for (`consult|cos.case|draft
{case_id, revision}`, `propose {case_id, revision, writer_fallback}`), and a job for an older revision is a no-op.
Q-read runs for every source (the `pipelineDomains` gate went with D-260), on events under 72 h old. After every outbox pass,
sweep and invalidation, `syncCases` moves each case after its latest card; a card that died before anything ran
(S-stale, an expired approval) sends the case back to `drafting` at the next revision. So does a reply decided on
an older thread: the CoS run records the thread it saw, and the gate invalidates the proposal at birth when a newer
inbound message it never saw is already on the thread (D-259). `sbrain orch` alone runs only
`normalize` and `route` plus the timers; `serve` passes the real steps to `startOrch(deps)`.

## Orch interfaces (`src/orch/ports.ts`; implemented by the other modules)

Orch reaches models, Leads and the phone only through these, injected as `OrchDeps.steps`. Outputs are untrusted:
orch validates them with the zod schemas in `src/core/protocol.ts` and never branches on free text. Each step gets
its own gate session (`StepAuth`), opened and closed by orch; its token is what meters the call at the proxy.

```ts
interface StepAuth { sessionId: string; sessionToken: string }
interface QReader { classify(event: QReadEvent, candidates: QReadCandidates, auth: StepAuth): Promise<QReadOutput> }   // runner
interface LeadConsulter { consult(input: ConsultInput): Promise<ConsultOutcome> }                                    // gate + harness
interface CosStep { caseStep(input: CosCaseInput, auth: StepAuth): Promise<CosCaseOutput> }                           // runner
interface WriterStep { draft(input: WriterInput, auth: StepAuth): Promise<WriterOutput> }                              // runner
interface Notifier { deliver(n: NotificationToDeliver): Promise<void> }                                               // cockpit
type ConsultOutcome = { status: 'answered'; reply: JsonObject; messageId: string | null } | { status: 'timed_out' }
  | { status: 'failed'; reason: string }
```

- **QReader**: `QReadOutput` (`v`, `kind`, `topic`, `project`, `project_confidence`, `people`, `asks[{text, quote,
  explicitness, addressee_hint, due_text}]`, `commitments[{who, to_owner, text, due_text, quote}]`,
  `claimed_urgency`, `gist`). `qreadSchemaFor(candidates)` gives the schema with `project`/`people` as enums of the
  candidate ids, for structured output. Orch drops every ask or commitment whose quote is not in the text.
- **LeadConsulter**: `ConsultInput` carries the case, the Lead (`pl:<project>`), the CoS session it is made for
  (`fromSessionId`, for `agent_messages.from_session`), a `ConsultRequest`, a deadline and an `AbortSignal`. The
  implementation opens the Lead session, writes the request, runs the Lead (which answers with `consult_reply`) and
  resolves with the stored reply: `gate.consultRequest({ fromSessionId, toAgent: leadAgent, caseId, request })` →
  `runLead` with the callee token → `gate.awaitConsultReply` → `{ status: 'answered', reply: ConsultReply }` (D-137).
  Orch blocks the `consult` job until then (lease kept by heartbeat) and enqueues `cos.case` itself, so
  `McpDeps.onConsultReply` is not needed in M0; a reply that lands after orch gave up is ignored until the S-async
  hold (M3). The parent CoS session carries the D-140 case-tree budget (400k).
- **Halt:** while halted, `syncCases` does not start rechecks for the bundles the halt revoked (D-136); they start
  after the resume, and the owner approves the new card on purpose. *Since D-258 (plan G6):* the halt cancels the
  bundle's queued members (`cancelled:halted`), whether asked or auto, and the case parks `halted`, then `paused` at the
  resume; the owner restarts it (D-198).
- **CosStep**: `CosCaseInput` (case, project, sender, ask, resolved deadline, `respondBy`, thread, consult reply or why
  there was none, `recheck`, `githubRepo`) → `CosCaseOutput` (`decision: propose|no_action`, the three card lines,
  a `ContentSpec` with `commitments[{what, due_text, use_ask_deadline}]` and `plain_draft`, optional `issue`).
- **WriterStep**: `{ caseId, revision, spec, thread }` → `{ v: 1, text }`. Two failures → the CoS's `plain_draft`
  (since D-311 a Gemini failure first falls over to Opus 5.5 on a plan in the same run; a `draft_rejected` does not).
- **Notifier**: `{ id, proposalId, caseId, kind: 'proposal', tier }`, `id` being the `notifications` row orch wrote; the
  cockpit records `delivered_at` / `telegram_msg_id` on it. Called again while `delivered_at` is null.

## Step runner (`src/runner/`)

```ts
interface StepSpec<O> { agent: 'qreader' | 'cos' | 'writer'; route: string; system: string; input: unknown; output: z.ZodType<O> }
interface StepEngine { run<O>(spec: StepSpec<O>, auth: { sessionToken: string }): Promise<{ output: O; usage?: unknown }> }
```

Engines: `claude-cli` (tool-less `claude -p`, `--tools ""`, `--json-schema`, `--output-format json`,
`--setting-sources ""`, `--strict-mcp-config`, `--no-session-persistence`, empty temp cwd, D-99 env, base URL =
the metering proxy, `ANTHROPIC_CUSTOM_HEADERS=x-sbrain-session: <token>`), `gemini` (HTTP to the metering
proxy's Google route, which holds the key and meters), `cassette` (recorded step traffic keyed by a stable
hash; a miss fails closed, D-74) and `fake` (scripted, for tests). Output is zod-validated; one retry on invalid.

As built (D-146 to -3), imported from `src/runner/index.ts`:

- `createRoutedEngine({ anthropic: createClaudeCliEngine({ proxyUrl, oauthToken }), google: createGeminiEngine({ proxyUrl }) })`
  is the live engine; `createCassetteEngine({ dir, mode: 'replay' | 'record' | 'update', inner? })` wraps it.
  Routes, exact model ids and efforts are data in `system/models.yaml`, read by `src/runner/models.ts` (D-285;
  M0: `qreader` Haiku 5.5, `cos` Sonnet 5.5; since D-237 Opus 5.5 on every Anthropic route, at an explicit
  `--effort medium` since D-285; `writer` `gemini-4-hydrogen` at thinking low on the paid key, no retry model,
  then Opus 5.5 medium on a plan when Gemini refuses or fails, D-311). `serve` reads `<systemDir>/models.yaml` and
  stops (exit 78) on a file that does not load or lacks a route the code runs (D-286). With a codex account, serve
  adds `openai: createCodexStepEngine(...)` (`src/runner/codex.ts`, D-312): a step on a codex rung runs one ephemeral,
  read-only Codex thread per attempt with the step schema as `outputSchema`; every step route's codex rung is
  `enabled: false` until its lane-quality eval, so none runs yet.
- **Orch's ports:** `createStepPorts(engine, { systemDir?, style? }) → { qreader: QReader, cos: CosStep, writer:
  WriterStep }` (`src/runner/ports.ts`) is what `serve` passes as orch's `steps`. The Writer adapter runs the draft
  check (commitment lexicon, weekday names) with one retry and throws `draft_rejected` when the second draft is
  still flagged; orch then uses `content_spec.plain_draft`. Schemas are orch's, in `src/core/protocol.ts`.
- Lower level: `qreaderStep(event, candidates)`, `cosCaseStep(input)`, `writeChecked(engine, { spec, thread,
  style? }, auth)` and `draftMessage(...)` (the same plus the plain-draft fallback, for the CLI and tests).
- `StepError.code`: `invalid_output`, `draft_rejected`, `timeout`, `killed`, `halted`, `upstream` (with `status`),
  `cassette_miss`, `input_too_large`, `engine`. `isStop(e)` is true for `halted`, `killed` and `cassette_miss`:
  stop the job, don't degrade.
- Google route: `POST <proxy>/google/v1beta/models/<gemini model>:generateContent` with `x-sbrain-session`.
- Main-flow cassettes: `fixtures/synthetic/cassettes/steps/`, inputs in `fixtures/synthetic/steps/main-flow.json`,
  chain and recording command in `sbrain/test/runner.mainflow.test.ts`.

## Lead harness (`src/harness/`)

`runLead({ agentId, charter, sessionToken, mcpUrl, cwd, branch?, question, engine, timeoutMs, mode?, want?, why?, repoCommit? })`
→ `LeadResult { status: replied|no_reply|timeout|failed, replyMessageId, … }`, with engines `claude-cli` (Claude Code
on the host with full tools, `--permission-mode bypassPermissions` and the sbrain MCP server; step 2, D-273) and
`fixture` (deterministic, CI, D-74: calls `consult_reply` through the real MCP endpoint). `ensureWorktree({ base, dir,
branch })` gives the Lead its persistent writable worktree (`leadWorkspace`: `worktrees/lead/<project>`, branch
`lead/<project>`). `charter` is the Lead's L0 from its definition (`sessionCharter`, `src/core/agents.ts`:
`system/agents/pl-template.md` with the project's name; D-275), first in the appended system prompt. *(M0 shipped a read-only checkout and a three-tool allowlist in the `agent-image` container; both
were removed in step 2.)* The MCP endpoint is
`src/gate/mcp.ts` (`createMcpServer(deps)`; streamable HTTP, JSON-RPC: `initialize`, `tools/list`, `tools/call`),
authenticated by the session bearer token; M0 tools: `consult_reply`, `memory_search` (FTS over events,
read-only), `memory_get`. The consult step in orch: `gate.consultRequest(...)` (bounds, mints the callee session,
writes `consult.request`) → `runLead` with `callee.token` → the reply lands through MCP (`McpDeps.onConsultReply`
fires; `gate.awaitConsultReply` reads it) → `closeSession(callee)`. Decisions D-137 to -4.

## Cockpit (`src/cockpit/`)

Telegram Bot API over `fetch` (no dependency), long polling. `deliver(notification)` sends the card text from
`gate.getCard` with inline buttons; `callback_data` = `v1:<a|r|n>:<proposal id hex>:<rendered_hash first 8 hex>`.
Checks: `from.id` = owner, chat = the private chat; callbacks only (D-121). After a decision the card is edited
to show the outcome. Commands: `/halt`, `/status`. *Since step 2 (D-279, D-280):* the chat may also be the forum
supergroup `SBRAIN_TELEGRAM_FORUM_CHAT_ID`, with one topic per agent; `/halt` is parsed before any topic lookup; the
owner's other text in a topic is a `lead.turn` of that agent (outside any topic: the CoS), answered in place by a
`telegram.reply` job.
As built (D-133 to -3):

```ts
// src/cockpit/cockpit.ts
deliver(deps: DeliverDeps, notificationId: string): Promise<DeliverResult>          // DeliverDeps = { sql, gate, api, ownerChatId, now?, log? }
startCockpit(deps: CockpitDeps): { ready: Promise<void>; deliver(id): Promise<DeliverResult>; stop(): Promise<void> }
// src/cockpit/render.ts
renderTelegramCard(card: { text: string; renderedHash: string }, proposalId: string, opts?): TelegramOutgoing[]
// src/cockpit/telegram.ts
telegramBotApi({ token, baseUrl?, fetch? }): TelegramApi
```

Orch's `notify` step inserts the `notifications` row (proposal, tier) and calls `deliver(deps, id)`. A send failure
throws, so the job retries; a delivered row is never sent again. The cockpit's `GateDeps` must use the same `timeZone`
as the proposer, or the re-rendered card won't match its `rendered_hash` and the gate withdraws it.

## Halt (`src/halt/`)

`sbrain halt` and `/halt`: write the sentinel first, then the `system_flags` row through a gate function, then
kill every registered child process (runner and harness register their children) within 1 s. The proxy already
refuses on the sentinel, with `403 permission_error` "sbrain: halted" (not 503, which Claude Code kept retrying for
90 s in a live probe; D-148). `sbrain resume --confirm` clears both (CLI only).
As built (D-136): `src/halt/` exports `haltAll(deps, {actor, reason})`, `resumeAll(...)`,
`haltSentinelPath(env)` and `startHaltWatcher({ sentinel, killAll?, log? })`; `src/gate/halt.ts` exports `setHalt` /
`clearHalt`; `src/core/children.ts` exports `register(child)` / `killAll()`. Runner and harness `register()` every child
they spawn; `serve` starts one `startHaltWatcher` and passes `haltSentinel` to the proxy and to `GateDeps`.

## Trace (`src/cli/trace.ts`)

`sbrain trace <id> [--json] [--full]` (D-149): read-only (a `read only` transaction), so any module's rows can
be traced without a write path. `resolveTraceId(db, input)` → `{kind, id}` or an error; `collectTrace(db, root, {full})`
→ `Trace` (`{v: 1, root, full, scope, entries[{at, kind, id, summary, data}], totals}`); `renderTrace(trace)` → lines.
Entries are ordered by the database clock (uuidv7 id time or a `now()` column), never by sim-clock columns, so modules
that add rows should keep uuidv7 ids (or a `now()` timestamp) on them for the trace to place them.

## Clock

`core/clock.ts`: `now()` = wall clock, or in dev the `sim_clock` offset (`sbrain sim clock +3h`), so the demo
can fast-forward. Modules take `now` as a dependency; tests inject it. As built: `core/clock.ts` is pure
(`wallClock`, `OffsetClock`, `parseOffset`), so the runner may import it; `startOrch({ simClock })` refreshes the
offset from `sim_clock` every outbox tick in dev, and the CLI writes the row. `serve` should pass the same
`clock.now` to orch and to the gate's `GateDeps.now`.

## Numbering while building in parallel

Migrations: orch `0005_orch.sql`, cockpit `0006_cockpit.sql`, harness `0007_harness.sql` (only if needed).
New decisions are written as `D-TBD-<module>-<n>` and renumbered on merge. `STATUS.md` is updated on merge only.

## M3 additions (as built; D-184 to D-209)

- **Notifier** (`src/orch/notifier.ts`): `notify(input)` decides and writes every bot message (`notifications`: tier,
  delivery `now|window|held|collapsed|brief|log`, `deliver_at`, reason, badges); `deliverDue` runs on every outbox
  tick and hands due rows to the `Notifier` port, which now returns `sent | already_delivered | skipped | unavailable`.
  `notifyStage` and `thread.close` go through it; the brief, the paused-cases card, system alerts and late consult
  replies too. Serve's notifier is the Telegram cockpit wrapped by web push (`web.wrap`).
- **Outbox tick order:** `runOutbox` → `lateConsultTick` (S-async) → `syncCases` → `syncControl` (halt → `halted`,
  resume → `paused`) → `deliverDue`. The sweep adds `briefTick` (once per owner-local day at `brief_time`).
- **Tasks:** `lead.turn {thread_id, message_id}` (a cockpit conversation's turn; `telegram` for a Telegram turn) and
  `telegram.reply {thread_id, message_id, telegram}` (that turn's stored reply, pushed until Telegram takes it, D-280),
  `cos.heartbeat {heartbeat_id}` (a heartbeat whose digest had something new wakes the CoS), `mission.run {mission_id}`
  (a mission's session, queued by `mission_start`, 3 attempts) and `mission.report {mission_id}` (the owning agent
  reviews the report) (D-281, D-282).
- **Workers:** the pipeline's (`concurrency`, default 2) runs every other task; `mission.run` has its own
  (`missionConcurrency`, default 2) and `cos.heartbeat` and `mission.report` share a third (`backgroundConcurrency`,
  default 2), so a session of up to an hour or ten minutes never holds a pipeline slot (D-281, D-282); `lead.turn`
  and `consult` share a fourth (`sessionConcurrency`, default 3, D-284). Background sessions get the job's
  lease-lost signal, which kills them.
- **Heartbeat timer:** `sbrain serve` only, every 60 s (`heartbeatMs`); off in tests, the replay, crash runs and `sbrain
  orch` alone. It writes a `heartbeats` row once `heartbeat_minutes` have passed (D-281). The minute sweep also ends
  missions whose job ended without ending them (D-282).
  Claims put owner tasks first (`lead.turn`, `telegram.reply`, `thread.close`); a worker `taskFilter` narrows claims under a pause or a halt; `DeferJobError`
  requeues without spending an attempt (a paused agent, a step a halt stopped).
- **Consulter:** orch waits until its deadline; the Lead may run on in the background until its session ends (deadline
  plus the gate's margin), so a late reply still lands.
- **Route:** no per-sender Q-read quota since D-321 (old rows may still read `next: sender_quota`).
