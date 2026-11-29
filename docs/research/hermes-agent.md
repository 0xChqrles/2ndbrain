# Hermes Agent (Nous Research): an evaluation as a foundation for the Personal Agent OS

- **Research date:** 2026-11-29
- **Repo examined:** `github.com/NousResearch/hermes-agent` (canonical; confirmed via GitHub API: `full_name = NousResearch/hermes-agent`, created 2025-07-22, MIT)
- **Snapshot:** shallow clone of `main` at commit `0e389af6fa8095b2da4e2e948271154f8eced678` (2026-11-29 03:38 -0800). Latest stable release **v0.23.5** (2026-11-28). Latest minor **v0.23.0 "The Hearth Release"** (2026-11-05).
- **Method:** I read the official docs, which live in the repo under `website/docs/` and are published at hermes-agent.nousresearch.com/docs. I then checked key claims in the Python source and pulled metadata from the GitHub REST API. I did not execute or install anything from the clone.

Evidence tags: **[SRC]** = read in source (file path given); **[DOCS]** = official docs, in-repo docs, or release notes (path or URL given); **[3P]** = third-party report; **[UNVERIFIED]** = my inference.

---

## 0. Verdict

Hermes Agent is a very large and very fast-moving **single-user, chat-first personal agent runtime**. It does a lot well:
- a strong agent loop and provider layer covering 40+ providers, native Anthropic/Gemini/Bedrock/Vertex, and local models;
- a messaging gateway with 20+ platforms;
- cron, a durable SQLite Kanban board for multiple profiles, and subagent delegation with git-worktree isolation;
- MCP client, ACP server, an A2A plugin, an OpenAI-compatible API server with an idempotent Runs API, and plugin hooks that can block tool calls.

Its design centre conflicts with several non-negotiables of the Personal Agent OS:

1. **Its security model explicitly disclaims in-process enforcement.** `SECURITY.md` §2.2 says: "The only security boundary against an adversarial LLM is the operating system… not the approval gate… not any tool allowlist." Approvals are a heuristic over shell strings. Profiles "are not tenants". All authorized callers of an adapter are "equally trusted" [DOCS `SECURITY.md`].
2. **There is no action-bound approval model** with expiry and scope, no standing authorizations earned over time, and no per-agent or per-mission LLM spend caps. What exists: approvals of `once`/`session`/`always` for dangerous shell patterns, iteration and wall-clock budgets, and declared spend limits for MCP tools only [SRC `tools/approval.py`, `hermes_cli/config_defaults.py`, `tools/mcp_tool_costs.py`].
3. **Ingestion is "talk to the bot", not "observe my comms".** The Slack adapter is a Bolt Socket Mode *bot* and warns when given a user token (`xoxp-`) [SRC `plugins/platforms/slack/adapter.py:1553-1585`]. Email is a bot mailbox over IMAP/SMTP. WhatsApp uses an unofficial WhatsApp-Web/Baileys bridge or the Business Cloud API.
4. **Memory is two small Markdown files** (2,200 + 1,375 chars) plus FTS5 session search, or one external provider plugin. It has no provenance, no typed facts (fact / preference / assumption / decision), no temporal validity and no ACLs [SRC `tools/memory_tool_store.py`; DOCS `memory.md`].
5. **Storage is SQLite only.** There is a backend-neutral contract, but no Postgres backend [SRC `persistence/`].
6. **Codebase scale and churn are extreme:** about 1.23M lines of Python outside `tests/`, about 78k commits, and about 10k commits in the three weeks before v0.23.0. A fork would be costly to maintain, and upgrades are frequent and large.

**Recommendation in one line:** do not use Hermes as the control plane or as the memory/permission substrate. If you use it at all, run it as a **contained execution or companion worker** behind our own control plane: in its Docker image or a whole-process sandbox, driven through its Runs API, ACP or Kanban, with a `pre_tool_call` policy plugin that defers to our permission service, and with no direct access to real comms credentials. See §8.

---

## 1. Identity, maturity, licensing, cadence

| Item | Finding | Evidence |
|---|---|---|
| Canonical repo | `NousResearch/hermes-agent`, default branch `main` | [SRC GitHub API `/repos/NousResearch/hermes-agent`] |
| License | MIT ("Copyright (c) 2025 Nous Research") | [SRC `LICENSE`] |
| Created | 2025-07-22 | [SRC GitHub API] |
| Popularity | ~266.9k stars, ~60.6k forks, `open_issues_count` 54,526 (includes PRs) | [SRC GitHub API, 2026-11-29] |
| Releases | Stable patch releases every few days (v0.23.1 Nov 10 → v0.23.5 Nov 28). Daily `canary.*` builds. Minors about every 3 weeks (v0.22.0 Oct 14, v0.23.0 Nov 5). Earlier tags used CalVer (`v2026.9.24` = v0.21.5). | [SRC GitHub API `/releases`] |
| Velocity | v0.23.0 notes: "~10,080 commits · ~1,950 merged PRs · ~8,720 files changed · ~725,200 insertions · 666 contributors" since v0.22.0 (about 3 weeks). Weekly commit counts in recent weeks run 1.7k to 8.8k. | [DOCS release v0.23.0; SRC `/stats/participation`] |
| Total commits | ~78,039 | [SRC GitHub API Link header] |
| Contributors | ~6,842 (including anonymous). Top: teknium1 30,602 commits (~39%), then kshitijk4poor 5,929, OutThisLife 4,582, ethernet8023 2,404. A bot (`hermes-seaeye[bot]`) is in the top 15. | [SRC GitHub API `/contributors`] |
| Bus factor | Moderate. One maintainer authored about 39% of commits and is cited as the policy authority in AGENTS files ("Teknium, May 2026"), but there is a broad team. | [SRC `plugins/AGENTS.md`; UNVERIFIED on team size] |
| Version string | `pyproject.toml` says `version = "0.0.0"`, so the version comes from the build or tags | [SRC `pyproject.toml`] |
| Python | `>=3.11,<3.15`. Installer uses Python 3.14 via its own `pm`/`uv` toolchain. Node/pnpm for the TUI, desktop and web. | [SRC `pyproject.toml`; DOCS `README.md`] |
| Telemetry | FAQ: "does not collect telemetry". Contribution rubric rejects "outbound telemetry without an opt-in gate". | [DOCS `reference/faq.md:58`; `AGENTS.md`] |

**Maturity assessment.** The project is feature-rich and heavily engineered: invariants are documented, code-health ratchets exist, and there is a large test suite (9,367 test `.py` files in `tests/`; the docs claim "~25,000 tests across ~1,250 files", so the docs lag the code) [SRC; DOCS `developer-guide/architecture.md`]. The pace of change is the main maturity risk. Behaviour, config keys and module paths change monthly: features move core → plugin catalog, `/heartbeat` was retired into `/loop`, memory providers left core in Sep–Nov 2026 [DOCS `features/heartbeat.md`, `plugins/AGENTS.md`]. Treat any pinned understanding as perishable.

---

## 2. Architecture (main loop, files, key modules)

Size (non-test Python, measured by me): `hermes_cli` 343k LOC, `agent` 164k, `gateway` 146k, `tools` 138k, `plugins` 82k, `persistence` 54k, `tui_gateway` 52k, `cron` 23k, `acp_adapter` 7k. Total about **1.23M lines** outside `tests/` [SRC, `wc -l`].

Entry points [DOCS `developer-guide/architecture.md`; SRC]:
- `cli.py`: the `HermesCLI` REPL facade (mixins in `hermes_cli/cli_*_mixin.py`).
- `gateway/run.py` (5,097 lines): `GatewayRunner`, a long-running process hosting platform adapters, session routing, authorization, cron ticking and the Kanban dispatcher. Since v0.23.0, **one gateway per machine owns every session**, and the CLI, TUI, Desktop, ACP, bots and cron attach to it as clients [DOCS release v0.23.0].
- `acp_adapter/`: ACP server over stdio JSON-RPC for VS Code, Zed and JetBrains.
- API server: an OpenAI-compatible `/v1/chat/completions` and `/v1/responses`, plus `/v1/runs` and `/api/jobs` [DOCS `features/api-server.md`].
- `batch_runner.py`: batch trajectory generation for RL/training data.

Core loop:
- `run_agent.py` (`AIAgent` facade) → `agent/conversation_loop.py` + `agent/turn_*.py`.
- The loop is synchronous. Calls are interruptible (the HTTP call runs in a background thread and is abandoned on interrupt). Multiple tool calls run concurrently in a `ThreadPoolExecutor`; interactive tools run sequentially.
- Three API modes: `chat_completions`, `codex_responses` and `anthropic_messages`. All are normalised to the OpenAI message format internally.
- `agent/tool_executor.py` intercepts `todo`, `memory`, `session_search` and `delegate_task` before the registry.
- Default iteration budget is 500 (`agent.max_turns`). Subagents get 250.
- Fallback provider chains apply on 429/5xx/401/403.
- Compression triggers preflight at >50% of context (gateway: 85%). It preserves the last 20 messages and creates a new session lineage.

