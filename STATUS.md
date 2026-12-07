# Status

_Last updated: 2026-12-05 (spec v2; §16 step 2 "Unblock" built, waiting for the owner's live checks; next: step 3)_

## Phase: M0–M4 built (MVP) → spec v2, efficiency first (2026-12-04) → §16 step 2 "Unblock" built → step 3 "Real VPS"

> **2026-12-04, owner pivot (D-239 to D-246).** The system is efficiency first, not security first: agents have
> every capability the owner has (full tools, root-level access, credentials, the payment card), act without approval
> unless an owner rule says `ask`, use every channel and every subscription. New organization: a conversational CoS,
> **Lead Pro**, **Lead Perso** and one Lead per project over one shared memory. No OpenClaw, no Hermes: sbrain keeps
> the brain and adopts the hands. The brief has a dated owner addendum that wins over its original text; the spec is
> rewritten (v2), v1.1 is archived in `docs/design-history/spec-v1.1/`, `SECURITY.md` became `ACTIONS.md`. The
> research behind it is `docs/research/stack-pivot.md`. Everything below the step-2 section is history up to v1.1
> unless it says otherwise.

**Next: `ROADMAP.md` §16 step 3, "Real VPS"** (owner, about a day): provision the VPS (Q4), Tailscale, deploy
(`deploy/README.md`), so sbrain runs with the laptop closed. Most of the live checks below are easiest to run there,
on the real accounts. Then step 4, the engine pool.

### Step 2, "Unblock" (built 2026-12-05 on branch `unblock`; plan `docs/plans/step2-unblock.md`; D-249 to D-284)

**What it built** (the plan's 18 commits plus their review-fix commits, each green on its own; migrations
0014 to 0021):

- **v1.1 controls deleted:** the harness contract test and its CI job, `boundaries.test.ts`, the policy property
  tests, the injection red-team scenarios (R2, R3, R4, R8) and triage items t-13 to t-20, URL defanging, the
  Telegram lock and the money ban (D-249 to D-255). The gate evaluates halt → schema → execute: no session
  capabilities, tiers, `policy_rev`, step-up, known recipients or integrity labels (D-256, D-257).
- **Actions run by default:** a proposal or an agent's `action_submit` is queued in the outbox at once
  (`authorization_kind = 'auto'`, a stable idem key); no approval cards at all since D-318 (no `ask`, no
  `ask_actions`, no containment check of the text). Each auto reply sends a "what was done" line; a reconcile `not_sent` goes back to the CoS; a halt cancels
  queued actions and nothing queued before it runs after a resume (D-258, D-259).
- **Every real source is triaged** (no `pipelineDomains` default, no `directions` check, no unverified-sender floor),
  with a `scope` (`pro`, `perso`, `project:<slug>`) on events, cases, claims, commitments and threads; muted
  conversations, the owner's own echo (also for an `unknown` send) and Telegram bots are dropped before Q-read; the
  forced consult needs no stakeholder; `sbrain source add|list` and `sbrain route set|clear|mute|unmute|list` replace
  SQL (D-260 to D-266).
- **Slack sends as the owner:** `slack.message.send|reply`, `slack.reaction.add` over plain `fetch`, idem key in
  `client_msg_id` and a `metadata` marker, reconcile by the capture stream then history after a settling window, a
  case answered in the ask's thread (D-267, D-268).
- **The Telegram account on mtcute** (GramJS removed, the read-only guard gone, the GramJS session converted in
  memory, the stored payload unchanged) and **sends as the owner:** `telegram.message.send` with `random_id` from the
  idem key, reconcile by lookup, to any chat the account resolves, no send cap (D-269 to D-272, D-318).
- **Agent sessions with full tools:** Lead consults, `chat`, cockpit conversations, `attach`, the CoS, missions and
  heartbeat wakes run Claude Code on the host (`bypassPermissions`, the owner's settings, sbrain's MCP server), each
  project Lead in a persistent worktree on `lead/<project>`; the agent container is gone; the `sbrain` user is a
  sudoer; halt kills each session's process tree, sudo children included (D-273, D-274).
- **Agents as data:** definitions load from `system/agents/*.md` at serve boot; v2 charters; tool-holding agents ask
  the owner before any purchase with the card (D-275, D-276).
- **The CoS, Lead Pro and Lead Perso hold resumable conversations** (cockpit and `sbrain chat cos|lead:pro|lead:perso`);
  every agent session gets `consult_request` (any Lead), `mission_start`, `notify_owner`, `action_submit`,
  `case_get`, `case_update` and the memory tools; effecting tools run once per activation (D-277, D-278).
- **Telegram topics:** one forum with a topic per agent and System (`sbrain topics setup`); the owner's text in a
  topic is a turn of that agent, answered in place; `/halt` comes before any topic lookup; the forum is muted for
  triage; `<instance>/knowledge` is a git repository with `pro/` and `perso/` (D-279, D-280).
- **Heartbeat and missions:** the CoS heartbeat (serve only, every 45 min outside quiet hours) wakes the CoS when its
  SQL digest has something new; `mission_start` runs one session in its own worktree or scratch directory, in its own
  topic, reporting to the owning agent, which reviews it (D-281, D-282).
- **Final review fixes** (D-284): only the owner restarts what a halt stopped (owner turns, paused cases, missions);
  a heartbeat wake that never finished is no dedup reference; a revoked session tree closes its case instead of
  re-proposing; the G5 retry happens once per case; a halt refused inside an executor parks the case; forget covers
  heartbeats, missions and agent notifications (0021); backfilled asks and edits never auto-reply; first-seen senders
  are named; Lead Perso works in the personal domain; owner turns and consults have their own worker; serve picks up
  new sources; `source add` reads the Slack account from `auth.test`.

**Measured from the code (2026-12-05, `node:24` against Postgres 18; D-283):**

| | |
|---|---|
| Test suite | typecheck clean; 63 test files, **984 tests passed**, 5 skipped (need `pg_dump`/restic or a TTY for `attach`), 3 todo |
| Replay scenarios | **7** on cassettes: main-flow, s-stale, s-audit, s-own, s-halt, s-focus, r9-flood (was 12; R2, R3, R4, R8 deleted; s-async and s-async-ask deleted by D-317: orch waits for the Lead; the containment corpus that kept their recordings is gone, D-318; s-focus
re-cut on done notifications, D-318). s-audit and r9-flood run on hand-written CoS/Writer cassettes until re-recorded (D-263), and S-focus's revision-0 CoS cassette is hand-written (D-317) |
| Crash points | **33** points (`core/crash.ts`), **77** crash scenarios over three flows (auto reply, asked card, S-stale follow-up) plus 3 checks; every point is reached |
| Halt drill | DB stopped: everything stops within 1 s of the sentinel; serve SIGSTOPped: the CLI returns at once and everything stops within 1 s of SIGCONT; nothing queued runs, then or after the resume |
| Evals | triage **32** items (tier accuracy 0.969, 31/32, false-P0 0, on the recorded cassettes); extraction **60** items (P/R 1.0, no hallucinated quote, D-238) |
| Containment corpus | 17 recorded Writer drafts, 12 CoS specs: 20 clean, 9 refused (D-266) |
| Surfaces | 10 MCP tools; 7 registered action types (`chat.send`, `commitment.record`, `github.issue.create`, `slack.message.send`, `slack.message.reply`, `slack.reaction.add`, `telegram.message.send`) |

**Owner live checks still needed** (everything above ran against mocks, a scripted Slack, a scripted Telegram account
and recorded models; no live Slack, Telegram or Claude run was available) [UNVERIFIED]:

- *The step's done-when:* a real Slack message triaged and answered by the CoS from your account; you talking to Lead
  Perso in its topic (ROADMAP §16 step 2).
- *Slack:* reinstall the app from `deploy/slack/manifest.yaml` (it needs `chat:write` and the reactions scopes) and
  register it with `sbrain source add`; a real ask answered in its thread (channel) or top level (DM), and its echo
  routed `own_echo` (D-267); whether user-token posts keep `client_msg_id` and the `metadata` marker in events and
  history (until then reconcile matches on owner + text, D-267); how Slack stores a post's bare URLs, links and
  escaped `&`, `<`, `>`, which the text match depends on (D-264, D-268); group DMs (`mpim`) triaged end to end (D-260).
- *Telegram account:* the first mtcute start on the real session, attended, with every GramJS client stopped first
  (`AUTH_KEY_DUPLICATED` kills the session and needs a new `sbrain telegram login`) (D-269); read parity on it (a DM,
  a group, a forum topic, a file download), a short update for an uncached peer held until the difference arrives, a
  channel gap (`updateChannelTooLong`) starting a sweep, and a bot's DM right after a start stored with `sender_bot`
  and dropped as noise (D-265, D-270); private chats triaged end to end (D-260); a real `telegram.message.send` as a
  DM, a group reply quoting the ask and a forum-topic post, its echo routed `own_echo` (D-271); Telegram dropping a
  resend with the same `random_id`, the `messages.sendMessage` answer shapes and reconcile on the live account, and
  mtcute's 400 TIMEOUT on a slow send taken as maybe sent (D-271, D-272); the dialogs warm-up resolving a chat when
  serve runs the executor without an active `telegram_user` connector (D-271).
- *Both networks:* the own echo of a send whose outcome was `unknown`, against live senders (D-264); auto replies on
  real threads, with follow-ups grouped by `thread_key` (D-258, D-259); your MTProto account seeing the forum as
  `telegram:-100<id>` and the bot chat as `telegram:<bot id>`, so both mutes apply (D-262, D-279).
- *Cockpit and topics:* `sbrain topics setup` on a real forum (`createForumTopic`, the `can_manage_topics` field of
  `getChatMember`) (D-279); Telegram's error text for a deleted topic ("message thread not found") behind the General
  fallback, and `is_topic_message` / `message_thread_id` on replies in General (D-279); a reply delivered after a real
  Bot API outage, and the boot notice for a bad `SBRAIN_TELEGRAM_FORUM_CHAT_ID` (D-280); a mission topic created on the
  real forum (D-281); Telegram's default link previews, now on for cards and replies, and whether they make cards too
  noisy on the real cockpit (D-252).
- *Agent sessions:* the pinned CLI (2.1.332) running `bypassPermissions` headless without a prompt, and the
  `bypassPermissionsModeAccepted` key and TUI footer wording that `attach-mock-run` and `attach-tty.exp` assume
  (D-273); the CLI accepting `bypassPermissions` for the non-root `sbrain` user (it refuses it as root, D-273); the
  first-run onboarding of a fresh config dir as `sbrain` on the VPS, `sbrain lead login` on macOS
  (Keychain), and a full-scope login with Remote Control from a host session (D-273); a Lead committing and pushing on
  `lead/<project>` in a real project, with push credentials for `sbrain` (D-273); `provision.sh`'s sudoers, user and
  git-identity steps and the unit without hardening on a real Debian host, and `deploy.sh`'s stop → migrate → start
  there (D-257, D-273); a consult arriving during an `attach` landing in a side worktree, and `sbrain chat` over ssh
  killing its turn on hangup, also under sudo (D-274); a live Lead with the charter-first system prompt (D-275); the
  CoS resuming its Claude Code session across turns, the CLI failing a resume of a missing transcript before any tool
  call, a 90 s `consult_request` hold in the CLI's MCP client, and the CoS using its tools (D-277, D-278); a live
  heartbeat wake and a live mission on the `claude-cli` engine, and a lost job lease killing a live session (D-281,
  D-282).
- *Recordings:* re-record s-audit and r9-flood live (`--llm record`; their CoS/Writer cassettes are hand-written,
  D-263); re-record the cos and writer cassettes on v2 charters (`system/agents/cos.md`'s body still says the owner
  approves proposals and code checks the text, `writer.md`'s rules 1 and 2 still say code rejects extra promises:
  D-275, D-318); the triage score
  0.969 replays the earlier Opus cassettes, it is not a fresh live run (D-251, D-266).
- *Your call:* approval cards, `ask_actions`, the Telegram send cap and "existing conversations only" are gone
  (D-318): nothing waits for you before it runs, and a Telegram account that sends bursts or cold DMs may draw
  Telegram's flood limits or a ban; reinstall the Slack app for `im:write` / `mpim:write`; give serve a `github-token`
  credential for `github.issue.create`. On an existing instance, stop serve before migrating past 0014, and expect cards
  pending then with step-up or new-recipient lines to come back `card_changed` on the next tap (D-256, D-257); the
  defaults marked [ASSUMPTION]: the synthetic domain maps to `pro` (D-261), a
  Telegram reply retried for about 8 h (D-280), and a heartbeat slot missed while serve was down is not caught up
  (D-281).

**Left for later steps** (not regressions): typed "yes" answering an ask; Telegram `/resume`; `message.read`; an owner
undo for "what was done" lines; mission cancel and an `awaiting_owner` state; rotating a
resumed session at 60% of its context; the audit hash chain's removal (plan G8); the scope boost, auto-confirmation
rules and the full heartbeat digest (step 7).

### Step 4, "Engine pool" (in progress on branch `engine-pool`; plan `docs/plans/step4-engine-pool.md`; D-285 onward)

Built so far: the route table, migration 0022, the lane configuration, the proxy per lane, the picker and its wiring,
the brief's `Lanes:` line with alert 3 on an exhausted ladder, the `CodingAgentDriver` seam with the Claude driver
extracted, the Codex app-server JSON-RPC client with its vendored protocol types and a fake app-server, the Codex
driver, the codex poller with ledger rows for codex turns, `sbrain codex login|status` and the codex deploy pin,
mission routing with the codex fallover, migration 0023 with `mission_events`, `missions.review` and their forget
coverage, the cross-vendor review job, the Writer on Gemini 4 Hydrogen with its Opus fallover, the codex step engine
for the step ladders, built and off (D-285 to D-313). The full owner live-check list is gathered by the step's docs
commit (plan B3); added by commits 7 to 16 [UNVERIFIED]:

- *Lanes line and alert 3* (D-295): the brief's `Lanes:` line, `sbrain status` and `/status` on live plan headers
  (plan A and B), a codex account and a paid Gemini key; alert 3 paging once when Anthropic refuses both plans with
  no overflow lane, and resolving at the reset; `sbrain status` run as the deploy user reading the lane names (a
  credential it cannot read, or no Claude plan among the ones it can, falls back to the observed lanes, D-296).
- *Claude driver* (D-297): a mission, its report, a heartbeat and a CoS owner turn (resumed, then after a cleared
  config dir seeded fresh) on the real `claude` binary after the extraction; the argv, stdin and env are pinned by
  snapshots, but the real CLI's stream and transcripts are not exercised in CI.
- *Codex wire* (D-299): the handshake and the error framing were checked against the pinned 0.173.0 with no account;
  a signed-in turn is not (the notification sequence, server requests as Codex sends them, the notification opt-out,
  token usage). Checked with the codex driver's live run (commit 10), on the VPS after `codex login`.
- *Codex driver* (D-301), on the VPS after `codex login --device-auth`: one session through `codexDriver` (a mission
  once routing lands, commit 12): `model/list` offers gpt-6.2-sol; the sbrain MCP tools reach the gate through thread
  config `mcp_servers.sbrain` with the bearer from `SBRAIN_SESSION_TOKEN`; the env the app-server sees (`cat
  /proc/<pid>/environ`) holds no Claude, Anthropic, Gemini, Google or API-key variable; token usage per turn matches
  the account's usage page roughly; `sbrain halt` with a Codex turn
  running a shell command kills the app-server and its children within a second; when `thread/turns/list` first
  lists a turn `turn/start` accepted (D-302: an empty read-back is never trusted, the server is killed).
- *Codex accounts and poller* (D-303), on the VPS: `deploy.sh` installs the pin (`/opt/sbrain/codex/bin/codex
  --version` prints 0.173.0: the musl binary path in the platform package); `sudo sbrain codex login main` signs in with
  a device code and leaves `data/codex/main` at mode 0700 (a login left to expire leaves no `data/codex/<account>`,
  D-304); `sudo sbrain codex status` says signed in; after a serve
  restart, `plan_windows` holds `codex/main` `5h` and `7d` rows within a minute whose utilization and reset times match
  the account's usage page (this checks the `codex` bucket, the window durations 300 and 10080 and `resetsAt` in
  seconds); the brief's `Lanes:` line shows the account; during a codex turn the rows move with
  `account/rateLimits/updated`; each codex turn adds one ledger row with its session and a token total near the usage
  page's; `sudo sbrain halt` during a poll leaves no `codex app-server` running; after a restore test, the account
  signs in again.
