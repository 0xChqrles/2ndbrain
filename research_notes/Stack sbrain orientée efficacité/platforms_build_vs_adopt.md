# Persistent personal-agent platforms: build vs adopt for sbrain (efficiency-first re-judgement, 2026-12-04)

Scope note. This re-judges the 2026-11-29 reports in `docs/research/` (openclaw.md, hermes-agent.md, landscape.md, coding-agents.md) under the 2026-12-04 owner pivot: capability and speed matter, security does not. Those reports had fact-check passes, and their facts are reused here with the local file as the source. Security-driven verdicts in them (trust model, permissive defaults, advisory counts) are **dropped as decision criteria**. The upgrade and churn burden they record is kept, because it costs owner time.

What sbrain already has (from `STATUS.md`, 2026-12-04): TypeScript/Node 24 + PostgreSQL 18. A CoS triages comms. Persistent per-project Leads run on Claude Code with Remote Control from the phone. Mission agents are Claude Code sessions (code/deepcode/ultracode). There is a Telegram cockpit plus a PWA cockpit, a Gemini writer, memory claims with provenance, notifier/brief/focus policy, deploy/backup/restore, a replay harness and evals. Connectors are read-only Slack and a read-only Telegram user account. It has **no** WhatsApp/Signal/iMessage/Discord/email-write/SMS/voice channels, **no** browser or purchase capability, and no Codex/Gemini/Kimi/DeepSeek runtimes — [STATUS.md](file:///Users/chqrles/dev/personnal/2ndbrain/STATUS.md).

---

## Q1. OpenClaw (Dec 2026): channels, multi-agent, browser, automations, memory, providers/harnesses, plugin SDK, external integration, churn, user reports

### Takeaway
OpenClaw is now the broadest owner-run "edge" available. It has 50+ channel docs and a logged-in host browser profile. It runs Claude Code as a runtime (Claude CLI backend) on the owner's subscription, Codex natively on ChatGPT-subscription OAuth (which OpenAI explicitly supports), and Kimi/DeepSeek by API key. External systems can plug in through MCP (both directions), signed MCP-Events webhooks, HTTP hooks, admin RPC and a typed plugin SDK. The price is extreme churn: four stable releases between Nov 29 and Dec 3, about 3,184 PRs in one release, and action-required migration notes in every release. Without the security lens, its old "do not adopt" verdict turns into "adopt as the edge, pin versions, budget upgrade time".

### Cited Findings
**Version, velocity, maturity**
- Latest stable releases: **v2026.12.2** (2026-12-03), **v2026.12.1** (2026-12-02) and **v2026.11.13** (2026-12-01), plus betas such as v2026.12.1-beta.4. There are 395,639 stars and 9,869 open issues+PRs (GitHub API, 2026-12-04) — [GitHub releases](https://github.com/openclaw/openclaw/releases)
- v2026.12.1 scale: "3,184 pull requests, 280 direct commits, and 180 contributors". The changelog is about 690k characters — [CHANGELOG/2026.12.1.md](https://raw.githubusercontent.com/openclaw/openclaw/main/CHANGELOG/2026.12.1.md); [freedom.tech summary](https://freedom.tech/posts/2026-12-02-openclaw-2026-12-1/)
- v2026.12.1 headline features:
  - Code Mode: several actions batched into one run, with fewer tokens.
  - Tool Search: only the app instructions a task needs are loaded.
  - **Templates**: shareable agents that bundle instructions, skills, plugins and schedules.
  - A Control UI reorganisation: Plugins became "Customize", Users became "People", and there is an Automations sidebar.
  - [CHANGELOG/2026.12.1.md](https://raw.githubusercontent.com/openclaw/openclaw/main/CHANGELOG/2026.12.1.md)
- Action-required items in that one release:
  - the Gateway no longer runs a pre-boot Doctor, so you must back up state before upgrading Docker replicas;
  - automations bound to old copied-state auth IDs must be rebound with `openclaw automations edit <jobId> --model <provider/model>@<profileId>`;
  - `--install-daemon` onboarding skips writing config when user-systemd is unreachable;
  - `setup --baseline` no longer writes persona files or runs `git init`;
  - the systemd unit no longer gets `TMPDIR`;
  - [CHANGELOG/2026.12.1.md](https://raw.githubusercontent.com/openclaw/openclaw/main/CHANGELOG/2026.12.1.md)
- Previous snapshot:
  - about 3.26M lines of non-test TS in `src/` plus 1.18M in `extensions/`, and about 2,885 commits per week;
  - the project's own maturity score is "Alpha (68%)": Gateway/CLI Stable; agent runtime, memory, automation, Slack, WhatsApp and Telegram Beta; Signal, Matrix, Teams and ClawHub Alpha;
  - features were removed between releases, such as the TaskFlow ledger and "inferred commitments";
  - [docs/research/openclaw.md §1, §14](file:///Users/chqrles/dev/personnal/2ndbrain/docs/research/openclaw.md)
- Governance: OpenClaw Foundation (501(c)(3), announced 2026-07-08). OpenAI is a donor, and the founder Peter Steinberger works at OpenAI — [docs/research/openclaw.md §1](file:///Users/chqrles/dev/personnal/2ndbrain/docs/research/openclaw.md)

**Channels**
- `docs/channels/` covers a2a, discord, feishu, googlechat, imessage (and imessage-from-bluebubbles), irc, line, matrix, mattermost, msteams, nextcloud-talk, nostr, qqbot, signal, slack, **sms**, synology-chat, telegram, tlon, twitch, wechat, wecom, **whatsapp**, **x**, zalo, zalouser and others — [docs/channels (GitHub)](https://github.com/openclaw/openclaw/tree/main/docs/channels)
- Channel plugins also cover voice calls, Google Meet, Teams meetings, Zoom meetings, Slack huddles and FaceTime — [docs/plugins (GitHub)](https://github.com/openclaw/openclaw/tree/main/docs/plugins)
- WhatsApp runs on Baileys `7.0.0-rc14`, an unofficial WhatsApp Web client (account-ban risk). Signal uses signal-cli, and registering a number can de-authenticate the main Signal app. Telegram uses the Bot API, so it cannot read the owner's personal chats — [docs/research/openclaw.md §8](file:///Users/chqrles/dev/personnal/2ndbrain/docs/research/openclaw.md)
- Since 2026-01-15, Meta's WhatsApp Business API terms bar general-purpose AI assistants. No official WhatsApp route exists for this use case — [docs/research/openclaw.md verification §9](file:///Users/chqrles/dev/personnal/2ndbrain/docs/research/openclaw.md); [TechCrunch](https://techcrunch.com/2025/10/18/whatssapp-changes-its-terms-to-bar-general-purpose-chatbots-from-its-platform)
- **Email is trigger-first, not a full mail client:**
  - The bundled IMAP plugin "does not send email, modify message flags… or backfill" — [docs/automation/imap.md](https://github.com/openclaw/openclaw/blob/main/docs/automation/imap.md)
  - Gmail arrives through Google Pub/Sub + `gog gmail watch serve` → Gateway HTTP hook — [docs/automation/cron-jobs/gmail.md](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/gmail.md)
  - Sending mail goes through the `gog` (gogcli) tooling or skills [UNVERIFIED: I did not read the send path].

**Multi-agent, proactive behaviour**
- Multiple isolated agents per Gateway, each with its own workspace/`AGENTS.md`, plus sub-agents, `sessions_spawn`/`sessions_send`, Swarm fan-out and announce chains — [docs/research/openclaw.md §3–4](file:///Users/chqrles/dev/personnal/2ndbrain/docs/research/openclaw.md)
- Proactive features:
  - cron "Automations";
  - heartbeat (`docs/gateway/heartbeat.md`, `HEARTBEAT.md` template);
  - **standing orders**, "permanent operating authority" with scope, triggers, approval gates and escalation rules, written into `AGENTS.md`;
  - [docs/automation/standing-orders.md](https://github.com/openclaw/openclaw/blob/main/docs/automation/standing-orders.md); [docs/gateway/heartbeat.md](https://github.com/openclaw/openclaw/blob/main/docs/gateway/heartbeat.md)
- **MCP Events**: a remote MCP server sends signed webhooks that "OpenClaw durably accepts" and runs an existing automation. It follows OpenAI's MCP-events webhook profile (MCP protocol `2026-07-28`) and the spec is labelled experimental — [docs/automation/mcp-events.md](https://github.com/openclaw/openclaw/blob/main/docs/automation/mcp-events.md)

**Browser and "do anything"**
- The browser tool drives a host browser profile (`openclaw`) where the owner logs in manually. "For an owner-authorized task, the agent may use owner-supplied credentials through browser form fills." Headless passkey prompts are dismissed. Remote CDP and a Chrome extension are also available — [docs/tools/browser-login.md](https://github.com/openclaw/openclaw/blob/main/docs/tools/browser-login.md); [docs/tools (index)](https://github.com/openclaw/openclaw/tree/main/docs/tools)
- Defaults favour capability: host exec `security: "full"`, `ask: "off"`, sandbox off — [docs/research/openclaw.md §0, §12](file:///Users/chqrles/dev/personnal/2ndbrain/docs/research/openclaw.md)
- Also present: a 1Password/vault plugin, voice-call, codex-computer-use, deep-research, and search tools (Brave, Exa, Tavily, Perplexity, Kimi, Grok) — [docs/plugins](https://github.com/openclaw/openclaw/tree/main/docs/plugins); [docs/tools](https://github.com/openclaw/openclaw/tree/main/docs/tools)

**Providers and subscription harnesses**
- The **Claude CLI backend** runs agent turns through the installed Claude Code executable ("keeps its authenticated subprocess warm"). It can be an agent's primary runtime or a fallback. Gateway tools reach Claude only through an MCP bridge — [docs/gateway/cli-backends.md](https://github.com/openclaw/openclaw/blob/main/docs/gateway/cli-backends.md)
- OpenClaw's Anthropic docs say "Claude CLI retains subscription accounting". Saved subscription accounts are chosen "by account order", which allows several Claude accounts. API-key auth "uses separate pay-as-you-go billing" — [docs/providers/anthropic.md](https://github.com/openclaw/openclaw/blob/main/docs/providers/anthropic.md)
- OpenAI: "OpenAI explicitly supports subscription OAuth usage in external tools and workflows like OpenClaw". Through the native Codex app-server runtime, `openai/*` turns run Codex on ChatGPT/Codex subscription auth — [docs/providers/openai.md](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai.md)
- Google: "OpenClaw does not offer new Gemini CLI OAuth or Antigravity OAuth setup". Google ended consumer Gemini CLI "Login with Google" access on 2026-06-18, and the Antigravity terms prohibit third-party tools using Antigravity OAuth. Gemini CLI as a runtime is supported only with a Gemini API key — [docs/providers/google.md](https://github.com/openclaw/openclaw/blob/main/docs/providers/google.md)
- ACP harnesses (via `acpx`) include Claude Code, Codex, Gemini CLI, Cursor, Copilot, OpenCode and Droid, with `/acp spawn` and chat-bound persistent sessions — [docs/tools/acp-agents.md](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents.md)
- Meta "Muse Code" runtime plugin (`@openclaw/muse`) — [docs/plugins/muse.md](https://github.com/openclaw/openclaw/blob/main/docs/plugins/muse.md)
- Kimi via `moonshot/kimi-k3` and a separate `kimi/kimi-for-coding` provider; DeepSeek by API key — [docs/providers/moonshot.md](https://github.com/openclaw/openclaw/blob/main/docs/providers/moonshot.md); [docs/providers/deepseek.md](https://github.com/openclaw/openclaw/blob/main/docs/providers/deepseek.md)
- About 85 provider docs, including OpenRouter, LiteLLM, Vertex, Bedrock, xAI, Ollama and Mistral — [docs/providers](https://github.com/openclaw/openclaw/tree/main/docs/providers)

**How an external system plugs in**
- **MCP client**: `mcp.servers` config, so any agent can call the tools of an external MCP server. The server's instructions are injected (capped at 2,000 chars per server; Claude CLI loopback gets the full text) — [docs/tools/mcp.md](https://github.com/openclaw/openclaw/blob/main/docs/tools/mcp.md)
- **`openclaw mcp serve`**: exposes OpenClaw channel conversations to an external MCP client such as Claude Code or Codex — [docs/tools/mcp.md](https://github.com/openclaw/openclaw/blob/main/docs/tools/mcp.md); [docs/tools/acp-agents.md](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents.md)
- **MCP Relay** (`mcp.openclaw.ai`, opt-in): lets ChatGPT, Codex and Claude connect to the Gateway without exposing a port — [docs/plugins/mcp-relay.md](https://github.com/openclaw/openclaw/blob/main/docs/plugins/mcp-relay.md)
- **Admin HTTP RPC** (`POST /api/v1/admin/rpc`, opt-in): for host automation that cannot hold the WS — [docs/plugins/admin-http-rpc.md](https://github.com/openclaw/openclaw/blob/main/docs/plugins/admin-http-rpc.md)
- Typed WS control plane (`127.0.0.1:18789`), OpenAI-compatible `/v1/chat/completions` and `/v1/responses`, `/tools/invoke`, webhooks — [docs/research/openclaw.md §2](file:///Users/chqrles/dev/personnal/2ndbrain/docs/research/openclaw.md)
- **Plugin SDK** (`openclaw/plugin-sdk/*`): channel inbound/outbound/ingress, provider, tool, harness, hooks, runtime, testing, plus `sdk-migration` docs (the API moves) — [docs/plugins (sdk-*.md)](https://github.com/openclaw/openclaw/tree/main/docs/plugins)
- Gateway hooks are documented in `docs/automation/hooks/` (event types, writing hooks) — [docs/automation/hooks](https://github.com/openclaw/openclaw/tree/main/docs/automation/hooks)

**Memory**
- Markdown memory files with an LLM "dreaming" consolidation, provenance-gated promotion, import from Codex, Claude Code and Hermes, and `memory-lancedb`/`memory-wiki` plugins. There are no typed epistemic statuses, ACLs or record versioning — [docs/research/openclaw.md §5](file:///Users/chqrles/dev/personnal/2ndbrain/docs/research/openclaw.md); [docs/plugins](https://github.com/openclaw/openclaw/tree/main/docs/plugins)

**User reports (cited in prior research; no new ones found this pass)**
- "Instead of Pip helping maintain my digital life, I was maintaining Pip". Briefings silently stopped, and two weeks of memories vanished (2026-03-17) — [every.to](https://every.to/p/i-hired-an-ai-to-do-my-chores-now-i-maintain-the-ai)
- Ops time exceeded value, plugin installs broke things, and scheduled tasks silently did not run — [vibecoding.app](https://vibecoding.app/blog/why-i-stopped-using-openclaw) (via [landscape.md §7.6](file:///Users/chqrles/dev/personnal/2ndbrain/docs/research/landscape.md))

### Inferences
- Without security as a criterion, OpenClaw's capability surface (channels, browser, voice/meetings, Codex runtime, search tools, templates) is what sbrain lacks, and it is the most mature open-source source of it.
- The binding cost is **upgrade labour**. One person cannot follow several releases a week, each with action-required items. Pin a version, upgrade monthly on extended-stable, and keep the OpenClaw footprint small (channels + browser + tools) so a broken upgrade cannot take the brain down.
- OpenClaw's memory and commitment features are weaker than sbrain's claims model and have been removed in the past ("inferred commitments"). Do not move the brain onto them.

### Gaps
- No fresh (Nov–Dec 2026) Reddit/HN user reports: the HN Algolia query failed from this environment, and web search returned nothing specific.
- Gmail **send** path and calendar write path: not read.
- The current maturity score in `qa/maturity-scores.yaml` (the file shows category averages of 65–73) could not be mapped to named surfaces in the time available.

---

## Q2. Hermes Agent (Nous Research)

### Takeaway
Hermes covers about the same feature set as OpenClaw in Python. It has 40+ providers, including ChatGPT/Codex-subscription OAuth, xAI SuperGrok OAuth, Kimi and DeepSeek, and 20+ platforms. Its strongest persistent multi-agent features are profiles, Bot Mode and a durable Kanban. Its direct Claude path bills **extra usage**, not plan limits, so Claude-subscription use must go through Claude Code itself. It is Python and SQLite against sbrain's TS/Postgres, and it churns faster than OpenClaw. As an edge for a TypeScript system it is the weaker choice.

### Cited Findings
- Latest stable **v0.23.6** (2026-12-02), with daily `canary.*` builds (latest 2026-12-04). There are 268,266 stars and 54,450 open issues+PRs (GitHub API) — [GitHub releases](https://github.com/NousResearch/hermes-agent/releases)
- v0.23.0 (2026-11-05) notes: "~10,080 commits · ~1,950 merged PRs · ~725,200 insertions · 666 contributors" in about 3 weeks. About 1.23M lines of non-test Python. One maintainer wrote about 39% of commits — [docs/research/hermes-agent.md §1](file:///Users/chqrles/dev/personnal/2ndbrain/docs/research/hermes-agent.md)
- Providers:
  - **OpenAI Codex: "ChatGPT or Codex Subscription (ChatGPT OAuth)"**;
  - **Anthropic: "Claude Max + extra usage credits via OAuth"**, or an API key, or a setup-token;
  - xAI Grok OAuth (SuperGrok/Premium+);
  - Kimi (`KIMI_API_KEY`, `kimi-coding`);
  - DeepSeek API key;
  - Vertex;
  - MiniMax OAuth;
  - Nous Portal, one subscription for 300+ models, which is "the recommended way to run Hermes";
  - [website/docs/integrations/providers.md](https://github.com/NousResearch/hermes-agent/blob/main/website/docs/integrations/providers.md)
- Earlier docs said Claude Max OAuth "consumes extra usage credits, and Pro cannot use it" — [docs/research/hermes-agent.md §3](file:///Users/chqrles/dev/personnal/2ndbrain/docs/research/hermes-agent.md)
- Claude Code and Codex run as **skills**: the agent drives `claude -p` or a PTY/tmux session. There is also an opt-in Codex app-server runtime, and ACP — [docs/research/hermes-agent.md §3.9](file:///Users/chqrles/dev/personnal/2ndbrain/docs/research/hermes-agent.md)
- Multi-agent:
  - **profiles**: a separate `HERMES_HOME` with its own persona, memory, cron and model;
  - **Bot Mode**: named bots, group chats, bot-to-bot messaging;
  - **Kanban**: a durable SQLite task board across profiles, a worker per task, worktrees, retries, circuit breaker;
  - `delegate_task` sub-agents;
  - [docs/research/hermes-agent.md §2–3](file:///Users/chqrles/dev/personnal/2ndbrain/docs/research/hermes-agent.md)
- Proactive features: cron (at-most-once, catch-up window, script-only `no_agent` jobs), MS Graph webhooks, gateway hooks — [docs/research/hermes-agent.md §3.6](file:///Users/chqrles/dev/personnal/2ndbrain/docs/research/hermes-agent.md)
- Platforms: a2a, bluebubbles (iMessage), discord, email (IMAP/SMTP **bot mailbox**), google_chat, matrix, signal, slack (**bot** token; warns on user tokens), sms, teams, telegram (Bot API), whatsapp (Baileys bridge or Cloud API), and more. Gmail/Calendar/Drive come as a Google Workspace OAuth **skill** — [docs/research/hermes-agent.md §3.8](file:///Users/chqrles/dev/personnal/2ndbrain/docs/research/hermes-agent.md)
- Integration surfaces: MCP client (stdio/HTTP, OAuth), ACP server, A2A v1.0 plugin, an OpenAI-compatible API server with an idempotent **Runs API**, and `pre_tool_call` plugin hooks — [docs/research/hermes-agent.md §0, §3](file:///Users/chqrles/dev/personnal/2ndbrain/docs/research/hermes-agent.md)
- Memory: two small Markdown files (2,200 + 1,375 chars) + FTS5, or one external provider plugin — [docs/research/hermes-agent.md §0](file:///Users/chqrles/dev/personnal/2ndbrain/docs/research/hermes-agent.md)
- A crash during an in-flight turn is never replayed; the session blocks until `/discard` — [docs/research/hermes-agent.md §3.5](file:///Users/chqrles/dev/personnal/2ndbrain/docs/research/hermes-agent.md)

### Inferences
- On capability Hermes roughly matches OpenClaw. Its extras are the Kanban and xAI OAuth. Its email is weaker: a bot mailbox rather than the owner's own inbox.
- Python + SQLite + a different process model means more glue for a TS/Postgres brain. For this owner, OpenClaw is the cheaper edge.
- Hermes's only clear advantage is the Kanban for durable multi-agent work, and sbrain already has missions, cases and Leads in Postgres.

### Gaps
- What changed in v0.23.6 was not checked. No fresh user reports were gathered for Hermes.

---

## Q3. Other open-source contenders (late 2026)

### Takeaway
None of the others beats OpenClaw on edge breadth. **NanoClaw** is the closest fit to sbrain's design: TS, Claude Agent SDK by default, per-session containers, and channels including SMS/voice ("Dial") and email via Resend. But customising it means maintaining a fork. **OpenHands "Agent Canvas"** and **Goose** are coding/automation control centres, not life assistants. **Letta Code** offers memory ideas only. ZeroClaw, nanobot, Agent Zero and Eliza are not worth adopting.

### Cited Findings
- Release status (GitHub API, 2026-12-04) — [nanoclaw](https://github.com/nanocoai/nanoclaw/releases), [nanobot](https://github.com/HKUDS/nanobot/releases), [zeroclaw](https://github.com/zeroclaw-labs/zeroclaw/releases), [letta-code](https://github.com/letta-ai/letta-code/releases), [OpenHands](https://github.com/OpenHands/OpenHands/releases), [goose](https://github.com/aaif-goose/goose/releases), [agent-zero](https://github.com/agent0ai/agent-zero/releases):
  - NanoClaw v2026.11.0 (2026-11-20), 31.2k stars;
  - nanobot v0.4.2 (2026-11-21), 50.6k stars;
  - ZeroClaw v0.9.0 (2026-11-12), 33.7k stars;
  - letta-code v0.34.89 (2026-12-04; **5 releases in 24 h**), 4.0k stars;
  - OpenHands v1.48.0 (2026-12-02; weekly minors), 94.9k stars;
  - Goose v1.61.1 (2026-11-26), now under the `aaif-goose` org, 57.3k stars;
  - Agent Zero v2.16 (2026-11-17), 20.1k stars.
- NanoClaw (TS):
  - "By default each agent runs Claude through Anthropic's official Claude Agent SDK"; the setup picker also offers Codex, Cursor and OpenCode;
  - channels: WhatsApp (+Cloud API), Telegram, Discord, Slack, Teams, Mattermost, Signal, iMessage, Matrix, Google Chat, Webex, Linear, GitHub, WeChat, Delta Chat, **Dial (SMS and voice calls)**, and **email via Resend**;
  - per-agent workspace with `CLAUDE.md`/`AGENTS.md`, one container per session;
  - "Customization = code changes": channels live on a `channels` branch and are installed into your fork;
  - [nanoclaw README](https://github.com/nanocoai/nanoclaw/blob/main/README.md)
- NanoClaw 2026.11.0 listed 8 action-required changes. Its non-test code is about 49.6k LOC — [docs/research/landscape.md §1.4](file:///Users/chqrles/dev/personnal/2ndbrain/docs/research/landscape.md)
- OpenHands was rebranded "Agent Canvas". It runs OpenHands, Claude Code, Codex, Gemini, OpenCode or any ACP agent on local, Docker, VM or cloud backends, with automations for Slack, GitHub and Linear — [docs/research/landscape.md §2](file:///Users/chqrles/dev/personnal/2ndbrain/docs/research/landscape.md)
- Letta pivoted to Letta Code, a model-agnostic harness with git-backed memory (MemFS, context repositories). The legacy server repo points to letta-code — [docs/research/landscape.md §2](file:///Users/chqrles/dev/personnal/2ndbrain/docs/research/landscape.md)
- ZeroClaw (Rust): single files of about 60k lines, an SOP engine and ACP. nanobot (Python, ≈196k LOC): MCP, "Dream" memory, automations. Agent Zero: "Give your agent a full Linux computer", Dockerized with a web UI. ElizaOS is in a full rewrite ("Eliza v4 on Vibestack", seeded from a private repo). IronClaw is slow (last release 2026-09-29) — [docs/research/landscape.md §1–2](file:///Users/chqrles/dev/personnal/2ndbrain/docs/research/landscape.md)
- Churn in the ecosystem during 2026: Khoj Cloud was sunset, Vibe Kanban is sunsetting, AutoGen was archived, Letta deprecated its server memory tools, ElizaOS is being rewritten — [docs/research/landscape.md §7.8](file:///Users/chqrles/dev/personnal/2ndbrain/docs/research/landscape.md)

### Inferences
- NanoClaw is the best **parts bin** for sbrain: the same language and the same Claude Agent SDK base. Its Dial (SMS/voice) and Resend (email) channel code could be lifted into sbrain directly, MIT. Adopting it whole would duplicate sbrain's orchestrator.
- Goose/OpenHands add nothing sbrain's Claude Code sessions don't already do for coding work.
- "Claude Agent SDK-based assistant" is effectively what sbrain already is.

### Gaps
- No fresh look at Goose's or Agent Zero's current subscription-auth support, or at "newer" late-2026 projects beyond the claw family. Moltis and PicoClaw were not rechecked.

---

## Q4. Commercial benchmarks: what an owner-run system should match

### Takeaway
All the big labs shipped always-on personal agents in Sep–Nov 2026. They share a common shape:
- the agent has its own cloud computer and browser;
- thousands of connectors;
- per-action rules (act / ask first / hand back) with approval before payments, sending, signing or deleting;
- scheduled and event-triggered runs.

**Most are not available in the EEA/France**, which is a concrete reason for the owner to self-host. The capability bar: a persistent computer and browser with saved logins, purchases behind a confirm step, email/calendar drafting, a morning review, meeting attendance, SMS and calls, and WhatsApp.

### Cited Findings (one secondary source dated 2026-11-26 unless noted; vendor pages not verified)
- **Anthropic Claude Duet**, launched 2026-10-21 as a research preview:
  - morning email/calendar review with draft replies, interval checks, a background "cloud computer", 6,000+ connectors;
  - "asks before sending messages, making payments, signing documents, or deleting anything";
  - no calls or texts; waitlist in the US, India, Indonesia, Brazil and Japan; **EU not listed**;
  - [trydock.ai](https://trydock.ai/blog/personal-ai-agents-claude-gemini-chatgpt)
- **OpenAI Dots**, launched 2026-09-29:
  - its own cloud computer and browser, 4,000+ apps, per-action rules (act / ask first / hand back);
  - runs GPT-6 Astra, and GPT-6.1 Terra since Nov 3; channels ChatGPT, Slack and Teams;
  - Pro at $100–500/mo; **not available to Pro users in the EEA, UK or Switzerland**;
  - [trydock.ai](https://trydock.ai/blog/personal-ai-agents-claude-gemini-chatgpt)
- **Meta Muse**, launched September 2026:
  - its own cloud computer, keeps working after the app is closed, asks before sending email or making purchases;
  - **WhatsApp channel**; a small-business version connects to QuickBooks, Shopify, Stripe and Slack;
  - US, Canada, Japan, Singapore, Australia; **EU not listed**;
  - [trydock.ai](https://trydock.ai/blog/personal-ai-agents-claude-gemini-chatgpt)
- **xAI Grok Bot**, 1.0 on 2026-11-11: scheduled routines, **joins Google Meet, Zoom and Teams calls**, one computer per user with shared browser sessions and logins — [trydock.ai](https://trydock.ai/blog/personal-ai-agents-claude-gemini-chatgpt)
- **Google Gemini Task** (formerly Spark): goal-based tasks across Gmail, Calendar and Drive, scheduled or event-triggered, price tracking; up to 15 concurrent tasks; **not offered in the EEA/UK/CH**; not on work accounts — [trydock.ai](https://trydock.ai/blog/personal-ai-agents-claude-gemini-chatgpt)
- **Instinct**: operates a phone and a computer "like a person", orders groceries, books trains, reachable by text or phone call — [trydock.ai](https://trydock.ai/blog/personal-ai-agents-claude-gemini-chatgpt)
- Other roundups (MindStudio, AutomationAce, goremy) cover the same four. Their pricing and dates are inconsistent with each other — [mindstudio.ai](https://www.mindstudio.ai/blog/ai-personal-agents-2026); [automationace.com](https://automationace.com/blog/dots-vs-muse-vs-grok-bot-vs-claude-duet-ai-agents)
- Earlier lesson: ChatGPT Pulse was retired in favour of scheduled tasks. Google CC's "Your Day Ahead" email that you teach by replying became Gemini "Daily Brief". One predictable digest beats a proactive feed — [docs/research/landscape.md §3](file:///Users/chqrles/dev/personnal/2ndbrain/docs/research/landscape.md)

### Inferences
- Features to match, in order of value to this owner: (1) a persistent logged-in browser on the VPS for purchases and web chores; (2) owner-mailbox email read and write; (3) WhatsApp/iMessage/SMS reach; (4) meeting attendance and voice; (5) per-action act/ask/hand-back rules.
- sbrain already exceeds the commercial products on commitment tracking, the morning brief, and project Leads with memory.
- OpenClaw covers (1), (3) and (4) natively today. Since none of the commercial agents runs in France, building on them is not an option for the owner [inference from the EEA exclusions above].

### Gaps
- Manus and Perplexity Comet/assistant were not covered by the sources found. Official vendor pages for Dots, Duet, Muse and Grok Bot were not fetched, so prices and availability are secondary-source only.

---

## Q5. Subscription-auth matrix: can each option drive Claude Code / Codex / Gemini on subscription (not API keys)? Multi-agent? Proactive?

### Takeaway
- **Claude**: the subscription works through the real Claude Code binary or the Agent SDK (`claude -p` draws from plan limits). OpenClaw's Claude CLI backend and NanoClaw qualify. Hermes's direct OAuth path bills extra usage.
- **ChatGPT/Codex**: subscription OAuth is officially supported in third-party tools (OpenClaw, Hermes).
- **Gemini consumer plan**: **cannot legitimately be used headless by any third-party harness**. Consumer Gemini CLI login ended 2026-06-18, Antigravity OAuth is barred for third-party tools, and there were mass account bans for OpenClaw users. Use a Gemini API key or Vertex.
- **Kimi/DeepSeek**: API keys work everywhere.

### Cited Findings
- Anthropic Help Center (last updated 2026-10-30): "the Agent SDK and `claude -p` still draw from your subscription limits"; the 2026-06-15 update "paused the previously-announced changes"; "third-party app usage still draw[s] from your subscription limits"; Max/Ultra/Team plans include monthly API credits (2026-10-07) — [support.claude.com/en/articles/15036540](https://support.claude.com/en/articles/15036540)
- History:
  - in February 2026 Anthropic said subscription OAuth may not be used in third-party harnesses;
  - on 2026-04-04 it moved OpenClaw-style third-party use to extra-usage billing ("applies to all third-party harnesses");
  - a metered Agent-SDK credit was announced, then paused;
  - [The Next Web](https://thenextweb.com/news/anthropic-openclaw-claude-subscription-ban-cost); [HN "Tell HN"](https://news.ycombinator.com/item?id=47633396); [docs/research/landscape.md §7.7](file:///Users/chqrles/dev/personnal/2ndbrain/docs/research/landscape.md)
  - one blog claims a partial reversal on 2026-05-13 [UNVERIFIED; conflicts with other sources] — [aitoolsreview.co.uk](https://aitoolsreview.co.uk/insights/anthropic-blocks-openclaw-policy-shift)
- OpenClaw's own Claude CLI docs: Claude Code "owns its existing login and subscription… usage currently draw[s] from the signed-in subscription's limits" — [docs/providers/anthropic.md](https://github.com/openclaw/openclaw/blob/main/docs/providers/anthropic.md)
- OpenAI: "explicitly supports subscription OAuth usage in external tools and workflows like OpenClaw" — [docs/providers/openai.md](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai.md). Secondary reports describe a "Sign in with ChatGPT" program for third-party tools, with OpenClaw among the partners and usage counted against plan allowances; dates conflict (May vs Sep 2026) [partly UNVERIFIED] — [The New Stack](https://thenewstack.io/sign-in-with-chatgpt/); [thenextweb](https://thenextweb.com/news/openai-openclaw-chatgpt-subscription-agent)
- Google: "Starting June 18, 2026… you can no longer use the Login with Google option to access the IDE extensions or Gemini CLI" for the individual, AI Pro and AI Ultra tiers; consumers are pointed to Antigravity — [Google deprecation page](https://developers.google.com/gemini-code-assist/docs/deprecations/code-assist-individuals)
- The Antigravity terms prohibit third-party tools using Antigravity OAuth — [docs/providers/google.md](https://github.com/openclaw/openclaw/blob/main/docs/providers/google.md)
- Many Google AI Ultra/Pro users report 403 "ToS violation" suspensions without warning after using OpenClaw/OpenCode with Gemini CLI/Antigravity OAuth (from mid-Feb 2026). No confirmed reinstatements were found — [discuss.ai.google.dev thread 122778](https://discuss.ai.google.dev/t/account-restricted-without-warning-google-ai-ultra-oauth-via-openclaw/122778); [thread 124508](https://discuss.ai.google.dev/t/urgent-mass-403-tos-bans-on-gemini-api-antigravity-for-open-source-cli-users-paid-tier/124508); [thread 123015](https://discuss.ai.google.dev/t/250-mo-ultra-subscriber-banned-without-warning-the-openclaw-mass-ban-wave-shows-a-systemic-failure-in-googles-developer-support/123015)
- Hermes: ChatGPT/Codex subscription OAuth yes; Claude Max OAuth bills **extra usage credits**; xAI SuperGrok OAuth; Kimi and DeepSeek by key — [Hermes providers.md](https://github.com/NousResearch/hermes-agent/blob/main/website/docs/integrations/providers.md)
- NanoClaw: Claude Agent SDK by default, with a credential gateway holding "your model credential"; Codex/Cursor/OpenCode via the picker — [nanoclaw README](https://github.com/nanocoai/nanoclaw/blob/main/README.md)

Matrix (✓ = supported on subscription, ✗ = no, ~ = possible but with caveats):

| Option | Claude sub | ChatGPT/Codex sub | Gemini consumer plan | Kimi/DeepSeek | Persistent multi-agent w/ roles | Proactive (cron/heartbeat/events) |
|---|---|---|---|---|---|---|
| OpenClaw | ✓ via Claude CLI backend (real binary) or ACP | ✓ native Codex app-server | ✗ (API key only) | ✓ key | ✓ agents + sub-agents + Swarm + templates | ✓ automations, heartbeat, standing orders, MCP Events, hooks |
| Hermes | ~ (OAuth = extra usage; or drive `claude -p` via skill) | ✓ | ✗ | ✓ key | ✓ profiles, Bot Mode, Kanban | ✓ cron, webhooks, hooks |
| NanoClaw | ✓ Agent SDK | ✓ (Codex runtime) [UNVERIFIED sub vs key] | ✗ | via OpenCode [UNVERIFIED] | ✓ agent groups | ✓ scheduled tasks |
| sbrain today | ✓ (Claude Code, 2 accounts) | ✗ not wired | ✗ (Writer uses Gemini/Vertex billing) | ✗ | ✓ CoS + Leads + missions | ✓ brief, notifier, nightly |

Sources for the matrix rows: as cited above; sbrain row from [STATUS.md](file:///Users/chqrles/dev/personnal/2ndbrain/STATUS.md).

### Inferences
- The owner's "Gemini x5" plan is usable by agents only through Google's own surfaces: the Gemini app, Antigravity, Gemini Task (not in the EEA). Automating it with a third-party harness is the highest ban risk on the list. Budget Gemini as API/Vertex spend instead.
- Codex x20 is the easiest new capacity to add, and OpenClaw's native Codex runtime is the most mature way to use it. sbrain could also drive `codex exec` / `codex app-server` directly [inference; not researched here].
- With two Claude subscriptions, OpenClaw's "account order" selection gives multi-account use out of the box. Whether rotating accounts is within Anthropic's terms is [UNVERIFIED]. Losing an account would be a large efficiency cost, given April 2026's policy swing.

### Gaps
- Primary OpenAI page for "Sign in with ChatGPT" not read; caps for 24/7 agent use are unknown.
- Whether Antigravity offers any sanctioned headless/CLI path on the consumer plan is not checked.

---

## Q6. Integration patterns: cheapest way to combine sbrain's brain with an adopted edge

### Takeaway
The cheapest hybrid adds **no glue code inside OpenClaw**. It uses two MCP links and one webhook:
1. sbrain's Claude Code sessions (CoS, Leads) mount **`openclaw mcp serve`** to read and send across every OpenClaw channel.
2. OpenClaw agents mount **sbrain's existing gate MCP endpoint** (or a thin new one) to query memory and file cases.
3. OpenClaw **hooks/webhooks** forward inbound messages to sbrain's ingestion.

Browser chores and purchases can stay entirely inside OpenClaw (an "errands" agent on a Codex or Claude CLI runtime), triggered by sbrain over the admin RPC or a message.

### Cited Findings
- OpenClaw as MCP **server** to external clients: "exposing OpenClaw channel conversations to another MCP client — use `openclaw mcp serve`". Codex or Claude Code "connect as an external MCP client directly" — [docs/tools/mcp.md](https://github.com/openclaw/openclaw/blob/main/docs/tools/mcp.md); [docs/tools/acp-agents.md](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents.md)
- OpenClaw as MCP **client**: `mcp.servers`, and MCP server instructions are injected into agents — [docs/tools/mcp.md](https://github.com/openclaw/openclaw/blob/main/docs/tools/mcp.md)
- Event push into OpenClaw: MCP Events (signed webhooks, durable acceptance) and Gateway HTTP hooks — [docs/automation/mcp-events.md](https://github.com/openclaw/openclaw/blob/main/docs/automation/mcp-events.md); [docs/automation/cron-jobs/gmail.md](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/gmail.md)
- Control from outside: admin HTTP RPC (allowlisted Gateway methods), WS RPC, `/tools/invoke`, OpenAI-compatible `/v1/responses` — [docs/plugins/admin-http-rpc.md](https://github.com/openclaw/openclaw/blob/main/docs/plugins/admin-http-rpc.md); [docs/research/openclaw.md §2](file:///Users/chqrles/dev/personnal/2ndbrain/docs/research/openclaw.md)
- The plugin SDK covers channel inbound/outbound, tools, providers and harnesses, and has migration docs — [docs/plugins](https://github.com/openclaw/openclaw/tree/main/docs/plugins)
- sbrain already exposes a gate MCP endpoint to Claude Code sessions, and its Leads run with `mcpServersDelivery: 'initialize'` — [STATUS.md](file:///Users/chqrles/dev/personnal/2ndbrain/STATUS.md)
- Hermes alternatives: Runs API (idempotent), ACP server, A2A, MCP client — [docs/research/hermes-agent.md](file:///Users/chqrles/dev/personnal/2ndbrain/docs/research/hermes-agent.md)

### Inferences
- **Integration tiers, cheapest first** [ASSUMPTION: effort estimates]:
  - (a) MCP-only bridge: about 1–3 days. Run the OpenClaw gateway next to sbrain on the VPS, configure channels, add `openclaw mcp serve` to the CoS/Lead MCP config, and add the sbrain MCP to OpenClaw's `mcp.servers`.
  - (b) Inbound webhook into sbrain's event log, so every channel feeds CoS triage: about 2–4 days. It needs per-channel normalisation into sbrain's message schema.
  - (c) A custom OpenClaw plugin (channel or tool) only where MCP is insufficient: days per plugin, plus re-testing on every OpenClaw upgrade.
- Keep the **system of record** in sbrain's Postgres (claims, commitments, cases). Treat OpenClaw's transcripts and memory as a cache. This limits the damage when an OpenClaw upgrade breaks something.
- Version pinning and a smoke test (send/receive on each channel after upgrade) fit naturally into sbrain's existing `deploy.sh`, selftest and nightly run.

### Gaps
- Whether `openclaw mcp serve` exposes send *and* history for every channel (vs. a subset) was not verified. This needs a spike.
- The latency and reliability of Claude CLI backend turns inside OpenClaw at sbrain's volume are unmeasured.

---

## Q7. Cost of full migration to OpenClaw vs hybrid vs pure build; recommendation

### Takeaway
**Hybrid: keep sbrain as the brain, adopt OpenClaw as a pinned edge.** It is clearly the efficiency-optimal choice.
- **Full migration** throws away a working, tested brain (M0–M4, 13/13 replay scenarios, crash suite, evals) to re-host it as plugins on a 4.4M-line platform that changes every few days.
- **Pure build** means sbrain must recreate WhatsApp, iMessage, Signal, SMS/voice, meetings, a logged-in browser, the Codex runtime and many tools that OpenClaw already ships.

### Cited Findings
- sbrain built state:
  - M0–M4 done: deploy, backups with restore test, alerts, memory export and forget, halt drill;
  - 13/13 replay scenarios and 62/62 crash scenarios green;
  - triage and extraction evals (40 + 60 items);
  - [STATUS.md](file:///Users/chqrles/dev/personnal/2ndbrain/STATUS.md)
- sbrain's unique parts with no OpenClaw equivalent:
  - claims with origin/`clean_chain` enforced in SQL;
  - commitment tracking and the owner-commitments brief;
  - the property-tested notifier policy;
  - Leads per repo with Remote Control;
  - writer containment;
  - [STATUS.md](file:///Users/chqrles/dev/personnal/2ndbrain/STATUS.md)
- OpenClaw removed its "inferred commitments" experiment and the TaskFlow ledger, and its memory is Markdown + LLM dreaming — [docs/research/openclaw.md §0, §5](file:///Users/chqrles/dev/personnal/2ndbrain/docs/research/openclaw.md)
- OpenClaw's upgrade burden:
  - several stable releases a week;
  - one changelog of 13,692 lines (2026.11.10);
  - action-required items in 2026.12.1;
  - `sdk-migration` docs, because the plugin API moves;
  - [docs/research/openclaw.md §14](file:///Users/chqrles/dev/personnal/2ndbrain/docs/research/openclaw.md); [CHANGELOG/2026.12.1.md](https://raw.githubusercontent.com/openclaw/openclaw/main/CHANGELOG/2026.12.1.md); [docs/plugins](https://github.com/openclaw/openclaw/tree/main/docs/plugins)
- The landscape lesson: "For a one-person system, upgrade burden is the dominant long-run cost". "Assume any dependency younger than ~2 years may be gone or transformed within 12 months" — [docs/research/landscape.md §1.10, §7.8](file:///Users/chqrles/dev/personnal/2ndbrain/docs/research/landscape.md)

### Inferences
Effort estimates [ASSUMPTION, solo with Claude Code implementing]:

| Path | Up-front | Ongoing | What you get | Main risk |
|---|---|---|---|---|
| **Full migration** (port CoS, Leads, claims/commitments, notifier, brief and cockpit as OpenClaw plugins; Postgres as a plugin-owned store) | ~4–8 weeks to regain today's tested behaviour; replay, crash and eval suites must be re-targeted | Re-verify every plugin against weekly OpenClaw releases; plugin SDK migrations | All OpenClaw edge features plus sbrain logic inside one process | Losing tested invariants; the brain is hostage to upstream churn; memory/commitment features compete with OpenClaw's own |
| **Hybrid** (sbrain brain + OpenClaw edge via MCP and webhooks) | ~1–2 weeks: deploy OpenClaw on the VPS, channels, browser profile, Codex OAuth, an MCP bridge both ways, inbound normalisation into sbrain events, smoke tests | Monthly pinned upgrade + smoke test (~0.5–1 day/month); channel re-pairing when it breaks (WhatsApp/Signal) | Every channel, browser/purchases, voice/meetings, Codex runtime, search tools, while keeping sbrain's tested brain | Two runtimes to operate; OpenClaw upgrade breakage confined to the edge |
| **Pure build** (add channels, browser and runtimes to sbrain) | ~1–3 days per simple channel (Bot APIs, email via Gmail API); WhatsApp/iMessage/Signal/SMS-voice each several days with unofficial clients (Baileys, BlueBubbles, signal-cli; or lift NanoClaw's MIT code); browser via Playwright/Chrome MCP inside Claude Code sessions ~2–5 days; Codex runtime ~3–5 days. In total ~4–8 weeks for parity on the owner's list | Maintaining each unofficial-protocol client yourself | Single codebase, single DB, full control | Rebuilding commodity edges; the long tail (meetings, voice, X, many channels) never catches up |

- **Recommendation: hybrid**, sequenced:
  1. Run OpenClaw pinned (extended-stable, auto-update off) on the same VPS, as root as the owner wishes.
  2. Wire `openclaw mcp serve` into the CoS and Leads, and sbrain's MCP into OpenClaw.
  3. Route all inbound channel traffic to sbrain's event log so the CoS stays the single triage brain.
  4. Create OpenClaw "errand" agents for browser, purchases and voice on the Codex subscription runtime, so they do not draw the Claude plans.
  5. Keep Claude-plan work in sbrain's own Claude Code sessions.
  6. Use Kimi/DeepSeek keys for bulk or cheap tasks in either system.
  7. Use Gemini only via API/Vertex.
- Reconsider full migration only if, after ~2 months of hybrid, most of the owner's interactions flow through OpenClaw features and sbrain's brain is mostly idle.
- Candidates to lift into sbrain rather than run: NanoClaw's Dial (SMS/voice) and Resend email adapters (TS, MIT), if OpenClaw's equivalents prove flaky.
- Hermes is not recommended as the edge: it is Python, Claude goes through extra usage, its email is bot-mailbox, and it churns more. Use it only if a specific Hermes-only feature (Kanban, xAI OAuth) becomes important.

### Gaps
- All effort figures are estimates, not measured. A 1–2 day spike (OpenClaw pinned on the stand-in VPS, Telegram + WhatsApp + browser, `mcp serve` attached to one Lead) would firm up the hybrid estimate and confirm the MCP bridge covers send + history.
- Claude-subscription policy for running Claude Code under another orchestrator 24/7 (OpenClaw's Claude CLI backend) is "allowed today" per the 2026-10-30 Help Center page, but it has reversed twice in 2026. There is no guarantee for 2027.