[DOCS `developer-guide/agent-loop.md`; SRC `agent/conversation_loop.py`, `agent/tool_executor.py`]

Design invariants (worth knowing because they constrain extension):
- **"Per-conversation prompt caching is sacred."** Toolsets, memory and the system prompt do not change mid-session; most changes "defer to the next session" [DOCS `AGENTS.md`]. Consequence: memory written in a session is invisible to that session's prompt until `/new` [DOCS `features/memory.md`].
- **"Narrow waist":** new capability should arrive as CLI command + skill, as a plugin, or as MCP, not as a core tool [DOCS `AGENTS.md`].
- **"One process serves many profiles"** in multiplexed mode, with explicit profile-scope binding rules [DOCS `AGENTS.md`].

Tool system: `tools/registry.py` holds tools that self-register at import. There are "70+ tools, ~28 toolsets" [DOCS], and toolsets per platform are defined in `toolsets.py` [SRC].

Persistence: `persistence/` defines "22 repository protocols" with a backend-neutral contract. The only implementation is `persistence/sqlite/` (WAL, FTS5). The Docker image builds a pinned SQLite to avoid a WAL-reset corruption bug [SRC `persistence/__init__.py`, `Dockerfile`].

---

## 3. Capability matrix (native / extension / absent)

### 3.1 Persistent agent identities and named agents

- **Native.** A **profile** is a separate `HERMES_HOME` with its own `config.yaml`, `.env`, `SOUL.md` (persona), memories, sessions, skills, cron jobs and `state.db`. Each profile gets a command alias (`coder chat`). Profiles can pin different models [DOCS `user-guide/profiles.md`].
- **Bot Mode** (Desktop) presents profiles as named Bots. Each has one permanent "Bot Chat", an avatar, routines (namespaced cron jobs), group chats, and bot-to-bot messaging [DOCS `user-guide/bot-mode.md`].
- **Caveats:**
  - "Never point two agent processes at the same profile" [DOCS `profiles.md`].
  - "Profiles do **not** sandbox the agent": on the local backend, the agent has your full user filesystem access [DOCS `profiles.md`].
  - "Profiles are not tenants": an authorized caller "can reach any sibling profile's files" [DOCS `SECURITY.md` §2.6.4].
- **Fit:** good for persistent Chief of Staff, Project Lead and Comms identities *as personas*. Inadequate as security domains (personal vs professional) unless each runs as a separate OS user or container [UNVERIFIED inference from the above].

### 3.2 Multi-agent orchestration

Native, three mechanisms:
1. **`delegate_task` subagents** (in-process children with isolated context; only their summary returns). Details in §3.5.
2. **Kanban**: "a durable task board, shared across all your Hermes profiles". Every task is a row in `~/.hermes/kanban.db`, and every worker is a full OS process spawned by a dispatcher loop (default every 60 s).
   - Statuses: `triage|todo|ready|running|blocked|review|done|archived`.
   - Dependency links, idempotency keys, comments as the "inter-agent protocol", and heartbeats with a stale reclaim (default 4 h).
   - A circuit breaker on terminal provider errors, PR completion contracts, review lanes, and worktree workspaces.
   - "Auto-assignment, budgets, governance gates, and org-chart views remain user-space."
   - [DOCS `features/kanban.md`; SRC `cron/AGENTS.md`, `gateway/kanban_watchers*.py`]
3. **Bot Mode group chats**: a lead bot or router picks who answers; there is loop protection [DOCS `bot-mode.md`, release v0.23.0].

Also native: Mixture-of-Agents (`agent/moa_loop.py`) [SRC].

**Fit:** Kanban is the closest Hermes primitive to our "missions" (durable, restart-safe, worktree-per-task, reviewer lanes). It is tied to SQLite on one host, and the dashboard's plugin routes are **unauthenticated by design** (§3.15).

### 3.3 Inter-agent communication

- **Native but gated.** `message_agent(target, message)` exists only in a canonical "Bot Chat" session (title exactly `Bot Chat`), and only if some profile carries a `ui_meta: {hermes-bots: …}` marker that only the Desktop writes. "On a headless install… `message_agent` is unreachable." Delivery is "per-invocation"; "Live interrupt of a Bot mid-conversation is future work." A bot loop guard defaults to `max_hops: 4` [DOCS `bot-mode.md` §Bot-to-bot messaging].
- **Via Kanban comments** (durable) [DOCS `kanban.md`].
- **A2A v1.0 plugin** (`plugins/platforms/a2a`):
  - outbound tools `a2a_discover`, `a2a_call`, `a2a_orchestrate`;
  - inbound it serves an Agent Card and routes tasks into the live gateway session.
  - [SRC `plugins/platforms/a2a/plugin.yaml`; DOCS `messaging/a2a.md`]

### 3.4 Memory management

**Built-in memory** [DOCS `features/memory.md`; SRC `tools/memory_tool_store.py`]:
- Two files: `MEMORY.md` (2,200 chars) and `USER.md` (1,375 chars), with entries separated by `§`.
- Injected into the system prompt as a **frozen snapshot at session start**.
- The agent edits them with the `memory` tool (`add`/`patch`/`remove`; no `read` action).
- Exact-duplicate rejection.
- A regex threat scan (`tools/threat_patterns.py`) blocks injection or exfiltration patterns and invisible Unicode.
- No auto-compaction: a write fails when the store is full.

**Session search:** all sessions live in SQLite FTS5 (`state.db`); `session_search` returns raw messages with no LLM [DOCS `memory.md`; SRC `persistence/sqlite/conversation/_store/search.py`].

**Learning loop:**
- A background "self-improvement review" forks the agent after turns to write memory and skills.
- The agent writes skills itself (`skill_manage`).
- The **Curator** marks unused agent-created skills stale after 14 days and archives them after 30. Optional LLM consolidation is off by default.
- [DOCS `features/memory.md`, `features/curator.md`, `features/skills.md`]

**Write approval:** `memory.write_approval: true` stages writes for `/memory approve`. It is "not a file-system lock": file and terminal tools can still edit `MEMORY.md` [DOCS `memory.md`].

**External providers:** a single-select `MemoryProvider` ABC with hooks including `prefetch`, `sync_turn`, `on_pre_compress`, `on_delegation`, `on_memory_write`, `on_session_end` and `backup_paths` [SRC `agent/memory_provider.py`]. Catalog providers include Honcho (dialectic user modeling), Mem0, Hindsight, Supermemory, OpenViking and Holographic. "No new in-tree memory providers (May 2026)" [SRC `plugins/AGENTS.md`; DOCS `memory-providers.md`].

**Absent natively:**
- provenance per fact, typed epistemic status (fact / preference / assumption / proposed / confirmed decision), temporal validity, conflict detection, versioning and ACLs;
- the OpenClaw docs' (vendor) review says Hermes's built-in store "removes entries without source-session tombstones" [3P docs.openclaw.ai]. My source reading is consistent with this: there is plain text with no metadata [SRC `tools/memory_tool_store.py`].

**Fit:** our durable memory layer must be built by us. Hermes can consume it through a custom `MemoryProvider` plugin (prefetch + tools) or through MCP. The plain-Markdown store is portable but far too small and untyped to be "the memory".

### 3.5 Delegation and recursive subagents

All from [DOCS `features/delegation.md`; SRC `tools/delegate_tool_config.py`, `tools/delegate_tool_toolsets.py`, `tools/subagent_worktree.py`]:

- **Depth:** flat by default (`MAX_DEPTH = 1`). `delegation.max_spawn_depth` is floored at 1 with **no ceiling** ("cost is the practical limit"). There is a global kill switch (`orchestrator_enabled: false`) [SRC `tools/delegate_tool_config.py:23,197-208`].
- **Concurrency:** default 10, "no hard ceiling". A per-turn cap is `_DEFAULT_MAX_SUBAGENTS_PER_TURN = 50` [SRC `tools/delegate_tool_config.py:98-110`, `agent/tool_guardrails.py:73`].
- **Budgets:** iterations per child (default 250; global config, not per call). There is no wall-clock timeout by default (opt-in). There is **no per-child or per-tree USD budget**; spend is tracked and rolled up but not capped [SRC `tools/delegate_tool_results.py:395`, `hermes_cli/config_defaults.py:1307-1327`].
- **Permissions:**
  - children inherit the parent's toolsets ("the model cannot select or widen them");
  - blocked for children: `delegate_task` (for leaf children), `clarify`, `memory`, `send_message`, `cronjob_manage` and `desktop_project` [SRC `tools/delegate_tool_toolsets.py:13-22`];
  - children **inherit the parent's API keys and credential pool**;
  - with the `profile_routes` backend, a child can run as another profile *with that profile's credentials*.
