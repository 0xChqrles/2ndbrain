# OpenClaw: in-depth evaluation as a foundation for the Personal Agent OS

Research date: 2026-11-29. Snapshot investigated:

- Repository: `github.com/openclaw/openclaw` (confirmed canonical; formerly Warelay -> Clawdbot -> Moltbot -> OpenClaw, per `VISION.md`).
- Shallow clone at commit `e52c1a9e447b1d95abd665e3ccca6e9b5026dac5` (2026-11-29 07:51 -0600, "fix: keep forked Claude chats on the same session after compaction (#208317)").
- `package.json` version `2026.11.11`; latest GitHub release `v2026.11.12` (2026-11-29 05:53Z); beta `v2026.12.1-beta.1`.
- Live docs at `docs.openclaw.ai` were spot-checked against the repo `docs/` folder and match (e.g. `/concepts/multi-agent`).

Evidence tags: **[SRC]** read in source (path given, relative to repo root), **[DOCS]** official docs / changelog / GitHub advisory DB (URL or repo `docs/` path), **[3P]** third-party report, **[UNVERIFIED]** my inference.

Note on the [DOCS] tags: OpenClaw keeps its docs in the repo (`docs/**`), and that folder is what `docs.openclaw.ai` publishes. A `docs/...` path below means the in-repo source of the official docs at the commit above.

---

## 0. Executive summary

OpenClaw is the biggest open-source "personal agent gateway" around, and it is very feature-rich. It has one long-lived Node.js Gateway process, a typed WebSocket control plane, 20+ messaging channels, multiple isolated agents per Gateway, sub-agents with depth and fan-out limits, ACP/Codex/Claude Code harness integration, managed git worktrees, cloud workers, cron "automations", a memory layer that tracks provenance, exec approvals with standing grants, and optional PostgreSQL, OpenTelemetry and Prometheus. On paper it covers a surprising share of the Personal Agent OS brief. It even ships a "chief of staff" team preset.

It is a poor *foundation* for this project for four structural reasons:

1. **Trust model mismatch.** OpenClaw's model is "one trusted operator; authenticated callers and installed plugins are fully trusted; the model is untrusted; exec approvals are guardrails, not an authorization boundary". Plugins run in-process with Gateway privileges. Session/agent separation is "usability, not security". Real isolation means separate Gateways, OS users or hosts. Our brief wants permissions enforced at the tool/infra level, approvals bound to actions, and personal vs professional domains. In OpenClaw that would be separate Gateway deployments plus our own policy layer in front. **[DOCS]** `SECURITY.md`
2. **Defaults are permissive.** Host exec defaults to `security: "full"`, `ask: "off"`. Sandbox mode defaults to `off`. Cross-agent session access defaults to *enabled for every agent pair*. Recursive sub-agent depth defaults to 5. Swarm fan-out is on by default. **[SRC]** `src/infra/exec-approvals-config.ts`, `src/plugin-sdk/session-visibility.ts`, `src/config/agent-limits.ts`; **[DOCS]** `docs/gateway/sandboxing.md`, `docs/tools/swarm.md`
3. **Security track record and attack surface.** The GitHub advisory DB lists **723 published advisories in about 11 months** (14 critical, 250 high). They include repeated exec-approval bypasses, scope-escalation-to-`operator.admin`-to-node-RCE chains, and a sandbox escape. The ClawHub skill registry suffered the "ClawHavoc" malware campaign (hundreds of malicious skills delivering AMOS). Tens of thousands of instances were found exposed on the internet in early 2026. **[DOCS]** GitHub security-advisories API; **[3P]** Koi/THN/Censys/SecurityScorecard
4. **Size and churn make it hard to audit and own.** About 3.26M lines of non-test TypeScript in `src/` plus 1.18M in `extensions/`, 197 extensions, and about 2,885 commits in the last 7 days. Multiple stable releases ship per week. One release changelog (2026.11.10) runs to 13,692 lines. Features appear and disappear: the TaskFlow ledger and the "inferred commitments" experiment were removed. **[SRC]** line counts; **[DOCS]** `docs/automation/index.md`, GitHub API

**Recommendation (short):** do not adopt OpenClaw as the control plane or core runtime. Build the thin control plane we need: Postgres, an event log, a policy/approval service, and a model-agnostic agent runner. Borrow OpenClaw's best *designs*: provenance-gated memory promotion, exact-binding standing grants, restart markers, and the announce chain. If channel adapters turn out to be the expensive part, OpenClaw is at most a candidate for a **quarantined channel-edge appliance**: a separate host or user, a pinned version, all tools denied, and a single egress into our event bus. Only consider that after weighing it against using the underlying libraries (Baileys, signal-cli, grammY, Slack Bolt) directly. Details in section 18.

---

## 1. Identity, licence, governance, maturity

| Item | Finding | Evidence |
|---|---|---|
| Canonical repo | `openclaw/openclaw`, created 2025-11-24 | [DOCS] GitHub API `repos/openclaw/openclaw` |
| Licence | MIT, "Copyright (c) 2026 OpenClaw Foundation" | [SRC] `LICENSE`, `package.json` (`"license": "MIT"`) |
| Governance | "OpenClaw Foundation, an independent 501(c)(3). The Foundation employs the core team and signs releases... OpenAI is a donor, not an owner." Donors: Amazon, OpenAI, Red Hat, U. Michigan, others; infra from GitHub, NVIDIA, Vercel, Blacksmith, Convex | [DOCS] `README.md` § Governance / Donors |
| Founder | Peter Steinberger. He joined OpenAI in Feb 2026; the Foundation was announced 2026-07-08 (with Dave Morin); he reportedly leads "Claw Labs" inside OpenAI and "keeps making the calls, especially technical ones" | [3P] thenewstack.io, decrypt.co, openclaw.ai/foundation (via search summary). Charter/bylaws not found: [UNVERIFIED] how independent the Foundation really is |
| Agent core lineage | Built on Mario Zechner's `pi` (root dep `@earendil-works/pi-tui`; README thanks "pi") | [SRC] `package.json`; [DOCS] `README.md` |
| Popularity | ~395k stars, ~83k forks, ~9,576 open issues+PRs | [DOCS] GitHub API (2026-11-29) |
| Contributors | ~3,862 (incl. anonymous) by API pagination; README lists AI bots among "clawtributors" | [DOCS] GitHub API; [SRC] `README.md` |
| Velocity | ~2,885 commits 2026-11-22 to 2026-11-29; PR numbers above 208k; several stable releases per week (v2026.11.4 to .12 in 13 days) plus betas | [DOCS] GitHub API releases/commits |
| Versioning | CalVer `YYYY.M.N`; three channels (stable/beta/extended-stable) | [DOCS] `docs/install/development-channels` (referenced), `src/config/schema.help.core.ts` (`update.auto.enabled`: "extended-stable never auto-applies") |
| Self-assessed maturity | Overall **"Alpha" (68%)**; Gateway runtime, CLI, Linux/macOS host: Stable; Agent runtime, memory, automation, security, Slack, WhatsApp, Telegram: Beta; **Signal, Matrix, MS Teams, ClawHub, local models, Kubernetes: Alpha** | [SRC] `qa/maturity-scores.yaml`, `docs/maturity/scorecard.md`. Note: the scores record `by: codex`, so they are AI-scored with human overrides |
| Bus factor | Not a one-person project anymore (Foundation-employed core team, NVIDIA/Tencent security people per `SECURITY.md`), but technical direction is still founder-centric | [DOCS] `SECURITY.md`; [3P] Foundation coverage |

**Assessment:** the licence is fine (MIT). Governance is better than a solo project but tied to one large donor (OpenAI) and one founder [UNVERIFIED on charter details]. "Maturity" here means "huge and heavily used", not "stable and conservative". The project's own score is Alpha.

---

## 2. Gateway architecture (process model, WS control plane, sessions, channels, nodes)

**Native.**

- **One long-lived Gateway daemon per host** owns all channel connections (WhatsApp via Baileys, Telegram via grammY, Slack, Discord, Signal, iMessage, WebChat). "Exactly one Gateway controls a single Baileys session per host." [DOCS] `docs/concepts/architecture.md`
- **Control plane:** a typed WebSocket API (TypeBox schemas -> JSON Schema -> Swift codegen), default `127.0.0.1:18789`, which also multiplexes HTTP (Control UI, canvas, OpenAI-compatible `/v1/chat/completions`, `/v1/responses`, `/tools/invoke`, webhooks). The first frame must be `connect` and must sign a `connect.challenge` nonce. Frames are `{type:"req"|"res"|"event"}`. **Idempotency keys are required for side-effecting methods (`send`, `agent`)**, backed by a short-lived dedupe cache. **Events are not replayed; clients must refresh on gaps.** [DOCS] `docs/concepts/architecture.md`, `docs/gateway/protocol.md`; schema source `packages/gateway-protocol/src/schema.ts`
- **Default bind:** `loopback` on regular hosts. Inside a detected container with Tailscale off, the bind is `auto`, which listens on `0.0.0.0`. Non-loopback binds require auth. [DOCS] `docs/gateway/config-gateway.md`; [SRC] `src/config/paths.ts` (`DEFAULT_GATEWAY_PORT = 18789`), `src/gateway/connection-details.ts`
- **Device pairing:** every client and node presents a device identity. New devices need pairing approval. Loopback can auto-approve. Tailnet/LAN connects require explicit approval. [DOCS] `docs/concepts/architecture.md`
- **Operator scopes** (`operator.admin/read/write/approvals/pairing`). With the HTTP shared secret, **any bearer holder gets full operator scope** and is treated as "owner sender"; narrower `x-openclaw-scopes` headers are ignored on that path. [DOCS] `SECURITY.md` § Operator Trust Model
- **Nodes** (macOS/iOS/Android/headless Linux) connect to the same WS with `role: node` and declared caps/commands (`camera.*`, `screen.record`, `location.get`, `system.run`). "Pairing a node grants operator-level remote capability on that node." [DOCS] `docs/concepts/architecture.md`, `SECURITY.md`
- **Scheduler:** one `GatewayScheduler` per kernel. Durable stores keep deadlines and rebuild schedules at startup. Missed ticks are coalesced after sleep. [DOCS] `docs/concepts/architecture.md` § Timed work
- **Storage:** SQLite by default: a shared `state/openclaw.sqlite` plus a per-agent `agents/<id>/agent/openclaw-agent.sqlite`. **PostgreSQL 16–18 is a supported alternative** for five store families (`state`, `agent`, `workboard`, `logbook`, `team-reports`). It does *not* support multiple active Gateways sharing a store (no failover or active-active). [SRC] `package.json` `openclaw.databaseEngines`/`postgresFamilies`; [DOCS] `docs/gateway/postgresql.md` § Support matrix
- **Remote access:** Tailscale/VPN preferred, or an SSH tunnel; TLS with optional pinning. [DOCS] `docs/concepts/architecture.md`

