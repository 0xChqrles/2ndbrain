# Research digest (condensed summaries + independent verification results)

Full reports: docs/research/<key>.md



# === hermes-agent ===

**Hermes Agent: summary for the Personal Agent OS**

Full report: `docs/research/hermes-agent.md`

**What it is.** The canonical repo is `github.com/NousResearch/hermes-agent` (MIT). I checked `main` at commit `0e389af6` (2026-11-29); the latest stable release is v0.23.5 (2026-11-28). Hermes is a single-user, chat-first personal agent runtime written in Python 3.11–3.14, with Node for the TUI, desktop app and web UI.

It is huge and moves very fast:
- About 1.23M lines of Python outside the tests, and about 78k commits.
- Its own v0.23.0 release notes report about 10k commits, ~1.95k PRs and 666 contributors in the three weeks since v0.22.0.
- The top maintainer wrote about 39% of all commits.
- Stable patches ship every few days and canary builds daily.

Forking it is unrealistic, and every upgrade must be treated as a breaking change.

**Key findings by area**

- **Named agents.** "Profiles" are separate home directories, each with its own persona file (`SOUL.md`), model, memory, skills, cron jobs and chat history. The desktop's Bot Mode shows them as a roster with persistent chats, group rooms and bot-to-bot messaging. Profiles are explicitly **not a security boundary**.
- **Orchestration.**
  - `delegate_task` subagents: flat by default; depth and concurrency are configurable with no ceiling; 250 iterations per child; no USD budget.
  - Children can get their own git worktree, but only on the local terminal backend. On Docker or SSH it silently falls back to a shared directory.
  - Kanban is a durable SQLite task board shared by all profiles. A dispatcher spawns real worker processes, reclaims crashed ones and supports review lanes. It is the closest thing to our "missions".
  - The cross-machine agent-to-agent protocol (A2A) is a plugin.
- **Memory.** `MEMORY.md` (2,200 chars) and `USER.md` (1,375 chars), injected at session start and frozen until the next session. Past sessions are searchable with SQLite full-text search. A background review writes new memory and skills after turns, and a curator prunes unused skills.
  - One external memory plugin can be active at a time (Honcho, Mem0, Hindsight and others).
  - There is no provenance, no typing of facts vs preferences vs decisions, no time validity and no ACLs.
- **Durability.** Messaging sessions survive restarts. A turn that was in flight during a crash is never replayed; the session blocks until you discard it. Cron fires each job at most once and catches up missed slots. Kanban recovers crashed work. Subagent auto-resume is opt-in. Storage is SQLite only, with no Postgres backend.
- **Approvals.**
  - Approvals are enforced in code, but only for shell commands matching dangerous patterns, plus an always-on blocklist.
  - The default mode, "smart", lets an auxiliary LLM approve or deny. Grants are once, session or always, with no expiry.
  - Checks are skipped entirely on container backends.
  - A plugin hook (`pre_tool_call`) runs before every tool and can block it, escalate to a human or rewrite its arguments. Its outer wrappers ignore errors and let the call go ahead.
  - The only spend caps are declared costs on MCP tools. `hermes pause` stops new work but not work already running.
- **Official security stance.** The project's `SECURITY.md` states that "the only security boundary against an adversarial LLM is the operating system", that all authorized callers of an adapter are equally trusted, and that "profiles are not tenants".
  - GitHub has one published advisory (high severity, 2026-11-19). Third-party trackers list several more CVEs from mid-2026, and one tracker says the vendor did not respond.
  - The dashboard's plugin routes, including the Kanban API, are unauthenticated and rely on a localhost-only bind.
- **Messaging gateway.** Bundled adapters include Slack, Telegram, Signal (via a `signal-cli` daemon), WhatsApp (an unofficial WhatsApp-Web bridge, or the official Business Cloud API), email (an IMAP/SMTP bot mailbox), Teams with a meeting-transcript pipeline, and generic HMAC-verified webhooks. Gmail and Calendar are a skill using Google OAuth.
  - The model is "people talk *to* the bot". The Slack adapter even warns against user tokens.
- **Coding agents.** Claude Code and Codex are driven by bundled *skills* that run their CLIs from the terminal. An optional mode hands whole OpenAI turns to Codex's app-server. Hermes acts as an ACP server for editors; its ACP client is used only to wrap agent CLIs as model providers.
- **Models.** 40+ providers, including native Anthropic, Gemini, Vertex and Bedrock, plus OpenRouter and local models (Ollama, LM Studio, llama.cpp). Models can be set per profile, per cron job or per subagent route, with fallback chains.
- **Other strengths.**
  - The MCP client is mature: OAuth, trust levels, cost declarations.
  - Terminal backends: local, Docker, SSH, Modal, Daytona and Vercel Sandbox, plus an egress proxy that keeps credentials out of sandboxes.
  - An OpenAI-compatible API server with an idempotent Runs API that has stop, approval and clarify endpoints.
  - OpenTelemetry export.
  - It does not collect telemetry.

**Recommendation**

Do not build our control plane, memory or permission layer on Hermes. It fights us on six fronts:
1. It disclaims in-process enforcement.
2. It has no approvals bound to a specific action with an expiry, and no USD spend caps.
3. Its gateway is built for chatting with a bot, not for authorized observation of your own Slack/email traffic in both directions.
4. Its memory is tiny and untyped.
5. It is SQLite on one host.
6. Personal vs professional separation needs separate OS users or hosts.

Build a small control plane ourselves: a Postgres event log, deterministic routing, a permission service with expiring action-bound approvals and an audit log, a memory service, and a metering LLM proxy.

If you want to use Hermes, keep it as one optional, contained runtime behind an adapter:
- **Isolation:** run it in its Docker image (whole-process sandbox) on a worker, with only the credentials that role needs and no messaging credentials.
- **Control:** drive it through `/v1/runs` with idempotency keys, and route its approval requests to our approval service.
- **Policy plugin:** add a `pre_tool_call` plugin that asks our permission service about every tool call, backed by infrastructure-level denies.
- **Memory:** plug our memory in through a memory-provider plugin or MCP.
- **Settings:** set `approvals.mode: manual`, turn on memory and skill write approval, turn off auto-resume, keep the dashboard on localhost, pin the release and run contract tests on every upgrade.

It is reasonable for the Project Lead and Comms personas (a Gemini-pinned, draft-only profile) and as a cockpit chat channel. Drive Claude Code and Codex directly through their own SDKs, CLIs or ACP, not through Hermes. Spike it only with synthetic data.

**Claims a skeptic should double-check**

1. The approval gate, allowlists and redaction are explicitly not security boundaries; only OS-level isolation is. [DOCS `SECURITY.md` §2.2, §2.4]
2. "Profiles are not tenants": every profile under one OS user shares one trust envelope. [DOCS `SECURITY.md` §2.6.4, `user-guide/profiles.md`]
3. Dangerous-command checks are skipped on container backends, and the default "smart" mode is LLM-judged. [SRC `tools/approval.py:1282-1294`; DOCS `user-guide/security.md`]
4. Approval grants are once/session/always with no expiry. [SRC `tools/approval.py`; absence of expiry logic is a grep-level finding]
5. `pre_tool_call` hooks can block any tool, but the outer dispatch wrappers fail open if the hook machinery itself throws. [SRC `agent/tool_executor.py:670-684`, `model_tools.py:814-826`]
6. There is no LLM USD spend cap; only declared MCP tool costs have a `spend_limit`. [SRC `tools/mcp_tool_costs.py`, `hermes_cli/config_defaults.py`]
7. Subagent worktree isolation only works on the local backend and silently degrades elsewhere. [SRC `tools/subagent_worktree.py:3,39-47`; DOCS `features/delegation.md`]
8. Built-in memory is two Markdown files capped at about 3.5k chars total, frozen per session, without provenance or typed facts. [SRC `tools/memory_tool_store.py`, `tools/memory_tool.py:56`]
9. Persistence is SQLite only. [SRC `persistence/sqlite/`]
10. The Slack adapter is a bot (`xoxb-`) and warns against user tokens. [SRC `plugins/platforms/slack/adapter.py:1553-1585`]
11. An agent with terminal access can probably run `hermes send` to any configured target with no approval prompt. [UNVERIFIED: no matching pattern in `tools/approval_detection.py`, not tested]


## Independent verification
The original report is largely accurate and I could not refute any of its decision-critical conclusions. On commit 4b886647, 2 hours newer than the report's snapshot, claims 1, 2, 4, 5, 6, 7, 9 and 10 are confirmed. Three need correcting:
- **Claim 3:** the container skip is Docker without host mounts plus modal, daytona and vercel only. SSH still gets checks, user deny rules still apply, and the hardline floor is also skipped.
- **Claim 8:** the memory limits are configurable defaults, not hard caps.
- **Claim 11:** the ungated `hermes send` is supported at source level but was not run.

Several findings strengthen the case against using Hermes as a control or permission substrate:
- Approvals are scoped to a pattern category, not to the exact action.
- Subagents cannot get a human approval.
- About 43 advisories cited in code are unpublished.
- Opt-in telemetry exists, contrary to the FAQ.
- A mandatory NeMo Relay dependency can auto-export prompts over OpenTelemetry when OTLP env vars are set.
- 'Patch' releases contain thousands of commits.

The recommendation stands: build our own control plane, and run Hermes at most as a pinned, contained runtime. For that use, run Docker with no bind-mounts, keep messaging credentials out of the container, disable the dashboard, set OTEL_SDK_DISABLED=true and keep telemetry off. The verification section was appended to docs/research/hermes-agent.md.

- [confirmed] In-process controls (approval gate, allowlists, redaction) are not security boundaries; only the OS is
- [confirmed] 'Profiles are not tenants': all profiles under one OS user share one trust envelope
- [partially-true] Dangerous-command checks are skipped entirely on container backends, and the default 'smart' mode is LLM-judged — correction: The skip applies to Docker only when no host paths are bind-mounted, and to modal, daytona and vercel_sandbox. SSH still gets the checks. The user's approvals.deny rules still apply in containers, but the hardline floor does not, which contradicts the report's 'hardline always on'. execute_code gets no check in containers. Smart is the default.
- [confirmed] Approval grants are once/session/always with no expiry — correction: It is stronger than the report says: grants cover a whole pattern category, not the exact command, so a 'session' grant approves every later command in that category.
- [confirmed] pre_tool_call hooks can block any tool, but the outer dispatch wrappers fail open — correction: Two more gaps: invoke_hook returns [] under the private safe-worker/safe-mode bootstrap (hermes_cli/lifecycle.py:30-37). On the Codex app-server runtime, Codex runs shell and apply_patch itself, outside Hermes tool dispatch, so a Hermes policy plugin does not see them (docs-level evidence).
- [confirmed] There is no LLM USD spend cap; only declared MCP tool costs have a spend_limit
- [confirmed] Subagent worktree isolation works only on the local backend and degrades silently elsewhere
- [partially-true] Built-in memory is two Markdown files capped at 2,200 + 1,375 chars, frozen per session, untyped — correction: The limits are configurable defaults (memory_char_limit and user_char_limit), not hard caps. Everything else is confirmed, and write_approval defaults to False.
- [confirmed] Persistence is SQLite only; there is no Postgres backend
- [confirmed] The Slack adapter is a bot (xoxb) and warns against user tokens
- [partially-true] An agent with terminal access can run `hermes send` to any configured target without an approval prompt — correction: Supported at source level; I did not run it.
- [partially-true] ~1.23M non-test Python LOC, ~78k commits, ~10k commits per minor — correction: Velocity is understated. 'Patch' release v0.23.2 alone rolled up 7,918 non-merge commits and 1,989 PRs in 11 days.
- [partially-true] Only one published GitHub advisory (GHSA-p22p-9ph6-gmrh / CVE-2026-130164, high, 2026-11-19) — correction: The count of 1 is literally correct but misleading. Many fixed advisories are unpublished.
- [partially-true] FAQ: Hermes does not collect telemetry — correction: Opt-in telemetry to Nous exists. The FAQ line is stale.
- [confirmed] Rapid7 says the vendor did not respond (CVE-2026-9352)
- [confirmed] CSA: an audit of v0.8.0 found 4 Critical and 9 High findings, including container approval skip
- [confirmed] Dashboard plugin routes (Kanban API) are unauthenticated and rely on a localhost bind — correction: The exposure is broader than the report implies: a local-backend agent's terminal could likely call it to create tasks for the dispatcher (inference, not tested).
- [confirmed] Subagent auto-resume is opt-in; in-flight turns are never replayed; ESTOP does not kill in-flight work; Runs API idempotency keys last 24 h