- **Model routing per child:** `delegation.model/provider`, or the `advanced-delegation` plugin with `model_map` / `profile_routes` (the model picks a named route) [DOCS].
- **Worktree isolation:**
  - `delegation.worktree_isolation: true` gives each child `<repo>/.worktrees/subagent-<id>` on branch `hermes-subagent/subagent-<id>`, with auto-prune when clean and archive refs when dirty.
  - The **local terminal backend only.** On docker, ssh or modal "the setting degrades silently to today's shared-workspace behavior — never an error" [DOCS; SRC `tools/subagent_worktree.py:3,39-47,78`].
- **Durability:** "Background completion durability is not durable execution." A restart does not resume a running child unless `delegation.auto_resume` (opt-in, at most 2 attempts, 360-minute deadline). Children remain continuable for 48 h. On resume, a child whose last tool call has no recorded result must not repeat it [DOCS §Lifetime and Durability, §Automatic resume].
- **Steering:** the parent can `list`, `stop` and `continue` children. The TUI and gateway can steer a running child, but only from the spawning session [DOCS].

### 3.6 Durable task execution: what survives restart

| Thing | Survives restart? | Evidence |
|---|---|---|
| Messaging chat session | Yes: a chat is "one continuous session that survives restarts, gateway crashes, and machine reboots" | [DOCS `memory.md`, `sessions.md`] |
| In-flight turn at crash | **Never replayed.** Marked unknown and blocks the session until `/discard` | [DOCS `sessions.md` §Discard a Turn Lost in a Gateway Crash] |
| Cron jobs | Yes. Jobs live in `cron/jobs.json` with file locks, plus `cron/executions.db` (SQLite, `synchronous=FULL`). At-most-once dispatch (`next_run_at` advanced before dispatch), one-time slot restoration, catch-up window, per-home tick lock. Headless ticks refuse rather than spawn. | [SRC `cron/jobs.py`, `cron/executions.py:57-59`, `cron/AGENTS.md`] |
| Kanban tasks | Yes. Dispatcher reclaims crashed workers and stale claims; retries; circuit breaker | [DOCS `kanban.md`] |
| Subagents | Records persist; resume only with `auto_resume` (opt-in) | [DOCS `delegation.md`] |
| Background shell processes | `persist_on_release` outlives the session, "A gateway or host shutdown still ends it" | [DOCS `delegation.md`] |
| API runs | Durable idempotency keys (24 h ledger for `/v1/runs`), stop, approval and clarify endpoints | [DOCS `features/api-server.md`] |

Supervision: per-profile systemd user/system units, LaunchAgents, s6 inside Docker, and systemd `NotifyAccess`/`WatchdogSec` heartbeats [DOCS `multi-profile-gateways.md`, `messaging/index.md:237`].

### 3.7 Human-in-the-loop approvals: where enforced

**In code, for shell commands only** [SRC `tools/approval.py`, `tools/approval_detection.py`, `tools/approval_smart.py`; DOCS `user-guide/security.md`]:
- **Pattern detection:** `rm -r`, `chmod 777`, `DROP TABLE`, `curl|sh`, `bash -c`, `docker rm`, and others.
- **Hardline blocklist:** always on, even in YOLO.
- **User deny rules.**
- **Modes:** `smart` (**the default**: an auxiliary LLM "guardian" auto-approves low-risk commands and auto-denies dangerous ones), `manual`, or `off` (= YOLO).
- **Choices:** `once` / `session` / `always` (a permanent allowlist pattern). **No time-based expiry** on granted approvals, only a 300 s prompt timeout that fails closed [SRC `tools/approval.py` choice literals; no expiry/TTL logic found].
- **Defaults when nobody can answer:** cron, `-q` and unattended surfaces deny by default (`cron_mode`, `single_query_mode`, `unattended_mode`).
- **Approvers allowlist** for shared chats.
- **`hermes approvals suggest`** mines approval history, which is the closest thing to "earned" standing authorizations [DOCS `security.md` §Mining Approval History].

**Container backends skip dangerous-command checks entirely** ("the container itself is the security boundary") [SRC `tools/approval.py:1282-1294,1342,1408,1496`; DOCS `security.md`].

**Generic tool-level policy hook:**
- `pre_tool_call` plugin hooks fire before every tool and can return `block`, `approve` (escalate to a human) or `modify` args. A callback timeout or exception fails closed [DOCS `features/hooks.md` §pre_tool_call].
- Nuance: the outer dispatch wrappers swallow exceptions and proceed (`_pre_tool_block` "Hook failures never block"; `model_tools._pre_dispatch_guards` logs at debug and continues) [SRC `agent/tool_executor.py:670-684`, `model_tools.py:814-826`].
- There is also a `tool_request` / `tool_execution` middleware chain [DOCS `developer-guide/plugins/index.md:2029-2031`].

**Outbound messaging:**
- "there is deliberately no agent-callable `send_message` tool" in the standard toolsets [SRC `toolsets.py:178`].
- But `hermes send --to <platform:target>` exists as a CLI, and cron `deliver:` targets exist [SRC `hermes_cli/send_cmd.py`; DOCS `features/tools.md:34`].
- I found **no approval pattern for `hermes send`** in `tools/approval_detection.py` [SRC grep]. So on the local backend an agent with the terminal tool can probably message any configured target without a prompt [UNVERIFIED: not tested].

**API approvals:** `POST /v1/runs/{id}/approval` with `{request_id, execution_generation, choice}`; stale or foreign IDs get 409 [DOCS `api-server.md`].

**Spend:** declared MCP tool costs plus a per-chat `spend_limit` ask even in YOLO [SRC `tools/mcp_tool_costs.py`]. There is no general LLM USD cap. The cost analytics are described as "a local LOWER-BOUND" [SRC `hermes_cli/config_defaults.py:990`].

**Kill switch:** `hermes pause` / `/pause` writes an `ESTOP` sentinel. Cron, the Kanban dispatcher and new gateway turns then skip work, but "in-flight work is never killed" (use `/stop` for that) [SRC `agent/estop.py`].

**Assessment:** HITL exists in code, but it is **shell-centric and session-scoped**. It is not a capability or authorization system bound to a specific business action ("send this exact Slack message to X, valid 10 minutes"). The project's own policy calls the gate a heuristic [DOCS `SECURITY.md` §2.4].

### 3.8 Messaging gateway integrations

The bundled platform plugins (`plugins/platforms/`) are: a2a, bluebubbles, buzz, discord, email, google_chat, irc, line, matrix, mattermost, ntfy, photon, raft, signal, simplex, slack, sms, teams, telegram, whatsapp, whatsapp_cloud [SRC]. Core ingress adapters are `api_server`, `webhook` and `msgraph_webhook` [SRC `gateway/platforms/`].

| Platform | Implementation | Evidence |
|---|---|---|
| Slack | `slack-bolt` Socket Mode **bot** (`SLACK_BOT_TOKEN xoxb-`). Threads, slash commands, approval Block Kit, reaction hooks. Warns that user tokens misroute mentions. | [SRC `plugins/platforms/slack/plugin.yaml`, `adapter.py:1553-1585`] |
| Telegram | `python-telegram-bot`; topics, inline keyboards, group "observe" mode | [SRC `plugins/platforms/telegram/plugin.yaml`, `telegram_group_observe.py`] |
| Signal | `signal-cli` daemon in HTTP mode (SSE in, JSON-RPC out); phone numbers treated as PII in logs | [SRC `plugins/platforms/signal/plugin.yaml`] |
| WhatsApp | (a) local Node.js **WhatsApp-Web bridge** (Baileys; unofficial, so ToS risk) or (b) official **Business Cloud API** (public webhook, `X-Hub-Signature-256`) | [SRC `plugins/platforms/whatsapp*/plugin.yaml`] |
| Email | IMAP polling + SMTP replies (an agent mailbox) | [SRC `plugins/platforms/email/plugin.yaml`] |
| Calendar/Gmail/Drive | **Skill**, not a gateway: Google Workspace via OAuth (`gws` CLI or scripts) | [DOCS `user-guide/skills/google-workspace.md`] |
| Teams meetings | MS Graph webhook pipeline: transcript first, else recording + STT, then summary to sinks | [DOCS `messaging/teams-meetings.md`] |