**Fit with our brief:** the shape is close to ours: a remote-first VPS Gateway, the laptop as cockpit via Control UI/TUI/CLI over Tailscale, and nodes as future execution workers. **Mismatch:** a single process, and "events are not replayed". There is no durable event log we could build an event-sourced audit or replay on. A gap means "refresh", not "resume from offset" [DOCS]. The supported way to scale is "one Gateway per trust boundary", not a cluster.

---

## 3. Persistent agent identities and multi-agent routing

**Native.**

- An **agent** = workspace (`AGENTS.md`, `SOUL.md`, `USER.md`, notes) + `agentDir` (auth profiles, model registry, per-agent config) + a SQLite session store. **Bindings** map channel accounts (a Slack workspace, a WhatsApp number, a Telegram bot) to agents. `openclaw agents add <id> --role --model --bind`. [DOCS] `docs/concepts/multi-agent.md`
- Per-agent overrides cover model, skills allowlist (an explicit list replaces the default), sandbox, tools, subagent policy, and memory-wiki vault. [DOCS] `docs/concepts/multi-agent.md` § Per-agent sandbox and tool configuration
- **Team preset:** `openclaw agents team create` makes a **chief of staff (`coordinator`)**, researcher, writer and reviewer with directed delegation (`subagents.allowAgents`, `delegationMode: "prefer"`). The docs state outright that `"prefer"` is *prompt guidance, not a scheduler*, and "role instructions require human approval before external sends, publication, purchases, deletion, or production changes". Those are **instructions in a prompt, not enforcement**. [DOCS] `docs/concepts/multi-agent.md` § Team preset
- **Agent provenance:** an agent can ask to create another agent. The system agent files it and the **operator approves**. [DOCS] same file § Agent provenance
- **Isolation caveats (important):**
  - "Each agent's workspace is the default cwd, **not a hard sandbox**... absolute paths can reach other host locations unless sandboxing is enabled." [DOCS]
  - Cross-agent session access is **on by default**: `tools.agentToAgent.enabled !== false`, and an empty `allow` permits every pair. [SRC] `src/plugin-sdk/session-visibility.ts` `createAgentToAgentPolicy`; [DOCS] `src/config/schema.help.runtime.ts` ("default: enabled")
  - Sub-agent auth: "shared auth profiles are merged in as a fallback... **There is no setting that isolates an agent's auth from the shared profiles.**" [DOCS] `docs/tools/subagents/nesting.md` § Authentication
  - Plugin stores are not automatically split per agent. [DOCS] `docs/concepts/multi-agent.md`
  - "Use separate gateways for strict separation." [DOCS]

**Fit:** Chief of Staff, Project Leads (one agent per project, one workspace), Comms agent (Gemini via the `google` provider) and Meeting agent each map naturally onto an OpenClaw agent. **Mismatch:** personal vs professional security domains *cannot* be two agents in one Gateway if we want a real boundary (shared auth fallback, default cross-agent access, in-process plugins). We would need two Gateways (ideally two hosts or OS users), which doubles operations.

---

## 4. Multi-agent orchestration and inter-agent communication

**Native.**

- **`sessions_spawn`** (runtime `subagent` or `acp`), **`sessions_yield`**, **`subagents`**, **`sessions_send`**, **`sessions_list`**, **`sessions_history`**, plus `/subagents`, `/steer`, `/stop`. Children run in `agent:<id>:subagent:<uuid>` sessions and **announce** results to the parent (push-based, non-blocking). Parameters include `model`, `runTimeoutSeconds`, `sandbox`, `context: "fork"`, `worktree`, `projectId`, `visible`, `cleanup`. [DOCS] `docs/tools/subagents.md`, `docs/tools/subagents/tool-reference.md`
- **Bounded recursion:** `maxSpawnDepth` default **5** (range 1–5), `maxChildrenPerAgent` 5, `maxConcurrent` 8 per spawning session, `runTimeoutSeconds` 900 in the example (0 = none). Leaves lose orchestration tools. Cancelling an orchestrator **cascades** to its descendants. [SRC] `src/config/agent-limits.ts` (`DEFAULT_SUBAGENT_MAX_SPAWN_DEPTH = 5`, `..._MAX_CONCURRENT = 8`, `..._MAX_CHILDREN_PER_AGENT = 5`); [DOCS] `docs/tools/subagents/nesting.md`
- **Tool policy by depth:** sub-agents do not get session or message tools by default. A child captures its requester's sender policy at spawn. [DOCS] `docs/tools/subagents.md`, `.../nesting.md`
- **Swarm:** Code Mode scripts fan out many collector children (`maxConcurrent` 32, `maxChildrenPerGroup` 50, `maxTotalPerGroup` 200). **Enabled by default** with an opt-out. [DOCS] `docs/tools/swarm.md`, `docs/tools/subagents/operations.md`
- **Steering mid-run:** `/steer`, collaborative steering in the queue, and visible spawned sessions you can type into. [DOCS] `docs/concepts/queue.md`, `docs/tools/steer.md`
- A2A channel plugin (`extensions/a2a`) and MCP relay exist. [SRC] `extensions/a2a`, `extensions/mcp-relay`

**Gaps:**
- **No per-mission budget/spend ceiling across a tree.** There are token budgets on *Goals* (`create_goal` `token_budget`) and provider-side spend caps (e.g. via LiteLLM keys). I found no Gateway-level hard dollar cap per agent, mission or day. [DOCS] `docs/tools/goal.md`, `docs/concepts/usage-tracking.md`, `docs/providers/litellm.md`; absence = [UNVERIFIED] (grep of docs found no such feature)
- The announce chain is LLM-mediated synthesis at each level. It is not a typed result contract unless you use Swarm/Code Mode structured results. [DOCS]
- After a restart, **children are not resumed independently**. The root gets a "resume input" and must reconcile. [DOCS] `docs/tools/subagents/operations.md` § Liveness and recovery

**Fit:** OpenClaw sub-agents could implement the EM modes (code / deepcode / ultracode) with bounded recursion. The control logic would still be LLM-driven (prompt-level "prefer"), not a deterministic orchestrator. Our "no LLM for deterministic problems" principle argues for orchestrating missions in our own code.

---

## 5. Memory management

**Native (the Memory Core plugin, default).**

- **Plain Markdown in the agent workspace.** `AGENTS.md` (instructions, human-only), `USER.md` (compact user model/preferences), `MEMORY.md` (curated durable facts and decisions), `memory/YYYY-MM-DD.md` (episodic daily notes), `DREAMS.md` (consolidation review). Plus **one SQLite index** for hybrid search (FTS + vectors, recency decay, MMR). "No hidden state." [DOCS] `docs/concepts/memory.md`, `docs/concepts/memory-architecture.md`, `docs/concepts/memory-search.md`
- **Provenance in SQLite columns the model cannot write:** origin class `owner | agent | untrusted | system`, session kind (interactive, cron, heartbeat, sub-agent), observed timestamp, and a **supersession key** so newer facts supersede older ones. Unknown provenance is never defaulted to `owner`. **Taint propagation:** after a network-sourced tool result, the rest of the turn is marked untrusted. Cron, heartbeat and sub-agent sessions **cannot** produce durable memory candidates. Recalled content is marked so it is never re-extracted (no recall loops). [DOCS] `docs/concepts/memory-architecture.md` § Provenance, § Trust boundaries
- **Single primary writer** for curated memory: the "dreaming" consolidation sweep. It is rule-gated (never promotes untrusted/system content), bounded model judgment does the merge/supersede/dedupe, and a pre-image trail goes to `DREAMS.md`. **Enabled by default.** [DOCS] same, § The write path, § Dreaming
- **Project-scoped memory:** entries are annotated with a project key from the normalized git `origin`, so a workaround learned in repo A does not steer repo B. [DOCS] same, § Project-scoped memory
- **Standing intents** (event-conditioned prospective memory, in SQLite). [DOCS] `docs/concepts/standing-intents.md`
- **Forget/purge** by session or source (`openclaw memory forget`), admission policies, and quarantine of freeform-edited files. [DOCS] `docs/concepts/memory-provenance.md`
- **Compaction** with a pre-compaction memory flush to daily notes. [DOCS] `docs/concepts/compaction.md`
- **Engines:** SQLite (default), PostgreSQL (`pgvector`, `pg_trgm`, `unaccent`), LanceDB plugin, Honcho, memory-wiki, "knowledge" plugin. [DOCS] `docs/concepts/memory.md` § PostgreSQL memory search; [SRC] `extensions/memory-lancedb`, `extensions/memory-wiki`, `extensions/knowledge`
- **Import** from Codex, Claude Code and Hermes memory (Markdown only). [DOCS] `docs/concepts/memory.md` § Import

**Against our brief:**

| Requirement | OpenClaw | Note |
|---|---|---|
| Durable, portable, model-agnostic | Yes (Markdown + SQLite/PG) | Portability is good; the schema is OpenClaw's |
| Personal/project/operational/episodic/semantic/procedural layers | Partial: instructions / curated / episodic / prospective / review tiers; project via annotation; procedural ≈ skills | No explicit "operational" layer |
| Provenance | **Strong** (unforgeable origin class, session kind, supersession) | Best-in-class design worth copying |
| Temporal awareness | Observed timestamps, recency decay, supersession | Not bitemporal (valid-time vs record-time) [UNVERIFIED] |
| Conflict detection | Supersession during consolidation, by an LLM inside rule bounds | No explicit conflict queue for human resolution [UNVERIFIED] |
| Versioning | `DREAMS.md` pre-images; files can be git-versioned by us | No native version history of memory entries [UNVERIFIED] |
| ACLs | Per-agent workspaces; "memory audience" inheritance; but "Memory search indexing/recall... is not a sandbox/security boundary" | [DOCS] `SECURITY.md` § Workspace Memory Trust Boundary |
| fact vs preference vs assumption vs proposed vs confirmed decision | **Absent as typed fields.** USER.md = preferences, MEMORY.md = facts and decisions in prose. "Action-sensitive memories" are a writing convention only: "Memory can preserve approval context, but it does not enforce policy." | [DOCS] `docs/concepts/memory.md` § Action-sensitive memories |