Missed facts:
- About 43 more GHSA IDs are cited in code as fix rationale but not published (repo advisory URLs return 404). Examples: email From-spoofing past the allowlist (GHSA-rxqh-5572-8m77), Telegram webhook forged updates (GHSA-3vpc-7q5r-276h), dashboard DNS rebinding (GHSA-ppp5-vxwm-4cf7), skill credential env-passthrough (GHSA-rhgp-j443-p4rf), approval-context isolation (GHSA-96vc-wcxf-jjff, GHSA-qg5c-hvr5-hjgr). The public advisory feed cannot be used to track exposure.
- CVE-2026-9350: missing authorization in check_all_command_guards() (tools/approval.py) before 2026.4.17. Source: third-party search result, not opened directly.
- Approval grants are keyed by pattern category, not by exact command. A session or always grant approves a whole class of commands, the opposite of action-bound approval.
- On container backends the hardline floor is also skipped, and only approvals.deny globs remain. SSH is not a skipping backend. A Docker container with any host bind-mount gets the normal gate back.
- Subagents cannot ask a human for approval. delegation.subagent_auto_approve=False auto-denies their dangerous commands; true auto-approves 'once' (config_defaults.py:1334-1337).
- Subagents get the terminal toolset by default, so blocking send_message for children does not block an ungated `hermes send`, which reloads credentials from HERMES_HOME/.env.
- Opt-in telemetry to telemetry.nousresearch.com exists, contrary to the FAQ.
- NVIDIA NeMo Relay (>=0.11,<0.12) is a mandatory runtime dependency on mainstream platforms (pyproject.toml:229). Relay 0.10+ auto-starts OpenTelemetry export when OTEL_EXPORTER_OTLP_ENDPOINT is set in the environment, and those gen_ai spans carry prompts and responses. This could leak company data on a shared VPS; mitigate with OTEL_SDK_DISABLED=true.
- 'Patch' releases are huge: v0.23.2 had 7,918 commits and 1,989 PRs, v0.23.5 had 1,262 commits. Notes defer details ('undocumented here on purpose') to v0.24.0, so pinning a patch version does not mean a small diff.
- The Gemini consumer plan has no documented path (API key or Vertex only). Claude Max OAuth bills only extra-usage credits, and Pro cannot use it. Relevant to the Gemini-pinned Comms profile budget.
- On the opt-in Codex app-server runtime, Codex runs shell and patches itself, so a Hermes pre_tool_call policy plugin would not see those calls (docs-level).


# === openclaw ===



I wrote the full report to docs/research/openclaw.md. It is based on a shallow clone of `openclaw/openclaw` at commit e52c1a9e (2026-11-29, version 2026.11.11; latest release v2026.11.12), the in-repo docs (checked against docs.openclaw.ai), the GitHub API, and third-party security reports.

**Recommendation: do not use OpenClaw as the foundation or control plane.** OpenClaw does cover most of the brief on paper. It even ships a chief-of-staff team preset. Where it falls short is structural: its trust model, its permissive defaults, its security record, and how fast it changes. Our brief needs permissions enforced at the tool and infrastructure level, approvals as the authority, personal and professional domains separated, and durable missions that can be replayed. OpenClaw's design works against each of those.

What to do instead:
- **Build a small core we own.** That means Postgres for events, memory records, approvals and budgets, a policy service that every tool call goes through, a deterministic mission orchestrator, and per-mission containers with git worktrees running Claude Code or Codex.
- **Copy its best designs.** These are worth taking:
  - memory tagged by origin, with untrusted content kept out of curated memory
  - approvals bound to exact command, directory, environment and executable
  - standing grants that are cancelled by any change to the job, with an expiry date
  - typed approval scopes (message send, payment, external post)
  - restart markers
  - depth and fan-out caps, with stop cascading through the tree
  - pairing approval for unknown senders
- **At most, use it later as a quarantined channel bridge.** This only makes sense if Signal, WhatsApp or Slack adapters turn out to be expensive to build. It would run on its own host, at a pinned version, with every tool denied. Sends would go out only after our approval service signs them, and no LLM work would happen inside it. Compare that first against using the underlying libraries directly: Slack Bolt, grammY, signal-cli and Baileys.

**Strengths:**
- **Gateway.** One long-lived Node 24/26 process with a typed WebSocket control plane on 127.0.0.1:18789. It requires idempotency keys on side-effecting calls, pairs devices, and supports remote execution "nodes", Tailscale and SSH. [DOCS]
- **Agents.** Several isolated agents per gateway, each with its own workspace, model, skills, sandbox and tool policy. Channel accounts route to agents through bindings. [DOCS]
- **Sub-agents.** Recursion depth defaults to 5, with 5 active children and 8 concurrent runs per session, and stop cascades. [SRC `src/config/agent-limits.ts`]
- **Coding agents.** ACP covers Claude Code, Codex, Gemini CLI and OpenCode. There is a native Codex harness, managed git worktrees and disposable cloud workers. [SRC/DOCS]
- **Memory.** Markdown files plus a SQLite or Postgres index. Each memory carries an origin label (owner, agent, untrusted, system) that the model cannot edit. Untrusted content is barred from curated memory. Project scoping comes from the git remote. [DOCS]
- **Channels.** Breadth is real: Slack (including a read-only user token), Telegram, Signal (Alpha), WhatsApp, IMAP, and meeting bots for Meet, Teams and Zoom. There is also Postgres 16–18 support, OpenTelemetry/Prometheus, a metadata-only audit log and the Lobster approval workflows. [SRC/DOCS]

**Why it fights the architecture:**
- **Trust model.** Any authenticated caller is a fully trusted operator, and plugins run in-process with the gateway's privileges. Exec approvals are guardrails, not an authorization boundary. Real separation means separate gateways or hosts. [DOCS `SECURITY.md`]
- **Defaults.** Host exec runs `full` with no prompt, sandboxing is off, cross-agent session access is on for every pair, and parallel fan-out is on. [SRC]
- **Coding-agent sandboxing.** ACP harnesses run on the host, outside OpenClaw's sandbox. The bundled coding-agent skill launches Claude Code with `bypassPermissions`. [DOCS/SRC]
- **Recovery.** After a restart, the agent is asked to inspect state and continue; nothing is replayed. Events are not replayed to clients either, and two gateways cannot share a store. [DOCS]
- **Missing pieces.** There is no hard spend limit, no single kill switch, and no typed fact / preference / assumption / decision fields in memory. Commitment tracking was tried and removed in v2026.8.1. [DOCS; absences UNVERIFIED]
- **Security record.** 723 published advisories from January to November 2026: 14 critical and 250 high. Many are exec-approval bypasses or escalations to admin and remote code execution, and a high-severity "delegation skipped approval" one landed on 2026-11-19. [DOCS, GitHub advisories API]
- **ClawHub malware.** The "ClawHavoc" campaign put hundreds of malicious skills on the registry (341 to 1,184 depending on the count), delivering a macOS credential stealer. The project's own threat model still lists skill sandboxing as an open top priority. [3P/DOCS]
- **Exposed instances.** Scans found 21k to 135k instances on the internet in early 2026. [3P]
- **Scale and churn.** About 4.4M lines of TypeScript, about 2,885 commits in the last week, and several stable releases a week. The project rates itself Alpha, at 68%. Features get removed (TaskFlow, inferred commitments). [SRC/DOCS]

**Claims a skeptic should double-check:**
1. Default host exec is `security:"full"`, `ask:"off"` — [SRC] `src/infra/exec-approvals-config.ts`.
2. Sandbox mode defaults to `off`, and workspaces are "not a hard sandbox" — [DOCS] `SECURITY.md`, `docs/gateway/sandboxing.md`, `docs/concepts/multi-agent.md`.
3. Cross-agent session access is on by default, and an empty allowlist permits every pair — [SRC] `src/plugin-sdk/session-visibility.ts`.
4. ACP harnesses run outside OpenClaw's sandbox, and exec approvals do not gate Claude Code's own tools — [DOCS] `docs/tools/acp-agents/delivery.md`, `docs/providers/anthropic.md`.
5. Restart recovery is one "inspect and continue" message to the agent; sub-agents are not resumed on their own — [DOCS] `docs/gateway/restart-recovery.md`.
6. 723 advisories (14 critical, 250 high), with approval bypasses still appearing in November 2026 — [DOCS] GitHub advisories API, fetched 2026-11-29.
7. Plugins are in-process trusted code, and installed skills have no runtime isolation — [DOCS] `SECURITY.md`, `docs/security/THREAT-MODEL-ATLAS.md`.
8. ClawHavoc counts vary by source (341, 575, 1,184) — [3P] Koi/THN, Acronis, Antiy.
9. WhatsApp uses Baileys `7.0.0-rc14`, an unofficial client with ToS and ban risk, and Signal is self-rated Alpha — [SRC] `extensions/whatsapp/package.json`, `qa/maturity-scores.yaml`; ban risk [UNVERIFIED].
10. Governance: an MIT-licensed 501(c)(3) foundation, OpenAI described as a donor, and the founder now at OpenAI — [DOCS] `README.md`; [3P] news coverage. I could not find the foundation's charter, so how independent it is remains [UNVERIFIED].


## Independent verification
The original report holds up well. Every decision-critical claim I re-checked against a fresh clone (edb68208, 2026-11-29, v2026.11.11), the GitHub advisories API and current docs was confirmed or only needed nuance; none was refuted. The advisory counts match exactly (723; 14 critical, 250 high, 390 medium, 69 low). The permissive defaults are confirmed in source: exec full/off, sandbox off, agent-to-agent access on, Swarm on, depth 5. The trust model, the lack of execution replay on restart, and ACP running outside the sandbox are confirmed in the docs. Three corrections: ACPX itself defaults to approve-reads/fail; November had a single advisory, already patched when published; and the maturity scores date from 2026-09-19. The most important omissions strengthen the recommendation: (1) in a default install, agents can reconfigure the Gateway, including changes that enable host exec, through the built-in `openclaw` tool, which auto-applies under Full Access; (2) autonomous skill self-learning is on by default with no provenance gating that I could find; (3) session visibility defaults to 'all', including other users' sessions. Smaller points somewhat improve the 'quarantined channel-edge appliance' fallback: extended-stable gets security backports, and the `openclaw policy` plugin can detect drift. External ToS context matters for the architecture: Anthropic changed its subscription-in-third-party-harness policy several times in 2026, so company use should go through API keys, and WhatsApp's Business API bars general-purpose assistants. Verdict: the recommendation stands, do not use OpenClaw as the foundation or control plane. Any appliance use must also explicitly disable the openclaw tool's auto-approve, skill-workshop, Code Mode node:vm, Swarm, and broad session visibility. The verification section was appended to docs/research/openclaw.md.

- [confirmed] Default host exec is security:'full', ask:'off'
- [confirmed] Sandbox mode defaults to off; agent workspace is not a hard sandbox
- [confirmed] Cross-agent session access is on by default and an empty allowlist permits every pair — correction: The default is broader than the report says: session visibility is also 'all' by default, covering other users' sessions. The sandbox clamp to 'tree' only applies when the sandbox is on, and it is off by default.
- [partially-true] ACP harnesses run outside the OpenClaw sandbox, exec approvals do not gate Claude Code's own tools, and the coding-agent skill uses bypassPermissions — correction: The report leaves out two things. ACPX's own default is permissionMode=approve-reads with nonInteractivePermissions=fail (docs/tools/acp-agents-setup.md:560), so writes and exec need prompts, and approve-all is an opt-in break-glass setting. The coding-agent skill only runs when skills.entries.coding-agent.enabled is set. The conclusion that OpenClaw provides no OS isolation for these harnesses still holds.
- [confirmed] Restart recovery sends one 'inspect and continue' input, nothing is replayed, and sub-agents are not resumed independently
- [partially-true] 723 advisories (14 critical, 250 high), with approval bypasses still landing in November 2026 — correction: The counts are exact. Advisories are published in batches, so the monthly figures track disclosure rather than discovery. November has only one advisory, GHSA-pw3x (high, CVSS 8.8), and it was already patched in 2026.11.4 and extended-stable 2026.10.33 when published. For GHSA-74gc, CVE-2026-100560 comes from VulnCheck and does not appear in GitHub's record.
- [confirmed] Plugins are in-process trusted code and installed skills have no runtime isolation — correction: Caveat: the threat model is labelled 'Version 1.0-draft', and a shallow clone cannot date its last edit, so its list of open recommendations may be stale.
- [confirmed] ClawHavoc counts vary (341/575/1,184) and the payload is AMOS — correction: I did not independently re-verify the 575 (Acronis) or 1,184 (Antiy) figures.
- [confirmed] WhatsApp uses Baileys 7.0.0-rc14, an unofficial client with ToS and ban risk; Signal is self-rated Alpha
- [partially-true] Governance: MIT licence, an independent 501(c)(3) foundation, OpenAI a donor, the founder at OpenAI — correction: These facts are self-described or press-reported. There is no IRS record or charter, and critics dispute the foundation's independence, so independence stays UNVERIFIED.
- [confirmed] Bounded recursion: depth 5, 5 children, 8 concurrent per session; Swarm on by default
- [could-not-verify] No hard spend limit and no single kill switch
- [partially-true] Size and churn: about 4.4M LOC and about 2,885 commits in the last week — correction: The order of magnitude holds, about 4M LOC and about 2.6-2.9k commits a week. The exact figures depend on the filter and the time window.
- [confirmed] Memory provenance: an unforgeable origin class, untrusted content excluded from promotion, dreaming on by default