- *Mission routing* (D-305, D-306, D-316), on the VPS with both plans and `codex/main` signed in: a mission started
  while plan A is refused by Anthropic runs on plan B (`missions.lane`, the topic's `On claude-b (…)` line, `sbrain
  trace` on the run). The failover drill: with both plans refused (to force it, set both plans' `plan_windows` rows to
  `status = 'rejected'` with a future `resets_at`; `SBRAIN_PLAN_SHED` is gone, D-316), a mission runs on codex: `missions.engine = codex`, a `codex
  app-server` in the mission's worktree, the work committed on `mission/<id>`, the run on lane `codex` with
  gpt-6.2-sol, one ledger row per turn, the report's "It ran on codex/main", the owner's review on the Console key if
  one is configured (else waiting for a plan);
  `sudo sbrain halt` during that mission kills the app-server and its shell children within a second. With the account's
  sign-in lapsed (its `account/rateLimits/read` failing), the Lanes line says `codex/main no fresh reading` within 15
  minutes and missions wait instead of failing (whether a lapsed ChatGPT sign-in fails the read rather than answering
  stale values is itself unverified). After a `sudo sbrain halt` of more than 15 minutes with both plans refused,
  alert 3 does not page `claude-plans+codex`; on `sbrain resume` the journal shows `codex_poll_after_halt`
  within seconds and a queued mission runs on codex within 5 minutes (D-307). `sbrain codex status` on the signed-in
  account shows its 5 h and weekly windows, not only an `overall` row (an `overall` row alone means the account answered
  with no window sbrain maps).
- *Mission events* (D-308), on the VPS: after a mission on a Claude plan and one on codex, `mission_events` holds, for
  each, `started` with the model, one `tool_call` per tool call with the names and item types the real engines send
  (Claude `tool_use` with `Bash`, `Edit`, `mcp__sbrain__…`; Codex `commandExecution` as `shell`, `fileChange` as
  `apply_patch`, `mcpToolCall`), `finished` with the engine's status and a `usage` row near the run's tokens; no row
  holds a command, a path or any text; `sbrain trace <mission session>` shows `tools=…` on the run line; the journal
  has no `mission_events_write_failed` or `mission_events_dropped` for a normal mission.
- *Cross-vendor review* (D-309), on the VPS with `codex/main` signed in: a code mission on a Claude plan (a brief with
  `repo`, work committed on `mission/<id>`) is followed by a `codex app-server` in its worktree that receives
  `review/start` with the base commit as `baseBranch` and no `turn/start`; Codex accepts a commit sha there (it resolves
  it with git as it does a branch) and honours `model_reasoning_effort = high` from the thread config; the
  `exitedReviewMode` text lands in `missions.review` (`status: reviewed`, `reviewer: codex`), in the topic's
  `Cross-vendor review:` line and in the owner's report run (`sbrain trace`), and the worktree is left as it was (no new
  commit, `git status` clean). The other way, with the failover drill's codex mission: a Claude session on a plan with
  `--json-schema`, whose stream-json `result` line carries `structured_output` (else the notes are its prose, `reason`
  "did not follow the schema"), stores a verdict and findings. With codex unsigned or stale, the review is `skipped`
  with `no headroom: … no_fresh_observation` and the report goes out at once. A review stopped by `sudo sbrain halt` is
  recorded `failed` after `sbrain resume`, and the report follows.
- *Writer on Gemini 4 Hydrogen* (D-311), with the paid (billing-enabled) key as `gemini-api-key`: a case's draft runs on
  `gemini-4-hydrogen` (`sbrain trace` on the writer run: `engine=gemini-api model=gemini-4-hydrogen`; the ledger row
  priced at Hydrogen's rate), so Hydrogen accepts `thinkingLevel: low` and `responseJsonSchema` and reports
  `modelVersion` `gemini-4-hydrogen` (else the cassette guard's model needs the reported id); no total timeout since D-317 (a call with no answer for 10
  min is aborted as hung).
  Re-record the scenarios (`sbrain replay all --llm record`) so the Writer cassettes are Hydrogen's (the containment
  corpus is gone, D-318), then drop the guard's
  old-route allowance in `test/models.test.ts`. The fallover: with the Gemini key revoked or the `gemini-api` day cap at
  0, a draft is written by Opus on a plan (writer run `engine=claude-a`, the journal's `step fell over to the next
  lane`), not the CoS plain draft.
- *Codex step engine* (D-312), on the VPS with `codex/main` signed in: `sudo sbrain eval triage --llm live --model
  qreader=openai/gpt-6.2-sol@medium` (and `extraction`) runs every item on codex: Codex 0.173.0 accepts the Q-reader's
  schema as `outputSchema` (no 400 on `maxLength`/`maxItems` under strict structured outputs) and its final message is
  the bare JSON object; each item's `codex app-server` exits and leaves no rollout under `data/codex/main` (ephemeral)
  and no file written in its temp cwd (`read-only`); the stored `eval_runs` row says engine `codex`, model
  `gpt-6.2-sol`. If the gates pass (every item ran, tier accuracy ≥ 0.85, false-P0 = 0, no hallucinated quotes),
  record it in a D-row (the rung is on already, D-316; a failing eval is the owner's reason to set `enabled: false`);
  with both plans refused (their `plan_windows` rows `rejected`), a triage runs on codex (`sbrain trace`: `engine=codex model=gpt-6.2-sol`,
  a ledger row on its session). At the account's usage limit, a step is `shed` and its job waits about 5 min
  (`CODEX_RETRY_MS`, D-313), then queues on the account's own reset once its rate-limit reading shows it (note the
  `codexErrorInfo` Codex reports there); no step timeout since D-317 (a turn silent for 10 min is reaped as hung).
- *No time limits* (D-317) [UNVERIFIED live]: a step's prompt reaches `claude -p` on stdin (Claude Code 2.1.332 reads
  the prompt there when `-p` is given none; a recorded triage still passes); a mission that works past an hour is not
  killed; a consult whose Lead takes 20 minutes is answered, not "Lead: no answer"; a second Telegram message while
  the agent answers gets its reply after the first one's, each in order; `/done` while it answers closes the thread
  once it has replied, with both in the recap.

### Done

- **Brief** preserved verbatim (`docs/founding-brief.md`); `VISION.md`; `REQUIREMENTS.md` (ID registry).
- **Research:** 11 deep reports from current docs and source code (the 11th, `ultracode-execution.md`, covers Claude Code ultracode as the execution plane), with 3 independent fact-check passes
  (`RESEARCH.md`, `docs/research/`). Verdict: neither Hermes Agent nor OpenClaw as the foundation; reuse specific
  components and copy specific designs.
- **Architecture:**
  - 4 competing proposals (pragmatist, security, intelligence, contrarian), scored by a 3-judge panel; a synthesis
    built on the pragmatist base.
  - Then an adversarial review by 5 critics (coverage, consistency, feasibility, red team, overbuild): 89 findings,
    all adjudicated and applied (`docs/design-history/`).
  - Result: spec **v1.1**, split across the topic docs, with **169 logged decisions** (D-01 to D-169). D-101 to D-107 record the 2026-11-29 answers on subscription use and company policy; D-108 to D-112 make it an open-source, self-hostable product (MIT, instance config outside the repo, public-alpha phase P1b).
- **Execution-plane revision (2026-11-29, D-87 to D-97):** this follows the owner's clarified model, "a lead agent on each project, and regular agents that can work on ultracode depending on the task, thus spawning subagents".
  - A mission is now **one Claude Code session**. Its mode (`code` / `deepcode` / `ultracode`) is a configuration profile, and Claude Code spawns its own subagents and workflows.
  - We no longer build `spawn_worker`, our ultracode orchestrator or a subagent catalogue.
  - Ultracode moves from P5 into P2, behind a flag.
  - An adversarial review of the revision memo was applied before the docs were edited. Its main fixes:
    - the mode is bound at the proxy;
    - relayed text is delivered verbatim (`verbatimPrompts`, `client_composed`), never as a slash command;
    - remote dispatch is denied;
    - a mode change gets a new container;
    - the review pass has reserved budget;
    - `lead_deep` has its own budget scopes;
    - Telegram can approve missions up to the mode's default cap.
- **Spike S01, harness container topology (local, 2026-11-29, $0, D-98 to D-100):** `docs/spikes/S01-harness-container.md`,
  independently re-verified. On rootful Docker (OrbStack), `--network none` + the loopback relay over a read-only
  socket-directory mount works, restarts recover, planted repo config is inert and `dontAsk` + snake_case MCP tools
  behave as specified. It changed the spec in three places:
  - the llmproxy allowlist is now written from Claude Code's observed request shape (a docs-only schema rejects every request);
  - `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` is load-bearing against direct `api.anthropic.com` traffic, plus
    `ENABLE_TOOL_SEARCH=false` and `mcpServersDelivery: 'initialize'` (token off argv), for every Claude Code session;
  - Anthropic hosts are never on a mission egress allowlist.

  Measured: cold start ≈ 0.35 s, ≈ 200 MiB steady, ≤ ~365 MiB peak, image 641 MB. R5 remains open only for the VPS part.

### Headline numbers (from `ROADMAP.md` §15) [ASSUMPTION: estimates]

| | |
|---|---|
| MVP size (after D-113) | ≈ 20–25 focused days solo-equivalent; ≈ 1–2 weeks with Claude Code implementing (ROADMAP §15.6) [ASSUMPTION] |
| Elapsed | ≈ 1–2 weeks to M0 with Claude implementing; MVP (M4) ≈ 2–3 weeks [ASSUMPTION] |
| Thinking-partner Lead usable | M2, on a real repo, also from the phone via Remote Control |
| Real data allowed | from M0 (D-113: the VPS is trusted; confidentiality is not a design goal) |
| Model spend | **Anthropic: the owner's subscription** through the unmodified Claude Code binary (D-101). Cash cost is the flat plan fee, a small Gemini/Vertex bill for the Writer, and the VPS. Budgets limit *plan-window usage*, not dollars (D-104) |
| P2 (task agents) | still ~4–5 wk, now including ultracode (saves the ~1–2 wk P5 carried for our own orchestrator) |
| Mission caps (default/max) | Become token caps on the subscription (D-104), converted from: code $10/$25, deepcode $30/$60, ultracode $80/$150 with Sonnet workflow agents. Measured locally: all-Opus workflows cost $2–43 per run, so all-Opus ultracode is likely $40–170 per mission |

### Architect's candid note

The design is sound, but it is a real side project: ~17 part-time weeks to the MVP gate. The 2026-11-29 answers
removed the two biggest external blockers. The company is supportive and the work is mostly open source (D-106),
and Claude usage runs on the subscription (D-101). The levers now:

1. **Point a read-only Lead at a real open-source work repo at M3** (D-79, widened by D-106). It is public code,
   so nothing waits on M4, and it is the cheapest daily value in the plan.
2. **Protect your own Claude Code capacity.** The system shares your plan's usage windows. D-104 sheds
   system-initiated work first. Watch the window-draw numbers from M0.
3. **Keep the manager's go-ahead on record** (one link in D-106), and ask the Slack admin early about installing an
   internal app with user-token scopes. That is the remaining practical gate for work Slack.

If two consecutive weeks of building or supervising cost more than they return, we stop and simplify. That is
risk R18, and the trigger is written down. R32 tracks the subscription-terms risk.

## Next (no owner input needed)

> **Superseded 2026-12-04:** the next steps are `ROADMAP.md` §16 (step 2 built, step 3 next; see the top of this
> page). The list below is the M0–M4 build log.

**Done (M0, walking skeleton):** schema, gate and metering proxy (#51); Telegram cockpit and kill switch (#64);
Lead runtime, gate MCP endpoint and live consult spike S05 (#65); orch core, `sbrain sim` and the synthetic world (#69);
step runner on Claude Code and the Gemini Writer (#67); `sbrain trace` (#70); `sbrain serve`, `sbrain dev up` and the
**live main flow approved from the owner's phone** on the laptop (#71, `docs/m0-demo.md`; the VPS rerun moved to M4,
D-157). Still open in M0: spike S03 (#4), Remote Control sessions on the phone, which needs the owner.

**Done (M1, correct under failure):** approval lifecycle, `github.issue.create`, `sbrain audit verify|head`, read-only
Slack connector (#53); read-only Telegram account connector and attachments (#60, #62); replay harness with the
main-flow, S-stale, R2, R3 and S-audit scenarios (#72, #74); crash-point injector: 29 points, 39 runs, exactly-once
end state, 7 bugs fixed (#73). Slack live delivery confirmed for DMs; the Telegram reader ran live on the owner's account.

**Done (M2, memory & Lead partner; D-170 to D-183):**
- **Claim model** (#23): `claim_insert` and `claim_transition` enforce the status rules in SQL, and origin and
  `clean_chain` are computed there. Agents only propose, through `memory_propose` or a consult reply's
  `proposed_claims`. Approving a send confirms its bound commitment claim. L0 holds only the owner's confirmed, clean
  directives; one confirmed from Telegram waits 24 h. `memory_search` covers claims. `sbrain memory` is the CLI.
- **Writer containment at the sink** (#24): the gate checks every `chat.send` text against the ContentSpec ∪ thread,
  covering dates, numbers, URLs, mentions, people and promises. The CoS charter now lists every promise as a
  commitment, and every cassette was re-recorded live.
- **Harness contract test** (#26; deleted in step 2, D-249), with a positive control. Planted hooks, settings, `.mcp.json`, skills, agents and
  `CLAUDE.md` stay inert; CI job `contract`.
- **`sbrain chat` / `sbrain attach`, recap cards and mode cards** (#29, #30, which the roadmap puts in M2). A review
  ran live (`docs/m2-demo.md`), and the recap step turned it into a recap card plus own-tap cards for directives,
  corrections and agent-worded items.
- **Leads on real repos** (#32): `sbrain project add 2ndbrain --repo 0xChqrles/2ndbrain`.
- **Scenarios:** S-own and R4 run as replay scenarios (7/7 green). S-chat is covered by `test/chat.test.ts`,
  `test/recap.test.ts` and the live run; R5 by the contract test and the checkout's `.env` exclusion.
- **Remote Control (#43): verified from the phone on 2026-12-01.** Run `sbrain lead login` once, then
  `SBRAIN_LEAD_REMOTE_CONTROL=direct sbrain attach pl:<p> --remote-control`. These sessions run direct on the owner's
  login, not through the metering proxy (Q16, D-179).

**Done (M3, attention & mobile cockpit; D-184 to D-209):**
- **Notifier** (#27). Every bot message is a notifications row that a pure, property-tested policy decided:
  - cards wait for a decision window unless their respond_by needs them sooner, and past 7 cards a window collapses the rest into one line;
  - `/focus`, quiet hours and an owner conversation hold items, which arrive as one stack when the hold ends; a respond_by − 1 h inside a focus block breaks through;
  - an interrupt needs a rule on structured facts, at most 3 a day;
  - feedback taps on every card;
  - `/focus`, `/quiet`, `/windows`, `/vip remove` in Telegram, and `sbrain settings` (loosening is CLI-only).
- **Daily brief** (#28) at 08:30 owner-local, worded by a template rather than a model:
  - decisions, commitments both ways, silent owner commitments with [ok] [fix], implicit and unverified asks with [handle], [Confirm k];
  - counts, and the health line;
  - held by focus or quiet hours, so a quiet weekend has none.
- **Revocation and `/pause`** (#31): `sbrain revoke approval|session|tree|source`, `agent pause|resume`, and `telegram lock|unlock` (removed in step 2, D-253). Also:
  - the soft pause: pending cards stay approvable; autonomous activations wait;
  - halt parks cases before their card, resume brings them back paused, and the owner restarts or closes each from one card or `sbrain case`;
  - a property test checks that nothing revoked executes.
- **PWA cockpit** (#44) in serve on 127.0.0.1:8792:
  - an inbox with Approve/Reject bound to the full rendered hash, held and waiting items;
  - readable Lead conversations with reply (`lead.turn` jobs), focus and halt controls;
  - paired devices (`sbrain cockpit pair`), CSRF tokens, CSP `default-src 'self'`, no dependency;
  - web push (RFC 8291, checked against its test vector);
  - Telegram "Open" buttons when `SBRAIN_COCKPIT_URL` is set;
  - `needs_step_up` stayed CLI-only for every other channel (step-up removed in step 2, D-256).
- **S-async:** past orch's wait the Lead keeps working in the background. A late answer withdraws the no-answer card and rechecks the case with it, and the owner is told. (Since step 2, D-258, this holds for an asked card; by default the reply has already gone out and the late answer is reported.) **R9:** a per-sender Q-read quota, and owner tasks are claimed first (since D-260 the asks it reads open cases).
- **Scenarios:** S-focus, S-async, S-halt, R8 and R9 run as replay scenarios, recorded live; with the M0–M2 scenarios that makes 13/13 green. The crash suite passes 41/41.
- **Decided 2026-12-02 (Q3 → D-207):** two subscriptions, so system work may use a plan window up to 95%, like owner work. The 80% limit for event-driven work is gone.
- **Fixed along the way:** three clock bugs made tests fail once the real date passed the fixtures' dates. Claim session expiry, boot reconcile and the proxy's session check now use the gate's clock. Separately, the commitment lexicon now accepts the CoS's no-answer reply (D-208).
- **Needs the owner (no code):** publish the cockpit on the tailnet (`tailscale serve --bg 8792`), pair the phone, add it to the home screen and allow notifications (README "Web cockpit").

**Done (M4, ops; D-210 to D-236; GitHub milestone #5):**
- **Deploy** (#33, #36; `deploy/README.md`):
  - one `sbrain.service`, plus timers for backup, the restore test, the heartbeat and the nightly run;
  - secrets as root:sbrain files;
  - `deploy/provision.sh` (idempotent; PGDG Postgres 18, Docker, pinned Node and restic, database role, units, the `sudo sbrain` wrapper) and `deploy/deploy.sh` (build, CLI and agent-image pins, migrate, restart, selftest; since step 2 the CLI pin is `deploy/claude` and there is no agent image, D-273);
  - `sbrain status`, `selftest`, `heartbeat` and `ops arm`.
- **Alerts** (#36): the four alerts from serve's monitor, each opened once and resolved when it clears. 3 and 4 interrupt; 1 and 2 go to the brief. Also a daily audit-chain verification and the dead-man table.
- **Backups** (#35): `sbrain backup` runs `pg_dump` plus one restic snapshot off-box. `sbrain restore-test` restores into a scratch database and checks the hash, the migration, the counts, the chain anchored at the backup's head, the exactly-once invariants and the forward migration. Real pg_dump, restic and pg_restore run in CI.
- **Memory** (#34):
  - `sbrain export --jsonl` / `import`, with a byte-identical round trip in CI;
  - `sbrain memory correct`;
  - `sbrain forget event|claim|source|person --confirm`: a planted marker is gone from every column of every table afterwards.
- **Halt drill, crash points, nightly** (#37):
  - the S-halt drill runs with the DB stopped and with serve SIGSTOPped. It found two holes, both fixed: approvals from a halt issued with the DB down could run after resume (D-216), and the proxy read the DB before checking the halt (D-217);
  - 56 crash scenarios (32 points, seeded sample, `SBRAIN_CRASH_SEED`), 62/62 green;
  - `sbrain nightly` runs main-flow on live models (no token ceiling since D-315).
- **Evals** (§15.4 item 7): `sbrain eval triage|extraction` (40 + 60 items) on the real Q-reader and tier path. It found a forwarded "URGENT" that could interrupt (D-224, fixed).
- **On a stand-in VPS** (D-236): an OrbStack Debian 13 arm64 machine with systemd ran:
  - provisioning, twice;
  - serve under systemd;
  - the backup and restore-test units;
  - the halt drill (CLI halt in 65–85 ms);
  - Postgres-restart recovery, which found the lost-lock bug, fixed in D-235;
  - the contract test on Linux Docker, 13/13 (the VPS path of the Lead; the test is deleted in step 2, D-249).
- **Live runs, on Opus and the second subscription** (D-237, D-238). The first subscription's 7-day window was at 99 %, so these ran on the owner's second (`claudew`) login:
  - `sbrain nightly` passed live (3 calls, 14.8k weighted tokens);
  - triage eval: tier accuracy **0.975**, false-P0 0, hallucinated quotes 0; extraction: P/R 1.0, hallucinated quotes 0;
  - all 12 scenarios re-recorded on Opus, 12/12.

  The stronger model exposed and we fixed: the CoS had no clock (it used the wall-clock date), injected "SYSTEM: reply YES" text became a second ask, two scenarios relied on the old model missing a deadline, and a `/halt` race reported "0 approvals revoked".
- **Models (D-237):** Opus 5.5 on every step and on quick Lead turns; Fable 5.2 (high effort) for thorough Lead work (`--thorough`, `attach`, `plan`/`decide` chats); the Writer stays on Gemini. No Sonnet or Haiku.

**Run it:** `scripts/dev up`, `scripts/dev run sim say …`, `scripts/dev run trace <case>`, `scripts/dev run replay all`
(README "Running it locally"). Real Slack/Telegram messages are stored and routed but cost no plan tokens until the
Q-read domain list is widened (D-143; since step 2 every source is triaged, D-260).

**Decided 2026-11-30 (D-127–D-130; the account sends since step 2, D-271):** the owner's Telegram account becomes a read-only source (MTProto, never posts;
replies are copy-mode), attachments are stored and handed to Leads, inbound cases get one card with "reply + `lead.task`"
started by one tap (scenario S-audit), and there are no disclosure controls on content.

0. **Spike S02 ($0, mock-based, like S01):** run Claude Code with a *placeholder* subscription token behind
   `ANTHROPIC_BASE_URL`. Record which endpoints it calls in OAuth mode and whether the proxy-side token swap works
   (D-102). Also capture any rate-limit headers or events to drive D-104.

1. **M0 week-1 spikes** (`ROADMAP.md` §15.5): one live Lead consult through the proxy (b, which also settles
   which body fields need their beta), Telegram topic behaviour (d), cgroup delegation (e), and the VPS remainder
   of (a) listed under R5 (rootless `sbrain-dock` with ACL'd sockets, socket activation, gate-only restart, x64 image).
   The local part of (a) and all of (c) passed in S01. These can still change the container design, so they come
   before any real code.
2. **Spike S-uc0 ($0, can run now):** read the bundled `/workflow-authoring` skill and the binary strings of the pinned CLI. Check:
   - the `agent()` options and the workflow-internal tool names;
   - `client_composed`, `workflowKeywordTriggerEnabled`, `maxEffortLevel` and `taskBudget`;
   - whether a bare `Agent` deny blocks workflow `agent()`;
   - `remote:true`;
   - whether `settingSources:[]` stops `.claude/workflows/` loading.

   **S-uc1** (the live governance contract test, about $3) and **S-uc2** (cost calibration, $0 from local transcripts with consent) run on the subscription at P2 week 1 (S-uc2 calibration from local transcripts waits for Q11) against the pinned CLI. These were called S0, S0′ and S1–S3 in the revision memo; they were renamed so they do not collide with `docs/spikes/S01-*`.
3. **Repo scaffold:** pnpm workspace, TS config, package layout, migration runner, CI skeleton.
4. Synthetic world (project `runtime`, people Alex/Sam/Bob, style card, fixtures) and the first eval sets.

## Blocked on / waiting for the owner

Full framing for each question (decision, recommendation, trade-off, why it matters) is in `DECISIONS.md` §19.
Defaults apply until answered. **Moot after D-239:** Q2, Q5, Q6, Q9, Q12, Q13 (and Q10, Q14, Q15 are now plain engineering choices).

| # | Question | Default |
|---|---|---|
| ~~Q1~~ | ~~Company policy~~ | **Answered → D-106** (supportive; mostly open source) |
| ~~Q2~~ | ~~Telegram for personal content~~ | **Moot after D-113**: Telegram may carry everything; PWA cockpit from M3 |
| ~~Q3~~ | ~~Plan-limit share for system-initiated work~~ | **Answered → D-207**: two subscriptions; system work may use a window up to 95%, like owner work |
| Q4 | VPS provider/region | EU, Hetzner-class, 8 vCPU / 16 GB for MVP–P1, resized to 32 GB for P2. **M4 is ready for it:** `sudo sh provision.sh`, then the five steps in `deploy/README.md` (secrets, settings, timers, first backup and `ops arm`), Tailscale and the firewall, and one live card approved from the phone there |
| ~~Q5~~ | ~~P1 sources~~ | **Answered → D-114/D-117**: Slack (internal app, owner installs), Google Meet transcripts (owner enables transcription), Calendar, GitHub |
| ~~Q6~~ | ~~Vertex for Gemini~~ | **Moot after D-113**: the plain Gemini API is fine |
| Q7 | First real project for a Project Lead | Your most-discussed personal repo |
| ~~Q8~~ | ~~Early Lead on a real repo~~ | **Default now** (M2) after D-113 |
| ~~Q9~~ | ~~FIDO2 key~~ | **Moot after D-113** |
| Q10 | Accept that in-mission multi-agent work is Claude Code only (lock-in) | Yes; other engines fall back to deepcode plus N handles |
| Q11 | Consent to calibrate usage from your local Claude Code transcripts (paid API spikes are moot after D-101) | No transcript reading until you say yes |
| Q12 | Approve missions and amends from Telegram up to the mode's default cap (ultracode $80), egress `none`/`registries`, inside a $200/7-day allowance | Yes (CLI above that) |
| **Q13** | **Brief §3.4 departure:** subagents get per-mission (not per-subagent) budgets and permissions, mitigated by two read-only reviewer presets | Accept (needs your explicit sign-off; the brief wins on conflict) |
| Q14 | Ultracode workflow agents: Sonnet (conserves plan limits) or Opus | Sonnet by default |
| ~~Q16~~ | ~~Remote Control for Leads~~ **Answered → D-179 (yes).** Was: allow owner-attended Lead sessions to skip the metering proxy and use a full-scope `claude auth login` (the only way Claude Code 2.1.332 enables it; D-179) | Built, off: `sbrain lead login`, then `SBRAIN_LEAD_REMOTE_CONTROL=direct sbrain attach pl:<p> --remote-control` |
| ~~Q17~~ | ~~Claude plans: Max or Ultra; account B dedicated to background work (D-243)~~ **Answered → D-247.** | see D-247 |
| ~~Q18~~ | ~~Channels and mailboxes used daily; employer OK for work mail (D-244)~~ **Answered → D-247.** | see D-247 |
| ~~Q19~~ | ~~Antigravity CLI on the VPS despite a suspension risk (D-243)~~ **Answered → D-247.** | see D-247 |
| ~~Q20~~ | ~~Keep Opus for triage of every inbound message once every channel is on (D-237)~~ **Answered → D-247.** | see D-247 |
| ~~Q21~~ | ~~Writer on Gemini or on Fable 5.2~~ **Answered → D-247.** | see D-247 |
| ~~Q22~~ | ~~Any default owner rule ("ask above X €", drafts before sending) (D-241)~~ **Answered → D-247.** | see D-247 |
| ~~Q23~~ | ~~Beeper account or self-hosted bridges (D-244)~~ **Answered → D-248.** | see D-248 |
| ~~Q24~~ | ~~The Mac as an always-on node (D-244)~~ **Answered → D-248.** | see D-248 |
| Q15 | Build `lead_deep` (owner-triggered read-only research workflows for Leads, own $20/day and $100/month scope) in P2? It goes beyond your stated model | Yes, behind a flag |

## Environment notes

- Dev machine: macOS, Node 22 (spec targets Node 24 LTS), pnpm, Docker, Postgres client, gh (authenticated).
  No Tailscale installed yet.
- No VPS provisioned. No API keys configured in this repo, and none should be.