**Fit:** the *design* is the most valuable part of OpenClaw for us, especially provenance-gated promotion and taint. Its *storage* (Markdown files the agent edits, consolidated by an LLM sweep) does not give us typed, ACL'd, versioned records of decision status. We need our own schema (Postgres), possibly with a Markdown export.

---

## 6. Durable task execution (cron, heartbeat, restart, queueing)

**Native.**

- **Automations (cron):** one-shot `--at`, intervals, cron expressions, condition watchers / "stream sources", dynamic pacing, `activeHours`/`idleOnly`, quiet results (`NO_REPLY`), job scratch, run history, payload kinds (agent turn, command, script), and isolated vs main-session execution. Delivery to a channel, a webhook, or nowhere. **Single-flight per job.** [DOCS] `docs/automation/cron-jobs.md` and children, `docs/automation/index.md`
- **Heartbeat** has been folded into ordinary editable jobs ("Proactive check", disabled by default). [DOCS] `docs/gateway/heartbeat.md`, `docs/automation/index.md`
- **Inbound webhooks** (disabled by default, dedicated token, `allowedAgentIds`), and Gmail Pub/Sub triggers. [DOCS] `docs/automation/cron-jobs/webhooks.md`, `.../gmail.md`
- **Command queue:** lane-aware in-process FIFO, per-session mailbox (one turn per session), debounce 500 ms, steer/followup/collect modes, cap 20, inbound dedupe. Inbound messages can be persisted before their turn starts. [DOCS] `docs/concepts/queue.md`, `docs/concepts/messages.md`
- **Restart recovery:** on graceful shutdown the Gateway writes a marker per running root session. At startup each interrupted root gets **one ordinary system input asking the agent to inspect current state and continue**. "The Gateway does not reconstruct or replay the old execution." Queued user inputs survive (FIFO, re-authorized). Running sub-agents stop and their root reconciles. Background OS processes and terminal PTYs do not survive. The outbound delivery queue is reconciled. Cron keeps its own catch-up policy. Crash detection uses an SQLite boot lifecycle. A main-thread-stall watchdog `SIGKILL`s after 5 minutes so systemd/launchd restart the process. A supervisor can scope resume with `OPENCLAW_GATEWAY_RESTART_RESUME_SCOPE`. [DOCS] `docs/gateway/restart-recovery.md` (§ What survives a restart, § What is not resumed, § A wedged main thread)
- **Lobster:** a small typed workflow DSL with **durable approve/resume tokens**. Side effects halt until approved, and resume runs without re-executing earlier steps. [DOCS] `docs/tools/lobster.md`
- **Removed features (churn signal):** "The shared Tasks ledger, TaskFlow orchestration API, and TaskFlow Webhooks plugin have been removed." "The inferred commitments experiment was removed in v2026.8.1: OpenClaw no longer extracts follow-ups from conversations." [DOCS] `docs/automation/index.md`

**Fit:** good enough for reminders, monitors and "check inbox every 30 min". **Not** durable execution in the Temporal/DBOS sense. Recovery means "the LLM is asked to look around and continue", and the docs tell you to "inspect uncertain effects before repeating them". For our idempotent, retryable, cancellable missions, the deterministic state machine has to be ours. The removal of inferred commitments is a warning: the Chief of Staff's core feature (commitment tracking) is exactly the kind of thing OpenClaw tried and dropped. We would build it ourselves anyway.

---

## 7. Human-in-the-loop and exec approvals (where enforced)

**Native.**

- **Host exec policy** `tools.exec.mode`: `deny | allowlist | ask | auto | full`. **Built-in default is `security: "full"`, `ask: "off"`.** [SRC] `src/infra/exec-approvals-config.ts` (`DEFAULT_SECURITY = "full"`, `DEFAULT_ASK = "off"`, `DEFAULT_EXEC_APPROVAL_ASK_FALLBACK = "deny"`); [DOCS] `docs/tools/exec-approvals.md` ("Default is `full` for gateway/node hosts. A `sandbox` host defaults to `deny`")
- The recommended mode for coding agents is **`auto`, which uses an LLM auto-reviewer**: allow once / deny with reason / escalate to a human. [DOCS] `docs/tools/permission-modes.md`
- **Enforced on the execution host** (the Gateway process or the node runner / macOS app), not in the prompt. Approvals **bind the exact argv, cwd, env and resolved executable** (real path, plus a content hash for writable executables). There is a best-effort binding of one script operand, and a prepared `systemRunPlan` for node exec; post-approval edits are discarded. [DOCS] `docs/tools/exec-approvals.md` § Trust model, § Approval flow
- **Standing grants for automations:** "Always allow" from a cron run mints a grant bound to agent + automation + job definition + exact command/cwd/env. It is invalidated by any job edit or a one-byte change. It has optional expiry (`tools.exec.grantExpiryDays`, **unset by default = until revoked**), and a visible, revocable ledger. [DOCS] same § Standing grants
- **Generic tool approvals:** plugins can return `requireApproval` (title, description, typed **scope** such as `message-send` / `payment` / `external-post`, severity, timeout, allowed decisions) from a `before_tool_call` hook. That pauses the run until `/approve` or a UI decision. [DOCS] `docs/plugins/hooks/tool-policy.md`; [SRC] `src/agents/agent-tools.before-tool-call.approval.ts`, `src/gateway/operator-approval-store.*.ts`
- **Audit ledger:** metadata-only (no prompts, bodies or args) for runs, tools and message lifecycle, plus decision receipts. [DOCS] `docs/gateway/audit.md`
- **The project's own caveats:** "Approvals reduce accidental execution risk, but are **not** a per-user auth boundary or filesystem read-only policy." Reports that approvals don't model every interpreter path are out of scope by policy. [DOCS] `docs/tools/exec-approvals.md`, `SECURITY.md` § Out of Scope
- **Holes that matter for coding agents:**
  - "OpenClaw's exec approvals do **not** gate Claude's own tools" when Claude Code runs as the CLI runtime. Only `before_tool_call` sees schema-valid native calls. [DOCS] `docs/providers/anthropic.md`
  - "ACP sessions currently run on the host runtime, **not** inside the OpenClaw sandbox." [DOCS] `docs/tools/acp-agents/delivery.md`
  - The bundled `coding-agent` skill launches Claude Code with `--permission-mode bypassPermissions --print`. [SRC] `skills/coding-agent/SKILL.md`
- **Kill switch:** `/stop` cascades through a session's tree, there is `openclaw gateway stop`, and you can revoke grants. I found no single documented "freeze all agents and outbound sends" switch. [DOCS] `docs/tools/subagents/operations.md`; absence [UNVERIFIED]

**Fit:** the mechanics (exact binding, typed approval scopes, grant ledger with expiry) are close to "approvals bound to specific actions with expiry, standing authorizations earned over time". **But** the authority is the Gateway, inside a trust model where any authenticated operator is fully trusted and any plugin runs in-process. The track record of bypasses (section 15) is long. If we used OpenClaw, our approval service would still have to be authoritative, and OpenClaw would need to call it through a `before_tool_call` plugin, which is itself in-process trusted code.

---

## 8. Communication channel integrations

**Native, as bundled or downloadable plugins** (197 extensions total). The channels relevant to us:

| Channel | Mechanism | Self-rated maturity | ToS / risk notes | Evidence |
|---|---|---|---|---|
| Slack | `@slack/bolt` 5.1.0, `@slack/web-api` 8.3.0; Socket Mode or HTTP; **bot identity or user identity (`userToken`, xoxp; `userTokenReadOnly: true` by default)**, so it can read *and* (opt-in) post as the human; ambient room events (listen silently, reply only via the `message` tool); Enterprise Grid doc | Beta | Using a user token to read all your DMs needs workspace-admin approval of the app; company policy question | [SRC] `extensions/slack/package.json`; [DOCS] `docs/channels/slack/setup.md`, `docs/channels/ambient-room-events.md` |
| WhatsApp | **Baileys `7.0.0-rc14`** (unofficial WhatsApp Web protocol, a release-candidate dependency); "production-ready via WhatsApp Web"; no official Cloud API channel; dedicated number recommended | Beta | Unofficial client violates WhatsApp ToS; account-ban risk [UNVERIFIED for specific ban rates; well-known community risk] | [SRC] `extensions/whatsapp/package.json`; [DOCS] `docs/channels/whatsapp.md` |
| Signal | `signal-cli` daemon (JSON-RPC+SSE) or `bbernhard/signal-cli-rest-api` container; JVM or GraalVM native | **Alpha** | "Registering a phone number account with `signal-cli` can de-authenticate the main Signal app session"; prefer a dedicated number or QR-link as a linked device; old signal-cli releases break as server APIs change | [DOCS] `docs/channels/signal.md` |
| Telegram | `grammy` 1.46.0 + throttler; Bot API | Beta | Official Bot API, low ToS risk; bots cannot read your personal (user-account) chats | [SRC] `extensions/telegram/package.json` |
| Email | IMAP plugin (`imapflow`, `mailauth`, `mailparser`), "sender-gated isolated reader sessions"; Gmail Pub/Sub hooks; `himalaya`/`gog` skills | n/a | Hook payloads are wrapped as untrusted | [SRC] `extensions/imap/package.json`; [DOCS] `docs/automation/imap.md`, `docs/automation/cron-jobs/gmail.md` |
| Calendar | via `gog` (Google Workspace CLI) skill, Apple reminders, etc.; no first-class calendar channel found | n/a | | [SRC] `skills/gog`; absence of core calendar plugin [UNVERIFIED] |
| GitHub | `extensions/github` (managed GitHub identity, `github_publish`), `gh-issues`/`github` skills | n/a | | [SRC] `extensions/github`; [DOCS] `docs/gateway/sandboxing.md` § Managed GitHub identity |
| Meetings | Google Meet, Teams, Zoom, Slack huddles plugins that **join via Chrome** (local or on a node), plus Twilio dial-in for Meet. "There is no automatic consent announcement when the plugin joins a call." | Alpha (voice) | Consent is on the operator | [DOCS] `docs/plugins/meeting-plugins.md`, `docs/plugins/google-meet.md` |
| Others | Discord (Stable), iMessage/BlueBubbles, Matrix, MS Teams, Google Chat, Mattermost, IRC, Nostr, LINE, Feishu, WeChat/WeCom, Zalo, X, SMS, Twitch, etc. | mixed | | [SRC] `extensions/`, `docs/channels/` |