Missed facts:
- Agents can reconfigure the Gateway through the built-in `openclaw` tool (config writes, plugin installs, creating agents, restarting the Gateway). Under inferred or explicit Full Access, which is what the default exec full/off produces, these changes 'apply permitted proposals automatically by default'. tools.openclaw.autoApproveChanges is a standing grant that can enable host code execution even when exec and write tools are denied. [DOCS] docs/cli/openclaw.md:120-180,350-375; src/config/schema.help.runtime.ts:91-94. GHSA-pw3x (Nov 2026) is a bypass in this exact path.
- Self-learning, meaning agent-authored procedural memory, is on by default: skill-workshop has enabledByDefault:true and autonomous.mode defaults to 'auto'. Learned skills are applied immediately, with an undo but no approval gate. I found no provenance or taint gating, unlike Memory Core, so a prompt injection could persist as a skill. [SRC] extensions/skill-workshop/openclaw.plugin.json; [DOCS] docs/tools/self-learning.md:12-14. The absence of gating is [UNVERIFIED].
- tools.sessions.visibility defaults to 'all', which includes other users' sessions on the same Gateway. [SRC] session-visibility.ts:131-137
- ACPX harness permissions default to approve-reads with nonInteractivePermissions=fail, which is more conservative than the report suggested. [DOCS] docs/tools/acp-agents-setup.md:560
- The bundled `openclaw policy` plugin checks config conformance, detects drift and produces attestations, but it does not enforce anything at runtime. That helps keep a pinned appliance hardened across upgrades. [DOCS] docs/cli/policy.md
- Extended-stable releases (patch numbers 33 and up) receive security backports. GHSA-pw3x was fixed in 2026.10.33, and v2026.10.34 shipped 2026-11-26. This makes the report's 'pinned extended-stable' option credible. [DOCS] docs/install/development-channels.md; GHSA-pw3x
- Anthropic's policy on using a subscription in third-party harnesses changed several times in 2026: a terms clarification in Feb, enforcement against OpenClaw from 2026-04-04, an Agent SDK credit announced in May, a pause on 2026-06-15, and API credits for linked orgs on 2026-10-07. Under the current Help Center article, plan sign-in use of the Agent SDK, `claude -p` and third-party apps draws on subscription limits. Separately, OpenClaw's Anthropic usage display can fall back to reading a claude.ai web-session cookie. [DOCS] support.claude.com/en/articles/15036540; [3P] theregister, venturebeat
- WhatsApp Business API terms have barred general-purpose AI assistants since 2026-01-15, so there is no officially sanctioned way to run a personal assistant on WhatsApp. [3P] techcrunch 2025-10-18
- Only one advisory was published in Nov 2026, and it was already patched. Advisories arrive in batches (75 in one minute-scale burst on 2026-09-11, none in Jul, Aug or Oct), so monthly counts are not a discovery rate. [DOCS] GitHub advisories API
- Code Mode activates automatically per model when tools.codeMode is not set, so the node:vm executor, which is not a security boundary, can be active by default. [DOCS] SECURITY.md:161
- `openclaw agent exec` deliberately runs with the sandbox off and full Gateway-host exec. [DOCS] docs/cli/policy.md


# === coding-agents ===



I wrote the full report to docs/research/coding-agents.md. The repos I read are shallow clones in <research-scratch>/repos/.

## Recommendation

