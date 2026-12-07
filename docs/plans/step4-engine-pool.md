# Plan: ROADMAP §16 step 4, "Engine pool"

> **Done (2026-12-07).** All 18 commits are built (D-285 to D-314). Many of this plan's reserves, caps and budgets
> (L5, L11, C8, C9's session cap, W3's "off until an eval") were then removed by the owner's no-limits directive
> (D-315 to D-323): the spec and `STATUS.md` describe the code as it is now; this plan is history.

> Working plan for the implementation of step 4 (branch `engine-pool`, on top of step 2's `unblock`). Built from a code
> map by six readers and a completeness critic on 2026-12-05 (raw maps are local, not in the repo). Each commit below
> must typecheck and pass the whole suite on its own. Decisions taken while implementing get a `D-xx` row in
> `DECISIONS.md` in the same commit, numbered sequentially from **D-285**.

> **Superseded in part (D-316, 2026-12-07):** the reserves (L5: owner 0.95, event 0.95, mission 0.90,
> `SBRAIN_PLAN_SHED`), "waiting beats paying" (L6, L7, L10: plans-only routes, the step engine without the Console
> key), the API-lane dollar caps (L11: `lane_budgets`, `sbrain_spend_cap`), the per-account codex session cap (C9:
> `SBRAIN_CODEX_MAX_SESSIONS`), the disabled codex step rungs (W3) and the proxy's endpoint allowlist are removed by
> the owner's directive. A lane is now skipped only when its vendor refuses it; the text below is the original plan.

**Done when** (ROADMAP row 4): the daily brief shows each lane's headroom; a mission falls over to Codex when Claude is
at its reserve.

## Resolved questions

These were open or contradictory in the map; the defaults below follow spec v2 (efficiency first) and D-247.

**Lanes, windows and the picker**
- L1. Lane names are the spec's: `claude-a`, `claude-b`, `claude-api`, `codex`, `gemini-api`. `account` is a config
  label (`a`, `b`, a codex home name), never an email or an id.
- L2. `plan_windows` is a cache: migration 0022 drops and recreates it with PK `(lane, account, window_name)`,
  `utilization` 0..1, `resets_at`, `status`, `observed_at`. Window names are `5h` and `7d` for both vendors (Codex
  windows are mapped by `windowDurationMins`: 300 → `5h`, 10080 → `7d`). It stays out of the export and out of
  `COUNTED_TABLES`; the migration is marked contracting.
- L3. One lane configuration module (`core/lanes.ts`, `loadLanes()`) is the single source used by serve, the proxy,
  the picker, the brief and status, the poller and every CLI that today reads `claude-oauth-token` or
  `CLAUDE_CODE_OAUTH_TOKEN` (seven places). Credentials: `claude-oauth-token` (plan A, unchanged),
  `claude-oauth-token-b` (plan B), `anthropic-api-key` (claude-api), `gemini-api-key` (unchanged name, a
  billing-enabled key); dev: `SBRAIN_CRED_<NAME>` in `dev.env`. With only plan A configured, behaviour is unchanged.
  OAuth lanes set `CLAUDE_CODE_OAUTH_TOKEN`, API lanes `ANTHROPIC_API_KEY`, never both.
- L4. Plan selection (D-247 wins over §12.2's "soonest reset" for the Claude plans): among the Claude plans eligible for
  the work's priority, use the one with the **highest utilization on its binding window** (a stateless "plan in use":
  it switches only when that plan reaches the reserve or resets); ties go to config order a, b. "Soonest reset" only
  orders codex accounts.
- L5. Reserve: owner-interactive work up to 0.95, system (event) work to 0.95 (D-207, `SBRAIN_PLAN_SHED`). A mission's
  pre-flight pick uses 0.90 (new key `mission=`), so a long mission does not start at 94% and get shed mid-run. The
  proxy's hard stop stays 0.95.
- L6. Ladders are §12.3's per-route ladders (fix §12.2 to say so): `qreader`, `cos`, `recap`, `bulk`: other plan →
  `codex` step engine when enabled for that route, else defer until the reset; `lead`: other plan → `claude-api`;
  `mission_*`: other plan → `codex`; `writer`: Gemini → Opus 5.5 → the CoS plain draft. Waiting beats paying.
- L7. Which sessions may run on Codex in step 4: missions, the cross-vendor review and the heartbeat's CoS session.
  Owner turns, consults and attach stay on Claude (other plan → `claude-api` for owner turns and consults), because
  their threads resume Claude transcripts. Attach and chat use plan lanes only; when both plans are at 0.95 they say
  so.
- L8. Attribution in the proxy: `sessions.lane` (set when the session is opened, from the pick) drives admission and
  shedding; a credential fingerprint (sha256 of the bearer or `x-api-key`, computed from the loaded lanes) decides
  where plan headers are filed. A mismatch is logged (information, not a control). No new header.
- L9. Pin per conversation: `threads.engine_lane` (nullable), stripped from export in `gate/portability.ts` in the same
  commit as the migration. One `CLAUDE_CONFIG_DIR` is shared by `claude-a` and `claude-b`; a thread changes lane only
  through the fresh seeded session, never a resume across lanes.
- L10. Fallover inside an activation happens only for tool-less steps, inside the engine call (a step that was shed
  before producing output is re-run on the next lane; runStep's reuse of an ok output keeps exactly-once). Agent
  sessions and missions never re-run inside an attempted activation (D-281, D-282); they move lanes at the next
  activation. A shed or exhausted step gets `StepError` codes `shed` / `exhausted`; a job whose whole ladder is
  exhausted is deferred until `min(resets_at)`.
- L11. Dollars: `ledger.usd_micros bigint` (nullable). Caps are the owner setting `lane_budgets` (claude-api month =
  the plans' included credit [ASSUMPTION: set by the owner], day = month/10; gemini-api day $2, month $20
  [ASSUMPTION]). The proxy checks the cap at admission, before the upstream call (D-122 pattern), and answers 402
  `sbrain_spend_cap`. The Console and Cloud Billing limits are the backstop.
- L12. `runs.engine`, `runs.model` and the token columns get written, so `sbrain trace` says which lane and model
  served each run.
- L13. Effort: every Opus step and Lead quick passes `--effort medium` explicitly (the floor, D-247); Lead thorough
  keeps `high`. Adding `--effort` must not change cassette keys (the key stays v1: route, system, input, schema).

**Codex**
- C1. Hosting: one `codex app-server` stdio child per session (the official pinned binary, in sbrain's process tree,
  so halt and crash are covered with no reconcile), plus a short-lived stdio poller. This amends §10.3, §12.1 and
  ROADMAP row 4 ("daemon"). Never `codex app-server daemon start` on the VPS: the managed daemon self-updates hourly
  (verified: daemon 0.174.0 against CLI 0.173.0).
- C2. Client: dependency-free JSON-RPC over newline-delimited JSON on stdio. Responses carry no `jsonrpc` field;
  notifications carry a top-level `emittedAtMs`; unknown fields are tolerated; an unknown method answers -32600.
  Types: a trimmed, vendored closure of `codex app-server generate-ts` from the pinned version (with `bigint` rewritten
  to `number`), a `VERSION` stamp, regenerated at each bump. A fake app-server in tests speaks the real framing.
- C3. Sessions: `approvalPolicy: 'never'`, sandbox `danger-full-access`, server requests auto-accepted
  (`acceptForSession`, requested permissions granted) per D-239; elicitations declined, `requestUserInput` answered
  empty, unknown requests answered with an error, so no turn hangs. Instructions go in `developerInstructions`. The
  sbrain MCP server is given through thread config (`mcp_servers.sbrain` with `bearer_token_env_var =
  SBRAIN_SESSION_TOKEN`) [UNVERIFIED live].
- C4. The codex child env is built from an **allowlist** (PATH, HOME, SHELL, LANG, CODEX_HOME, SBRAIN_SESSION_TOKEN,
  and what the worktree needs), with a zero-tolerance test that it carries no `CLAUDE_*`, `ANTHROPIC_*`, `GEMINI_*`,
  `GOOGLE_*`, `OPENAI_API_KEY` or `CODEX_API_KEY` (D-243; ChatGPT auth, not API billing).
- C5. Halt: the app-server child is registered in `core/children.ts` and its tree is SIGKILLed on halt (within a second,
  without the DB); `turn/interrupt` is only for timeouts and aborts. The poller is registered too and never spawned
  while the sentinel exists. The driver never re-sends `turn/start` after a timeout or a lost connection: it reads
  `thread/read` / `thread/turns/list`.
- C6. Models: `gpt-6.2-sol` at effort `medium` for missions and `high` for review, `gpt-6.2-astra` allowed; validated
  against `model/list` at start. `model/rerouted` is logged as a floor event in the mission report.
- C7. Poller: every 5 minutes per configured account (merging `account/rateLimits/updated` during turns), written
  through an `llmproxy/` helper (`writers.test.ts` keeps `plan_windows` and `ledger` writers in `llmproxy/`). Status
  `rejected` when `ordinaryUsageAllowed` is false or `rateLimitReachedType` is set. A no-op when no codex account is
  configured: CI, replay and the crash harness never spawn codex.
- C8. Usage: one ledger row per codex turn (tokens from `thread/tokenUsage/updated`, lane `codex`, no dollars), written
  by the same `llmproxy/` helper. (The session-budget soft cap was removed by D-315: tokens are metered, never capped.)
- C9. Accounts: `CODEX_HOME = <dataDir>/codex/<account>`, mode 0700, signed in on the VPS with `codex login
  --device-auth` (`sbrain codex login <account>` wraps it); never copied from the laptop (refresh tokens break both
  copies). Not in restic: sign in again after a restore. Concurrent codex sessions per account are capped (default 2).
- C10. Pin: `deploy/codex/` with `package.json` and a committed lockfile for `@openai/codex@0.173.0` (integrity
  pinned), mirroring `deploy/claude/`; `provision.sh` installs it. A bump is a deploy.

**Missions and review**
- M1. A `CodingAgentDriver` interface (start or resume, turn, interrupt, events, usage, engine session id) with the
  existing Claude session code extracted behind it without behaviour change (argv and env snapshots unchanged), and a
  codex implementation.
- M2. Mission routing: the pick runs in the preparation slot, before the run row (a deferral is not an attempt); the
  engine, lane and model are pinned in the queued → running update; `MissionReport.engine` says which engine ran.
  Acceptance test: both Claude plans at the reserve, codex at 0.30 → the mission runs on the fake codex.
- M3. `mission_events`: metadata only (ids, item types, tool names, statuses, token counts), best-effort buffered
  writer, not exported, not in `COUNTED_TABLES`.
- M4. Cross-vendor review (§10.7) for every mission that committed code: a `mission.xreview` job enqueued in the same
  transaction as the mission's finish; the other vendor reviews (Codex `review/start` on the mission's base branch; a
  Claude review run with a schema when Codex authored). Skipped with a reason when the other vendor has no headroom.
  Notes go into `missions.review`, the report prompt and the topic line. Forget coverage includes `missions.review`.
  The PR comment is a step-9 outbox action.

**Writer, Q-reader and the codex step engine**
- W1. The Writer moves to the paid key and the tier below Neon only once the model id is confirmed from the API's model
  list; until then `gemini-3.5-flash-lite` stays. The containment corpus is re-run on the new model and a cassette
  model guard (as for the Q-reader) catches silent drift. Ladder: Gemini → Opus 5.5 → the CoS plain draft.
- W2. The Q-reader moves to `claude-sonnet-5-5` at effort medium when a fresh live triage eval passes: `sbrain eval all`
  exits 0 on the absolute gates (every item ran, tier accuracy ≥ 0.85, false-P0 = 0, no hallucinated quotes, since the
  Q-reader also serves extraction), and the comparison with Opus's run is printed and recorded in the D-row. The eval
  cassettes are re-recorded on Sonnet with `--llm record`; the replay scenarios' Q-reader cassettes stay Opus-recorded
  (listed in the D-row and re-recorded with the next scenario recording). A guard test checks every eval cassette's
  `usage.model` against the route's primary.
- W3. The codex step engine (`thread/start` ephemeral, read-only, with an output schema) is built last and **off** for
  every route until a lane-quality eval on recorded cases enables it (§13.3); until then steps defer at the bottom of
  the ladder.

**Brief, alerts and docs**
- B1. The brief gets a `Lanes:` line (each Claude plan and codex account: binding window %, reset time; spend this
  month for claude-api and gemini-api, against the cap when one is set). The line is omitted when there are no
  observations, so replay and selftest output stay byte-stable. The headroom read model uses the same thresholds as
  the picker. Alert 3 fires when a whole ladder is exhausted; reaching a reserve is silent (INTERFACE §11).
  `sbrain status` and `/status` show the same.
- B2. §13.5's lane-headroom history is deferred to the weekly report (a D-row).
- B3. Spec drift fixed in the docs commit: the D-243 row's amended text (no A/B role split, no per-lane config dir, no
  kimi/deepseek), the §12.2/§12.3 ladder mismatch, §10.2 profiles, §10.3 `mission_events` and the daemon wording,
  ROADMAP row 4's Writer exception, ACTIONS §9.10, INTERFACE §11.5, STATUS owner live checks (plan B token, Console
  key, paid Gemini key and model id, `codex login` on the VPS, the failover drill, halt with a Codex turn running, the
  codex plan type: the account signed in on the laptop is ChatGPT Plus).