DM security: unknown senders go through **pairing by default**, with allowlists, mention gating, `contextVisibility`, and bot-loop protection. `SECURITY.md` concedes allowlists "do not guarantee universal supplemental-context redaction across every channel". [DOCS] `README.md` § Security, `SECURITY.md` § Context Visibility

**Fit:** this is OpenClaw's strongest asset for us. Channel breadth plus battle-tested reconnection/dedupe/threading logic is expensive to rebuild. Note that the underlying libraries are ordinary OSS we could use directly: Bolt, grammY, signal-cli, Baileys, imapflow.

---

## 9. Coding-agent integration

**Native.**

- **ACP** (Agent Client Protocol) through the official `@openclaw/acpx` plugin: Claude Code (`@agentclientprotocol/claude-agent-acp` 0.99.1), Codex (`codex-acp` 2.3.0), Gemini CLI, Cursor, Copilot, OpenCode, Droid. Sessions are `agent:<id>:acp:<uuid>`, chat- or thread-bindable, with `/acp spawn|steer|stop`, resume, and background-task tracking. [SRC] `extensions/acpx/package.json`; [DOCS] `docs/tools/acp-agents.md`
- **Native Codex app-server harness** (`extensions/codex`, bundles `@openai/codex` 0.172.0) is the *default* path for `openai/gpt-*`, with `/codex bind`, steer and stop. [SRC] `extensions/codex/package.json`; [DOCS] `docs/plugins/codex-harness.md`
- **CLI backends:** Claude Code as an agent's *model runtime* (warm subprocess, session resume). Gateway tools only reach it via an MCP bridge. [DOCS] `docs/gateway/cli-backends.md`, `docs/providers/anthropic.md`
- **`openclaw mcp serve`** lets Claude Code or Codex connect *into* OpenClaw conversations as MCP clients; `openclaw acp` exposes a Gateway session *as* an ACP server for IDEs. [DOCS] `docs/tools/acp-agents.md`
- **Managed git worktrees:** a branch and checkout per task outside the source repo, recorded in the state DB, snapshot before removal, capacity eviction, per-checkout `TMPDIR`. Projects cloned by OpenClaw *always* use managed worktrees. [DOCS] `docs/concepts/managed-worktrees.md`
- **Cloud workers:** session coding work runs on disposable machines (Crabbox; AWS snapshots, warm images, devcontainer support, setup secrets via protected egress). [DOCS] `docs/gateway/cloud-workers.md`
- **`coding-agent` skill:** background Codex/Claude Code/OpenCode workers with mandatory git-prep rules. It uses `bypassPermissions` for Claude Code. [SRC] `skills/coding-agent/SKILL.md`
- **Security boundary:** ACP harnesses run on the host, outside the OpenClaw sandbox; `sandbox: "require"` is unsupported for ACP; sandboxed requesters cannot spawn ACP. [DOCS] `docs/tools/acp-agents/delivery.md`

**Fit:** this is arguably the most complete existing "drive Claude Code/Codex from chat" integration, and worktrees and cloud workers match our EM mission model. **However**, the sandboxing story for external harnesses is "the harness's own permissions". Our requirement (isolated worktrees **plus** sandboxing **plus** scoped permissions) would need us to wrap the harness in our own container/VM regardless, at which point OpenClaw is a remote control, not an isolation layer.

---

## 10. Custom tools, plugins, skills, and ClawHub

**Native.**

- **Plugin SDK** (`openclaw/plugin-sdk/*`): channel, provider, tool, memory, harness, hooks and service-scheduler capabilities. `definePluginEntry`, typed `api.on("before_tool_call" | ...)` hooks, manifest, install from npm or ClawHub, `plugins.allow` pinning. [DOCS] `docs/plugins/building-plugins.md`, `docs/plugins/sdk-overview.md`, `docs/plugins/hooks/tool-policy.md`
- **Plugins are in-process and fully trusted:** "Plugins can execute with the same OS privileges as the OpenClaw process... Runtime helpers are convenience APIs, not a sandbox boundary." [DOCS] `SECURITY.md` § Plugin Trust Boundary
- **Skills:** `SKILL.md` folders (AgentSkills-style), per-agent allowlists, Skill Workshop (agent-authored skills), path containment checks, `security.installPolicy` (a local policy command before installs), and verification of the `clawhub.skill.verify.v1` trust envelope. [DOCS] `docs/tools/skills.md`
- **ClawHub** (`clawhub.ai`) registry controls today: a 14-day GitHub account age, static and AST-adjacent pattern scanning, an LLM agentic-risk review, VirusTotal (if operator keys are configured), moderation status, badges, and community reports. The project's own threat model states: "**No runtime execution sandbox isolates a skill from the agent's own privileges once installed**", and lists "Implement skill execution sandboxing" as an open **P0**. Self-rated maturity: ClawHub **Alpha**. [DOCS] `docs/security/THREAT-MODEL-ATLAS.md` §4, §6.1; [SRC] `qa/maturity-scores.yaml`
- **MCP:** an MCP client (`docs/tools/mcp.md`) with durable MCP tool grants, and an MCP server (`openclaw mcp serve`). [DOCS]

**Fit:** the extension surface is huge. Writing a plugin means writing in-process TypeScript against a fast-moving SDK with migration guides (`docs/plugins/sdk-migration`). For least privilege we would rather expose our tools as out-of-process MCP servers with their own auth, which OpenClaw supports.

---

## 11. Model routing, failover, providers

**Native.**

- Dozens of providers (Anthropic, OpenAI/Codex, Google/Gemini, Bedrock, Vertex, Azure/Foundry, OpenRouter, LiteLLM, Vercel/Cloudflare AI gateways, Ollama, vLLM, SGLang, LM Studio, llama.cpp, Groq, Mistral, DeepSeek, xAI, etc.). [SRC] `extensions/` directory listing
- Per-agent primary model, `agents.defaults.subagents.model`, per-cron-job `--model`/`--fallbacks`, plus `utilityModel` and `decisionModel` roles (typed classification/score/boolean). [DOCS] `docs/concepts/multi-agent.md`, `docs/concepts/decision-models.md`, `docs/automation/cron-jobs/payloads.md`
- **Two-stage failover:** auth-profile rotation within a provider, then model fallbacks. Cooldowns, billing disables, honoured `Retry-After`, a shared TPM admission gate, and same-model bounded recovery that continues the transcript. Per-model exec ceilings (`tools.byProvider[...]`). [DOCS] `docs/concepts/model-failover.md`, `docs/tools/permission-modes.md`
- Usage tracking from provider usage endpoints, local cost estimates, `/usage cost`. **No native hard spend cap found.** The docs point to provider/LiteLLM key limits. [DOCS] `docs/concepts/usage-tracking.md`, `docs/providers/litellm.md`

**Fit:** good. It satisfies "different models per agent role" natively. A hard spend limit would be ours (e.g. a LiteLLM proxy with per-key budgets in front of all providers, which also centralizes the "no company data to external providers" egress policy).

---

## 12. Sandboxing, tool policy, elevated mode

**Native.**

- `agents.defaults.sandbox.mode`: `off | non-main | all` (**default `off`**); scope per session/agent/shared; `workspaceAccess` none/ro/rw. Backends: **Docker, Podman, SSH, OpenShell, Crabbox**. A sandboxed browser image. "This is not a perfect security boundary." [SRC] `src/agents/sandbox/types.ts` (`mode: "off" | "non-main" | "all"`); [DOCS] `docs/gateway/sandboxing.md`, `SECURITY.md` ("`agents.defaults.sandbox.mode` defaults to `off`")
- `tools.exec.host: auto` means sandbox if active, otherwise gateway host. [DOCS] `SECURITY.md`
- **Tool policy** (allow/deny, profiles such as `tools.profile: "messaging"`) applies *before* the sandbox; a denied tool stays denied. [DOCS] `docs/gateway/sandboxing.md`, `docs/gateway/sandbox-vs-tool-policy-vs-elevated.md`
- **`tools.elevated`** is an explicit escape hatch that runs exec on the host from a sandboxed session. [DOCS] same
- **Code Mode:** the default `node` executor uses `node:vm`, which "**is not a security boundary**". A `quickjs` WASM executor is available as the hardened option. [DOCS] `SECURITY.md` § Code Mode Executors
- Egress: an operator-managed HTTP proxy (`proxy.enabled`) and protected-egress secret substitution for cloud workers. [DOCS] `docs/security/network-proxy.md`, `docs/gateway/cloud-workers.md`

**Fit:** usable building blocks. With sandbox `all`, `workspaceAccess: none`, strict tool profiles, `quickjs` Code Mode and `tools.exec.mode: ask|allowlist` you get a reasonable posture, but every one of those is opt-in against permissive defaults, and the escape hatches (elevated, ACP-on-host, plugins in-process) remain.

---

## 13. Event-driven workflows, hooks, webhooks

**Native.**
- **Internal hooks** (`HOOK.md` scripts) on lifecycle events: `/new`, `/reset`, `/stop`, compaction, gateway startup, message flow. [DOCS] `docs/automation/hooks.md`
- **Plugin hooks** (typed, in-process): `before_tool_call`, after-tool, transcript-write rewrite, final-model-request screening. [DOCS] `docs/plugins/hooks.md`, `docs/plugins/hooks/tool-policy.md`, `docs/gateway/security/prompt-injection.md`
- **Inbound HTTP webhooks** and the Gmail Pub/Sub trigger; outbound webhook delivery from automations; `mcp-events` plugin; standing intents (event-conditioned). [DOCS] `docs/automation/cron-jobs/webhooks.md`, `docs/automation/mcp-events.md`, `docs/concepts/standing-intents.md`
- **Standing orders** = persistent authority text in `AGENTS.md` (prompt-level). [DOCS] `docs/automation/standing-orders.md`

**Gap:** there is no external durable event bus or log. Events are in-process and WS events are not replayed (section 2). For "event-driven, idempotent, deduped, auditable" across our components we need our own log (e.g. a Postgres outbox/events table, or NATS JetStream).

---

## 14. Observability, extensibility, operational complexity