1. **Primary engine: the Claude Agent SDK in TypeScript, running the unmodified Claude Code CLI as a subprocess.** It has the best control surface for an outside orchestrator [DOCS code.claude.com/docs/en/agent-sdk/*]:
   - an approval callback (`canUseTool`) whose decision can allow, deny or edit the tool's input;
   - `PreToolUse` hooks, including HTTP hooks that can block on failure;
   - mid-run messages with priority `now`, `next` or `later` (owner chat with the EM mid-mission);
   - `interrupt()`, plus `maxBudgetUsd` and `maxTurns` caps;
   - `sessionId`, `resume` and `fork`, with a pluggable session store (reference Postgres adapter) so a run can resume on another host;
   - `spawnClaudeCodeProcess`, which runs the CLI inside a container while the approval callbacks stay on the trusted side.
   - Versions read: TS SDK 0.3.332 (parity with Claude Code v2.1.332) and Python SDK 0.2.189. The Python SDK lags; for example, its approval callback needs a "dummy hook" workaround.
2. **Secondary engine: Codex through `codex app-server`**, using our own JSON-RPC client generated with `codex app-server generate-ts`.
   - It has threads and turns, `turn/steer` for injecting input, `turn/interrupt`, and approval requests that the server sends to the client (`accept`, `acceptForSession`, `decline`, `cancel`) [SRC codex-rs/app-server-protocol/src/protocol/v2/item.rs:76,124; common.rs:1158].
   - Pending approvals are replayed when a client reconnects.
   - OpenAI calls app-server "experimental and isn't supported for production workloads" [DOCS learn.chatgpt.com/docs/mcp-server.md].
   - `codex mcp-server` has been removed.
   - Avoid the Codex TS SDK when a mission needs approvals: it wraps `codex exec --experimental-json` and has no approval callback [SRC sdk/typescript/src/exec.ts:95].
   - The Codex Python SDK's low-level client accepts every approval request by default [SRC sdk/python/src/openai_codex/client.py:833-839].
3. **Breadth tier: the Agent Client Protocol (ACP, v1.22.0, Apache-2.0).** One generic driver covers Gemini CLI (`gemini --acp`), OpenCode, Goose, Cursor and Copilot. Claude and Codex also work through adapters, but with less control than their native drivers.
   - OpenCode v2.4.1 (MIT) also has a full HTTP API with permission-reply endpoints. It is the natural engine for models from other providers.
   - Hermes Agent and OpenClaw are both on the ACP agent list. OpenClaw already drives Claude Code through ACP and Codex through app-server.
4. **The built-in sandboxes are not a sufficient boundary.**
   - Claude Code had CVE-2026-25725: code inside its sandbox could write hooks into `.claude/settings.json` that later ran on the host. Fixed in 2.1.2 [3P NVD].
   - Codex had CVE-2026-19591 and the "Overpatch" escape [3P].
   - Without `--bare`, `claude -p` runs project hooks and `.mcp.json` servers even in an untrusted folder [DOCS headless.md].
   - So each mission gets its own container or VM, its own git worktree, an egress proxy with an allowlist that also injects credentials, and freshly generated config files. The engine's sandbox stays on as a second layer.
5. **Build our own driver rather than adopting an orchestrator.** claude-squad (AGPL), Conductor (proprietary), vibe-kanban (vendor shut down) and Nimbalyst (successor to Crystal) are UX references only. None of them bind approvals to a specific action, track budgets, or recover from crashes using an event log.

## `CodingAgentDriver` adapter design (full TypeScript in the report, section 8)

- **Interface:** `capabilities()`, `start(spec)` and `resume(sessionRef)` return a `RunHandle` with `events()` (replayable by sequence number), `send(msg, priority)`, `interrupt()`, `cancel()` and `updatePolicy()`.
- **Events:** every engine's output is normalized into `AgentEvent`s (`tool.requested` with an `actionHash`, `tool.decided`, `usage`, `run.paused`, `run.ended`, and so on). Each event is written to Postgres before anything acts on it.
- **Drivers never decide policy.** A deterministic `PolicyEngine` runs first: deny rules, then standing authorizations, then "needs approval". Only then does the `ApprovalBroker` ask the owner. Decisions are bound to a sha256 of the canonical action and carry an expiry, and anything that fails or times out is denied.
- **Long approval waits: hold, then defer.** The driver holds a request for up to about 2 minutes. After that:
  - **Claude:** the hook returns `defer`, the process exits with `tool_deferred`, and we resume once the owner decides [DOCS hooks.md].
  - **Codex:** the pending approval is replayed on reconnect.
- **Budgets and timeouts:** a `BudgetGuard` prices usage events and interrupts at the hard limit; engine caps (`maxBudgetUsd`, `maxTurns`) are a backstop. Wall-clock and idle watchdogs live in the driver, because the Claude SDK has no session timeout.
- **Recovery:** after a crash, resume from the stored native session reference: the Postgres session store for Claude, and `CODEX_HOME` on a persistent volume for Codex.
- **Modes:**
  - **code:** a single session.
  - **deepcode:** SDK subagents (planner, tester, reviewer) with scoped tools, or Codex `review/start`.
  - **ultracode:** N driver handles in N worktrees, run by the orchestrator. Claude agent teams are still experimental, so don't depend on them. **Superseded by `ultracode-execution.md` (2026-11-29, D-87/D-88):** ultracode is one Claude Code session with `settings.ultracode` and the native Workflow tool; N handles remain only as the fallback for engines without native workflows (D-94).
- **Contract tests on every engine upgrade.** Claude Code is on patch 2.1.332, so release cadence is roughly daily. Pin versions and detect features from capability fields rather than version strings.

## Licensing and terms

- **Anthropic:**
  - API keys are the sanctioned path for the Agent SDK. Third parties may not route Free/Pro/Max/Ultra credentials "on behalf of their users" or collect claude.ai credentials [DOCS code.claude.com/docs/en/legal-and-compliance.md].
  - The Consumer Terms forbid automated access "except… via an Anthropic API Key or where we otherwise explicitly permit it" [DOCS anthropic.com/legal/consumer-terms].
  - The support article (updated 2026-10-07) says that when you sign in with your plan, the Agent SDK and `claude -p` "still draw from your subscription limits". Max, Ultra and Team plans also include monthly API credits (Max $100, Ultra $200) for the Agent SDK used with a linked Console API key [DOCS support.claude.com articles 15036540, 17154008].
- **OpenAI:**
  - ChatGPT plans include "Codex in the CLI, SDK, or IDE extension". CI with ChatGPT login is documented as an "advanced" path for trusted private automation.
  - App-server auth "has never been permitted for commercial or hosted services".
- **Google:** the Gemini CLI terms prohibit third-party use of its OAuth, naming OpenClaw explicitly [SRC gemini-cli/docs/resources/tos-privacy.md:10-14].
- **What I recommend:**
  - The always-on daemon uses API keys, held at the egress proxy rather than in the agent's environment. The Max plan's $100/month credit covers the synthetic-data phase.
  - A personal subscription may be used only for runs the owner attends.
  - Company code only ever goes through company-provisioned commercial credentials, enforced by checking that the mission's security domain matches its credential profile.

## Claims a skeptic should double-check

1. [DOCS legal-and-compliance.md + support 15036540] My reading that the owner's own subscription, used through the unmodified Claude Code binary, is "tolerated" is an inference, not a stated permission (tagged [UNVERIFIED] in the report). Anthropic may enforce "without prior notice", and the policy changed in January, February, June and October 2026.
2. [DOCS hooks.md#defer-a-tool-call-for-later] `defer` only works in `-p` or SDK mode and only when the turn has a single tool call. With parallel calls it is ignored. The permission mode is not restored on resume.
3. [DOCS learn.chatgpt.com/docs/mcp-server.md, app-server.md] Codex app-server is "experimental, not supported for production", yet it is the only Codex surface with interactive approvals.
4. [SRC sdk/python/src/openai_codex/client.py:833-839] The Codex Python low-level client approves every command and file change by default. The high-level API offers only `auto_review` or `deny_all`.
5. [SRC sdk/typescript/src/exec.ts:95] The Codex TS SDK is a wrapper around `codex exec` with no approval callback.
6. [DOCS headless.md] Without `--bare` (or `settingSources: []` plus `--strict-mcp-config`), `claude -p` runs repo hooks and MCP servers with no trust check. `--bare` also ignores OAuth login, so it needs an API key.
7. [DOCS session-storage.md] The Claude session store only mirrors local writes, on a best-effort basis: it drops a batch after three failed attempts and emits `mirror_error`. The resume key is tied to the working directory.
8. [DOCS agent-sdk/hosting.md] The Claude SDK has no session or subagent wall-clock timeout, and `maxBudgetUsd` is a client-side estimate that "can overshoot".
9. [3P NVD CVE-2026-25725; OpenAI CVE-2026-19591; CSA note] There were sandbox escapes in both engines in 2026, so containers are mandatory.
10. [UNVERIFIED] Whether Codex `thread/goal/set` `tokenBudget` is a hard stop, whether `spawnClaudeCodeProcess` works over `docker exec`, and how faithfully the ACP adapters handle approvals with edited input.


## Independent verification
The report holds up well and its architecture recommendation survives. The recommendation is: Claude Agent SDK as the primary engine, Codex through app-server second, ACP for breadth, our own event-sourced driver, and a container per mission. Most [SRC] and [DOCS] claims checked out verbatim against fresh clones, current docs and the GitHub advisory API. The checked claims are listed in `checked`; the corrections and missed facts are appended to docs/research/coding-agents.md under '## Verification pass (independent)'.

Two claims are refuted:
- The OpenAI pricing quote 'Codex in the CLI, SDK, or IDE extension' belongs to the API Key option, not to ChatGPT plans.
- Two of the report's [UNVERIFIED] items turned out false: Codex tokenBudget is a soft limit that injects a 'wrap up' message, and standard ACP v1 permission responses cannot carry edited input.

Several claims need nuance:
- The Anthropic stance on using your own subscription with the unmodified binary is now stated in the docs, so it is stronger than the report's inference. The Agent SDK running as a daemon on a subscription is still grey.
- Codex approval replay only works with a long-lived app-server: a Unix socket or the managed daemon, not a stdio child.
- The stable Codex Python SDK also offers interactive approvals.
- CVE-2026-19591 is an approval bypass rather than a sandbox escape.

The missed facts that change the design:
- `--bare` disables the hooks and `defer` that the approval broker depends on, so EM runs should use `settingSources: []` with `strictMcpConfig` instead.
- Even then, a mission run on the owner's claude.ai login would load their personal claude.ai MCP connectors and auto memory.
- `maxBudgetUsd` resets on every resume, so our own budget guard has to carry the total across resumes.
- HTTP hooks fail open by default.
- There are many more 2026 CVEs where git or the repo itself is the attack path, in both engines, so the worker should harden its git configuration.

One note on the harness flag: it fired on the 'settings-json' pattern because the summary mentions `.claude/settings.json` while describing CVE-2026-25725. That is factual content, not an instruction, and I took no action on it.

- [partially-true] Using the owner's own subscription with the unmodified Claude Code binary is only 'tolerated' (an inference); policy changed Jan/Feb/Jun/Oct 2026 — correction: The stance is better supported than an inference: it is stated in the docs for the unmodified binary. It stays grey for an always-on Agent SDK daemon, because 'Developers… using the Agent SDK should use API key authentication' and limits 'assume ordinary, individual usage'. The Feb 2026 Register report that SDK OAuth was 'not permitted' was later superseded.
- [confirmed] Claude 'defer' only works in -p/SDK mode with a single tool call per turn, is ignored for parallel calls, and the permission mode is not restored on resume
- [partially-true] Codex app-server is 'experimental, not supported for production', yet it is the only Codex surface with interactive approvals; pending approvals are replayed on reconnect — correction: The stable PyPI SDK openai-codex 0.172.0 ('Production/Stable') drives app-server and takes an approval_handler, so app-server is not the only approval-capable surface. Replay-on-reconnect needs --listen unix:// or the managed 'codex app-server daemon' (which has restart recovery [SRC daemon_thread_recovery.rs]), not a stdio child process.
- [confirmed] The Codex Python SDK low-level client approves every command and file change by default; the high-level API offers only auto_review or deny_all
- [confirmed] The Codex TS SDK wraps 'codex exec --experimental-json' and has no approval callback
- [confirmed] Without --bare (or settingSources: [] plus --strict-mcp-config), claude -p runs repo hooks and MCP servers with no trust check; --bare ignores OAuth
- [confirmed] The Claude session store mirror is best-effort (3 attempts, then mirror_error and the batch is dropped) and the resume key is tied to cwd
- [confirmed] The Claude SDK has no session/subagent wall-clock timeout and maxBudgetUsd 'can overshoot' — correction: Missed: 'totals restored from a resumed session don't count', so every defer/resume resets the engine cap [DOCS cost-tracking.md:75]. The driver's BudgetGuard must accumulate across resumes.
- [partially-true] Sandbox escapes in both engines in 2026: Claude CVE-2026-25725 (fixed 2.1.2), Codex CVE-2026-19591 and 'Overpatch' — correction: CVE-2026-19591 is an approval bypass driven by repository instructions (git via PowerShell), not a sandbox escape. CVE-2026-55607 is understated: it is a 'Sandbox Escape via Git Worktree Path Confusion' (2.1.38 to <2.1.163). The conclusion that containers are mandatory holds.
- [refuted] Codex thread/goal/set tokenBudget may be a hard stop (UNVERIFIED) — correction: Enforce the hard cap in the driver with thread/tokenUsage/updated plus turn/interrupt.
- [refuted] ACP adapters may support approvals with edited input (UNVERIFIED) — correction: Standard ACP v1 cannot express 'approve with edits', and 'cancel the turn and re-prompt' discards the pending call.
- [could-not-verify] spawnClaudeCodeProcess works over docker exec/ssh (UNVERIFIED)
- [refuted] ChatGPT plans include 'Codex in the CLI, SDK, or IDE extension' — correction: The quote belongs to the API Key option. ChatGPT CI auth also says 'Do not share the same file across concurrent jobs or multiple machines' [DOCS auth/ci-cd-auth.md], which rules out one auth.json across parallel EM workers.
- [confirmed] App-server auth 'has never been permitted for commercial or hosted services'; codex mcp-server removed
- [confirmed] Gemini CLI ToS prohibits third-party use of its OAuth, naming OpenClaw; gemini --acp exists
- [confirmed] ACP v1.22.0 (2026-11-23), Apache-2.0; Hermes Agent and OpenClaw are on the ACP agent list
- [confirmed] HTTP hooks with onFailure 'block' (v2.1.295+), 600 s default timeout
- [partially-true] Hermes Agent reportedly has skills to delegate to Claude Code, Codex and OpenCode [3P]
- [partially-true] Versions: TS SDK 0.3.332 = Claude Code 2.1.332, Python SDK 0.2.189, OpenCode 2.4.1, near-daily cadence — correction: OpenCode GitHub is at v2.4.2 (2026-11-26); npm opencode-ai is still at 1.19.6, so v2 is distributed differently.

Missed facts:
- Many more Claude Code advisories in 2026 than the report lists, several bearing on the worktree/container design [SRC GitHub advisory API anthropics/claude-code]: CVE-2026-88968 (Edit-tool TOCTOU writing outside the workspace from the macOS sandbox, fixed 2.1.251, 2026-10-26), CVE-2026-103435 (write-time symlink TOCTOU, fixed 2.1.129), CVE-2026-86063 (plugin SHA-pin bypass, fixed 2.1.179), CVE-2026-103012 (managed settings not applied when a stored API key was preferred, fixed 2.1.260), CVE-2026-40068 (trust bypass via git worktree spoofing), CVE-2026-39861 (symlink sandbox escape), CVE-2026-33068 (trust bypass via repo-controlled settings file).
- Codex CVE-2026-19592: a malicious repo-local Git config runs an attacker-chosen program 'without sandbox restrictions or user approval' (Codex CLI 0.102.0-0.130.0, all OSes, fixed 0.131.0); also CVE-2026-19590 and -19593 (Desktop git hooks and attribute filters) [DOCS openai.com/security/advisories]. The worker needs hardened git config (core.fsmonitor, core.hooksPath, protocol.file.allow).
- Hooks, defer and SDK hook callbacks do not run under --bare [DOCS headless.md:61], so the report's --bare mitigation conflicts with its hook-based approval broker. EM runs should use settingSources: [] plus strictMcpConfig instead.
- Even with settingSources: [], the SDK reads ~/.claude.json, auto memory, managed and server-managed settings, and (under claude.ai login) the owner's claude.ai MCP connectors; 'mcpServers: {} does not suppress the connectors' [DOCS agent-sdk/claude-code-features.md]. A mission on the owner's subscription would inherit personal connectors (e.g. Gmail, Drive) unless strictMcpConfig or ENABLE_CLAUDEAI_MCP_SERVERS=false is set, along with CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 and a per-mission CLAUDE_CONFIG_DIR.
- maxBudgetUsd / --max-budget-usd ignore totals restored from a resumed session, so the engine cap resets on every defer/resume cycle [DOCS cost-tracking.md:75, cli-reference.md:106].
- HTTP hooks fail open by default ('Claude Code still carries out the action') [DOCS hooks.md].
- Codex app-server over stdio is single-client and exits when stdio closes [SRC codex-rs/app-server/src/lib.rs:847,1253]; approval replay is in memory. The managed 'codex app-server daemon' (start/stop/restart/update, with restart recovery of persistent root threads [SRC cli/src/main.rs:646,2491; app-server/src/daemon_thread_recovery.rs]) or a unix socket is needed for disconnect-tolerant drivers. Non-loopback WebSocket listeners are unauthenticated by default [DOCS app-server.md:78].
- The stable PyPI openai-codex SDK (0.172.0, Production/Stable) wraps app-server with an approval_handler, a supported alternative to a hand-rolled TS JSON-RPC client.
- The Claude SDK 0.3.x patch releases include explicit 'Breaking:' entries (hook option shapes, setPermissionMode return type, MCP JSON-RPC id type, sandboxed Bash no longer auto-approved without autoAllowBashIfSandboxed), and a command rewritten by a PermissionRequest hook can now run outside the sandbox if excluded [SRC claude-agent-sdk-typescript/CHANGELOG.md].
- OpenCode removed Claude Pro/Max subscription support in Feb 2026 after Anthropic's clarification [3P The Register 2026-02-20], so OpenCode is not a route to the Claude subscription.
- vibe-kanban's README says it is 'sunsetting', but commits and releases continued on 2026-11-29 (0.1.47) [SRC github BloopAI/vibe-kanban]. The report's 'vendor shut down' is roughly right but the repo is still active.


# === orchestration ===

I wrote the full report to docs/research/orchestration.md. I read the source of about 20 of the projects (shallow clones, never executed) and checked versions on PyPI and npm. One exception: the Microsoft Agent Framework repo would not clone, so that part rests on its docs and PyPI page only.

## Key findings

**(a) Durable execution / job systems**
- **DBOS Transact** (Python 3.7.0, TS 5.7.0, released 2026-11-24, MIT core) is a library that keeps all its state in Postgres.
  - It covers almost every requirement: queues with concurrency, rate and per-host limits; cron schedules; durable sleep; messages and events between workflows; streams; cancel, resume and fork; patching code while workflows run; idempotent workflow IDs and dedup IDs.
  - Any process that can reach the database can act as a worker, so remote workers are easy.
  - Two catches:
    - Parking a long wait (days) without holding memory needs `suspend=True`, which only works with the proprietary "Transact Enterprise" package.
    - The web UI (Conductor) is proprietary and needs a paid key for production use.
  - Waits are still durable without Enterprise: after a restart the waiting workflow is recovered. It just stays loaded in memory while it waits.
- **Absurd** (0.5.1, Apache-2.0) is one 3,158-line SQL file plus thin Python, TS and Go SDKs.
  - Unlike DBOS's free version, it really suspends a task while it waits for an event or sleeps. Events are first-write-wins, and the dashboard (Habitat) is open source.
  - Downsides: no built-in cron for your own jobs, no concurrency limits or throttling, still 0.x, and about one maintainer (288 of ~310 visible commits).
- **Hatchet** (MIT): good UI, can run on Postgres only. Its own docs say the single-container "Lite" edition is for development and low volume. It adds a second service to run and secure. Runner-up.
- **Restate**: elegant, but BSL-licensed and keeps state in its own embedded store (RocksDB) instead of Postgres.
- **Temporal**: heavy to run (server services, two databases, a UI), and workflow code must be deterministic.
- **Inngest**: SSPL license, in-flight state in Redis, no support for self-hosted instances.
- **Trigger.dev**: about ten services to run (ClickHouse, Redis, MinIO, S2, a registry, among others).
- **pg-boss / graphile-worker / plain Postgres queue (SKIP LOCKED) + outbox**: right for the inbox and outbox, but these are job queues, not durable workflows.

**(b) Agent frameworks**
- **Pydantic AI v2** (2.77.0, MIT): works with any model provider; human approval via "deferred tools"; durable execution on nine engines, with DBOS, Temporal, Restate and Prefect co-maintained with those vendors, and Absurd through an add-on package. Expect frequent API changes.
- **Claude Agent SDK**: runs the Claude Code CLI as a subprocess. It offers a permission callback (`can_use_tool`), hooks that can fail closed (`on_failure="block"`), a spend cap (`max_budget_usd`) and pluggable transcript storage (`SessionStore`). Claude models only; the TS package is under Anthropic's Commercial Terms.
- **Codex**: has an embeddable JSON-RPC server plus TS and Python SDKs (Apache-2.0).
- **OpenAI Agents SDK** (0.26.0): approval rules that fail closed, and run state you can save and resume later. A decent alternative.
- **LangGraph**: has a history of remote-code-execution CVEs in how it reloads saved checkpoints. Its deployable server (Agent Server) needs an enterprise key to self-host.
- **Letta**: its original Python server is retired; the code now lives in `letta-code`, a TypeScript app.
- **Google ADK, Microsoft Agent Framework, Mastra, Vercel AI SDK**: no advantage here. Mastra is the best fit only if the whole stack goes TypeScript.

**(c) Protocols**
- **MCP 2026-07-28** is the current spec. It is stateless (no handshake, no session ID). Long-running "Tasks" became an optional extension. Servers can no longer push requests for user input; they return an "input required" result and the client retries. Dropped streams are no longer resumed.
- **A2A v1.0** (Linux Foundation) targets agents across organisations. It is overhead for agents sharing one database.
- **ACP** connects editors to coding agents; remote use is still in progress and v2 is a draft.
- Internally, a typed message bus in Postgres is enough: tables with dedup keys, and `LISTEN/NOTIFY` only as a wake-up signal.

**(d) Language**: Python for the control plane (Pydantic AI, DBOS, the memory libraries graphiti, cognee and mem0, and transcript tooling; Hermes Agent is also Python). Switch to TypeScript only if OpenClaw becomes the foundation.

## Recommendation

- **One Postgres holds everything:** domain tables (inbox, messages, approvals, outbox, commitments, missions, budget ledger, append-only audit log) plus the workflow engine's state. It listens only on localhost and Tailscale.
- **DBOS Transact (Python) embedded in two systemd services:** `control` (ingestion, agent workflows, cron) and `dispatcher` (sending outbound actions, executing approved actions). Workflow IDs come from the event or approval ID, which makes them idempotent.
- **Pydantic AI** for each control-plane agent, with a different model per role.
- **One mission worker per execution host.** It pulls missions from a DBOS queue keyed by host and creates a git worktree inside a container. It runs Claude Agent SDK or Codex with permission callbacks that call our own permission service, plus a spend cap, and streams progress to Postgres.
- **MCP** only as stateless tool fronts for the coding agents.
- **The kill switch** is a halt flag checked before every outbound action and tool call, `cancel_workflows` for work in flight, and revoking API keys.
- **Approvals are rows, not long waits.** Each row is bound to a hash of the exact action and an expiry. A workflow writes the row and ends; clicking approve starts the follow-up workflow. This avoids any need for DBOS Enterprise and keeps the audit trail in our own schema.
- **Company-infrastructure workers should not get database access.** Give them a narrow relay API instead.
- **Fallbacks:**
  - Absurd if the open-core limits start to bite or you want a stack you can read end to end.
  - Hatchet if you need a full UI and push dispatch to many workers.
  - Temporal only if company infrastructure requires it.

**What I would not use:** Temporal, Trigger.dev or Inngest self-hosted; Restate; LangGraph and its server; Letta as the agent server; A2A or MCP as the internal bus; ACP as the main way to drive coding agents; Redis, Kafka or NATS; a plain SKIP LOCKED queue on its own for missions; multi-day blocking approval waits.

## Claims a skeptic should double-check

1. DBOS `suspend=True` on `recv`/`sleep` requires proprietary Transact Enterprise; the free version keeps waiting workflows in memory. [SRC `dbos-transact-py/dbos/_dbos.py`, `dbos/_enterprise.py`]
2. DBOS Conductor is proprietary and needs a paid key for commercial or production use. Whether personal non-commercial use counts is unclear. [DOCS docs.dbos.dev/production/hosting-conductor, seen only via a search snippet because the page would not load]
3. Absurd suspends tasks on `await_event`/`sleep` in the open-source version, events are first-write-wins, and it has no cron for your own jobs. [SRC `absurd/sql/absurd.sql`; DOCS lucumr.pocoo.org/2026/4/4/absurd-in-production/]
4. Absurd effectively has one maintainer (288 of ~310 visible commits). [SRC GitHub contributors API]
5. Restate is BSL 1.1 and keeps state in its own store, not Postgres. [SRC `restate/LICENSE`; DOCS restate.dev/blog/announcing-restate-1.2]
6. Inngest is SSPL, with each release converting to Apache-2.0 after three years. [SRC `inngest/LICENSE.md`]
7. MCP 2026-07-28 is stateless; Tasks is an extension; "input required" retries replace server-initiated elicitation; stream resumption is removed. [SRC `modelcontextprotocol/docs/specification/2026-07-28/changelog.mdx`]
8. Pydantic AI v2 supports DBOS, Temporal, Restate and Prefect (co-maintained) and Absurd (via its add-on package). [SRC `pydantic-ai/docs/durable_execution/overview.md`]
9. Letta's original Python server is retired in favour of `letta-code` (TypeScript). [SRC `letta/README.md`]
10. The Claude Agent SDK has `can_use_tool`, fail-closed hooks, `max_budget_usd` and pluggable `SessionStore`; the TS package is under Commercial Terms. [SRC `claude-agent-sdk-python/src/claude_agent_sdk/types.py` and its CHANGELOG; `claude-agent-sdk-typescript/LICENSE.md`]


# === memory ===

I wrote the full memory report to docs/research/memory.md. It covers each candidate, the benchmark disputes, how each requirement maps to a mechanism, a full Postgres 18 schema, the write and read paths, re-embedding, erasure, an eval method, a reuse-vs-build table and sources.

## Key findings

**No off-the-shelf memory product should be our system of record. Each one changed in ways that matter in the last year.**
- **Letta:** the `letta-ai/letta` repo now says the V1 API server is "retired". Work moved to `letta-code` (TypeScript, v0.34.72), a full agent harness where Letta Cloud is the default.
  - Memory there ("MemFS") is a git repo of Markdown files with frontmatter. It has no semantic index by default.
  - Agent export/import (`.af` files) was removed. So Letta now competes with Hermes and OpenClaw instead of being a memory component.
- **Mem0:** the OSS rewrite in April 2026 made extraction ADD-only ("no UPDATE/DELETE"). Graph memory was removed from the OSS and is now only in the hosted Platform.
  - Telemetry to PostHog is on by default.
  - `delete()` copies the deleted text into the history table, so deleting is not erasing.
- **Mem0's own benchmark page undercuts it on our core needs:**
  - The headline scores (LoCoMo 92.5, LongMemEval 94.4) are measured with 200 retrieved memories in context.
  - On BEAM (their own numbers), contradiction resolution is about 33–36%, and temporal reasoning at 10M tokens is 16.3%.
- **Zep / Graphiti:** has the best model for facts that change over time, with real two-time-axis edges and link-back to source episodes. Its contradiction handling is deterministic interval logic once an LLM has flagged the candidate.
  - Deleting an episode keeps edges that other episodes still support, which is the right deletion pattern.
  - Costs: a separate graph DB (no Postgres backend; the Kuzu driver is gone), many LLM calls per ingested episode, one partition key instead of ACLs, and telemetry on by default.
  - Its README now says "Neither is an agent memory product."
- **Cognee:** running everything on Postgres is labelled a "demo"; the production version is a licensed product. Its BEAM score rests on 20 questions from one conversation.
- **LangMem** is still pre-1.0 (0.0.30). **Basic Memory** (AGPL, v1.0.0) has a good Markdown-plus-MCP note format but no time model, belief status or ACLs.
- **OpenClaw's memory plugin has the strongest security design I found:**
  - every memory carries an origin class (`owner` / `agent` / `untrusted` / `system`) set by code, never by the model;
  - a turn becomes untrusted after any network-sourced tool result;
  - untrusted content can never be promoted into core memory;
  - cron and subagent sessions produce no durable memory;
  - deletion follows lineage, with honest caveats.
- **Hermes** has a pluggable `MemoryProvider` interface, so our store can plug in as a provider.
- **Anthropic's memory tool** (`memory_20250818`) runs on our side: we implement the handler, so it can sit on our own store.
- **Claude Code and Codex memories** are machine-local, and their own docs call them "a recall layer, not rules".

**Benchmarks are weak evidence.**
- A third-party audit found 6.4% of LoCoMo's answer key is wrong, and the usual LLM judge accepted about 63% of deliberately wrong answers.
- An independent study (arXiv 2610.24671, Oct 2026) found explicit memory systems show "no consistent advantage over strong raw-history RAG". Some lose supporting information while building memory, and building can take hours per conversation.
- No benchmark tests permission isolation.

**Storage pieces are mature:**
- **pgvector 0.8.7:** `halfvec`, HNSW, and iterative scans, which stop ACL filters from starving search results.
- **`pg_textsearch` v1.6.0:** BM25 ranking under the PostgreSQL licence. ParadeDB `pg_search` is AGPL.
- **PostgreSQL 18:** non-overlapping time-range constraints (`WITHOUT OVERLAPS`), `uuidv7()`, and `OLD`/`NEW` in `RETURNING`.
- **sqlite-vec:** still pre-v1 with a single maintainer.

## Recommendation

1. **Postgres 18 as the canonical store, with row-level security.** Keep an append-only, encrypted log of raw ingested items. Derived **claims** each carry:
   - links to the raw items that support them;
   - when the fact was true and when we believed it;
   - kind (fact, preference, assumption, decision, commitment, procedure…) and belief status (observed, inferred, proposed, confirmed, rejected, superseded, retracted) as separate columns;
   - origin class and the most restrictive security domain of their sources.
2. **Each artifact type has one canonical home.**
   - Human-written ADRs, RFCs, briefs and procedures live in git and are indexed into Postgres.
   - Machine-derived memory lives in Postgres and is rendered into a read-only Markdown vault. Edits to the vault come back as proposals.
   - Agent-local memory files are caches that get harvested.
   - Embeddings are disposable and tagged with model and revision.
3. **Build a thin memory service** exposed three ways (MCP server, Hermes `MemoryProvider`, Anthropic memory-tool handler). Retrieval is hybrid (BM25 + vector), merged by rank and boosted by time and status.
4. **Keep LLMs out of what can be done deterministically.** Conflict detection is first a SQL check: a single-valued predicate with overlapping time ranges. An LLM is used only for semantic near-duplicates. Consolidation writes proposals, and deletion follows source lineage.
5. **Reuse** Postgres, pgvector, BM25 (`tsvector` first, then `pg_textsearch`) and a self-hosted multilingual embedding model. Candidates are Qwen3-Embedding-0.6B or BGE-M3, chosen on our own eval.
6. **Borrow** Graphiti's time model, OpenClaw's trust gates and MemFS's ideas. **Do not adopt** Mem0, Letta, Cognee or LangMem as the memory layer.
7. **Build the eval harness first, on synthetic data.** Score retrieval by question category, and treat ACL leaks, untrusted content in core memory, and erased content coming back as zero-tolerance test failures. Always compare against raw-history RAG.

## Claims a skeptic should double-check

1. [SRC `letta/README.md`, `letta-code/README.md`] The Letta V1 server is retired, Letta Cloud is the default backend, and `.af` export/import was removed.
2. [DOCS `mem0/docs/migration/oss-v2-to-v3.mdx`] Mem0 OSS is ADD-only and its graph memory is Platform-only.
3. [SRC `mem0/memory/main.py::_delete_memory`] Mem0 `delete()` keeps the deleted text in the SQLite history table.
4. [SRC `mem0/memory/telemetry.py`, `graphiti_core/telemetry/telemetry.py`] Mem0 and Graphiti send telemetry to PostHog by default.
5. [DOCS `mem0/docs/core-concepts/memory-evaluation.mdx`] Mem0 reports at a top-200 retrieval budget, and its own BEAM contradiction-resolution score is about 33–36%.
6. [3P LoCoMo audit, dev.to / github.com/dial481/locomo-audit] 6.4% of LoCoMo's answer key is wrong and the judge accepts about 63% of wrong-but-adjacent answers.
7. [DOCS arXiv 2610.24671, abstract only] There is no consistent advantage of explicit memory systems over raw-history RAG. I could not get the numeric results from the abstract page.
8. [SRC `cognee/README.md`] Cognee's Postgres graph backend is a "demo", with the production version licensed.
9. [SRC `openclaw/extensions/memory-core/src/*`; DOCS `openclaw/docs/concepts/memory-architecture.md`] Untrusted and system origins are excluded from promotion by code, and unknown origin defaults to `untrusted`.
10. [DOCS postgresql.org 18.0 release notes; SRC `pg_textsearch/README.md`] PostgreSQL 18 has temporal constraints and `uuidv7()`, and `pg_textsearch` is PostgreSQL-licensed with PG 17–19 support. These two underpin the "Postgres-only" stack.


# === comms-integrations ===

I wrote the full report to `docs/research/comms-integrations.md`. It covers each source in turn, a comparison table, the inbound event envelope, a dedup/cursor table per source, a plan for mocking and replaying sources, a phased rollout and the sources list.

## Key findings

**The sources fall into three risk tiers, so the architecture should let a policy switch a whole tier off.**
- **A: official API, owner controls access.** GitHub, the owner's own Google account (Gmail and Calendar), the Telegram Bot API, and a Slack internal app in a developer sandbox.
- **B: official API, but the employer controls access.** Company Slack, company Google Workspace or Microsoft 365, the company GitHub org. These need admin approval, plus a company policy on sending data to LLM providers.
- **C: unofficial or ban-prone.** Personal WhatsApp via Baileys or whatsmeow, a Telegram user account via MTProto, Signal via signal-cli, mautrix bridges, and Beeper's local API.

**Capturing the owner's own outgoing messages rules out simple bot designs.**
- **Slack:** a bot token only sees channels the bot is in. You need a user token (`xoxp-`) with the four `*:history` scopes and user-event subscriptions.
- **Telegram:** a bot only sees its own chats. You need either an MTProto user client or a Business connected bot. The docs don't say whether a Business bot receives messages the owner sends by hand.
- **WhatsApp:** the official Cloud API cannot attach to a personal account at all.
- **Signal:** a linked device receives messages sent from the phone as `syncMessage.sentMessage` [SRC]. Of the Tier C options, this is the cleanest way to get both directions.

**Slack rate limits.** The May 2025 cut (1 request/min, 15 objects/call for `conversations.history` and `replies`) applies to distributed apps not in the Marketplace. Internal apps keep 50+ requests/min and 1,000 objects/call [DOCS]. The Real-time Search API, which sits behind Slack's MCP server, forbids storing or indexing retrieved data [DOCS]. Durable memory therefore has to come from the Events API plus history calls under an internal app, not from the MCP server.

**Gmail.**
- **Personal account:** Google's verification-exceptions page now lists a "Personal mode" for single-user apps. Testing-mode refresh tokens expire after 7 days [DOCS], which would break ingestion weekly.
- **Real time:** use push via `users.watch` into a Pub/Sub pull subscription, so the VPS needs no public endpoint. The watch must be renewed at least every 7 days, and `history.list` serves as the fallback.
- **Outgoing mail:** it comes through for free under the `SENT` label.

**Google Calendar.** Push requires a public HTTPS endpoint, so polling with `syncToken` is simpler for the MVP. A 410 response means a full resync [DOCS].

**GitHub.**
- **Setup:** use a GitHub App for webhooks and agent actions, plus a read-only fine-grained PAT for the owner's own activity and notifications.
- **Redelivery:** GitHub never redelivers failed webhooks automatically, so a scheduled sweep job is needed. A redelivery keeps the same `X-GitHub-Delivery` ID, which makes that a perfect dedup key [DOCS].
- **Own-activity feed:** it lags 30 s to 6 h and is only good for reconciliation.

**Signal.** signal-cli v0.14.10 (2026-11-07) must stay under about 3 months old to keep working [SRC]. The signal-cli-rest-api wrapper, in its default JSON-RPC receive mode, silently drops messages while no subscriber is connected; setting `JSON_RPC_RECEIVE_MODE=manual` fixes it [SRC].

**WhatsApp.**
- **Cloud API:** since 2026-01-15 it bans general-purpose AI assistants [3P]. It reaches outgoing messages only for a WhatsApp Business-app number onboarded through a solution provider (`smb_message_echoes`) [DOCS].
- **Unofficial libraries:** Baileys and whatsmeow are outside the consumer terms, and Baileys issues report bans as recently as 2026-10.
- **Supply chain:** a trojanized Baileys fork on npm ("lotusbail", about 56k downloads) stole sessions and silently paired the attacker's device [3P].

**mautrix bridges and Beeper.**
- **mautrix bridges (v26.11, AGPL):** they work, but carry the same ban risks as the libraries they wrap, and need a Matrix homeserver. The maintaining team is small.
- **Beeper Desktop API:** it only runs while the desktop app runs, which doesn't fit a remote VPS.

**Hermes Agent and OpenClaw.** Both treat channels mainly as places to chat with the agent: a Slack Socket Mode bot, a Telegram bot, Baileys for WhatsApp, signal-cli for Signal [SRC]. Neither is a pipeline that captures everything the owner sends and receives with provenance and access controls. Their adapters are worth reusing as reference code, but we have to build the ingestion pipeline ourselves.

## Recommendation for the Personal Agent OS

1. **Ingestion pipeline.**
   - **Connectors:** each source gets a thin process that checks the signature, writes the raw payload idempotently to a `raw_inbound` table in Postgres, and only then acknowledges. Delivery is at-least-once.
   - **Normalizer:** a deterministic step turns raw payloads into a canonical `InboundEvent` envelope. Its fields include source account, security domain, trust level, direction (inbound or outbound), two dedup keys (delivery and object/version), `content_hash` and a pointer back to the raw payload.
   - **No LLM anywhere in ingestion.**
2. **Treat push as a latency optimization.** Every source gets a cursor-based reconciliation job (Slack `ts`, Gmail `historyId`, Calendar `syncToken`, Telegram `update_id`/`pts`, IMAP `UIDVALIDITY`/`UID`) and scheduled renewals (Gmail watch daily, Calendar channels, signal-cli updates monthly).
3. **Rollout.**
   - **MVP-0:** every source runs from fixtures through a replay harness that injects duplicates, reordering, drops and delays. The fixtures include prompt-injection content.
   - **MVP-1:** Tier A sources with synthetic data only: a Telegram bot as the owner's control channel, a GitHub test org, a throwaway Google account, and the Slack developer sandbox using Socket Mode and a user token.
   - **MVP-2:** opt-in personal sources, read-only: Signal as a linked device, an experiment with a Telegram Business bot, and IMAP.
   - **Tier B:** only once company policy allows it.
   - **WhatsApp and MTProto:** only with explicit acceptance of the risk, a weekly audit of linked devices, and pinned, reviewed dependencies.
4. **Credentials.** Keep read credentials and write/send credentials separate. Never use Slack browser session tokens (`xoxc`/`xoxd`, as "stealth" MCP servers do). Treat MTProto and WhatsApp session files as full account credentials: encrypt them, keep them in the personal domain, and never mount them into agent sandboxes.

## Claims a skeptic should check

1. Internal Slack apps keep Tier 3 limits and 1,000 objects/call for history calls; distributed apps outside the Marketplace drop to 1 request/min and 15 objects. [DOCS]
2. Sources conflict on when existing installs of those distributed apps were affected: docs.slack.dev now says "not impacted", while api.slack.com snippets and a third-party post say 2026-03-03. [DOCS vs 3P]
3. Slack's API Terms (effective 2025-10-10) ban LLM training only for apps offered outside your organization, and say nothing about internal apps or LLM inference. The Real-time Search API forbids storing data. [DOCS]
4. Slack user-event subscriptions deliver the owner's own messages and work over Socket Mode. [UNVERIFIED, test in the sandbox]
5. A Telegram Business connected bot needs no Premium [DOCS], but whether it receives messages the owner sends by hand is [UNVERIFIED].
6. Google's "Personal mode" exists and avoids the 7-day refresh-token expiry of Testing mode. [DOCS for the mode, UNVERIFIED for the expiry]
7. GitHub doesn't redeliver failed webhooks, and redeliveries keep the same `X-GitHub-Delivery` ID. [DOCS]
8. signal-cli-rest-api's default JSON-RPC receive mode drops messages while no subscriber is attached, and signal-cli builds older than about 3 months may break. [SRC: `bbernhard_signal-cli-rest-api/README.md` L163, `AsamK_signal-cli/README.md`]
9. The WhatsApp Cloud API has banned general-purpose AI assistants since 2026-01-15, and Baileys/whatsmeow bans were still being reported in 2026-10. [3P + SRC-issues]
10. Hermes and OpenClaw channels are agent chat surfaces, not full-inbox ingestion. [SRC: `hermes-agent/plugins/platforms/*`, `openclaw/extensions/{slack,telegram,signal,whatsapp}`]

The cloned repositories are in `<research-scratch>/repos/`.


# === security ===

I've written the full report to `docs/research/security.md`. It covers the threat model, the six areas (a) to (f), the security posture of OpenClaw and Hermes, a control list ranked MVP-must, MVP-should and later, and the sources.

## Key findings

**(a) Prompt injection.** No model or classifier defends against it reliably, and no primary source claims one does. What holds up is limiting what an agent can do after it reads untrusted input, and enforcing that limit outside the model:
- **Meta's Agents Rule of Two:** in one session an agent may have at most two of three properties: reads untrusted input, accesses private data, acts externally. If it needs all three, a human approves.
- **Willison's lethal trifecta** and the **2025 Design Patterns paper** (six patterns, e.g. plan-then-execute, dual LLM, code-then-execute) say the same thing.
- **CaMeL** (77% of AgentDojo tasks solved with provable security, vs 84% undefended): a research artifact its authors say they won't maintain, so copy the ideas, not the code.
- **Microsoft FIDES:** shipped May 2026 as experimental, Python-only middleware in Agent Framework (≥1.3.0). It labels content trusted/untrusted and public/private, propagates labels, and checks them before each tool call. This is the most practical model to copy.
- **Classifiers are telemetry, not a boundary.** Anthropic's own auto-mode classifier misses 17% of real overeager actions.

**(b) Enforcement.** The piece that actually carries the load has to be a small deterministic **Action Gateway** that we own:
- It is the only holder of side-effect credentials and the only path to external effects.
- It exposes typed actions and applies a deny-by-default policy (plain code plus a rules table for the MVP; Cedar later).
- Approvals are bound to a SHA-256 hash of the exact action, single-use, with expiry. Any edit to the draft means a new approval.
- Standing authorizations are created only by the owner. The gateway may suggest one after repeated identical approvals.
- It also holds the hash-chained append-only audit log, the kill switch (easy to trigger, hard to resume), and budgets enforced through a model gateway with per-mission virtual keys.

**(c) Sandboxing.** Anthropic's sandbox-runtime, Codex, NVIDIA OpenShell and Docker Sandboxes have converged on one recipe:
- a jail (bubblewrap + seccomp, or a container or microVM);
- all egress forced through a host-side proxy with a domain allowlist and TLS termination;
- placeholder credentials that the proxy swaps for real ones only on the way out.

A domain allowlist alone is not enough: Claude Cowork leaked files through the allowlisted `api.anthropic.com` using the attacker's own key. Firecracker needs `/dev/kvm`, which typical VPSs don't expose (Hetzner Cloud reportedly doesn't). So the MVP boundary is hardened rootless Docker, optionally under gVisor, with egress only through the proxy.

**(d) Credentials.**
- Agents never hold raw secrets. The gateway performs the action, the egress proxy injects the credential, or the agent gets a short-lived token (GitHub App installation tokens: 1 hour, repo-scoped).
- Secrets at rest: sops+age, delivered to services by systemd-creds.
- MCP risks: tool poisoning, token passthrough (forbidden by the spec), confused deputy. The 2026-07-28 spec deprecates dynamic client registration and drops protocol-level sessions.

**(e) Network.**
- No public ports on the VPS.
- Tailscale grants, and SSH only over Tailscale with check mode.
- Tailscale Serve, not Funnel, for the cockpit.
- Outbound-only integrations: Slack Socket Mode, polling instead of webhooks.
- Backups with restic to an append-only target, one repository and key per data domain.

**(f) Data domains.**
- Personal and professional must be separated physically: separate Postgres databases and roles, service users, keys, backups and model-provider accounts.
- Hidden leak 1 is notification channels: company content pushed to a personal Telegram is company data going to an unapproved processor.
- Hidden leak 2 is provider retention. Anthropic's newest models ("Covered Models": Fable/Mythos 5.x) require 30-day retention and are excluded from Legacy ZDR. OpenAI's ZDR for frontier models is moving to "Private Safety Processing". Gemini projects created on or after 2026-10-26 log by default, and Google points to Vertex for guaranteed ZDR. That matters because the brief prefers Gemini for rewriting company messages.

**Foundations.**
- **OpenClaw:** about 762 advisories in the GitHub Advisory Database (26 critical, 266 high), Feb–Oct 2026. Sandbox mode defaults to `off` in source. There were large malicious-skill campaigns on ClawHub.
- **Hermes:** 10 advisories, and its default execution backend is the host. Its SECURITY.md is candid: the operating system is the only boundary, and its approval gate and allowlists are not containment.

## Recommendation

Treat both frameworks as untrusted components inside our own boundary. Run whichever one is chosen inside a container, sandbox on, with no raw credentials and nothing on a public interface. Build three things ourselves:
1. the Action Gateway (policy, hash-bound approvals, audit, kill switch, budgets);
2. the egress and credential proxy, using either sandbox-runtime's or Codex's network proxy;
3. physical separation of the personal and professional domains.

Give each agent role a Rule-of-Two configuration enforced by which tools the gateway exposes:
- the Chief of Staff, Writing and Meeting agents can only propose, never send;
- coding missions run in hardened containers with allowlisted egress and masked credentials, and push only through the gateway;
- inbound messages are parsed by tool-less readers into schema-limited records labeled untrusted.

Keep synthetic data only until a written company policy names the allowed providers and accounts, and have the model gateway enforce that.

## Claims a skeptic should double-check

1. **[SRC]** OpenClaw's sandbox defaults to off: `src/agents/sandbox/config.ts:220`, `mode: agentSandbox?.mode ?? globalSandbox?.mode ?? "off"` (v2026.11.11).
2. **[DOCS]** About 762 GitHub advisories affect npm `openclaw` (26 critical, 266 high). The count comes from my query of the Advisory Database API on 2026-11-29 and includes some "Duplicate Advisory" entries.
3. **[SRC]** Hermes runs commands on the host by default (`TERMINAL_ENV` defaults to `local`, `cli.py:1049`). Its `SECURITY.md` §2.2 says the OS is the only boundary and the approval gate is not one.
4. **[SRC]** sandbox-runtime 0.0.83 masks credentials: the sandbox sees `fake_value_<uuid4>` and the proxy substitutes the real value only on egress over verified TLS, which requires `tlsTerminate` (`src/sandbox/credential-sentinel.ts`). Codex has an equivalent credential broker behind a feature flag (`codex-rs/network-proxy`).
5. **[DOCS]** Claude Code auto mode misses 17% of real overeager actions (n=52), and its classifier does not see tool outputs (anthropic.com/engineering/claude-code-auto-mode).
6. **[DOCS]** Anthropic's Covered Models (Fable/Mythos 5.x) require 30-day retention and are excluded from Legacy ZDR. Enterprise Frontier Safeguards ZDR is in beta.
7. **[DOCS]** Gemini API logging is on by default for projects created on or after 2026-10-26 (default 55-day retention), and Google says guaranteed ZDR means Vertex AI.
8. **[3P]** Hetzner Cloud exposes no nested virtualization, so no Firecracker there. This is a single empirical report from May 2026, not provider documentation.
9. **[DOCS]** FIDES is experimental and Python-only, and unlabeled tools default to trusted/public. CaMeL's repository is explicitly unmaintained.
10. **[UNVERIFIED]** The Action Gateway size estimate (about 2–4k lines) and the choice of plain code over Cedar for the MVP are design judgment, not measured.


# === models ===

I've written the full report to `docs/research/models.md`. Prices and lineups are a 2026-11-29 snapshot taken from vendor docs, the Hugging Face API, the OpenRouter catalog and the GitHub API.

## Key findings

**Current lineups** (USD per million tokens, input/output):

| Vendor | Models |
|---|---|
| Anthropic | Opus 5.5 $4/$20 (cache reads $0.20). Sonnet 5.5 $2/$10. Haiku 5.5 $0.10/$0.50 for prompts up to 100K tokens, 5x above that. Fable 5.2 $8/$40. All 1M context. |
| OpenAI | GPT-6.2 Astra $8/$40. GPT-6.2 Sol $2/$10. GPT-6.1 Terra $1/$5. GPT-6 Luna $0.10/$0.50. All about 1.05M context. Codex defaults to 6.2 Sol and only accepts gateways that speak the Responses API. |
| Google | Gemini 4 Carbon and Argon $2/$10, doubling to $4/$20 on Dec 1. Gemini 4 Neon $3/$15. Gemini 4 Hydrogen $1.50/$7.50. Gemini 3.8 Flash doubles on Jan 1, 2027. Gemini Decision 1 costs $0.10 input, returns calibrated probabilities and produces no output tokens. The Gemini docs moved to aistudio.google.com. |

- **Open-weight models trail clearly.** At the launch of the Artificial Analysis v5 index, the best released open weights (DeepSeek V4.1 Flash 1017, GLM-5.3) scored 32, against 58 for Opus 5.5. Kimi K3.1 Pro (2.8T total, 104B active, custom license) scored 46.
- **Clean licenses are rare.** DeepSeek (MIT), GLM-5.3-Flash (MIT) and Qwen3.8-27B (Apache-2.0) are clean. Mistral Large 4 uses a modified MIT license with a restriction on resale as a service.
- **Meta and Nous are not sources of frontier models now.** Meta has published no new open Llama weights since April 2025. Nous's 2026 output is niche fine-tunes such as Arete-27B, built on Qwen3.8-27B.
- **Data policy differs in ways that matter:**
  - Anthropic offers only US or global inference, so there is no EU option on its own API.
  - Its Fable and Mythos models require 30-day retention and can't run under zero data retention.
  - Its Batch, Files and Managed Agents features are not eligible for zero data retention.
  - On the Gemini API, logging is on by default (kept up to 55 days) for projects created on or after 2026-10-26.
  - The Gemini free tier trains on your data.
  - OpenAI keeps abuse-monitoring logs for up to 30 days; zero data retention needs its approval.
- **Fine-tuning a writing style is mostly closed.** OpenAI fine-tuning is closed to new users, and Google's Vertex fine-tuning does not cover Gemini 4.
- **Routing:**
  - LiteLLM shipped malicious release artifacts twice in 2026. In March it was versions 1.82.7 and 1.82.8. In October, version 1.107.0 carried a credential stealer on PyPI, and the Docker `latest` tags pointed to it. It also published about 20 security advisories from May to November, including critical authentication bypasses.
  - Its price table already lags vendor pricing.
  - Portkey was acquired by Palo Alto Networks in May 2026.
  - OpenRouter charges 5.5% on credit purchases and has zero-retention routing.
  - Vercel's gateway adds no markup, but its budgets don't count spend on your own provider keys.

## Recommendation

- **Chief of Staff:**
  - Triage: deterministic rules first, then Haiku 5.5 or GPT-6 Luna with strict JSON-schema output, chosen by an EN/FR evaluation set.
  - Trial Gemini Decision 1 for routing probabilities.
  - Synthesis and briefs: Sonnet 5.5.
- **Project Lead:** Opus 5.5 at `high` effort, with a cached project dossier. Use GPT-6.2 Astra or Gemini 4 Carbon as a second opinion from another vendor.
- **Writing agent:** Gemini 4 Hydrogen by default and Neon for high-stakes messages. Learn the style by combining:
  - a style card per language and register, confirmed by you;
  - five to ten past messages retrieved from the same channel, language and type of recipient;
  - a check in code that no new commitments were added;
  - a blind A/B evaluation.

  Research suggests this works for email but is weak for informal writing like Slack. Consider fine-tuning (Gemini 3.5 Flash on Vertex, or a LoRA on Qwen3.8-27B) only once data policy allows it.
- **Engineering Managers:** run Claude Code (Opus 5.5 / Sonnet 5.5) and Codex (GPT-6.2 Sol / Astra) as external harnesses rather than rebuilding coding loops. Give each mission its own API key with a spend limit at the provider. Anthropic's terms limit subscription logins to the unmodified Claude Code binary and "ordinary, individual usage", so automated missions should run on API keys.
- **Embeddings:** run them locally in pgvector with Harrier-oss-v1-0.6b (MIT, 32K context) or Qwen3-Embedding. Store the model ID and version with each vector so everything can be re-embedded later.
- **Transcription:** local first (parakeet-tdt-0.6b-v3 or whisper-large-v3-turbo, with pyannote for speaker labels). Hosted fallbacks: Gemini 3.5 Transcribe (about $0.005 a minute) or Deepgram Nova-3 ($0.0052 a minute).
- **Routing layer:** start with a thin in-house gateway using the direct vendor SDKs. It should:
  - map each role to a model;
  - reserve the estimated cost against budgets in Postgres before each call;
  - write actual usage to an append-only ledger, priced from a table with effective dates;
  - enforce which providers each security domain may use, in code;
  - keep a single kill-switch row;
  - be backed by spend limits set at each provider.

  If LiteLLM is adopted later: pin the exact version and image digest, keep it off the public internet, and turn off prompt logging.
- **Monthly cost** (assumptions in the report, excluding the VPS):

  | Item | Estimate |
  |---|---|
  | Control plane | About $80–270 |
  | Coding at API rates | About $200–600, rising to $1,500–3,500 with heavy parallel coding |
  | Coding on a subscription you drive yourself | $100–200 flat |

  Hard caps per day, per mission and per month are essential.

## Claims a skeptic should double-check

1. LiteLLM 1.107.0 (2026-10-21) shipped a credential stealer in its PyPI wheels and Docker `latest`/`main-stable` images, after the March 1.82.7/1.82.8 compromise. [SRC: GitHub issues #47826, #24518]
2. Gemini API logging is on by default (55-day retention) for projects created on or after 2026-10-26, and free-tier content trains models. [DOCS: aistudio.google.com/docs/logs-policy]
3. Anthropic inference location is US or global only, and storage location is US only, so there is no EU residency on its own API. [DOCS: platform.claude.com data-residency]
4. Fable and Mythos require 30-day retention and can't use zero data retention; Managed Agents, Batch and Files are also excluded. [DOCS: api-and-data-retention]
5. Gemini 4 Carbon and Argon double to $4/$20 on 2026-12-01, and 3.8 Flash doubles on 2027-01-01. [DOCS: aistudio pricing]
6. Haiku 5.5 costs $0.10/$0.50 only up to 100K-token prompts; Opus 5.5 is $4/$20 with $0.20 cache reads. [DOCS: Anthropic pricing]
7. Subscription logins may not be used through the Agent SDK, and plan limits assume "ordinary, individual usage". [DOCS: code.claude.com legal-and-compliance]
8. OpenAI fine-tuning is closed to new users, and Vertex fine-tuning excludes Gemini 4. [DOCS]
9. At the Artificial Analysis v5 launch, the best released open weights scored 32 versus 58 for Opus 5.5. [DOCS: AA v5 article]
10. The coding cost per mission-day ($8 / $30 / $80–150 for code / deepcode / ultracode) is a guess and needs replacing with ledger data. [UNVERIFIED] (Superseded for the caps by D-92; measured all-Opus workflow cost is in `ultracode-execution.md` §14.)


# === meetings ===

I wrote the full report to docs/research/meetings.md. It is checked against current docs plus shallow clones of Attendee, Vexa, Meetily, Anarlog (formerly Hyprnote), pyannote, whisper.cpp and whisper_streaming. The clones are in <research-scratch>/repos/.

**Key findings**

1. **The platforms turned against meeting bots in 2026.**
   - Teams now detects external bots. By default it holds them in the lobby for explicit admission, and admins can block them entirely [DOCS].
   - Google Meet added a flagged join queue that auto-denies likely bots unless the host steps in [3P, no Google source found].
   - Since 2026-03-02, Zoom bots joining meetings outside their own account need a token tied to a user, or must use Zoom's Realtime Media Streams (RTMS) instead [DOCS].
   - Google deprecated its real-time Meet Media API on 2026-10-28 and shuts it down on 2027-01-15 [DOCS].
   - For a new hire, running a bot means a visible tile in every meeting, frequent IT blocking, and constant maintenance.

2. **Native platform transcripts are the cleanest for consent but have limits.** Every participant sees the platform's own transcription indicator. But they arrive only after the meeting, and access is usually gated by admins.
   - **Meet:** the REST API deletes transcript entries 30 days after the meeting. Gemini smart notes became retrievable via the API in April 2026 [DOCS].
   - **Teams:** the transcript and recording APIs stopped being billed on 2025-08-25. They need admin-granted permissions or per-meeting consent. The AI-generated action items require a Microsoft 365 Copilot licence and can take up to 4 hours [DOCS].
   - **Zoom:** RTMS is the transparent no-bot option. Participants see "The content of this meeting is being sent to one or more apps." It still needs an admin-enabled Marketplace app [DOCS].

3. **Local capture on the laptop is the best path the owner controls, but the legal burden is entirely on him.**
   - Apps record the mic and system audio using Core Audio process taps (macOS 14.2+). Both Anarlog and Meetily do this through the `cidre` crate [SRC].
   - Mic versus system audio gives a free "me vs them" speaker split. That is the split that matters for "I'll do X" commitments.
   - Other participants see no platform indicator, so the system must force an explicit disclosure every time.

4. **Anarlog is the best open-source building block found.** It was Hyprnote; the team now builds "Char".
   - MIT licence outside `enterprise/`, local SQLite storage, and a JSON command-line tool to list, read and export meetings [SRC].
   - A `proposals` workflow where an outside agent stages a summary and the human accepts or declines it with a diff. This maps almost exactly onto "proposed vs confirmed" [SRC].
   - An option to post a recording disclosure in the meeting chat [SRC].
   - Risks: two renames in about a year, about 85% of commits from two people, and scheduled auto-start and automations behind a paid Pro tier.
   - Meetily (MIT, Core Audio capture) is the fallback, but its API, speaker identification and webhooks are paid-only.

5. **Granola has a real public API with transcripts (v1.4+, August 2026), but it is a weak foundation.**
   - The API needs a Business or Enterprise plan, and notes live in Granola's US cloud [DOCS].
   - The local cache is now encrypted, so scraping it no longer works [3P].
   - In April 2026 it drew criticism for link-viewable sharing and training on notes by default [3P].
   - Use it only if the company already pays for it.

6. **Bot services, if ever needed:**
   - **Recall.ai:** $0.50 per hour, plus $0.15 per hour for transcription [DOCS].
   - **Attendee:** self-hostable, under the Elastic License 2.0, which is source-available rather than open source [SRC].
   - **Vexa:** Apache-2.0, hosted at $0.30 per hour [SRC].
   - Attendee and Vexa each depend on a single maintainer, who wrote about 95% of the commits [SRC: GitHub API].
   - MeetingBaaS has no clear self-host path, and it bills for time the bot waits in the lobby [DOCS].

7. **Transcription (speech-to-text) and speaker separation:**
   - **Local:** Parakeet-TDT-0.6B-v3, now runnable inside whisper.cpp [SRC], or Whisper.
   - **Cloud:** Deepgram Nova-3 multilingual at $0.0058/min (a promo rate), with an EU endpoint and speaker separation for +$0.002/min [DOCS].
   - **Gemini and OpenAI live transcription** do not tell speakers apart during live sessions, and Gemini sessions last 10 minutes [DOCS].
   - **pyannote community-1** gets 19.9% diarization error rate (DER) on the AMI benchmark, against 15.6% for the paid precision-2 [SRC]. Turn its optional telemetry off explicitly.
   - Use the live stream only for live assistance. Re-transcribe in batch after the meeting to produce the record of truth.

8. **Legal:**
   - **France:** recording private words without consent is a criminal offence (Code pénal art. 226-1). The employer must tell employees before collecting data with any device (Code du travail L1222-4). The employee works council (CSE) may need to be consulted.
   - **CNIL:** guidance on recording calls at work bans permanent or systematic recording, and caps retention at 6 months for recordings and 1 year for analysis documents [DOCS; the page is marked as being updated].
   - **EU AI Act:** inferring emotions in the workplace is banned [3P]. So no tone or engagement analysis, ever.
   - **United States:** several states require every party's consent (California, Florida, Washington, Pennsylvania and others), so apply the strictest rule.
   - **Otter litigation:** the class action against Otter.ai (2025–26) targets recording people without accounts and training on their conversations [3P].

**Recommendation for the Personal Agent OS**
- **Architecture:** capture runs on the laptop behind an adapter interface. A required consent record and a calendar-based denylist are enforced in code, not prompts.
  - The VPS handles normalisation, extraction, verification and memory.
  - Extraction runs without tools. Every decision or action item must cite a quoted transcript span.
  - Dates and owners are resolved by deterministic code, not the model.
  - Everything starts as `proposed` for the Chief of Staff, and becomes confirmed only when the owner taps it.
  - Transcripts are untrusted input, since any participant can say a prompt injection out loud.
- **Phases:**
  - **P0:** synthetic meetings only. Scripted meetings with planted action items, turned into audio with text-to-speech, plus an evaluation harness measuring precision, recall, owner accuracy, deadline accuracy, hallucination and evidence validity.
  - **P1:** import transcripts the owner already legitimately has, once company policy is clear.
  - **P2:** local capture with Anarlog, pinned to a version and used through its command-line tool, with local transcription, a chat disclosure, and opt-in per meeting.
  - **P3:** silent live assistance that the owner pulls up himself. No audio, at most one proactive card every few minutes.
  - **P4:** Zoom RTMS or self-hosted Attendee, only if a visible recorder is genuinely needed.
- **Never:**
  - Build on the Meet Media API.
  - Scrape the Granola cache.
  - Record covertly or by default.
  - Build voiceprints of colleagues.
  - Run emotion analytics.
  - Deploy an app across the whole company tenant as a new hire.
- **Gating dependency:** company policy, not technology. Clarify these before P1:
  - Is personal AI capture of internal meetings allowed?
  - Which providers or VPS may hold transcripts?
  - What retention applies?
  - Does a CSE process apply?

**Claims a skeptic should double-check**
1. The Meet Media API was deprecated on 2026-10-28 and shuts down on 2027-01-15, with Google recommending the Meet REST API instead [DOCS: developers.google.com/workspace/meet/release-notes].
2. Meet REST API transcript entries are deleted 30 days after the meeting [DOCS: developers.google.com/workspace/meet/api/guides/artifacts].
3. Teams bot detection defaults to `RequireApprovalWhenDetected`, and `BlockDetectedBots` is available [DOCS: learn.microsoft.com/microsoftteams/manage-external-bots].
4. Teams transcript and recording APIs have not been billed since 2025-08-25 [DOCS: learn.microsoft.com, overview-transcripts].
5. Since 2026-03-02, Zoom bots joining outside meetings need a user-bound token or RTMS, and RTMS shows a disclosure to participants [DOCS: developers.zoom.us].
6. Anarlog uses Core Audio taps, stores data in local SQLite, is MIT outside `enterprise/`, and offers a JSON command-line tool, a proposals workflow and an MCP server [SRC: fastrepl/hyprnote@621cc2e].
7. The Granola API needs a Business or Enterprise plan and has served transcripts since v1.4. Its changelog lists a v1.8.0 dated "December 2026", which is after today [DOCS: docs.granola.ai].
8. The CNIL bans permanent or systematic recording and caps retention at 6 and 12 months; its guidance page is marked as being updated [DOCS: cnil.fr].
9. pyannote community-1 scores 19.9% DER on AMI against 15.6% for precision-2, and version 4.1 needs Python 3.11 or newer [SRC: pyannote-audio@c2b12c5].
10. Attendee is under the Elastic License 2.0 and Vexa under Apache-2.0, and both have one maintainer writing about 95% of the commits [SRC: LICENSE files and the GitHub API].


# === landscape ===

I wrote the full report to `docs/research/landscape.md`. It has evidence tags on every claim and a Sources section. Repo stats come from the GitHub API on 2026-11-29. Eight repos were shallow-cloned and read only, into `<research-scratch>/repos/`: nanoclaw, nanobot, zeroclaw, ironclaw, moltis, mission-control, omnara and happy. Nothing from them was executed.

## Key findings

**1. The "claw" family is huge, young and unstable. No project in it is a foundation you can build on and forget.**
- OpenClaw has ≈395k stars and Hermes Agent ≈267k. Around them sit nanobot, NanoClaw, ZeroClaw, PicoClaw, IronClaw, Moltis and NullClaw; TinyClaw (now TinyAGI) has gone quiet.
- The "small and auditable" pitch no longer holds. NanoClaw is now ≈50k lines of TypeScript and nanobot ≈196k lines of Python. ZeroClaw has single source files of about 60k lines each.
- Releases are weekly to daily and often carry breaking changes. NanoClaw 2026.11.0 lists 8 changes that need manual action, one of them a critical security fix.
- Hermes has ≈20k open issues and ≈34.5k open PRs, plus a cluster of 2026 CVEs, including an injection through context compression.
- OpenClaw's record includes 341 to ≥1,184 malicious marketplace skills, 21k to 135k+ control panels exposed to the internet, and CVE-2026-25253 (one-click remote code execution).

**2. The ideas worth borrowing are small and concrete.**
- **NanoClaw has the best security design:**
  - each session runs in its own container and talks to the host only through a pair of SQLite files, one writer each;
  - a gateway injects real credentials per request, so agents never see secrets;
  - agents sit on a Docker network with no internet route, so the gateway is their only way out;
  - its approval coordinator denies on every error path and expires approvals on a deadline.
- **ZeroClaw** has risk-tiered autonomy (low runs automatically, medium needs approval, high is blocked) and signed records of every tool action.
- **Letta** moved memory into versioned git repositories of files, independent of the model.
- **Builderz Mission Control** has the best dashboard data model: tasks, approvals, spend, security events, completion records.
- **OpenHands**, rebranded "Agent Canvas", is the closest open-source match to the execution plane. It drives Claude Code, Codex and other agents through ACP (Agent Client Protocol) across local, Docker and VM backends.

**3. You don't need to build a coding cockpit for v1.**
- **Claude Code Remote Control** in server mode gives each session its own git worktree, runs up to 32 sessions by default, and only makes outbound HTTPS calls. It reconnects after drops and sends phone push notifications. The catch: transcripts are stored on Anthropic's servers while connected, so use it with synthetic data only.
- **Claude Code Channels** push Telegram, Discord or webhook events into a running session. It is a research preview.
- **Codex App Server** (JSON-RPC over stdio, with server-initiated approval requests) is the right way for an Engineering Manager agent to drive Codex.
- **Happy** (MIT, end-to-end encrypted relay, self-hostable server) is the vendor-neutral alternative.

**4. Third-party dashboards and approval inboxes churn fast.** abhi1693's OpenClaw Mission Control and LangChain's agent-inbox are archived. Vibe Kanban is sunsetting. HumanLayer and Omnara changed product entirely. AutoGen is archived. Khoj Cloud and ChatGPT Pulse were shut down, and Helicone is in maintenance mode. Approval inboxes have not survived as standalone products; they end up inside the control plane.

**5. Observability options.**
- The OpenTelemetry conventions for AI agents are still in "Development" status. They moved to a new repo, and the first release (v0.1.0) came on 2026-11-21.
- Langfuse (owned by ClickHouse) needs Postgres, ClickHouse, Redis and S3 to self-host.
- Phoenix (Elastic License 2.0) runs on SQLite or Postgres in one container, so it is the lightest serious option.
- Avoid Helicone.

**6. Real reports of how always-on agents fail.**
- **Cost burn** from idle wake-up loops: $141 overnight, $380 in a day, $25–50 a day. OpenClaw now ships its proactive job disabled by default.
- **A safety instruction lost to context compaction.** In Feb 2026 a researcher told OpenClaw not to act without her go-ahead. On her large real inbox, compaction dropped that instruction and the agent deleted or archived hundreds of emails. Her "STOP" messages from her phone did not work; she had to kill processes on the host.
- **"Agent phishing":** a plain email got an agent to forward secrets, and sandboxed injection attacks succeeded 40–75% of the time.
- **Silent failures and maintenance burden:** scheduled jobs that silently didn't run, two weeks of memory lost, and "I was maintaining Pip".
- **Vendor billing flip-flops:** Anthropic's subscription policy for third-party tools changed three times in 2026.

## Recommendation for the Personal Agent OS

1. **Don't use OpenClaw or Hermes as the core.** If you want a hands-on comparison, run NanoClaw (the best isolated) on synthetic data behind your own gateway, and read its code as a design reference.
2. **Build a thin control plane that makes no LLM calls itself.** It holds a Postgres event log, tasks, approvals (tied to a specific action, with expiry, denying on any error), action records, budgets, and memory with provenance. It also runs a credential-injecting egress proxy, channel adapters and systemd units. Agents read events and propose actions; every side effect goes through the policy service.
3. **Execution plane:** one adapter interface over the Claude Agent SDK, the Codex App Server and ACP. Each mission runs in its own container and git worktree. Use Remote Control as the free mid-mission chat with Claude-based Engineering Managers.
4. **Cockpit v1:**
   - a Telegram bot with inline approve/deny buttons for the personal domain;
   - for professional content, Telegram only sends pointer pings such as "3 approvals pending";
   - a 4-screen web app over Tailscale (approvals, missions, spend, kill switch) is the only place professional content is shown;
   - an SSH/tmux command line on the laptop;
   - Slack waits until company policy allows it.
5. **Observability:** your own action-record and cost tables are the source of truth. OpenTelemetry export to Phoenix is optional. Keep the semantic-convention attribute names behind constants, since they will change.
6. **Design against the documented failures from day 1:**
   - a kill switch that doesn't depend on the agent reading a message;
   - policy enforced at the tool layer, not in the context window;
   - no marketplace skills;
   - nothing listening on public interfaces;
   - agents can't edit their own config;
   - an alert whenever a scheduled job fails to run;
   - per-agent budget caps in the proxy;
   - no agent holds private data, untrusted input and an outbound channel at the same time;
   - a cost model based on API-key billing.

## Decision-critical claims to double-check

1. NanoClaw's credential gateway, network lockdown and fail-closed approvals work as its docs describe. **[SRC: nanoclaw/docs/SECURITY.md]** I didn't read `src/gateway-approval-coordinator.ts` line by line, so read it before copying the pattern.
2. Remote Control server mode has `--spawn worktree` and `--capacity` (default 32), is outbound-HTTPS only, and stores transcripts on Anthropic's servers. **[DOCS: code.claude.com/docs/en/remote-control]**
3. Current Anthropic policy: Agent SDK, `claude -p` and third-party app use still draw from subscription limits; the planned metered change is paused. Max, Ultra and Team plans also get separate monthly API credits (from 2026-10-07). **[DOCS: support.claude.com/en/articles/15036540]** This has changed three times this year.
4. Hermes Agent has ≈20k open issues and ≈34.5k open PRs. **[SRC: GitHub search API]** Whether its 2026 CVEs are fixed is **[UNVERIFIED]**.
5. The OpenTelemetry AI-agent conventions are still "Development" status, with v0.1.0 released 2026-11-21 in a new repo. **[SRC: open-telemetry/semantic-conventions-genai]**
6. Langfuse self-hosting needs ClickHouse, Postgres, Redis and S3. **[DOCS: langfuse.com/self-hosting]** Phoenix runs on SQLite or Postgres under Elastic License 2.0. **[DOCS/SRC]**
7. The inbox-deletion incident was caused by compaction dropping the "don't act" instruction. **[3P: TechCrunch, simonwillison.net, citing the victim's own account]** She has not fully established the root cause herself.
8. ClawHub malicious-skill counts (341 vs ≥1,184) and exposed-instance counts (21k to 135k+) vary widely by source and date. **[3P]**
9. The "lightweight" alternatives are no longer small (NanoClaw ≈50k lines, nanobot ≈196k, ZeroClaw with 60k-line files). **[SRC: rough `wc -l` on shallow clones]**
10. The Codex App Server is the supported way to embed Codex (stdio JSON-RPC, WebSocket experimental), with server-initiated approval requests. **[DOCS: developers.openai.com/codex/app-server]**