## Commits

| # | Commit | Main files |
|---|---|---|
| 1 | models.yaml loader, effort per route, eval route override, cassette-model guard | `runner/routes.ts`, `system/models.yaml`, `cli/eval/*`, serve, runner tests |
| 2 | Migration 0022: lanes in plan_windows, ledger, sessions, threads, runs; readers follow | migration, `llmproxy/store.ts`, `gate/portability.ts`, brief, status, alerts, selftest, tests |
| 3 | Lane config and credentials: one loader; per-lane env in both Claude spawners | `core/lanes.ts`, `runner/claude-cli.ts`, `harness/claude.ts`, serve, CLIs (7 readers), `scripts/dev` |
| 4 | Proxy per lane: attribution, per-lane shedding, claude-api spend and caps | `llmproxy/*`, settings, tests |
| 5 | pickLane: pure picker plus property tests | `llmproxy/pool.ts`, tests |
| 6 | Shed outcome and the pick wired into runStep, consults, owner turns and the CLIs; runs.engine filled | `orch/support.ts`, runner engine, harness, trace, tests |
| 7 | Brief Lanes line, alert on an exhausted ladder, status and /status | brief, alerts, status, cockpit, tests |
| 8 | CodingAgentDriver interface; the Claude driver extracted with no behaviour change | `harness/*`, missions, fixture driver |
| 9 | Codex JSON-RPC client, vendored protocol types, fake app-server | `harness/codex/*`, test support |
| 10 | Codex driver: per-session stdio app-server, halt-registered, allowlist env, sbrain MCP | `harness/codex/driver.ts`, children, tests |
| 11 | Codex poller, ledger rows for codex turns, `sbrain codex login|status`, deploy pin and CODEX_HOME | `llmproxy/codex-poller.ts`, CLI, `deploy/codex/`, provision |
| 12 | Mission routing: pick and pin the engine, fall over to codex, defer when exhausted | `orch/missions.ts`, migration if needed, tests |
| 13 | Migration 0023: mission_events, missions.review, forget coverage | migration, missions, forget tests |
| 14 | Cross-vendor review job (`mission.xreview`) | missions, jobs, report prompt, tests |
| 15 | Writer on the paid Gemini key (model id only when confirmed), Opus ladder, cassette guard | `runner/gemini.ts`, models.yaml, tests |
| 16 | Codex step engine for the §12.3 step ladders, off by default | runner, models.yaml, tests |
| 17 | Q-reader to Sonnet 5.5 medium after the live triage eval | models.yaml, eval cassettes, DECISIONS |
| 18 | Docs: decision rows reconciled, as-built §10, §12, §13, ACTIONS §9.10, INTERFACE §11.5, ROADMAP, STATUS | docs |

**Invariants every commit keeps:** at-most-once through the outbox with an idem key; `unknown` reconciled, never
retried blindly; halt within a second without the DB (halt drill, now with a codex stand-in that has a setsid
grandchild); export → import round trip (new `threads` columns stripped from the export); every crash point still hit
by the crash flow; replay and the crash harness never spawn codex or need a lanes config.