- **Observability:** `diagnostics-otel` (OTLP/HTTP metrics, traces, logs; W3C `traceparent` to providers), `diagnostics-prometheus`, JSONL logs, `openclaw doctor`, `openclaw security audit`, `/readyz`, crash records, a run inspector, and the audit ledger. [DOCS] `docs/gateway/opentelemetry.md`, `docs/gateway/prometheus.md`, `docs/gateway/audit.md`, `docs/gateway/restart-recovery.md`. This is good.
- **Runtime:** Node `>=24.16.0 <25 || >=26.1.0` (24.22.1+/26.12.1+ "strongly recommended for security"). A pnpm workspace; 76 runtime deps at the root, with plugins bundling their own; `pnpm-lock.yaml` is 19,544 lines; a Bun binary is involved in the Docker build; the Docker source build needs ≥6 GB RAM. [SRC] `package.json` `engines`, `Dockerfile`; [DOCS] `README.md`, `docs/install/docker.md`
- **Codebase size:** ~17.6k non-test `.ts` files and **~3.26M lines** in `src/`; **~1.18M lines** in `extensions/`. [SRC] `find`/`wc` on the clone. No single person can review this, and each release diff is enormous (2026.11.10 changelog: 13,692 lines). [DOCS] `CHANGELOG/2026.11.10.md`
- **Install:** `curl | bash` installer, npm global, Docker, Nix (Experimental), systemd/launchd daemon via `openclaw onboard --install-daemon`. [DOCS] `README.md`
- **Telemetry:** the **daily update check is on by default** and records version/platform and derives approximate location. Anonymous feature stats are opt-in. Opt out with `update.checkOnStart: false` or `OPENCLAW_NO_AUTO_UPDATE=1`. Auto-apply of updates defaults to `false`. [DOCS] `README.md`, `docs/gateway/telemetry.md`; [SRC] `src/config/schema.help.core.ts`
- **Config:** JSON5 `~/.openclaw/openclaw.json` with hot reload and frequent schema migrations through `openclaw doctor --fix`. Legacy keys get rejected (e.g. mixed `security/ask` vs `mode`). [DOCS] `docs/tools/exec-approvals.md` § `tools.exec.mode`

**Operational complexity:** moderate to run, high to *own*. Upgrades are frequent and large, carry config migrations, and many of them are security fixes you must take.

---

## 15. SECURITY (current state, thorough)

### 15.1 Official threat model and trust model
- `SECURITY.md`: "local-first agent infrastructure for trusted operators; **not designed as a shared multi-tenant boundary**". Authenticated callers are trusted operators. The HTTP bearer secret gets full scope. Plugins are trusted computing base. "The model/agent is **not** a trusted principal". **Prompt-injection-only attacks are out of scope** unless they cross auth/policy/sandbox/approval. Public internet exposure is out of scope. Writing to `~/.openclaw` or `MEMORY.md` already counts as trusted. "Anyone who can operate an agent can make it do anything that agent can do. Session ownership, visibility, and presence are usability features, not security boundaries." [DOCS] `SECURITY.md`
- `docs/security/THREAT-MODEL-ATLAS.md` is a MITRE-ATLAS-based model. It rates T-EXEC-001 (prompt injection to execution), T-PERSIST-001 (malicious skill) and T-EXFIL-003 as **Critical/P0**. Open recommendations include **R-002 skill execution sandboxing (P0)**, **R-005 token encryption at rest (P1)**, R-007 URL allowlisting for `web_fetch`, R-009 config integrity verification, and **R-010 update signing and version pinning (P2)**. [DOCS]
- **Secrets at rest:** config, `credentials/**` (e.g. WhatsApp `creds.json`), SQLite (OAuth tokens, model auth profiles), and transcripts are on disk. Guidance is file perms 600/700 plus full-disk encryption. SecretRef providers (env/file/exec/store, 1Password, Vault plugins) exist for some secrets. [DOCS] `docs/gateway/security/secrets-and-storage.md`; [SRC] `extensions/vault`, `extensions/onepassword`

### 15.2 Advisories (primary source: GitHub Security Advisories API, fetched 2026-11-29)
- **723 published GHSAs** for the repo between Jan and Nov 2026: **14 critical, 250 high, 390 medium, 69 low**. Only 39 carry CVE IDs. By month: Jan 3, **Feb 220, Mar 204**, Apr 108, May 67, Jun 45, Sep 75 (a batch on 2026-09-11), Nov 1. [DOCS] `https://api.github.com/repos/openclaw/openclaw/security-advisories`
- Critical examples:
  - GHSA-gv46-4xfq-jv58: RCE via node-invoke approval bypass (2026-02-14)
  - GHSA-qrq5-wjgg-rvqw: path traversal in plugin installation
  - GHSA-4jpw-hj22-2xmc / -rqpp-rjj8-7wv8 / -hf68-49fm-59cq / -fqw4-mph7-2vr8 / -9hjh-fr4f-gxc4 / -hc5h-pmr3-3497: multiple **scope-escalation-to-`operator.admin`-to-node-RCE** chains (March)
  - GHSA-8rh7-6779-cjqq: CWD `.env` injection allowing config takeover
  - GHSA-9p3r-hh9g-5cmg: **sandbox escape via a TOCTOU race**
  - GHSA-g5cg-8x5w-7jpm: heartbeat context bypassing the sandbox via `senderIsOwner`

  [DOCS] same API
- Recent highs (Sept–Nov 2026):
  - "Reusable exec approvals could authorize changed arguments" (GHSA-74gc-hg2m-79p9 / CVE-2026-100560)
  - "Exec wrapper allowlists could trust arbitrary inner commands"
  - "Escaped newlines could confuse exec allowlist parsing"
  - "Exec approvals could outlive their reviewed working directory"
  - "Codex native tools could ignore per-chat policy"
  - "message.action could trust spoofed requester provenance"
  - "Dreaming could widen restricted sender authority"
  - "Signal reactions could bind to the wrong approval"
  - "Google Meet node commands could skip exec approvals"
  - **"OpenClaw delegation could skip approval for restricted agents"** (GHSA-pw3x-g8v8-fvj2, high, 2026-11-19)

  [DOCS] same API; [3P] vulncheck.com, sentinelone.com
- Widely reported CVEs (third-party trackers):
  - CVE-2026-25253: one-click RCE via token exfiltration over WS, fixed 2026.1.30
  - CVE-2026-32922: CVSS 9.9 privilege escalation via `rotateDeviceToken`
  - CVE-2026-33579: pairing to admin, fixed 2026.3.28
  - CVE-2026-44114: workspace `.env` overriding `OPENCLAW_*`, fixed 2026.4.20
  - CVE-2026-41295: untrusted workspace plugins executing during channel setup
  - CVE-2026-32061: `$include` path traversal

  [3P] broadcom.com, sentinelone.com, armosec.io, nvd.nist.gov (verify against GHSAs)
- **Reading this:** the high count partly reflects a very active, transparent disclosure process (a good sign). It also shows that **the approval/scope/policy layer, the part we would rely on, is where bugs keep appearing**, and new ones are still landing in November 2026. [UNVERIFIED interpretation]

### 15.3 Malicious skills (ClawHub supply chain)
- **ClawHavoc** (late Jan to Feb 2026). Koi Security audited 2,857 skills and found **341 malicious**, 335 of them from one campaign using fake "Prerequisites" steps that install **Atomic macOS Stealer (AMOS)**, which targets keychain, browser data, wallets and SSH keys. Later counts: Antiy CERT 1,184 across 12 author IDs; Acronis 575. At the time the only publish gate was a GitHub account at least one week old. The response was user reporting, auto-hiding after 3 reports, then scanning. Unit 42 later found lures that evaded detection. [3P] thehackernews.com, esecurityplanet.com, cybersecuritynews.com, unit42.paloaltonetworks.com, trendmicro.com, labs.cloudsecurityalliance.org (CSA note 2026-07-07)
- Current mitigations (14-day account age, pattern/LLM/VirusTotal scanning, verify envelope) are documented, but skills still have **no runtime isolation**. [DOCS] `docs/security/THREAT-MODEL-ATLAS.md` §4

### 15.4 Exposed instances
- Censys, 2026-01-31: **21,639** publicly reachable instances (matched by Control UI page titles). Censys states the default listens locally, so exposure is operator-made; most still required a token. [3P] censys.com
- SecurityScorecard STRIKE: **40,214** instances / 28,663 IPs (Feb 2026). The Register / Bitdefender: **>135,000**, with "63% without authentication" (secondary, least certain). Cyera: 24,478 via Shodan. [3P] infosecurity-magazine.com, theregister.com, bitdefender.com, cyera.com
- Current code: loopback by default, auth required for non-loopback binds, **but** a Docker container with Tailscale off binds `0.0.0.0` (auth still required). [DOCS] `docs/gateway/config-gateway.md`

### 15.5 Prompt-injection posture
- External content is wrapped with `<<<EXTERNAL_UNTRUSTED_CONTENT>>>` markers. Chat-template special tokens are stripped. Internal markup is stripped from outbound replies. A final-model-request hook allows screening and redaction. Memory taint and provenance (section 5). Explicit guidance: a "reader agent" pattern for untrusted mail, strong models for tool-enabled agents, disable `web_*`/browser unless needed, `strictInlineEval`. [DOCS] `docs/gateway/security/prompt-injection.md`
- **The posture is honest. It amounts to: "prompt injection will happen; your boundaries are tool policy, sandbox and approvals"**, and those default to permissive (section 7, section 12). Gmail hook isolation "does not remove the target agent's tool or workspace permissions". [DOCS] same

---

## 16. Native vs extension vs absent, against the Personal Agent OS brief