Authorization: per-platform allowlists and DM pairing. `SECURITY.md` requires adapters to refuse work until an allowlist is set, and fail-open is "in scope" as a bug. Token locks prevent two profiles from polling the same bot [DOCS `security.md` §User Authorization; `SECURITY.md` §2.6; SRC `gateway/authz_mixin.py`].

**Fit:** fine as the owner's *cockpit channel* (talk to the Chief of Staff on Telegram or Slack DM). **Not** an ingestion pipeline for the owner's own Slack/email traffic, incoming *and outgoing*, with source-level authorization, routing and dedup. That needs our own connectors (user-token or Events API ingestion into an event log), and Hermes would at most consume normalised events through webhook or MCP.

### 3.9 Coding-agent integration

- **Claude Code and Codex as skills:** bundled `claude-code` (v2.2.1) and `codex` skills tell the agent to drive the CLI through its terminal, using print mode (`claude -p`, with `--max-budget-usd`) or an interactive PTY/tmux. This is prompt-level orchestration, not a typed integration [DOCS `skills/bundled/autonomous-ai-agents/*-claude-code.md`].
- **Optional skills** for opencode, openhands, grok, blackbox and antigravity [DOCS].
- **Codex app-server runtime (opt-in):** hands whole `openai/*` turns to `codex app-server`, so Codex's shell, `apply_patch` and seatbelt/landlock sandbox execute and Hermes becomes the shell around it. Hermes tools are exposed back over MCP [DOCS `features/codex-app-server-runtime.md`].
- **ACP:**
  - Hermes is an ACP *server* for editors [DOCS `features/acp.md`].
  - The generic `ACPClient` (`agent/acp_client.py`) is used to wrap ACP agent CLIs as **model providers** ("external_process"; e.g. Copilot via `copilot_acp_client.py`). This is not a general "spawn Claude Code over ACP as a subagent" feature [SRC `agent/acp_client.py:1-13`].
- **Import:** `hermes import-agent claude-code|codex|cursor|openclaw` imports settings, memories and skills [DOCS `README.md`].

**Fit:** our execution plane (EMs in code/deepcode/ultracode modes driving Claude Code or Codex in worktrees) gains little from Hermes. Its delegation/worktree machinery is local-only, and its Claude Code integration is a skill wrapping the CLI, which we can do directly with more control (Claude Agent SDK / Codex SDK / ACP).

### 3.10 Custom tools, MCP, plugins, skills

- **Tools:** a file in `tools/` calls `registry.register()` at import. A `check_fn` gates availability [DOCS `developer-guide/adding-tools.md`; SRC `tools/registry.py`]. Core tool additions are discouraged by policy [DOCS `AGENTS.md`].
- **Plugins:**
  - Discovered from `~/.hermes/plugins/`, project `.hermes/plugins/` and pip entry points.
  - They register tools, hooks, CLI commands, platforms, memory providers, context engines, delegation backends, terminal-env backends, model providers, secret sources, config backends, cron providers, and image/video/TTS/web-search providers [DOCS `architecture.md`; SRC `plugins/*`].
  - They run **in-process with full privileges** [DOCS `SECURITY.md` §2.5].
  - A plugin catalog of about 1,050 entries has a "Verified" tier and opt-in auto-update. `hermes update` auto-installs catalog plugins for features that left core [DOCS release v0.23.0; SRC `plugins/AGENTS.md`].
- **MCP:**
  - Native client (stdio + HTTP, OAuth, mTLS) with per-server include/exclude filters, `trust` levels, declared costs and spend limits, elicitation, and stdio env filtering [DOCS `features/mcp.md`; SRC `tools/mcp_tool*.py`].
  - The MCP *server* (`mcp-serve`) moved to a plugin [DOCS release v0.23.0].
- **Skills:** `SKILL.md` with frontmatter (`name`, `description` ≤60 chars, `version`, `platforms`, `metadata.hermes.*`), agentskills.io compatible, progressive disclosure, Skills Hub (official, ClawHub, GitHub, skills.sh) [SRC `skills/AGENTS.md`; DOCS `features/skills.md`]. "skills execute arbitrary Python at import time" [DOCS `SECURITY.md` §2.4].

### 3.11 Model routing and providers

- **Breadth:** 40+ providers. Native adapters for Anthropic Messages, Codex Responses, Gemini, Vertex and Bedrock. OpenRouter (key or OAuth PKCE), Nous Portal, Azure Foundry, DeepSeek, xAI, Fireworks, and local models via Ollama, LM Studio, llama.cpp or any custom endpoint [DOCS `integrations/providers.md`; SRC `plugins/model-providers/`].
- **Per role:** per-profile model pin, per-cron-job model, per-subagent model routes, `auxiliary.*` models for compression, vision, title and background review, and fallback chains [DOCS `configuration.md`, `delegation.md`, `agent-loop.md`].
- **Anthropic OAuth caveat:** using a Claude Max OAuth consumes *extra usage credits*, and Pro cannot use it [DOCS `integrations/providers.md:140-141`].
- **Fit:** strong. A Gemini-backed Comms profile and a Claude-backed Project Lead profile are trivial to configure. But a thin LiteLLM-style router in our own control plane achieves the same.

### 3.12 Sandboxing and terminal backends

- **Built-in backends:** local, Docker, SSH, Modal, Daytona and Vercel Sandbox. Plugins: Singularity/Apptainer and a bubblewrap sandbox [DOCS `README.md`, release v0.23.0; SRC `tools/environments/`].
- **Egress:** an optional `iron-proxy` credential-injection egress firewall for remote sandboxes ("sandbox only ever holds opaque proxy tokens") [DOCS `user-guide/egress/index.md`].
- **Whole-process wrapping:** the Hermes Docker image, or NVIDIA OpenShell, is the *supported* posture for untrusted inputs [DOCS `SECURITY.md` §2.2].
- **Key limitation:** terminal-backend isolation does **not** confine `execute_code` (a host subprocess), MCP subprocesses, plugins, hooks or skill loading [DOCS `SECURITY.md` §2.2].

### 3.13 Event-driven workflows and webhooks

- **Webhook adapter:** HMAC-validated POST, payload turned into a prompt, response routed to a platform. Routes come from config or `hermes webhook subscribe` [DOCS `messaging/webhooks.md`].
- **Also present:** MS Graph webhooks, cron with `script` pre-collection and `no_agent=True` (script-only jobs without an LLM), `context_from` job chaining, Kanban idempotent create for automation, and gateway hooks (`gateway:startup`, `session:*`, `agent:start|step|end`, `reaction:*`, `command:*`) [DOCS `features/hooks.md`; SRC `cron/AGENTS.md`].
- **Absent:** a general event bus or event log with replay. Events are turned into **agent turns** (LLM) by default, which goes against our "no LLM for deterministic problems" principle unless we use `no_agent` scripts or hooks [UNVERIFIED design inference].

### 3.14 Observability and logging

- Logs under `$HERMES_HOME/logs` (`hermes logs`).
- OTLP/HTTP export of gateway monitoring events to an operator-configured collector (optional extra `hermes-agent[otlp]`) [SRC `agent/monitoring/otlp_exporter.py`].
- Observer hooks for session, turn, LLM request, tool, approval and subagent lifecycles, with correlation IDs [DOCS `developer-guide/observer-hooks.md`].
- `/insights`, `/usage`, and a dashboard with an embedded TUI [DOCS].
- Trajectories (ShareGPT) [DOCS `trajectory-format.md`].
- **Missing as a governance artifact:** a tamper-evident audit log of approvals and side effects. It would have to be built from hooks [UNVERIFIED].

### 3.15 Security model and known incidents

**Stated model** [DOCS `SECURITY.md`]:
- Single-tenant.
- The OS is the only boundary.
- In-process heuristics (approval gate, redaction, Skills Guard) are explicitly *not* boundaries; bypasses are out of scope for advisories.
- Prompt injection *per se* is out of scope.
- No bug bounty.
- Credential env-scrubbing for subprocesses "is not containment".

**Notable exposures:**
- Dashboard plugin HTTP routes (including the Kanban REST API) are **unauthenticated by design**, relying on a loopback bind. "If you run `hermes dashboard --host 0.0.0.0`, every plugin route — kanban included — becomes reachable" [DOCS `kanban.md` §Security model].
- `smart` approval mode (the default) trusts an auxiliary LLM over attacker-influenced strings. Mitigations are comment stripping, XML delimiting and "ignore directives" instructions [SRC `tools/approval_smart.py:1-25`].