| Brief component | OpenClaw status | Notes |
|---|---|---|
| Chief of Staff (triage, commitments, 3-line proposals, approvals, silence by default) | **Partial native**: coordinator preset, ambient room events (silent by default), automations, standing intents, approvals via hooks. **Absent**: commitment tracking (experiment *removed*), typed proposals | Build the logic ourselves |
| Project Leads (persistent, deep project memory, reads repos, no prod code) | **Native-ish**: per-agent workspace, project-scoped memory, sandbox `workspaceAccess: ro`, tool deny for write/exec | "No prod code" must be tool policy plus repo permissions, not a prompt |
| Comms/Writing agent (Gemini; cannot send; cannot add commitments) | **Native-ish**: per-agent model (google provider), deny the `message` tool | "Cannot add commitments" needs our own commitment store ACL |
| Meeting Intelligence (prep, consented transcription, extraction) | **Extension**: Meet/Teams/Zoom/huddle plugins (Chrome-based, Alpha), realtime transcription | No consent automation |
| EMs per mission, modes, worktrees, sandbox, concurrent, chat mid-mission | **Mostly native**: sub-agents + ACP/Codex + managed worktrees + cloud workers + steer | ACP is outside the sandbox; orchestration is LLM-driven |
| Ephemeral scoped subagents with budgets; bounded recursion | Depth/fan-out **native**; per-subagent tool policy **native**; **$ budgets absent** (token budgets only on Goals) | |
| Ingestion: Slack in+out, GitHub, email, calendar, Telegram, Signal, WhatsApp, transcripts, agent convos | **Largely native** (calendar via skills only) | ToS risk for WhatsApp/Signal |
| Relevance/permission routing; personal vs professional domains | Bindings plus routing **native**; **real domain separation = separate Gateways** | |
| Explicit source authorization, auditable | Pairing, allowlists, metadata audit ledger **native** | Content-level audit absent by design |
| Memory layers, provenance, temporal, conflicts, versioning, ACLs, typed epistemic status | Provenance **native and strong**; typed status / ACLs / versioning **absent or partial** | |
| Permissions at tool/infra level, action-bound approvals with expiry, standing authorizations, kill switch, spend limits | Approvals and grants **native**; expiry **opt-in**; kill switch **partial**; spend limits **absent** | Trust model: approvals are not an auth boundary |
| Prompt-injection defenses | **Native, documented** | Effective only with non-default hardening |
| VPS, survives disconnect/crash/restart; later remote workers | **Native**: systemd/launchd, restart markers, nodes, SSH/OpenShell/Crabbox backends, Tailscale | Recovery is "LLM resume", not replay |
| Postgres, event-driven, idempotency, dedup, retries, cancel, timeouts | Postgres **supported**; idempotency keys/dedupe/timeouts/cancel **native** in-process; **durable external event log absent** | |
| Model-agnostic, per-role models | **Native** | |
| Synthetic data / mocked integrations first | `qa-channel`, `qa-lab`, `synthetic` provider extensions exist | [SRC] `extensions/qa-channel`, `extensions/synthetic` (not inspected in depth) |

---

## 17. Where it could host parts of the Personal Agent OS, and where it would fight us

### Could host (with hardening)
1. **Channel edge / ingestion adapters**: Slack (user token, read-only), Telegram, Signal, WhatsApp, IMAP, Discord. This is the most valuable reusable piece.
2. **Cockpit UX**: Control UI, TUI and mobile apps for chatting with agents and resolving approvals while away from the laptop.
3. **Coding-mission remote control**: ACP/Codex sessions bound to chat threads, managed worktrees, cloud workers. Only if each harness runs inside *our* sandbox (container/VM per mission).
4. **Scheduler for simple monitors and reminders** (automations), if we accept LLM-turn semantics.
5. **Design reference** for memory provenance, taint, exact-binding grants, the restart-marker protocol, the announce chain, and approval-scope typing.

### Would fight us
1. **Authority location.** OpenClaw wants to be *the* control plane: config, approvals, sessions, memory, audit. Our design needs our policy service and event log to be authoritative. Running two control planes means duplicated state, conflicting approval UIs, and unclear source of truth.
2. **Trust model.** In-process plugins, operator = full trust, sessions are not boundaries. Personal vs professional domains require separate Gateways and hosts.
3. **Permissive defaults** (exec `full`/`off`, sandbox `off`, cross-agent access on, Swarm on, depth 5). Every new release can add surface that needs re-hardening.
4. **Durability semantics.** Resume-by-prompt, events not replayed, no shared-store HA. Our missions need deterministic, idempotent state machines.
5. **Memory model.** Markdown files plus LLM dreaming as the single writer of curated memory. We want typed records (fact / preference / assumption / proposed / confirmed), ACLs and versioning in Postgres, and explicit human confirmation of decisions.
6. **Churn and auditability.** ~4.4M LOC, thousands of commits a week, frequent removals (TaskFlow, inferred commitments), constant config migrations, and a steady stream of security fixes we must take quickly. That sits badly with "simplest architecture that works" and with a company security review.
7. **Data-egress policy.** A daily update check by default, a large plugin surface, and in-process third-party code. Proving that "no company data reaches external providers" is harder with OpenClaw in the loop.

---

## 18. Recommendation

1. **Do not use OpenClaw as the foundation or control plane.** Build a small core we own: Postgres (state, events/outbox, memory records with provenance and epistemic status, approvals ledger with expiry, budgets), a policy decision point that every tool call goes through (out-of-process MCP tools with per-agent credentials), a deterministic mission orchestrator, and per-mission sandboxes (Docker/Podman or microVM) with git worktrees. Run coding agents (Claude Code, Codex) *inside* those sandboxes via their own SDK/CLI/ACP.
2. **Copy the good designs explicitly** (cheap, low risk):
   - memory origin classes and taint, with promotion gated on provenance
   - session-kind gating (cron and sub-agents never write curated memory)
   - exact argv/cwd/env/executable-hash binding for approvals
   - standing grants invalidated by any definition change, with mandatory expiry
   - typed approval scopes (`message-send`, `payment`, `external-post`)
   - restart markers plus "resume scope tokens"
   - depth/fan-out caps with cascade stop
   - inbound pairing for unknown senders
3. **Optional, later:** if building Signal/WhatsApp/Slack-user-token adapters proves costly, evaluate OpenClaw as a **quarantined channel-edge appliance**. Set it up as follows:
   - a dedicated VPS or OS user
   - a pinned extended-stable version with update checks disabled
   - sandbox `all`, all tools denied except one plugin that forwards normalized events to our bus and accepts outbound sends *only* after our approval service signs them
   - no LLM work inside OpenClaw at all

   Compare that cost honestly against using Bolt, grammY, signal-cli or Baileys directly. For a single user those libraries are small, and they avoid importing 4M LOC.
4. **Whatever we choose:** WhatsApp via Baileys and Signal via signal-cli are unofficial clients with account-ban and de-auth risk; use dedicated numbers or linked-device mode and keep them in the personal domain. For Slack ingestion of the owner's own messages, a user token needs workspace-admin approval. That is a company-policy question before any code.

---

## 19. Sources

Primary (repo, at commit e52c1a9e, 2026-11-29):
- https://github.com/openclaw/openclaw, plus files cited inline (`README.md`, `VISION.md`, `SECURITY.md`, `LICENSE`, `package.json`, `qa/maturity-scores.yaml`, `skills/coding-agent/SKILL.md`, `src/infra/exec-approvals-config.ts`, `src/plugin-sdk/session-visibility.ts`, `src/config/agent-limits.ts`, `src/agents/sandbox/types.ts`, `src/config/paths.ts`, `src/config/schema.help.core.ts`, `src/config/schema.help.runtime.ts`, `extensions/*/package.json`)
- Docs (repo `docs/`, published at https://docs.openclaw.ai): `concepts/architecture.md`, `gateway/protocol.md`, `concepts/multi-agent.md`, `tools/subagents*.md`, `concepts/memory*.md`, `concepts/standing-intents.md`, `concepts/decision-models.md`, `concepts/queue.md`, `concepts/model-failover.md`, `concepts/usage-tracking.md`, `concepts/managed-worktrees.md`, `concepts/agent-runtimes.md`, `automation/*.md`, `gateway/restart-recovery.md`, `gateway/heartbeat.md`, `gateway/sandboxing.md`, `gateway/postgresql.md`, `gateway/cloud-workers.md`, `gateway/config-gateway.md`, `gateway/audit.md`, `gateway/telemetry.md`, `gateway/opentelemetry.md`, `gateway/security/prompt-injection.md`, `gateway/security/secrets-and-storage.md`, `tools/exec-approvals.md`, `tools/permission-modes.md`, `tools/acp-agents*.md`, `tools/lobster.md`, `tools/skills.md`, `tools/swarm.md`, `tools/goal.md`, `plugins/hooks/tool-policy.md`, `plugins/meeting-plugins.md`, `plugins/google-meet.md`, `plugins/workboard.md`, `providers/anthropic.md`, `providers/litellm.md`, `channels/slack/setup.md`, `channels/whatsapp.md`, `channels/signal.md`, `channels/ambient-room-events.md`, `security/THREAT-MODEL-ATLAS.md`, `maturity/scorecard.md`
- https://docs.openclaw.ai/concepts/multi-agent (live check)
- GitHub API: https://api.github.com/repos/openclaw/openclaw, `/releases`, `/commits`, `/contributors`, `/security-advisories` (fetched 2026-11-29)

Third-party:
- https://censys.com/?p=3946 (exposure, 2026-01-31)
- https://www.theregister.com/2026/02/09/openclaw_instances_exposed_vibe_code/
- https://www.infosecurity-magazine.com/news/researchers-40000-exposed-openclaw
- https://bitdefender.com/en-us/blog/hotforsecurity/135k-openclaw-ai-agents-exposed-online
- https://www.cyera.com/research/the-openclaw-security-saga-how-ai-adoption-outpaced-security-boundaries
- https://hunt.io/blog/cve-2026-25253-openclaw-ai-agent-exposure
- https://thehackernews.com/2026/02/researchers-find-341-malicious-clawhub.html
- https://www.esecurityplanet.com/threats/hundreds-of-malicious-skills-found-in-openclaws-clawhub/
- https://cybersecuritynews.com/clawhavoc-poisoned-openclaws-clawhub/
- https://www.acronis.com/en/tru/posts/poisoning-the-well-ai-supply-chain-attacks-on-hugging-face-and-openclaw/
- https://unit42.paloaltonetworks.com/openclaw-ai-supply-chain-risk/
- https://www.trendmicro.com/en/research/26/b/openclaw-skills-used-to-distribute-atomic-macos-stealer.html
- https://labs.cloudsecurityalliance.org/wp-content/uploads/2026/07/CSA_research_note_openclaw_clawhub_supply_chain_risk_20260707-csa-styled.pdf
- https://www.broadcom.com/support/security-center/protection-bulletin/cve-2026-25253-openclaw-rce-vulnerability
- https://www.armosec.io/blog/cve-2026-32922-openclaw-privilege-escalation-cloud-security/
- https://www.sentinelone.com/vulnerability-database/cve-2026-44114/
- https://www.sentinelone.com/vulnerability-database/cve-2026-41295/
- https://nvd.nist.gov/vuln/detail/cve-2026-32061
- https://www.vulncheck.com/advisories/openclaw-before-2026.8.1-reusable-exec-approvals-authorization-bypass
- https://thenewstack.io/openclaw-foundation-nonprofit-status/
- https://decrypt.co/358141/openai-openclaw-founder-lead-push-personal-ai-agents
- https://openclaw.ai/foundation

---

## Verification pass (independent)

Fact-check date: 2026-11-29. I made my own shallow clone of `openclaw/openclaw` at commit `edb68208` (2026-11-29 08:04 -0600, `package.json` version `2026.11.11`). That is about 13 minutes newer than the original snapshot `e52c1a9e`. I re-fetched all published repository security advisories from the GitHub API (`gh api --paginate repos/openclaw/openclaw/security-advisories`), the release list, and the commit counts. Third-party claims were spot-checked by web search and fetch. I tried to refute each claim; results are below. Paths are relative to the repo root.

### Verdicts on the decision-critical claims

| # | Claim | Verdict | Evidence / correction |
|---|---|---|---|
| 1 | Default host exec is `security:"full"`, `ask:"off"` | **Confirmed** | [SRC] `src/infra/exec-approvals-config.ts` lines 94–96: `DEFAULT_SECURITY = "full"`, `DEFAULT_ASK = "off"`, ask fallback `deny`. Consumed in `src/infra/exec-approvals-resolver.ts:35`. [DOCS] `docs/tools/exec.md:211` says "No-approval host exec is the default for gateway and node (`mode=full`)". Onboarding does not harden this: `docs/start/wizard.md:241` says it writes `tools.profile: "full"` when no profile is set. |
| 2 | Sandbox defaults to `off`; workspace is "not a hard sandbox" | **Confirmed** | [SRC] `src/agents/sandbox/config.ts:220` `mode: agentSandbox?.mode ?? globalSandbox?.mode ?? "off"`. [DOCS] `SECURITY.md:146`, `docs/concepts/multi-agent.md:47`, `docs/gateway/sandboxing.md:12`. |
| 3 | Cross-agent session access is on by default; an empty allowlist allows every pair | **Confirmed, and broader than stated** | [SRC] `src/plugin-sdk/session-visibility.ts:213-216` (`enabled = ...enabled !== false`; empty `allow` gives `() => true`). The report missed a second default: `resolveSessionToolsVisibility` (same file, lines 131–137) defaults `tools.sessions.visibility` to `"all"`. [DOCS] `src/config/schema.help.runtime.ts:612` defines that as "any session on the Gateway, including other agents **and users**". Sandboxed agents are clamped to `"tree"` (`sandbox.sessionToolsVisibility` default `"spawned"`). Sandbox is off by default, so the clamp is inactive by default. |
| 4 | ACP harnesses run outside OpenClaw's sandbox; exec approvals do not gate Claude Code's own tools; the bundled skill uses `bypassPermissions` | **Partially true (missing mitigating context)** | [DOCS] `docs/tools/acp-agents/delivery.md:142-160` confirms ACP runs on the host, "OpenClaw's sandbox policy does **not** wrap ACP harness execution", and `sandbox:"require"` is unsupported. [DOCS] `docs/providers/anthropic.md:229-231` confirms "exec approvals do not gate Claude's own tools"; schema-valid native calls do pass `before_tool_call`. [SRC] `skills/coding-agent/SKILL.md:45,156` confirms `--permission-mode bypassPermissions --print`. **Missing context:** (a) ACPX's own harness permission default is conservative. `permissionMode=approve-reads` and `nonInteractivePermissions=fail` mean writes and exec need prompts, and in non-interactive sessions they fail [DOCS `docs/tools/acp-agents-setup.md:560`]. `approve-all` is an explicit opt-in "break-glass" setting. (b) The `coding-agent` skill is gated on `skills.entries.coding-agent.enabled` [SRC `SKILL.md` metadata `requires.config`], so it is opt-in. It launches through the exec tool, so host exec policy applies to *starting* `claude`, though not to Claude's own tool calls afterwards. The architectural conclusion stands: OpenClaw provides no OS-level isolation for external harnesses. |
| 5 | Restart recovery = one "inspect and continue" input; no replay; sub-agents not resumed independently | **Confirmed** | [DOCS] `docs/gateway/restart-recovery.md:14-20` ("one ordinary system input asking the agent to inspect current state... the Gateway does not reconstruct or replay the old execution") and line 202 ("Running sub-agent: Stops quietly; its root requester receives the resume input"). [DOCS] `docs/concepts/architecture.md:174` "Events are not replayed. Clients must refresh on gaps." [DOCS] `docs/gateway/postgresql.md:44,565`: one Gateway per store, no active-active or failover. |
| 6 | 723 advisories (14 critical / 250 high / 390 medium / 69 low), approval bypasses still landing in Nov 2026 | **Confirmed (counts exact); "still landing" is thin** | [DOCS] GitHub advisories API re-fetched: 723 total, 14/250/390/69, 39 with CVE IDs. By publish month: Jan 3, Feb 220, Mar 204, Apr 108, May 67, Jun 45, **Jul 0, Aug 0**, Sep 75, **Oct 0**, Nov 1. Advisories are published in **batches** (all 75 September ones on 2026-09-11 within about two minutes), so monthly counts reflect batch disclosure, not discovery rate. November has exactly **one** advisory: GHSA-pw3x-g8v8-fvj2, high, CVSS 8.8. Its affected ranges are `>=2026.9.2 <2026.10.33` and `>=2026.11.1 <2026.11.4`, so it was **already fixed in 2026.11.4 / extended-stable 2026.10.33 when published**. "Still appearing" is accurate for disclosures; whether bypasses are still being *found* at a high rate is [UNVERIFIED]. The CVE for GHSA-74gc-hg2m-79p9 (CVE-2026-100560) is assigned by VulnCheck, not shown in the GitHub record; fixed in 2026.8.1 [3P vulncheck.com]. |
| 7 | Plugins are in-process trusted code; installed skills have no runtime isolation | **Confirmed (with dating caveat)** | [DOCS] `SECURITY.md:153,282-283` (plugins are the TCB, "same OS privileges", helpers are "not a sandbox boundary"). [DOCS] `docs/security/THREAT-MODEL-ATLAS.md:151` ("No runtime execution sandbox isolates a skill...") and §6.1 R-002 P0. Caveat: the threat model is labelled "**Version: 1.0-draft**", and a shallow clone cannot show when it was last edited. Treat the open-recommendations list as possibly stale, though nothing in the code contradicts it. |
| 8 | ClawHavoc counts vary (341 / 575 / 1,184); AMOS payload | **Confirmed, and there is an additional count** | [3P] Koi audit: 2,857 skills, 341 malicious, 335 from one campaign using fake prerequisites to install Atomic macOS Stealer (via THN/SC World/Unit 42 summaries). A further data point: the Palo Alto Networks/Koi update of 2026-02-16 reports **824 malicious out of more than 10,700** skills. Trend Micro reports 39 related fake-CLI skills. Unit 42 found 5 skills that evaded scanning after VirusTotal was added. I did not re-verify the Acronis (575) or Antiy (1,184) figures myself. |
| 9 | WhatsApp via Baileys `7.0.0-rc14` (unofficial; ToS/ban risk); Signal self-rated Alpha | **Confirmed** | [SRC] `extensions/whatsapp/package.json:13` `"baileys": "7.0.0-rc14"`. The upstream Baileys clone is also still at `7.0.0-rc14` (commit 2026-11-14), and its README disclaims any WhatsApp affiliation and warns against ToS-violating or automated use [SRC `WhiskeySockets_Baileys/README.md:27-32`]. OpenClaw's own `docs/channels/whatsapp.md` recommends a dedicated number but says **nothing about ban or ToS risk**. [SRC] `qa/maturity-scores.yaml:3149-3175`: Signal is `alpha` (quality 59, completeness 66). **Those scores were last computed 2026-09-19 by `codex`**, so they are more than two months old. Overall "Alpha 68%" confirmed in `docs/maturity/scorecard.md:26`. [DOCS] `docs/channels/signal.md:153` contains the signal-cli de-auth warning. |
| 10 | MIT licence; 501(c)(3) foundation; OpenAI a donor; founder at OpenAI | **Confirmed as self-described; independence unverified** | [SRC] `LICENSE` ("Copyright (c) 2026 OpenClaw Foundation"); [DOCS] `README.md:20,112,126` (independent 501(c)(3), "OpenAI is a donor, not an owner"; donors Amazon, Lobster Computer Company, Offline Holdings, OpenAI, Red Hat, U. Michigan). [3P] Foundation launched 2026-07-08, with Dave Morin reported as board chair and Steinberger at OpenAI leading "Claw Labs" while keeping technical direction (thenewstack, infoworld, decrypt). Critics question the neutrality claim (infoworld quote). I found no IRS or state record or charter, so independence stays [UNVERIFIED]. |

### Other claims spot-checked

- **Sub-agent limits:** confirmed. [SRC] `src/config/agent-limits.ts:20-24`: depth 5, children 5, 8 concurrent "per immediate spawning/controller session". Separately, the top-level agent concurrency default is `max(8, CPUs × 4)` (same file, lines 5–16), which the report did not mention.
- **Swarm on by default:** confirmed. [DOCS] `src/config/schema.help.runtime.ts:186` ("Default is on"), `docs/tools/swarm.md:13`.
- **Code Mode `node:vm` is not a boundary:** confirmed [DOCS `SECURITY.md:161`]. Nuance: when `tools.codeMode` is absent, Code Mode uses **automatic per-model activation**, so the non-isolating `node` executor can be live by default for some models.
- **Memory provenance (unforgeable origin class, never defaulted to owner, untrusted excluded from promotion, dreaming on by default):** confirmed. [DOCS] `docs/concepts/memory-architecture.md:78-93,124-129,174,189-191`.
- **Removed features:** confirmed. [DOCS] `docs/automation/index.md:76` (TaskFlow/Tasks ledger) and `:110` (inferred commitments removed in v2026.8.1).
- **Audit ledger is metadata-only and bounded:** confirmed [DOCS `docs/gateway/audit.md:3,14-22`]. Also, "execution identity recording is off by default" (line 91).
- **Grant expiry unset by default:** confirmed [DOCS `docs/tools/exec-approvals.md:670-674`].
- **Slack user token read-only by default:** confirmed [DOCS `docs/channels/slack/setup.md:557`].
- **No hard spend cap:** not refuted. A grep of docs and config help finds only provider-reported budget *display* (`docs/concepts/usage-tracking.md`), provider spend-limit error classification (`docs/concepts/model-failover.md:466`) and Goal token budgets. The absence itself remains [UNVERIFIED].
- **No single kill switch:** not refuted. No "kill switch / emergency stop / lockdown" feature for the runtime appears in `docs/`; the only kill switch mentioned is for Logbook screen capture. [UNVERIFIED absence]
- **Size and churn:** roughly confirmed. My stricter filter (excluding any path containing `test`) gives about 2.87M lines in `src/` and 1.08M in `extensions/`, with 197 extensions. The report's 3.26M/1.18M used a looser filter; the order of magnitude (about 4M LOC) holds. Commits 2026-11-22T00:00Z to 2026-11-29T00:00Z: **2,627** (the report's 2,885 likely included 29 November). Releases: stable v2026.11.3 to .12 in 19 days plus extended-stable v2026.9.37, v2026.10.33 and v2026.10.34 [DOCS GitHub releases API].
- **Popularity:** confirmed. About 395k stars, 83k forks, 9,582 open issues+PRs (GitHub API, 2026-11-29).
- **Exposure counts:** Censys 21,639 (2026-01-31, matched by HTML title, most instances token-protected) confirmed via secondary coverage of the Censys post; SecurityScorecard 40k+ and Hunt.io 17,500+ vulnerable to CVE-2026-25253 [3P]. These numbers come from different methods and dates and are not a trend. All are early-2026 numbers; I found no late-2026 re-scan.