**Advisories and CVEs:**
- GitHub's published advisory list (API) shows 1 entry: **GHSA-p22p-9ph6-gmrh / CVE-2026-130164 (high, 2026-11-19)**, "Bot Desktop screen env file from the terminal backend sets arbitrary environment variables for agent-machine processes" [SRC GitHub API `/security-advisories`].
- Third-party trackers list more, mostly for April–June 2026 versions:
  - CVE-2026-7397: symlink following in `tools/file_tools.py`, fixed in 0.9.0.
  - CVE-2026-9352: info disclosure in `tools/environments/local.py` `_make_run_env`, ≤2026.4.23; Rapid7 says the "vendor… did not respond".
  - CVE-2026-9368: `execute_code` environment handling, ≤2026.4.16, CVSS 3.1 7.3.
  - CVE-2026-9353: Skills Guard injection, fixed in 0.15.0.
  - CVE-2026-10548: credential-pool auth issue, ≤2026.4.23.
  - CVE-2026-10224: Feishu webhook resource exhaustion.
  - CVE-2026-7396: WeChat Work path traversal.
  - CVE-2026-6829: hermes-webui path traversal.
  - [3P Rapid7, GitLab advisory DB, NVD, CSA research note]
- The CSA note also cites an independent audit of v0.8.0 (Apr 2026) with "four Critical and nine High findings", including "approval checks disabled in containers" and "persistent skill injection" [3P CSA].

**Reading:** the CVE volume is typical of a fast, very popular agent with a big surface. The structural point matters more than any single CVE: the project tells you not to rely on in-process controls.

### 3.16 Operational complexity

- **Install:**
  - a curl|bash installer that brings its own `pm`/`uv`, Python 3.14, Node, pnpm, ripgrep and FFmpeg;
  - or Docker (s6-overlay init, pinned SQLite build), Nix, MSIX or Termux;
  - 52 core dependencies plus about 60 optional extras [SRC `pyproject.toml`, `Dockerfile`; DOCS `README.md`].
- **Runtime:** one gateway process per machine (multiplexing profiles) or one per profile, supervised by systemd or launchd. State is SQLite files under `~/.hermes` (`state.db`, `kanban.db`, `cron/executions.db`, `jobs.json`, Markdown memories).
- **Config surface:** very large. `configuration.md` alone covers prompt-cache tiers, keep-alive warming, compression watermarks and more [DOCS `configuration.md`].
- **Resources:** "Run it on a $5 VPS" [DOCS `README.md`]. I found no documented RAM figure. Gateway code exposes an RSS budget for shedding transcripts [SRC `hermes_cli/config_defaults.py:87`].
- **Upgrade risk:** `hermes update` migrates config (versioned `_config_version`) and auto-installs plugins for features that left core. With about 10k commits per minor, pin versions and test upgrades [DOCS `configuration.md:1574`; SRC `plugins/AGENTS.md`].

---

## 4. What exists natively vs extension vs absent (summary)