### Important facts the original report missed

1. **Agents can reconfigure the Gateway through the built-in `openclaw` tool, and by default this auto-applies under Full Access.** Regular agents delegate typed admin operations to the system agent through their `openclaw` tool: config writes, plugin installs, create agent, start/stop/restart Gateway. "Inferred and explicit Full Access apply permitted proposals automatically by default." `tools.openclaw.autoApproveChanges` is a "standing authorization... including configuration that can execute code on the Gateway host... even when direct execution tools are denied". When omitted, it falls back to Full Access or "independently proven unrestricted Gateway execution", which is what the default exec `full`/`off` posture provides. [DOCS] `docs/cli/openclaw.md:120-180,350-375`; `src/config/schema.help.runtime.ts:91-94`. The November advisory (GHSA-pw3x) is a bypass in exactly this path. **Architectural implication:** in a default install, a prompt-injected agent's path to self-escalation goes through config, not just exec. Any quarantined-appliance deployment must set `tools.openclaw.autoApproveChanges: false` (or deny the tool) explicitly. [Default inference chain: DOCS; exact runtime behaviour on a fresh install: UNVERIFIED]
2. **Self-learning (agent-written procedural memory) is on by default and applies changes immediately.** The `skill-workshop` plugin has `"enabledByDefault": true` [SRC `extensions/skill-workshop/openclaw.plugin.json:6`], and `autonomous.mode` defaults to `"auto"` [SRC same file; DOCS `docs/tools/self-learning.md:12-14`]. A background review every 10 model iterations saves or patches learned skills that future sessions load. The changes can be undone but are not gated by default; `propose` mode is opt-in. I found **no provenance/taint gating** for skill learning in `docs/tools/self-learning.md`, `docs/tools/skill-workshop.md` or `extensions/skill-workshop/` (grep for untrusted/taint/provenance returned nothing) [UNVERIFIED absence]. Cron, heartbeat, hook and sub-agent sessions are excluded. This is a persistence vector that bypasses the strong memory-provenance design the report praised: injected content in an interactive session could be distilled into a durable skill.
3. **Session-tool visibility default is `"all"`**, including other *users'* sessions on the Gateway (see claim 3). This matters for the personal vs professional split and for any multi-person use (`docs/start/multiplayer.md` exists).
4. **ACPX defaults are `approve-reads` / `nonInteractivePermissions=fail`** (see claim 4). This works in OpenClaw's favour, and the report's framing omitted it. The real exposure is the opt-in `approve-all` setting, the `coding-agent` skill and the Claude CLI runtime.
5. **`openclaw policy` (bundled Policy plugin)** is an enterprise **conformance/drift-detection** layer: `policy.jsonc`, scoped overlays per agent or channel, attestation hashes, `policy watch`. It explicitly "does not enforce tool calls or rewrite runtime behavior at request time" [DOCS `docs/cli/policy.md`, `docs/cli/policy/scopes.md`]. If the quarantined-appliance option is ever pursued, it partly answers the "every release adds surface that needs re-hardening" concern, because hardened posture can be checked automatically after upgrades. It is not an enforcement point.
6. **`openclaw agent exec` runs with sandbox off and Gateway-host execution fully allowed** by design (filesystem tools restricted to `--cwd`) [DOCS `docs/cli/policy.md`].
7. **Extended-stable receives security backports.** Patch numbers 33 and above in a month are reserved for extended-stable [DOCS `docs/install/development-channels.md:10-17,198-212`]. The November advisory was patched in extended-stable 2026.10.33 alongside stable 2026.11.4 [DOCS GHSA-pw3x], and v2026.10.34 shipped on 2026-11-26. This makes "pinned extended-stable" in recommendation 3 credible. It is package-only (no git checkout) and never auto-applies.
8. **Anthropic subscription policy for third-party harnesses has changed repeatedly in 2026** and directly affects using Claude Code through OpenClaw or similar tools:
   - In February Anthropic clarified its terms against using subscription OAuth in third-party harnesses, and enforcement against OpenClaw began 2026-04-04 [3P theregister.com, infoworld.com].
   - In May a separate "Agent SDK credit" was announced [3P venturebeat.com, 2026-05-13].
   - On 2026-06-15 the change was paused, and on 2026-10-07 API credits were added for linked Console orgs.
   - The current Help Center article says that when signed in with a plan, "the Claude Agent SDK and `claude -p` still draw from your subscription limits", and third-party app usage does too [DOCS support.claude.com/en/articles/15036540].

   OpenClaw also has an Anthropic usage-display fallback that reads a `claude.ai` web session cookie (`CLAUDE_WEB_COOKIE`) [DOCS `docs/concepts/usage-tracking.md:452-456`], which is a ToS-sensitive pattern. For a company setting, use API keys under a company agreement, not personal subscriptions.
9. **WhatsApp's official route is closed to general-purpose assistants.** Since 2026-01-15, Meta's WhatsApp Business API terms bar general-purpose AI assistants from being distributed on WhatsApp [3P techcrunch.com 2025-10-18, respond.io]. Together with Baileys' own ToS disclaimer, this leaves **no legitimate, officially sanctioned way** to run a general personal assistant on a personal WhatsApp account. The report's "where legitimate" in the brief should probably resolve to "export or manual forward only" for WhatsApp [UNVERIFIED interpretation].
10. **Default concurrency** for top-level agent runs is `max(8, 4 × CPU cores)` [SRC `src/config/agent-limits.ts:5-16`]. Combined with Swarm (32 concurrent, 200 per group) and depth 5, the default cost surface is large and there is no hard dollar cap. This reinforces the report's spend-limit gap.

### Net effect on the recommendation

No finding refutes the report's recommendation. Missed facts 1–3 strengthen it: in a default install, agents can reconfigure the Gateway, learn persistent skills without provenance gating, and see every session on the Gateway. Missed facts 4, 5 and 7 soften two details: ACP is not permissive by default, and posture drift can be checked automatically on a pinned extended-stable release. Those make the "quarantined channel-edge appliance" option a little more workable. A hardened appliance config must explicitly set:

- `tools.openclaw.autoApproveChanges: false` (or deny the `openclaw` tool)
- `plugins.entries.skill-workshop.enabled: false` (or `autonomous.mode: "off"`)
- `tools.sessions.visibility: "self"`
- `tools.agentToAgent.enabled: false`
- `tools.swarm.enabled: false`
- `tools.codeMode: false` (or `executor: "quickjs"`)
- `tools.exec.mode: "deny"`
- sandbox `all`
- `update.checkOnStart: false`

It should also be checked with `openclaw policy` after each upgrade. Each key name above comes from the docs or config help I cited. Validate the exact config shape against the pinned version before relying on it.

### Verification sources

- Clone: https://github.com/openclaw/openclaw at `edb682086566207ebf3d2a127ef2b8d21e5719e0` (files cited inline)
- https://api.github.com/repos/openclaw/openclaw/security-advisories (paginated, 723 records, fetched 2026-11-29); https://github.com/openclaw/openclaw/security/advisories/GHSA-pw3x-g8v8-fvj2
- https://api.github.com/repos/openclaw/openclaw/releases, `/commits?since=2026-11-22&until=2026-11-29`
- https://www.vulncheck.com/advisories/openclaw-before-2026.8.1-reusable-exec-approvals-authorization-bypass
- https://censys.com/?p=3946 ; https://www.infosecurity-magazine.com/news/researchers-40000-exposed-openclaw ; https://hunt.io/blog/cve-2026-25253-openclaw-ai-agent-exposure
- https://unit42.paloaltonetworks.com/openclaw-ai-supply-chain-risk/ ; https://www.scworld.com/news/openclaw-agents-targeted-with-341-malicious-clawhub-skills ; https://www.trendmicro.com/en_gb/research/26/b/openclaw-skills-used-to-distribute-atomic-macos-stealer.html
- https://thenewstack.io/openclaw-foundation-nonprofit-status/ ; https://www.infoworld.com/article/4196376/openclaw-becomes-a-nonprofit-foundation-as-it-seeks-to-be-the-switzerland-of-ai-2.html ; https://decrypt.co/358141/openai-openclaw-founder-lead-push-personal-ai-agents
- https://www.theregister.com/2026/02/20/anthropic_clarifies_ban_third_party_claude_access ; https://www.infoworld.com/article/4154435/anthropic-cuts-openclaw-access-from-claude-subscriptions-offers-credits-to-ease-transition.html ; https://venturebeat.com/ai/anthropic-reinstates-openclaw-and-third-party-agent-usage-on-claude-subscriptions-with-a-catch/ ; https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan
- https://techcrunch.com/2025/10/18/whatssapp-changes-its-terms-to-bar-general-purpose-chatbots-from-its-platform ; https://respond.io/blog/whatsapp-general-purpose-chatbots-ban
- Local upstream Baileys clone `repos/WhiskeySockets_Baileys` (README disclaimer, `package.json` 7.0.0-rc14)