| Requirement (Personal Agent OS) | Hermes status | Notes |
|---|---|---|
| Persistent named agents (CoS, Project Leads, Comms, Meeting) | **Native** (profiles / Bots) | Not a security boundary |
| Different model per role | **Native** | Per profile, per cron job, per subagent route |
| Multi-agent orchestration | **Native** (delegate_task, Kanban, Bot rooms, MoA) | Kanban is the durable one |
| Inter-agent messaging | **Native but awkward** | `message_agent` gated on Desktop markers; Kanban comments; A2A plugin |
| Durable missions surviving restart | **Partial** | Cron/Kanban durable; delegation opt-in resume; in-flight turns never replayed |
| Bounded recursive delegation | **Native** (depth, concurrency, iterations) | No ceiling on depth; no $ budget |
| Isolated worktrees per subagent | **Native, local backend only** | Silently degrades on docker/ssh |
| Owner chats with EM mid-mission | **Native** (steer/stop/continue children; Kanban comments) | Steering only from the spawning session |
| Tool-level permission enforcement | **Extension** (`pre_tool_call` plugin) | Outer wrappers fail open on dispatcher exceptions |
| Action-bound approvals with expiry | **Absent** | once/session/always for shell patterns |
| Standing authorizations earned over time | **Partial** (`hermes approvals suggest` + permanent allowlist) | Pattern-based, not capability-based |
| Spend limits | **Partial** (MCP declared costs only) | No LLM $ cap per agent or mission |
| Kill switch | **Native** (`hermes pause`, `/stop`) | ESTOP does not kill in-flight work |
| Audit trail | **Partial** (session DB, Kanban events, hooks, OTLP) | No tamper-evident approval/side-effect log |
| Prompt-injection defences | **Heuristic** (regex threat scans, context-file protection, smart approval) | Officially not boundaries |
| Comms ingestion (owner's Slack/email in+out) | **Absent** (bot model) | Need our own connectors |
| Calendar / email | **Skill** (Google Workspace OAuth) | Credentials reachable by the agent |
| Meeting transcripts | **Partial** (Teams Graph pipeline) | Nothing for Zoom/Meet natively [UNVERIFIED] |
| Rich memory with provenance/ACL/versioning | **Absent** (extension via MemoryProvider/MCP) | Built-in store is about 3.5k chars |
| PostgreSQL | **Absent** | SQLite only |
| Personal vs professional domains | **Absent in-process** | Needs separate OS users/containers/VPS |
| Coding agents (Claude Code / Codex) | **Skill + Codex runtime** | Not a typed orchestration API |
| Remote workers (other VPS, GPU) | **Partial** | SSH/Modal/Daytona terminal backends; multi-gateway Desktop; A2A |
| Event-driven, no-LLM-for-deterministic | **Partial** | Cron `no_agent` scripts, hooks; default is "event → agent turn" |

---

## 5. Which parts of the Personal Agent OS it could host

1. **Owner cockpit channel and conversational front-end** (Telegram/Slack DM/Signal to a Chief of Staff persona), *if* the Chief of Staff's real logic (triage, commitment tracking, approvals) lives in our services exposed as MCP tools.
2. **Meeting Intelligence (partially)**, for Teams via the Graph pipeline. Otherwise as a profile with a transcription skill fed by our own ingestion.
3. **Project Lead personas**: a long-lived profile per project with `SOUL.md`, project context files (`AGENTS.md`/`CLAUDE.md` discovery), read-only repo access in a Docker backend, and our memory via a `MemoryProvider` plugin or MCP.
4. **Communications/Writing agent**: a Gemini-pinned profile with **no terminal, no file-write and no messaging toolsets** (e.g. a toolset like `safe` minus web), returning drafts only. Hermes can do this configuration natively; the "cannot send" guarantee must still come from credentials not being present in that container.
5. **Cron-style routines** (morning brief, weekly review) as plain cron jobs with `deliver:` to the owner's channel.
6. **A contained execution worker**: Hermes in its Docker image on a worker VPS, driven by our control plane through `/v1/runs` (idempotent, with stop/approval/clarify endpoints) or ACP, with Kanban as its local queue.

## 6. Where it would fight us

1. **Permissions philosophy.** We want permissions enforced at tool and infra level with action-bound, expiring approvals. Hermes says in-process enforcement is not a boundary and offers shell-pattern approvals. We would write our own policy engine and bolt it in through `pre_tool_call`, while also confining the process at OS level.
2. **Comms ingestion model.** The gateway is built around bots that users talk *to*. Our system needs authorized observation of the owner's own streams, incoming and outgoing, with dedup, routing and domain separation. That is a different product.
3. **Memory.** Tiny, untyped, frozen-per-session, single external provider. Our memory needs provenance, temporality, conflicts, versioning and ACLs, so it lives outside Hermes.
4. **State and infra.** SQLite on one host, `~/.hermes` layout, its own supervisor model (one gateway owns all sessions). This does not match a Postgres-centred, multi-worker architecture.
5. **Security domains.** "Profiles are not tenants." Personal vs professional separation means separate OS users, containers or hosts, so multiple Hermes installs.
6. **Prompt-cache-first design.** Mid-session changes to tools, memory or permissions are deferred to the next session. Revoking a capability mid-session must therefore be enforced by our hook or infra, not by Hermes's toolset config [DOCS `AGENTS.md`; UNVERIFIED that revocation lags until `/new`].
7. **Scale and churn.** About 1.23M LOC with thousands of commits a week. Forking is unrealistic, and staying on upstream means frequent behaviour changes. Pinning plus a contract test suite is mandatory.
8. **Spend control.** No hard USD caps per agent or mission; delegation depth is uncapped. We need our own budget enforcement, e.g. through a metering LLM proxy in front of every provider [UNVERIFIED design suggestion].
9. **Defaults.** `smart` LLM-judged approvals and auto-written memory/skills (background review) are on by default. We would turn many of these off (`approvals.mode: manual`, `memory.write_approval: true`, `skills.write_approval`, curator settings) [DOCS `security.md`, `memory.md`].

---

## 7. Comparison notes relevant to OpenClaw (scope: Hermes side only)

- Hermes ships an OpenClaw importer (`hermes import-agent openclaw`) covering SOUL.md, memories, skills, allowlists, platform configs and optionally secrets [DOCS `README.md`].
- Third-party comparisons broadly frame Hermes as "single-agent depth + learning loop" and OpenClaw as "multi-agent/channel control plane". None of them has verified production data [3P IONOS, Composio, dev.to, OpenClaw docs]. The OpenClaw docs' comparison (vendor-side, at source `6defe7eb6c`, reviewed 2026-08-27) highlights Hermes's "authorized callers equally trusted" stance and the memory removals without tombstones [3P docs.openclaw.ai].
- The CSA note on OpenClaw lists 9 CVEs in 4 days (March 2026), including a CVSS 9.9 authorization bypass. Neither project is "safe by default" [3P CSA].

---

## 8. Recommendation for the Personal Agent OS

**Do not adopt Hermes as the foundation of the control plane.** Build the control plane ourselves, deliberately small:
- PostgreSQL event log and outbox;
- deterministic routers;
- permission service with action-bound, expiring approvals and an audit log;
- memory service;
- a metering LLM proxy.

Keep the agent runtimes swappable.

**Optional, bounded use of Hermes** (evaluate with synthetic data only):
1. **As a contained "agent runtime" worker.** Run it in its Docker image (whole-process wrapping) on a dedicated worker, with only the credentials that worker's role needs. Drive it through `/v1/runs` with `Idempotency-Key`, and map its `approval.request` events to our approval service through `/v1/runs/{id}/approval`.
2. **Policy plugin.** Write a `pre_tool_call` plugin that calls our permission service for *every* tool call and returns `block`/`approve`. Also deny at infra level: no messaging credentials, an egress allowlist through `iron-proxy` or a network policy. Do not rely on the plugin alone, given the fail-open outer wrappers [SRC `agent/tool_executor.py:670-684`].
3. **Memory.** Implement a `MemoryProvider` plugin, or expose memory over MCP, backed by our memory service. Set `memory.write_approval: true` or disable built-in memory to keep a single source of truth.
4. **Configuration hygiene.**
   - `approvals.mode: manual`
   - `delegation.max_spawn_depth: 1` or 2, with explicit `max_concurrent_children`
   - `delegation.auto_resume: false`
   - dashboard bound to loopback only (or disabled)
   - pin the release (e.g. v0.23.5) and run a contract test suite on every upgrade
   - review every plugin or skill before install, and disable plugin auto-update.
5. **Do not use Hermes for:** comms ingestion, source authorization, the commitment ledger, the approval ledger, spend enforcement, or as the coding-agent orchestrator. Drive Claude Code and Codex directly through their SDKs, CLIs or ACP inside our own sandboxed worktrees.

A reasonable middle path: treat Hermes as **one optional runtime behind an adapter interface**, alongside direct Claude Agent SDK and Codex runtimes. Spike it for the Project Lead and Comms personas during the synthetic-data phase, and decide based on measured friction.

---

## 9. Decision-critical claims a skeptic should double-check

1. In-process controls (approval gate, allowlists, redaction) are explicitly *not* security boundaries; only OS-level isolation is [DOCS `SECURITY.md` §2.2, §2.4].
2. "Profiles are not tenants": one OS user means one trust envelope across profiles [DOCS `SECURITY.md` §2.6.4; `profiles.md`].
3. Dangerous-command approvals are skipped on container backends; the default mode `smart` uses an auxiliary LLM to approve or deny [SRC `tools/approval.py:1282-1294`; DOCS `security.md`].
4. Approval choices are `once`/`session`/`always`, with no expiry on grants [SRC `tools/approval.py`; absence of TTL logic is my grep-level finding].
5. `pre_tool_call` hooks can block or escalate any tool, but outer dispatch wrappers swallow exceptions and proceed [SRC `agent/tool_executor.py:670-684`, `model_tools.py:814-826`; DOCS `hooks.md` claims fail-closed for callback errors].
6. There is no LLM USD spend cap; only declared MCP tool costs have a `spend_limit` [SRC `tools/mcp_tool_costs.py`, `hermes_cli/config_defaults.py`].
7. Subagent worktree isolation works only on the local terminal backend and silently degrades elsewhere [SRC `tools/subagent_worktree.py:3,39-47`; DOCS `delegation.md`].
8. Built-in memory is two Markdown files capped at 2,200 and 1,375 chars, frozen per session, without provenance or typed facts [SRC `tools/memory_tool_store.py`, `tools/memory_tool.py:56`].
9. Persistence is SQLite only; there is no Postgres backend [SRC `persistence/sqlite/`, `persistence/__init__.py`].
10. The Slack adapter is a bot (`xoxb`) and warns against user tokens, so it is not designed for observing the owner's own traffic [SRC `plugins/platforms/slack/adapter.py:1553-1585`].
11. An agent with the terminal tool can likely run `hermes send` without an approval prompt on the local backend [UNVERIFIED; grep found no pattern in `tools/approval_detection.py`].
12. Velocity is about 10k commits per minor release and about 1.23M Python LOC [DOCS release v0.23.0; SRC `wc -l`].

---

## Sources

Primary (repo, at commit `0e389af6`, 2026-11-29):
- https://github.com/NousResearch/hermes-agent (README.md, AGENTS.md, SECURITY.md, LICENSE, pyproject.toml, Dockerfile, toolsets.py, model_tools.py)
- Source files cited inline: `agent/tool_executor.py`, `agent/memory_provider.py`, `agent/estop.py`, `agent/acp_client.py`, `agent/tool_guardrails.py`, `agent/monitoring/otlp_exporter.py`, `tools/approval.py`, `tools/approval_smart.py`, `tools/approval_detection.py`, `tools/memory_tool.py`, `tools/memory_tool_store.py`, `tools/mcp_tool_costs.py`, `tools/delegate_tool_config.py`, `tools/delegate_tool_toolsets.py`, `tools/subagent_worktree.py`, `cron/AGENTS.md`, `cron/jobs.py`, `cron/executions.py`, `gateway/authz_mixin.py`, `gateway/run_auto_resume.py`, `hermes_cli/config_defaults.py`, `hermes_cli/send_cmd.py`, `hermes_cli/approval_mode.py`, `persistence/__init__.py`, `plugins/AGENTS.md`, `plugins/platforms/*/plugin.yaml`, `plugins/platforms/slack/adapter.py`, `skills/AGENTS.md`
- Docs (in repo `website/docs/`, published under https://hermes-agent.nousresearch.com/docs/): `developer-guide/architecture.md`, `developer-guide/agent-loop.md`, `developer-guide/observer-hooks.md`, `developer-guide/gateway-monitoring.md`, `developer-guide/session-storage.md`, `developer-guide/programmatic-integration.md`, `developer-guide/plugins/index.md`, `user-guide/profiles.md`, `user-guide/multi-profile-gateways.md`, `user-guide/bot-mode.md`, `user-guide/security.md`, `user-guide/sessions.md`, `user-guide/configuration.md`, `user-guide/features/{delegation,memory,memory-providers,skills,curator,kanban,cron,hooks,mcp,api-server,codex-app-server-runtime,acp,heartbeat,tools}.md`, `user-guide/messaging/{webhooks,a2a,slack,teams-meetings}.md`, `user-guide/egress/index.md`, `user-guide/skills/google-workspace.md`, `user-guide/skills/bundled/autonomous-ai-agents/autonomous-ai-agents-claude-code.md`, `integrations/providers.md`, `reference/faq.md`
- GitHub REST API: https://api.github.com/repos/NousResearch/hermes-agent ; `/releases` ; `/releases/tags/v0.23.0` ; `/contributors` ; `/stats/participation` ; `/security-advisories`
- Release notes v0.23.0: https://github.com/NousResearch/hermes-agent/releases/tag/v0.23.0

Third-party:
- CSA research note: https://labs.cloudsecurityalliance.org/research/csa-research-note-hermes-agent-cves-20260504-csa-styled/
- Rapid7 CVE-2026-9352: https://www.rapid7.com/db/vulnerabilities/cve-2026-9352/
- Rapid7 CVE-2026-9368: https://www.rapid7.com/db/vulnerabilities/cve-2026-9368/
- Rapid7 CVE-2026-7397: https://www.rapid7.com/db/vulnerabilities/cve-2026-7397/
- GitLab advisory CVE-2026-9353: https://advisories.gitlab.com/pypi/hermes-agent/CVE-2026-9353/
- GitLab advisory CVE-2026-10224: https://advisories.gitlab.com/pypi/hermes-agent/CVE-2026-10224/
- NVD CVE-2026-10548: https://nvd.nist.gov/vuln/detail/CVE-2026-10548
- OpenClaw docs, "OpenClaw and Hermes Agent" (vendor-side): https://docs.openclaw.ai/start/why-openclaw/openclaw-and-hermes-agent
- IONOS comparison: https://www.ionos.com/en-ie/digitalguide/server/know-how/hermes-agent-vs-openclaw/
- Composio comparison: https://composio.dev/content/openclaw-vs-hermes-agent

---

## Verification pass (independent)

- **Verifier:** an adversarial fact-check pass, run 2026-11-29.
- **Snapshot:** a fresh shallow clone of `main` at commit `4b886647` (2026-11-29 05:53 -0800). That is about 2 h newer than the `0e389af6` snapshot above. I read the code and did not run it.
- **Also used:** the GitHub REST API (releases, repository and global advisories), Rapid7 and the CSA note.
- **Method:** I tried to refute each claim. Line numbers are at `4b886647`.

### Checked claims

| # | Claim | Verdict | Evidence / correction |
|---|---|---|---|
| 1 | In-process controls are not boundaries; only the OS is | **Confirmed** | [SRC `SECURITY.md` §2.2 (lines 60-65): "The only security boundary against an adversarial LLM is the operating system… not the approval gate… not any tool allowlist"; §2.4 lines 137-153]. Bypasses of §2.4 heuristics are out of scope (§3.2, lines 268-270). |
| 2 | "Profiles are not tenants" | **Confirmed** | [SRC `SECURITY.md` §2.6 item 4, lines 214-226]. All authorized callers are "equally trusted"; even `serve`/`dashboard --isolated` is "not an authorization boundary". |
| 3 | Container backends skip dangerous-command checks entirely; default mode is LLM-judged `smart` | **Partially true** (needs precision) | [SRC `tools/approval.py:1282-1296`]. The skip applies to `docker` **only without host bind-mounts** (`return not has_host_access`), and to `modal`, `daytona` and `vercel_sandbox`. **SSH is NOT skipped.** Plugin backends opt in through `skip_container_guards`. When the skip applies, the user's `approvals.deny` rules **still** apply (`_user_deny_block`, lines 1342, 1496). The **hardline floor does not** apply, which contradicts the report's "hardline blocklist always on" (§3.7). `execute_code` gets no check at all (line 1408 region). The default is `"mode": "smart"` [SRC `hermes_cli/config_defaults.py:1620`]. The guardian answers APPROVE/DENY/ESCALATE [SRC `tools/approval_smart.py:18-33`]. |
| 4 | Grants are once/session/always with no expiry | **Confirmed and stronger** | [SRC `tools/approval.py:455-520`, `tools/approval_prompt.py:70-78`]. No TTL or expiry logic exists in any `tools/approval*.py`. Grants are keyed by **pattern category** (`pattern_key`), not by the exact command. A "session" approval of, say, a recursive-delete finding covers every later command in that category for the session. "Always" writes the key into `command_allowlist` in `config.yaml`. This is the opposite of action-bound approval. |
| 5 | `pre_tool_call` can block any tool, but the outer wrappers fail open | **Confirmed** (with nuance) | Outer wrappers [SRC `agent/tool_executor.py:669-683` "Hook failures never block" → `return None, ref.args`; `model_tools.py:803-826` `except Exception: logger.debug`]. Inner per-callback raise or timeout fails closed, per the docs [DOCS `features/hooks.md:396,600`]. Precedence is block > approve [SRC `hermes_cli/plugins.py` `_get_pre_tool_call_directive_details`]. Extra caveats: (a) `invoke_hook` returns `[]` under the private safe-worker/safe-mode bootstrap [SRC `hermes_cli/lifecycle.py:30-37`]. (b) On the opt-in **Codex app-server runtime**, shell and `apply_patch` run inside Codex, not through Hermes's tool dispatch, so a Hermes `pre_tool_call` policy plugin does not see them [DOCS `features/codex-app-server-runtime.md:8,108-125`; UNVERIFIED at code level]. |
| 6 | No LLM USD spend cap; only MCP declared costs have `spend_limit` | **Confirmed** | A repo-wide grep finds `spend_limit` only in the MCP cost path [SRC `tools/mcp_tool_costs.py`, `tools/mcp_tool_config.py`, `hermes_cli/agent_plugins.py`]. The only other caps are provider-side: Nous Portal `member_spend_cap_usd`, enforced by the Portal account [SRC `hermes_cli/nous_account.py:58-61`], plus wall-clock and iteration budgets [SRC `config_defaults.py:71-74`]. |
| 7 | Subagent worktree isolation is local-only and degrades silently | **Confirmed** | [SRC `tools/subagent_worktree.py:1-8,39-47,77`: "local terminal backend only… isolation is skipped"; `create_subagent_worktree` returns None as a "silent downgrade"]. [DOCS `features/delegation.md:789`: "degrades silently"]. |
| 8 | Built-in memory is two Markdown files, ~3.5k chars, frozen per session, untyped | **Confirmed** (nuance) | The 2,200/1,375 values are **configurable defaults** (`memory.memory_char_limit` / `user_char_limit`), not hard caps [SRC `hermes_cli/config_defaults.py:1267-1268`, `tools/memory_tool.py:56`]. The frozen snapshot is per session [DOCS `features/memory.md:20,57,86`]. There are no metadata fields; entries are §-delimited plain text [SRC `tools/memory_tool_store.py:26`]. `write_approval` defaults to `False` [SRC `config_defaults.py:1266`]. |
| 9 | Persistence is SQLite only | **Confirmed** | `persistence/` contains `sqlite/` plus backend-neutral contracts only [SRC `persistence/__init__.py`]. `asyncpg` appears in `pyproject.toml:296`, but only for the Matrix adapter. The docs show no Postgres backend or plan (grep). |
| 10 | Slack adapter is a bot (`xoxb`) and warns against user tokens | **Confirmed** | [SRC `plugins/platforms/slack/adapter.py:996` (needs `xoxb-` + `xapp-`), `1553-1585`]. Nuance: the warning says user tokens "still work", but they bind the bot identity to that member, so mentions of that person misroute. No runtime refusal exists. |
| 11 | An agent with terminal can run `hermes send` without approval | **Partially true** (source-level yes; runtime untested) | `tools/approval_detection.py` gates `hermes gateway stop/restart` (line 700), `hermes update` (701) and `hermes config set <approval keys>` (820-828). It has **no `hermes send` pattern**. `hermes_cli/send_cmd.py` has no "invoked from an agent" guard. It re-loads credentials itself from `<HERMES_HOME>/.env` (`_load_hermes_env`, lines 149-202), so the terminal's credential env-scrub (`tools/environments/local.py:379`) does not stop it. `HERMES_HOME` is propagated to the subprocess (`local.py:242-246`). Not executed. Also note that **subagents get the terminal toolset by default** (`DEFAULT_TOOLSETS = ["terminal","file","web"]`, `tools/delegate_tool_toolsets.py:23`), so blocking `send_message` for children does not block `hermes send`. |
| 12 | ~1.23M Python LOC outside tests; ~78k commits; ~10k commits per minor | **Partially true** | My count is **~1.18M** lines (`find -name '*.py' -not -path './tests/*' -not -path '*/node_modules/*'`), the same order of magnitude. 78,039 commits **confirmed** (API Link header). Velocity is **understated** for patches: v0.23.2, a "patch", rolled up **7,918 non-merge commits and 1,989 PRs** since v0.23.1 (11 days) [DOCS release v0.23.2]. v0.23.5 rolled up 1,262 commits [DOCS release v0.23.5]. |
| 13 | Release state: v0.23.5 latest stable (2026-11-28), daily canaries | **Confirmed** | [GitHub API `/releases`]: v0.23.5 published 2026-11-28T03:20Z; canary `canary.20261129T064533Z-v0.23.5` on 2026-11-29. |
| 14 | One published GitHub advisory (GHSA-p22p-9ph6-gmrh, high, 2026-11-19) | **Confirmed but misleading** | The API returns exactly 1 published repo advisory. However, the source references **44 distinct GHSA IDs**. Spot-checked repo-advisory URLs (e.g. GHSA-3vpc-7q5r-276h, GHSA-rxqh-5572-8m77) return **HTTP 404**, and most are absent from the global advisory DB. These are unpublished or private advisories fixed in code (see Missed facts). The published one is fixed in v0.23.2 [DOCS release v0.23.2 §Security]. |
| 15 | Rapid7: CVE-2026-9352 "vendor did not respond" | **Confirmed** | [3P Rapid7]: "The vendor was contacted early about this disclosure but did not respond in any way". Affects ≤2026.4.23; CVSS 3.1 5.3; public exploit. |
| 16 | CSA: audit of v0.8.0 found 4 Critical / 9 High, including container approval skip | **Confirmed** | [3P CSA note]: "four Critical and nine High severity findings"; "Container environments unconditionally skip all approval checks". That is now partly fixed: Docker with bind-mounts no longer skips, per row 3. |
| 17 | FAQ: Hermes "does not collect telemetry" | **Partially true / stale** | A built-in **opt-in** telemetry subsystem exists: `telemetry.shared_metrics.enabled/send`, both default `False`, endpoint `https://telemetry.nousresearch.com/v1/telemetry`, not env-overridable [SRC `hermes_cli/config_defaults.py:2274-2283`, `hermes_cli/observability/shared_metrics_*.py`]. A "Share with Nous / No thanks" offer appears at the end of every `hermes setup` and before the first interactive chat. A v1 type-ahead bug could save "No thanks" unseen, so it re-asks [SRC `hermes_cli/observability/shared_metrics_consent.py:1-45`]. The FAQ line (`reference/faq.md:58`) is out of date. |
| 18 | Subagent auto-resume is opt-in | **Confirmed** | `"auto_resume": False` [SRC `config_defaults.py:1342`; DOCS `delegation.md:238,569-578`]. v0.23.2 added "durable subagents that survive a gateway restart" [DOCS release v0.23.2]. The records are durable, but resume is still opt-in. |
| 19 | Dashboard plugin routes (Kanban) are unauthenticated | **Confirmed and broader** | [DOCS `features/kanban.md:915-919`]: the routes are unauthenticated, so "the kanban REST surface is reachable from **any process on the host**". In practice a local-backend agent's terminal (`curl localhost`) could create or reassign Kanban tasks that the dispatcher then runs as real workers [UNVERIFIED inference, not tested]. |
| 20 | Runs API: idempotency keys retained 24 h; 409 on conflict | **Confirmed** | [DOCS `features/api-server.md:489`]: keys are durably reserved, survive restart, are scoped per API credential and kept 24 h after the last status update. |
| 21 | In-flight turn at crash is never replayed | **Confirmed** | [DOCS `user-guide/sessions.md:536-549`]. |
| 22 | ESTOP does not kill in-flight work | **Confirmed** | [SRC `agent/estop.py:5`]. |

### Important facts the original report missed or got wrong

1. **Many unpublished security advisories.**
   - The code cites 44 distinct GHSA IDs as fix rationale; GitHub publishes 1. Examples:
     - GHSA-rxqh-5572-8m77: email `From:` spoofing past the allowlist; the fix requires `Authentication-Results` DMARC/SPF/DKIM [SRC `plugins/platforms/email/adapter.py:295,381`].
     - GHSA-3vpc-7q5r-276h: the Telegram webhook accepted forged updates without a secret [SRC `plugins/platforms/telegram/adapter.py:2861-2870`].
     - GHSA-ppp5-vxwm-4cf7: dashboard DNS rebinding [SRC `hermes_cli/web_server.py:389`].
     - GHSA-rhgp-j443-p4rf: a skill could register a credential env var and receive it [SRC `tools/env_passthrough.py:51`].
     - GHSA-96vc-wcxf-jjff and GHSA-qg5c-hvr5-hjgr: approval-context isolation across sessions/threads [SRC `tools/approval_context.py:34`, `tools/terminal_tool.py:83`].
     - GHSA-5qr3-c538-wm9j and GHSA-mcfc-hp25-cjv7: dashboard plugin path and loader issues [SRC `hermes_cli/web_server_dashboard.py:534,1005`].
   - **Implication:** the public advisory feed cannot be used to track exposure. Pin, diff and read the code. [SRC grep; repo advisory URLs return 404]
2. **CVE-2026-9350** is missing from the report: a missing-authorization flaw in `check_all_command_guards()` (`tools/approval.py`), affecting versions before 2026.4.17 [3P search results pointing to dbugs.ptsecurity.com; not independently opened]. It is one more datapoint that the approval gate is repeatedly bypassable.
3. **Approvals are category-scoped, not command-scoped.** A "session" or "always" grant approves a whole `pattern_key` class (row 4). This matters more than the missing TTL, because it is the inverse of "approval bound to a specific action".
4. **Container skip also drops the hardline floor**, and SSH is not a skipping backend (row 3). For our "Hermes in Docker" plan:
   - **no** host bind-mounts means **zero** in-process command gating except `approvals.deny` globs;
   - **any** bind-mount turns the normal gate back on.
   Design the container to be the real boundary.
5. **Subagents cannot ask a human.** `delegation.subagent_auto_approve: False` means dangerous commands in children are **auto-denied**; `true` auto-approves "once" [SRC `config_defaults.py:1334-1337`]. There is no path for a human approval of a child's dangerous action. This is relevant to "owner chats with EM mid-mission".
6. **Telemetry exists (opt-in)**, and **NVIDIA NeMo Relay is a mandatory runtime dependency** on mainstream platforms (`nemo-relay>=0.11,<0.12`, Python 3.14) [SRC `pyproject.toml:229`]. It wraps provider and tool calls. Relay 0.10+ **auto-starts OpenTelemetry export when `OTEL_EXPORTER_OTLP_ENDPOINT` is set in the process env**, and those `gen_ai` spans **carry prompt and response messages** [DOCS `developer-guide/relay-shared-metrics.md`].
   - **Risk:** on a VPS where other services set OTLP env vars, prompts (possibly company data) could leak to a collector.
   - **Mitigation:** set `OTEL_SDK_DISABLED=true` or pin Relay config.
7. **"Patch" releases are not small.** v0.23.2 = 7,918 commits and 1,989 PRs; v0.23.5 = 1,262 commits. The notes say features are "undocumented here on purpose", with curated notes deferred to v0.24.0 [DOCS releases v0.23.2, v0.23.5]. Pinning to a patch version does not imply a small diff, so contract tests are mandatory even for patch bumps.
8. **Subscription billing caveats.**
   - Claude Max OAuth bills only *extra-usage* credits, and Pro cannot use the OAuth path.
   - A Gemini consumer plan (AI Pro/Ultra) has **no documented path**: the `gemini` provider is API-key only.
   - This is relevant to the Gemini-pinned Comms profile: budget for a Gemini API key or Vertex billing [DOCS `integrations/providers.md` subscription table].
9. **Hermes Cloud / Nous Portal** is an increasingly central hosted surface (Portal spend caps, the Cloud dashboard migration notice) [SRC `hermes_cli/nous_account.py`, `hermes_cli/web_routers/status.py:520`]. It is irrelevant to self-hosting, but upstream priorities may drift toward the hosted product [UNVERIFIED].

### Net effect on the recommendation

The original recommendation stands, and every refinement makes it stronger. Do not build the control plane, permissions or memory on Hermes. If it is used at all, use it only as a contained, pinned runtime.

Additional hardening for that contained use:
- run in Docker with no bind-mounts, and treat the container plus the egress policy as the only gate;
- remove or disable the `hermes` CLI's messaging credentials inside the container (`hermes send` is ungated);
- keep the dashboard off;
- set `OTEL_SDK_DISABLED=true` unless OTLP export is intended;
- leave telemetry off;
- track upstream security fixes by diffing code, not by the advisory feed.

### Verification sources

- Repo: https://github.com/NousResearch/hermes-agent (clone at `4b8866474cc77db7ae114af514ef0f7bf4fac236`)
- https://api.github.com/repos/NousResearch/hermes-agent/releases ; https://api.github.com/repos/NousResearch/hermes-agent/security-advisories ; https://api.github.com/advisories/{GHSA}
- https://github.com/NousResearch/hermes-agent/releases/tag/v0.23.2 ; https://github.com/NousResearch/hermes-agent/releases/tag/v0.23.5
- https://github.com/NousResearch/hermes-agent/security/advisories/GHSA-p22p-9ph6-gmrh (200); …/GHSA-3vpc-7q5r-276h (404); …/GHSA-rxqh-5572-8m77 (404)
- https://www.rapid7.com/db/vulnerabilities/cve-2026-9352/
- https://labs.cloudsecurityalliance.org/research/csa-research-note-hermes-agent-cves-20260504-csa-styled/
- https://dbugs.ptsecurity.com/researchers/Eric-H (CVE-2026-9350 listing, via search result only)
