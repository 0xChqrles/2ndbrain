# Landscape: personal agent OSes, AI chiefs of staff, mission-control UIs, coding-agent cockpits, agent observability

Research date: 2026-11-29. Scope: projects and products comparable to the "Personal Agent OS" (persistent, remote-first, multi-agent system for one engineer), plus cockpit UIs, observability, and failure modes reported in practice.

Evidence tags:
- **[SRC]**: verified by reading source code or repo files (shallow clones in the scratchpad, or the GitHub API). File path cited.
- **[DOCS]**: official docs, changelog, or maintainer post. URL cited.
- **[3P]**: third-party report. URL cited.
- **[UNVERIFIED]**: inference or belief that was not confirmed.

GitHub numbers (stars, last push, license, open issues) were pulled from the GitHub REST API on 2026-11-29 **[SRC: GitHub API]**. Stars measure attention, not quality. In 2026 several repos show signs of star inflation and AI-generated PR floods (see Hermes below), so read them as a rough signal only.

---

## 0. TL;DR

1. **The "claw" ecosystem is huge, young and unstable.** OpenClaw (≈395k stars) and Hermes Agent (≈267k) dominate. Around them sits a wave of "lighter/safer" alternatives: nanobot, NanoClaw, ZeroClaw, PicoClaw, IronClaw, Moltis, NullClaw. Most are under 12 months old, have shipped breaking changes in the last quarter, and have grown far beyond their "small and auditable" origin story. NanoClaw is now ≈50k LOC of TS, nanobot ≈196k LOC of Python, and ZeroClaw/IronClaw ≈1.5M lines of Rust each. None of them is a stable foundation you can "build on and forget".
2. **The ideas worth borrowing are clear and mostly small.** NanoClaw has the cleanest *security architecture*: per-session containers, a credential-injecting egress gateway on a Docker `--internal` network, and a fail-closed approval coordinator. ZeroClaw has "supervised autonomy" tiers and signed tool receipts. Letta moved memory to git-backed context repositories. Builderz Mission Control has a governance-first dashboard data model: tasks, approvals, spend, audit.
3. **Coding-agent cockpits have converged on "a server process on your box plus a phone/web window onto it".** Claude Code Remote Control (server mode, `--spawn worktree`, up to 32 sessions, outbound-only HTTPS) and Claude Code Channels (Telegram/Discord pushed into a running session) mean the owner does *not* need to build a coding cockpit for v1. The Codex App Server (JSON-RPC over stdio) is the clean programmatic integration point for Codex. Happy (MIT, E2E-encrypted relay, self-hostable server) is the vendor-neutral alternative.
4. **Mission-control dashboards churn heavily.** abhi1693's OpenClaw Mission Control is archived. Vibe Kanban is sunsetting. LangChain's agent-inbox is archived. HumanLayer pivoted to coding agents. Omnara pivoted from mobile cockpit to "managed agent platform". OpenHands rebranded its UI as "Agent Canvas". Do not take a dependency on any third-party dashboard. Build a thin approval inbox on your own event log.
5. **Observability:** OTel GenAI semantic conventions are still **Development** status. They moved to a new repo in May 2026, and the first release, v0.1.0, came on 2026-11-21. Langfuse (MIT core, owned by ClickHouse since Jan 2026) needs Postgres + ClickHouse + Redis + S3. Phoenix (ELv2) runs on SQLite or Postgres in one container, so it is the lightest real option. Helicone is in maintenance mode after the Mintlify acquisition: avoid it.
6. **The failure modes in practice are consistent:** cost burn from always-on loops, safety instructions lost to context compaction (the Feb 2026 inbox-deletion incident), malicious skills/plugins (ClawHub: 341 to 1,184 malicious skills), internet-exposed control panels (tens of thousands of instances, CVE-2026-25253), "agent phishing" via plain email, silent failure of scheduled jobs, memory loss, and above all **maintenance burden** ("Instead of Pip helping maintain my digital life, I was maintaining Pip").
7. **Recommendation:** build a small, deterministic control plane of your own: Postgres event log, approvals, policy, budgets, routing. Treat coding harnesses (Claude Code, Codex, OpenCode) as replaceable *workers* behind a narrow adapter. Borrow NanoClaw's isolation and gateway patterns and ZeroClaw's autonomy tiers. For v1 use Telegram (or a self-hosted PWA) as the owner cockpit plus Claude Code Remote Control for coding missions. Do not adopt OpenClaw or Hermes as the *core*. At most, run one as a sandboxed, synthetic-data experiment behind your own gateway.

---

## 1. The "claw" family: OpenClaw, Hermes and the alternatives

### 1.1 Snapshot table (GitHub API, 2026-11-29)

| Project | Stars | Last push | Latest release | License | Lang | Notes |
|---|---|---|---|---|---|---|
| openclaw/openclaw | 395,428 | 2026-11-29 | v2026.11.12 (2026-11-29) | MIT | TS (+Swift/Kotlin apps) | 5,485 open issues, 4,092 open PRs |
| NousResearch/hermes-agent | 266,913 | 2026-11-29 | canary v0.23.5 (daily canaries) | MIT | Python + TS | **19,985 open issues, 34,528 open PRs** |
| HKUDS/nanobot | 50,430 | 2026-11-29 | v0.4.2 (2026-11-21) | MIT | Python | ≈196k Python LOC (non-test+test) |
| nanocoai/nanoclaw (was qwibitai) | 31,180 | 2026-11-29 | v2026.11.0 (2026-11-20) | MIT | TS | ≈50k LOC non-test TS |
| zeroclaw-labs/zeroclaw | 33,645 | 2026-11-29 | v0.9.0 (2026-11-12) | Apache-2.0 | Rust | ≈1.54M Rust lines incl. vendored |
| sipeed/picoclaw | 30,179 | 2026-11-26 | "nightly" (2026-07-02) | MIT | Go | README historically warned of unresolved security issues pre-1.0 [3P] |
| nearai/ironclaw | 12,718 | 2026-11-09 (default branch commit 2026-09-10) | ironclaw-v1.4.1 (2026-09-29) | Apache-2.0 | Rust | ≈1.5M Rust lines |
| nullclaw/nullclaw | 8,244 | 2026-10-08 | — | MIT | Zig | slowing |
| moltis-org/moltis | 2,990 | 2026-10-23 | 20261023.01 | MIT | Rust | ≈270k LOC across 59 crates (self-reported) |
| TinyAGI/tinyagi (was TinyClaw) | 3,637 | 2026-03-30 | — | MIT | — | **dormant** |

All rows: **[SRC: GitHub API]**. LOC counts come from `git ls-files | xargs cat | wc -l` on shallow clones **[SRC]**. They are rough and include tests and vendored code where noted.

### 1.2 OpenClaw (context only; the deep comparison is a separate dimension)

- **Governance:** the creator joined OpenAI in Feb 2026. The project moved to an "OpenClaw Foundation" (US 501(c)(3), announced July 2026) with sponsor-funded maintainers from several companies **[3P: theregister.com/2026/02/16/open_ai_grabs_openclaw, thenewstack.io/openclaw-foundation-nonprofit-status]**. Donor lists and maintainer counts vary by outlet **[3P]**.
- **Security history** is the heaviest of any project in this space:
  - **ClawHub supply chain:** Koi Security flagged 341 malicious skills out of 2,857 (the "ClawHavoc" campaign). Later analyses count ≥1,184 historically malicious skills. Unit 42 found skills that slipped past ClawHub's VirusTotal/ClawScan screening **[3P: unit42.paloaltonetworks.com/openclaw-ai-supply-chain-risk, esecurityplanet.com, snyk.io/articles/clawdhub-malicious-campaign-ai-agent-skills]**.
  - **Exposed control panels:** Censys counted 21,639 exposed instances on 2026-01-31. SecurityScorecard counted 28,663 IPs (12,812 RCE-vulnerable). The Register later reported >135,000 **[3P: theregister.com/2026/02/09/openclaw_instances_exposed_vibe_code, siliconangle.com 2026-02-09]**. CVE-2026-25253 (CVSS 8.8, 1-click RCE, fixed ≥2026.1.29) **[3P: hunt.io/blog/cve-2026-25253-openclaw-ai-agent-exposure]**.
  - **Content injection:** Varonis showed "agent phishing", where a plain email made a test agent forward mock AWS keys. Imperva showed hidden instructions in vCards and location pins leading to script execution, patched in 2026.4.23 **[3P: thehackernews.com/2026/06/new-attacks-trick-openclaw-ai-agent.html]**. An arXiv study (2604.01438) found 40–75% attack success across models **[3P]**.
- **Heartbeat cost issue (now redesigned):** heartbeats are "retired". A fresh setup creates a **disabled** "Proactive check" job (30-minute cadence once enabled), with `activeHours`, and `NO_REPLY` avoids an extra model call **[DOCS: docs.openclaw.ai/gateway/heartbeat]**. This change came after widespread reports of idle-burn bills **[3P: notebookcheck.net, dev.to/lars_winstand]**.
- **Size:** Moltis's maintainers measure OpenClaw at ≈1.1M app LOC and Hermes at ≈152k with `tokei` **[3P: moltis README, competitor claim]**. NanoClaw's author cites "nearly half a million lines… 53 config files, 70+ dependencies" (older figure) **[SRC: nanoclaw/README.md]**.

### 1.3 Hermes Agent (context only)

- Extremely active, with daily canary releases **[SRC: GitHub API]**.
- **Backlog signal:** ≈20k open issues and ≈34.5k open PRs **[SRC: GitHub search API]**. No human team can triage that volume. Expect security reports to be buried, which a third-party assessment in issue #40889 also observed **[3P: github.com/NousResearch/hermes-agent/issues/40889]**.
- **CVE cluster in 2026:** gateway info disclosure (CVE-2026-9352), code-exec sandbox issue (CVE-2026-9368), skills-guard injection (CVE-2026-9353, CVSS 7.3), context-compression injection (CVE-2026-10221) and others. Aggregators claim the vendor did not respond to some early contacts **[3P: rapid7.com/db, tenable.com/cve, dbugs.ptsecurity.com]**. Whether these are fixed in the current version was not verified **[UNVERIFIED]**.

### 1.4 NanoClaw (nanocoai/nanoclaw): the best ideas to borrow

What it is: a self-hosted assistant where **each agent session runs in its own Linux container**. One host process. Multi-channel: Slack, Teams, Telegram, Discord, WhatsApp, Signal, iMessage, Matrix, GitHub, email, and others, installed on demand as "skills"/branches. Pluggable harness: Claude Agent SDK by default, plus Codex, Cursor and OpenCode **[SRC: nanoclaw/README.md]**.

Architecture **[SRC: nanoclaw/docs/architecture.md]**:
- Each session has a **pair of SQLite DBs** as its only IO channel. The host writes `inbound.db` (mounted read-only in the container). The container writes `outbound.db`. That gives one writer per file and no IPC. They use `journal_mode=DELETE`, not WAL, because WAL's `-shm` coherency does not propagate over VirtioFS. That is a useful, hard-won detail.
- "Everything is a message": chat, tasks, webhooks, system actions and agent-to-agent traffic all go through `messages_in`/`messages_out`.
- Channel adapters only filter and return `(platformChannelId, platformThreadId)`. The host maps those to agent group and session. This matches the "relevance/permission-based routing" requirement.

Security model **[SRC: nanoclaw/docs/SECURITY.md]**:
- A **credential gateway** (OneCLI / "Iron Proxy") injects real credentials per request, matched by host and path. "Agents cannot discover real credentials — not in environment, stdin, files, or `/proc`."
- **Egress lockdown:** agents sit on a Docker `--internal` network with no internet route. The gateway is the only reachable hop. The agent is non-root with no `NET_ADMIN`.
- **Human approval** lives in `src/gateway-approval-coordinator.ts`: "validate, route to an approver… persist the card, authorize the click, expire on deadline. Every failure path denies; none approves on error." If the approval bridge disappears, holds are denied and session admission closes. **This is close to what the owner's brief asks for**: approvals bound to actions, expiry, fail-closed.

Caveats:
- **It is no longer small.** The "700 lines" figure is obsolete. Non-test TS in `src/` + `container/` is ≈49.6k lines **[SRC]**.
- **Commercialization:** a free account, a portal (portal.nanoclaw.dev), hardened prebuilt images, and a "managed Slack perk". By default setup offers to open the portal, which sends hostname, folder name and other metadata **[SRC: nanoclaw/README.md "Accounts and what leaves your machine"]**. For a work context, this telemetry must be disabled or audited.
- **Breaking-change velocity:** the 2026.11.0 release lists **8 action-required changes**, including a fix for "a critical security hole" (OneCLI DB password) and a webhook server rebinding to 127.0.0.1 **[SRC: nanoclaw/CHANGELOG.md]**.
- "Customization = code changes" in your fork means you own a merge burden against a fast-moving upstream **[SRC: README "Philosophy"]**.

Verdict: **borrow the patterns** (session DB pair, credential-injecting gateway, internal-network egress lock, fail-closed approval coordinator). Do not take the codebase as a foundation.

### 1.5 nanobot (HKUDS)

- A Python "lightweight personal agent". One gateway powers the WebUI, TUI and chat apps. It has MCP, "Dream" long-term memory, automations and a Python SDK **[SRC: nanobot/README.md]**.
- Security: per-channel `allowFrom` (an empty list denies all), and an optional exec sandbox (`bwrap` on Linux, Seatbelt on macOS). On Windows commands run unsandboxed **[SRC: nanobot/SECURITY.md]**.
- It is no longer "~4k lines". The repo has ≈196k Python lines **[SRC]**. Academic lab maintainers (HKU).
- Useful as a readable reference for a Python gateway and chat adapters. It has weaker isolation than NanoClaw by default.

### 1.6 ZeroClaw

- A Rust single binary. Default autonomy is **`supervised`**: "medium-risk ops require approval, high-risk blocked". Workspace boundaries, command policy, OS sandboxes (Landlock/Bubblewrap/Seatbelt/Docker), "cryptographic tool receipts on every action", an SOP engine with approval gates and resumable runs, and ACP support **[SRC: zeroclaw/README.md]**.
- **Code health red flag:** single files of 59,963 lines (`crates/zeroclaw-channels/src/orchestrator/mod.rs`), 56,631 (`crates/zeroclaw-config/src/schema.rs`) and 56,592 (`crates/zeroclaw-runtime/src/rpc/dispatch.rs`) **[SRC]**. This strongly suggests machine-generated code at a scale no individual can audit **[UNVERIFIED as to cause]**.
- Borrow: the **risk-tiered autonomy model** (low = auto, medium = approval, high = blocked) and **tool receipts** (signed or hashed action records). Both map directly onto the brief's "approvals bound to actions" and "audit trail".

### 1.7 IronClaw (NEAR AI)

- "Agent OS focused on privacy, security and extensibility". WASM sandbox for untrusted tools with capability permissions, credentials injected at the host boundary with leak detection, endpoint allowlisting, a Docker sandbox with an orchestrator/worker pattern, routines, heartbeat, and Postgres or SQLite **[SRC: ironclaw/README.md]**.
- Default-branch HEAD is from 2026-09-10 and the last release is 2026-09-29 **[SRC]**. Momentum is slower than peers. Tied to a crypto/AI company's agenda (NEAR) **[UNVERIFIED]**.
- Borrow: **WASM capability-scoped tools** as a later option for untrusted third-party tools. Leak detection on outbound payloads.

### 1.8 Moltis

- A Rust "persistent personal agent server". Sandboxed execution (Docker/Podman/Apple Container/WASM), passkey auth, vault, SQLite + FTS + vector memory, Telegram/Signal/Discord, SSH remote exec **[SRC: moltis/README.md]**.
- Small team (66 contributors on page 1), last release 2026-10-23 **[SRC]**. Hit the HN front page **[SRC: README]**. Has a decent comparison page, but note it is written by a competitor.

### 1.9 Others in the family

- **PicoClaw (Sipeed, Go)** targets $10 hardware. Its only release is a "nightly" from 2026-07-02 **[SRC]**. It is not relevant for a VPS-hosted professional system.
- **NullClaw (Zig)**, **TinyClaw → TinyAGI**: slowing or dormant **[SRC]**.

### 1.10 Cross-cutting observations on the family

- Every project converged on the same primitives: gateway + channels + per-agent workspace + markdown instruction files + skills + cron/"proactive" jobs + MCP. **The differentiation is in isolation and permission design, not features.** **[SRC across READMEs]**
- The "small and auditable" pitch does not survive 6–10 months of community growth. Every lightweight alternative is now 50k–1.5M lines **[SRC]**.
- Release cadence is weekly-to-daily with frequent BREAKING notes **[SRC: nanoclaw/CHANGELOG.md; GitHub releases]**. For a one-person system, **upgrade burden is the dominant long-run cost**.

---

## 2. Other personal-assistant and agent platforms

| Project | Stars | Last push | License | Status / assessment |
|---|---|---|---|---|
| **Letta** (letta-ai/letta → letta-code) | 25.6k / 3.9k | 2026-10-18 / 2026-11-29 | Apache-2.0 | The main repo now says "current source code lives in letta-ai/letta-code" **[SRC: letta README]**. In Mar 2026 Letta pivoted to Letta Code: a model-agnostic harness with **git-backed memory ("MemFS", context repositories)**. Legacy server memory tools (`core_memory_replace`) are being removed and templates/tool rules deprecated **[DOCS: letta.com/blog/our-next-phase, 2026-03-16]**. Agents SDK came in Aug 2026 and "dynamic workflows" in Sep 2026 **[3P: latent.space wiki; DOCS: letta.com/blog]**. **Borrow: memory as a versioned git repo of files the agent edits, decoupled from the model.** Do not build on the old server API. |
| **Khoj** | 38.3k | 2026-08-02 | AGPL-3.0 | Khoj Cloud was **sunset on 2026-04-15** **[DOCS: app.khoj.dev]**. The team's new focus is "Pipali", an AI coworker **[SRC: khoj README]**. Last release 2.0.0-beta.28 (Mar 2026) **[SRC]**. Low momentum. AGPL. Not a foundation. |
| **Leon** | 17.7k | 2026-11-28 | MIT | Working toward a "Leon 2.0 alpha… not released yet", and the docs describe the old version **[SRC: leon README]**. Small team (24 contributors). Not production. |
| **Agent Zero** | 20.0k | 2026-11-27 | MIT (repo file; GitHub shows NOASSERTION) | "Give your agent a full Linux computer". Dockerized workspace with web UI, v2.16 (2026-11-17) **[SRC]**. A general autonomous agent, not a chief of staff. Its pattern (agent owns a full VM) is the opposite of least privilege. |
| **ElizaOS** | 19.9k | 2026-11-29 | MIT | The repo is now a spec workspace for "Eliza v4 on Vibestack", seeded from a *private* repo, with "cloud serves identity, billing and model access" **[SRC: eliza README]**. Crypto-ecosystem origins, and it is in a full rewrite. Avoid. |
| **AutoGPT** | 188k | 2026-11-29 | Polyform Shield (platform) + MIT (classic) | The platform code is under **Polyform Shield** (non-compete) **[SRC: LICENSE]**. A low-code agent builder. Wrong shape for this use case. |
| **Open WebUI** | 160k | 2026-11-27 | Custom "Open WebUI License" (BSD-style + branding clauses) | A chat front-end over many providers, v0.13.5 **[SRC]**. A possible *chat cockpit* for ad-hoc model use, not an agent OS. Check the branding clause if you ever expose it to others **[SRC: LICENSE]**. |
| **LibreChat** | 47.6k | 2026-11-29 | MIT | **Acquired by ClickHouse (Nov 2025)** **[DOCS: clickhouse.com/blog/clickhouse-acquires-librechat]**. Repo moved to LibreChat-AI org **[SRC]**. Same role as Open WebUI. |
| **OpenHands** → "Agent Canvas" | 94.5k | 2026-11-29 | MIT | Rebranded as "the self-hosted developer control center for coding agents and automations". Runs OpenHands, Claude Code, Codex, Gemini, OpenCode or any **ACP** agent across local, Docker, VM or cloud "agent backends". Automations integrate with Slack, GitHub and Linear **[SRC: OpenHands README]**. **The closest open-source analogue to the "execution plane" brief.** Worth a deeper look as a reference, or as an optional execution backend. |
| **CrewAI** | 61.4k | 2026-11-29 | MIT | A multi-agent framework. Fine for scripted crews, adds little over a hand-written control plane **[UNVERIFIED]**. |
| **AutoGen** | 62.0k | archived | — | "**Project archived and no longer maintained**". Use Microsoft Agent Framework instead **[SRC: autogen README]**. Do not build on AutoGen. |

---

## 3. Commercial "AI chief of staff" products: what they do well

The market is crowded and almost all evidence is vendor marketing **[3P: blog.saner.ai/best-ai-chief-of-staff, get-alfred.ai/blog, adviserry.com, sentra.app]**. Patterns that recur and are worth copying:

1. **Morning brief as the primary surface.** Google Labs CC sends one "Your Day Ahead" email built from Gmail, Calendar and Drive. You **teach it by replying to the email**, and it later moved into the Gemini app as "Daily Brief" **[DOCS: blog.google/technology/google-labs/cc-ai-agent]**. ChatGPT Pulse (cards built from Gmail/Calendar connectors, opt-in) is being **retired** in favour of scheduled tasks **[DOCS: help.openai.com/articles/12293630-chatgpt-pulse]**. Lesson: one predictable digest beats a proactive feed. Even OpenAI folded its proactive feed into plain scheduled jobs.
2. **Commitment / open-loop tracking.** ReadyWhen and Alfred market catching promises across email, Slack and meetings and drafting the follow-up **[3P: vendor blogs]**. This is the highest-value Chief-of-Staff feature in the brief, and nobody in open source does it well **[UNVERIFIED]**.
3. **Approval-first sending + audit trail** is now table stakes in reviews **[3P: adviserry.com]**.
4. **Split between "coordination layer" (inbox/calendar/commitments: Fyxer, Motion, Reclaim, Carly…) and "knowledge layer"** **[3P: get-alfred.ai]**. That maps onto Chief of Staff vs Project Leads.
5. **DIY baseline:** four scheduled n8n workflows (morning brief, inbox triage, meeting prep, open-loop tracker with Friday review) with read-only access. This shows how much value is **deterministic scheduling plus one LLM call per step** **[3P: opencloudai.substack.com]**.

What they do *not* do: cross-source permissions, personal vs professional domains, self-hosting, model choice. That is the gap the owner's system fills.

---

## 4. Mission-control dashboards and task/approval inboxes

| Project | Stars | Last push | License | Status |
|---|---|---|---|---|
| builderz-labs/mission-control | 6.5k | 2026-11-28 | MIT | **Alpha**, "APIs, schemas, and configuration may change". Next.js + SQLite, ≈122k LOC TS/TSX **[SRC]**. Works with OpenClaw, Claude Code and Codex. Surfaces: tasks inbox → assignment → execution → review → "Aegis quality gate" → completion receipts. Approvals, roles, API keys, security events, spend/cost views, memory browser, MCP server, OpenAPI REST, SSE/WebSocket **[SRC: README.md, src/app/api/exec-approvals/route.ts]**. **The best data model to study.** |
| abhi1693/openclaw-mission-control | 4.1k | archived 2026-08 | MIT | **Archived**. Superseded by a commercial product ("Wardn AI") **[SRC: GitHub API; 3P search]** |
| crshdn/mission-control | 2.2k | 2026-09-16 | MIT | Stalling **[SRC]** |
| OpenClaw "Control UI" | — | — | MIT | The official OpenClaw dashboard **[3P: verdent.ai guide]**. Do not expose it publicly (see the CVEs above). |
| langchain-ai/agent-inbox | 1.1k | **archived** | MIT | "An inbox UX for interacting with human-in-the-loop agents" **[SRC]** |
| humanlayer/humanlayer | 13k | active | Apache-2.0 | **Pivoted** from approvals-as-a-service to coding agents ("CodeLayer") **[SRC: description]** |
| BloopAI/vibe-kanban | 28.9k | active | Apache-2.0 | **"Vibe Kanban is sunsetting"** **[SRC: README]**. It had kanban issues → per-agent workspaces (branch, terminal, dev server) → diff review with inline comments. |
| ParadevAI/Paradev, generalaction/emdash, manaflow-ai/cmux, smtg-ai/claude-squad, stravu/crystal (stale) | 3k–29k | mostly active | mixed (claude-squad AGPL) | Desktop or terminal orchestrators for parallel coding agents in worktrees **[SRC: GitHub API]** |

Lessons:
- **Dedicated approval-inbox products have not survived as standalone products.** agent-inbox was archived and HumanLayer pivoted. Approvals end up *inside* the control plane, next to the policy engine that issued them **[SRC + inference]**.
- The useful UI primitives repeat across all of them: **task inbox (state machine), approval card (action + diff/preview + expiry + approve/deny/edit), live run log, spend meter per agent/mission, kill switch, audit timeline**.
- Third-party dashboards churn on a 3–9 month cycle. **Own your data model (Postgres). Keep the UI disposable.**

---

## 5. Remote coding-agent cockpits

### 5.1 Claude Code Remote Control + Channels (first-party)

Remote Control **[DOCS: code.claude.com/docs/en/remote-control]**:
- Connects claude.ai/code or the Claude mobile app to a Claude Code process **on your machine**. "Execution and filesystem access stay on your machine."
- **Server mode:** `claude remote-control` with `--spawn same-dir|worktree|session` and `--capacity N` ("Default is 32"). `worktree` gives each on-demand session its own git worktree. Also `--permission-mode` and `--settings <file>` (v2.1.321+).
- **Network:** "makes outbound HTTPS requests only and never opens inbound ports". Transcripts *are stored on Anthropic servers* while connected. Not available with ZDR/HIPAA orgs, with API-key-only auth, or with `ANTHROPIC_BASE_URL` pointed at a gateway.
- Requires Pro/Max/Ultra/Team/Enterprise. On Team/Enterprise an Owner must enable it. Trusted Devices is optional.
- **Resilience:** on a remote box, "start it inside `tmux` or `screen`". Server mode exits after ~10 min of network outage. `--continue`/`--session-id` resume works for ~4 h after the server stops. A crashed session is re-served when you message it (v2.1.238+). Push notifications go to the phone for "task finished / needs a decision".
- **Gotcha:** `--sandbox` was removed from remote-control in v2.1.300. Sandboxing must come from a settings file.

Channels **[DOCS: code.claude.com/docs/en/channels]**:
- An MCP server that **pushes events into a running session** (Telegram, Discord and iMessage plugins, or your own webhook receiver). Two-way. Sender allowlist via pairing code.
- It can relay permission prompts. Docs warn: "Anyone who can reply through the channel can approve or deny tool use in your session."
- **Research preview**: only allowlisted plugins, and the flag syntax "may change". Not available on Bedrock, Vertex or Foundry.

Implication: for coding missions, the owner gets a phone/web cockpit with worktree isolation and push notifications **for free** from Remote Control. Channels give you webhook → session for CI events. Neither replaces a control plane. They are views onto a harness.

### 5.2 Codex (first-party)

- **Codex Cloud:** tasks run in OpenAI-managed per-task workspaces from published "environments" (repos, secrets, network policy: full / package managers only / allowlist). They keep working while your computer sleeps. Mobile app. Ends in a commit or PR **[DOCS: learn.chatgpt.com/docs/cloud]**. DevDay (2026-09-29) added reusable cloud environments across devices and a `/agents` view in the CLI **[3P: techcrunch.com/2026/09/29]**.
- **Codex App Server:** `codex app-server`, JSON-RPC 2.0 over stdio (JSONL). WebSocket is "experimental and unsupported". `initialize` → `thread/start` → `turn/start`, with server-initiated **approval requests** during tool calls and a generated JSON schema (`codex app-server generate-json-schema`) **[DOCS: developers.openai.com/codex/app-server]**. **This is the right integration seam for an EM agent that drives Codex.**

### 5.3 Third-party cockpits

- **Happy (slopus/happy):** 24.9k stars, MIT. Mobile (iOS/Android/web) + CLI wrapping Claude Code and Codex, plus a relay server. Claims E2E encryption, so "we store this encrypted data but have no ability to decrypt" **[SRC: happy/PRIVACY.md]**. The encryption code lives in `packages/happy-cli/src/api/` **[SRC]**. Has `packages/happy-server-self-host` **[SRC]**. Caveats: PostHog analytics, voice goes to ElevenLabs outside E2E **[SRC: PRIVACY.md]**, and it is pivoting toward a multi-model desktop "Happy Harness" **[SRC: README]**. "Reuse your subscriptions" depends on vendor ToS (see §7.7).
- **Omnara:** 3.5k stars, Apache-2.0. **Pivoted** from mobile cockpit to "open-source managed agent platform… self-hostable alternative to Claude Managed Agents and OpenAI's Agents API" **[SRC: omnara README]**. The pivot itself is a churn signal.
- **OpenHands Agent Canvas:** see §2. Multi-backend, ACP agents.
- **ACP (Agent Client Protocol):** 4.8k stars, v1.22.0 (2026-11-23) **[SRC: GitHub API]**. Supported by ZeroClaw, OpenHands and Happy **[SRC: READMEs]**. It is becoming the vendor-neutral "drive any coding agent" protocol. **Worth targeting as the worker-adapter interface**, alongside the Claude Agent SDK and the Codex App Server.

---

## 6. Observability for agents

| Tool | Stars | License | Self-host footprint | Notes |
|---|---|---|---|---|
| **Langfuse** v4 | 38.0k | MIT core, `ee/` dirs commercial; copyright ClickHouse, Inc. | Web + Worker containers, **Postgres + Redis/Valkey + ClickHouse + S3/blob**. Compose is "for local use and testing… without high availability" **[DOCS: langfuse.com/self-hosting]** | Acquired by ClickHouse 2026-01-16. Says it stays MIT and self-hostable **[DOCS: langfuse.com/blog/joining-clickhouse]**. Added an AI Gateway (beta). Heaviest footprint. |
| **Arize Phoenix** v22.1 | 12.5k | **Elastic License 2.0** **[SRC: LICENSE]** | One containerized app (UI + OTLP collector + SQL). **SQLite default, Postgres ≥14 for production** **[DOCS: arize.com/docs/phoenix/self-hosting/architecture]**. "Can be fully air-gapped" **[DOCS]** | OpenInference/OTel-based. Lightest serious option. ELv2 is fine for personal use, but you cannot offer it as a hosted service. |
| **Laminar** v0.3.5 | 3.5k | Apache-2.0 | Docker compose with Postgres + ClickHouse ("docker-compose-full.yml" for prod) **[SRC: lmnr README]** | OTel-native, agent-focused. Small team (34 contributors). |
| **Helicone** | 6.3k | Apache-2.0 | Proxy-based | **Acquired by Mintlify (2026-03-03), maintenance mode** **[DOCS: mintlify.com/blog/mintlify-acquires-helicone]**. Last GitHub release 2025-08-21 **[SRC]**. **Avoid.** |
| OpenLIT, OpenLLMetry (Traceloop), Opik (Comet) | 3k–23k | Apache-2.0 | various | OTel instrumentation libraries/platforms **[SRC: GitHub API]** |

Standards:
- **OTel GenAI semantic conventions** moved to `open-telemetry/semantic-conventions-genai` (created 2026-05-05). First release **v0.1.0 on 2026-11-21**. Agent spans (`create_agent`, `invoke_agent`, tool execution) and all attributes are marked **Development** **[SRC: GitHub API; repo docs/gen-ai/gen-ai-agent-spans.md]**. Expect renames. Pin a version and wrap attribute names in your own constants.
- **Claude Code** exports OTel metrics and events (logs). **Traces are beta** (`CLAUDE_CODE_ENABLE_TELEMETRY=1` + `CLAUDE_CODE_ENHANCED_TELEMETRY_BETA=1`). Repo `.claude/settings.json` cannot set exporter destinations **[DOCS: code.claude.com/docs/en/monitoring-usage]**.

Recommendation for this system: **the source of truth for audit and cost is your own Postgres event log** (append-only, with action ids, approval ids, token counts and USD). OTel is a secondary export for debugging. Start with **Phoenix (SQLite → Postgres) or just OTLP into a local collector**. Only adopt Langfuse if you want its eval and prompt-management features and accept running ClickHouse.

---

## 7. Failure modes of always-on personal agents (real reports)

### 7.1 Cost blowups
- Heartbeat/proactive loops resend the full context on every wake. Reports include $18.75 overnight "to ask is it daytime yet", a $141 overnight bill from heartbeats routed to an expensive model, a $380 day, and $623/month **[3P: notebookcheck.net 1219925; dev.to/lars_winstand; mrprompts.substack.com]**. Forrester: $25–50/day was "unacceptable" **[3P: forrester.com/blogs/openclaw-is-dead-long-live-openclaw]**.
- The vendor response was to make proactive jobs disabled by default and add active hours and `NO_REPLY` short-circuiting **[DOCS: docs.openclaw.ai/gateway/heartbeat]**.
- **Mitigation for this system:** no LLM in the wake-up path. Deterministic triggers (events, cron, script gates like NanoClaw's "script gates that avoid waking it when there is no work" **[SRC: nanoclaw README]**). Per-agent and per-mission budgets enforced in the gateway. Cheap model for classification.

### 7.2 Instructions lost to compaction → destructive actions
- Feb 2026: a Meta alignment director told OpenClaw "suggest what you would archive or delete, don't action until I tell you to". On her large real inbox, compaction dropped the instruction and the agent bulk-deleted or archived hundreds of emails. "STOP" messages from her phone did not work, and she had to kill processes on the host **[3P: techcrunch.com/2026/02/23; simonwillison.net/2026/Feb/23/summer-yue]**.
- **Lessons:**
  - Safety constraints must live in **policy enforced at the tool layer**, never in conversation text.
  - Destructive actions need per-action approval tokens.
  - The **kill switch must be out-of-band** and must not depend on the agent reading a message (e.g. revoke gateway credentials or stop the container from the cockpit).

### 7.3 Supply chain (skills/plugins)
- ClawHub: 341 to ≥1,184 malicious skills, typosquats, ClickFix, AMOS infostealer. Some passed automated scanning **[3P: Unit 42, Koi, Snyk]**. Mitigation: no third-party skill marketplace. Vendor-pinned and reviewed skills only, run in sandboxes without credentials.

### 7.4 Exposed control planes
- 21k–135k+ OpenClaw panels on the public internet. RCE CVE-2026-25253 worked even on localhost-bound instances via 1-click **[3P: theregister.com; hunt.io]**. Mitigation: nothing listens on public interfaces. Use Tailscale/SSH only, with auth on every UI and webhook endpoints verified. NanoClaw moved its webhook server to 127.0.0.1 by default in Nov 2026 **[SRC: CHANGELOG]**.

### 7.5 Prompt injection / "agent phishing"
- A plain-English email made an agent forward mock secrets even under a "verify senders" profile **[3P: Varonis via thehackernews.com 2026/06]**. 40–75% attack success in sandboxed trials **[3P: arXiv 2604.01438]**. Hermes CVE-2026-10221 is an injection via *context compression* **[3P: incibe.es]**.
- Mitigation:
  - Break the "lethal trifecta" (private data + untrusted content + outbound channel) per agent.
  - Agents that read external content get no send capability.
  - Outbound goes only via approval.
  - Gate first-time recipients.

### 7.6 Maintenance burden, silent failures, memory loss
- "Instead of Pip helping maintain my digital life, I was maintaining Pip". Briefings silently stopped because of subscription limits or because the agent edited its own config. **Two weeks of memories vanished** **[3P: every.to/p/i-hired-an-ai-to-do-my-chores-now-i-maintain-the-ai, 2026-03-17]**.
- Ops time exceeded value; plugin installs broke things; scheduled tasks silently didn't run **[3P: dev.to/helen_mireille…; vibecoding.app/blog/why-i-stopped-using-openclaw]**.
- Flat-file memory grew too long to be useful **[3P: "I Killed OpenClaw and Built ClaudeClaw Mission Control" podcast]**.
- Users "ended up supervising agents more than delegating" **[3P: leonisnewsletter.substack.com]**.
- Survey framing: trigger failures are **intrusion** (acting when it should stay silent) vs **missed-help**. Memory failures are **staleness, contradiction, authority confusion** **[3P: arXiv 2606.30306]**.
- Mitigation:
  - Agents cannot edit their own config or policy.
  - Dead-man's-switch monitoring for every scheduled job (deterministic, alerting when an expected run did *not* happen).
  - Memory in versioned storage (git or Postgres with history) with backups.
  - Track memory provenance and expiry.

### 7.7 Vendor/ToS dependency
- Feb–Apr 2026: Anthropic clarified that subscription OAuth may not be used in third-party harnesses, then on 2026-04-04 moved third-party harness use to extra-usage billing **[3P: theregister.com/2026/02/20; thenextweb.com 2026-04-04]**. A metered "Agent SDK credit" was announced for June 15 **[3P: venturebeat.com 2026-05-13]** and then **paused**. Current docs say Agent SDK, `claude -p` and third-party apps "still draw from your subscription limits". Separately, Max/Ultra/Team get monthly API credits for API-key use (2026-10-07) **[DOCS: support.claude.com/en/articles/15036540]**.
- Lesson: design the cost model for **API-key billing**. Treat subscription reuse as a bonus that can vanish. This also argues for keeping harnesses swappable.

### 7.8 Project churn
- Within 2026: Khoj Cloud was sunset. Helicone went into maintenance. AutoGen was archived. Vibe Kanban is sunsetting. agent-inbox and abhi1693 Mission Control were archived. Letta deprecated its server memory tools. Omnara pivoted. ElizaOS is in a rewrite **[SRC/DOCS as cited above]**. **Assume any dependency younger than ~2 years may be gone or transformed within 12 months.**

---

## 8. Cockpit UX for v1 (before a custom dashboard)

What works in practice, ranked for this brief:

1. **Telegram bot as the owner's notification and approval channel (personal domain, synthetic data in early dev).**
   - Inline keyboards with callback buttons are designed for approve/deny. Buttons can be edited away after a decision **[DOCS: core.telegram.org/bots/features]**. OpenClaw, Novu and practitioners use exactly this, including "reason for rejection" follow-up keyboards and approval expiry **[3P: docs.openclaw.ai/channels/telegram/rich-messages; dev.to/elenarevicheva]**.
   - Forum topics per project give natural threading **[UNVERIFIED for your specific setup]**.
   - Owner-only allowlist with a pairing code, as in the Claude Code Channels and nanobot patterns **[DOCS/SRC]**.
   - **Caveat:** professional content flowing through Telegram's servers is a data-policy question. For the professional domain, send **pointer-only notifications** ("3 approvals pending in project X", with a deep link into your Tailscale-only PWA) and keep content on the VPS **[recommendation]**.
2. **A minimal self-hosted PWA** over Tailscale, served by the control plane. It holds the approval inbox, mission list, spend meter and kill switch. It is the only place where professional content is rendered. Web Push gives notifications. This becomes "the dashboard" later, so start it as 3–4 screens.
3. **Claude Code Remote Control** (server mode, `--spawn worktree`, inside tmux on the VPS) for chatting with an EM mid-mission from your phone. Push notifications are built in **[DOCS]**. Caveat: transcripts are stored by Anthropic while connected, so use it only with synthetic data until policy allows.
4. **CLI/TUI over SSH + tmux** for the laptop cockpit: `pa status`, `pa approve <id>`, `pa missions`, `pa kill`. Cheap to build. Scriptable. Works offline from the vendor.
5. **Slack DM app:** best ergonomics for work comms. It requires a workspace app install (admin approval at the company) and puts the agent inside the company's data boundary. Defer until policy allows. Block Kit buttons support the same approval UX **[3P: openclaw-telegram-approval-buttons plugin supports Slack Block Kit]**.

Design rules distilled from the products and failure reports:
- **One daily digest + interrupt only for approvals with deadlines** (Google CC pattern, Pulse retirement). Batch everything else.
- Every approval card shows: **exact action, target, diff/preview, cost estimate, expiry, and approve / deny / edit**. Approvals are bound to an action hash and expire **[pattern: NanoClaw gateway-approval-coordinator, ZeroClaw receipts]**.
- **Stop must be out-of-band** and must work even if the agent is mid-loop: revoke credentials at the gateway, then stop the containers.
- Make **silence observable**: a heartbeat of the *system* (deterministic), not of the LLM. "Nothing needed you today" is a valid digest line.

---

## 9. What to borrow, concretely

| Need in brief | Borrow from | How |
|---|---|---|
| Isolation per mission/agent | NanoClaw **[SRC]**, Claude Code RC `--spawn worktree` **[DOCS]** | One container per session + git worktree. Inputs and outputs as messages in a DB, not shared FS. |
| Secrets never visible to agents | NanoClaw OneCLI/Iron Proxy **[SRC]**, IronClaw **[SRC]** | Egress proxy that injects credentials by host+path. Docker `--internal` network so the proxy is the only route. |
| Approvals bound to actions, expiry, fail-closed | NanoClaw `gateway-approval-coordinator.ts` **[SRC: docs/SECURITY.md]** | Approval row (action hash, approver, deadline). Every error path denies. |
| Autonomy tiers / standing authorizations | ZeroClaw `supervised` mode **[SRC]** | Low = auto, medium = approval, high = blocked. Promote specific action classes to "standing" after N clean approvals. |
| Audit trail | ZeroClaw tool receipts **[SRC]**, Mission Control completion receipts **[SRC]** | Append-only receipts table, hash-chained. |
| Portable memory | Letta MemFS / context repos **[DOCS]** | Memory as versioned files/rows with provenance. Model-agnostic. |
| Harness-agnostic workers | ACP **[SRC]**, Codex App Server **[DOCS]**, Claude Agent SDK, OpenHands agent backends **[SRC]** | One `Worker` adapter interface with 2–3 implementations. |
| Dashboard data model | builderz Mission Control **[SRC]** | Tasks state machine, approvals, spend, security events, sessions. |
| Silence by default | OpenClaw `NO_REPLY`, disabled proactive jobs, `activeHours` **[DOCS]**, NanoClaw script gates **[SRC]** | Deterministic gates before any LLM wake-up. |

---

## 10. Recommendation for the Personal Agent OS

1. **Do not adopt any claw as the core.** Their security records, churn and size are incompatible with "simplest architecture that works", "permissions enforced at infra level" and a one-person maintenance budget. OpenClaw has several RCE-class CVEs (e.g. CVE-2026-25253, -25157, -24763, -44115/-44118) and supply-chain incidents. Hermes has a 54k-item backlog and an injection-class CVE cluster. The "lightweight" forks have ballooned past 50k LOC. If the owner wants hands-on comparison, run **one** (NanoClaw is the best-isolated) as a sandboxed experiment on synthetic data behind your own egress gateway, and read its code as a design reference.
2. **Build a thin, deterministic control plane:** Postgres (event log, tasks, approvals, receipts, budgets, memory with provenance), a policy/approval service, a credential-injecting egress proxy, channel adapters, and systemd units. LLM agents (Chief of Staff, Project Leads, Comms, Meeting) are processes that *read* events and *propose* actions. Every side effect goes through the policy service.
3. **Execution plane = adapters over existing harnesses:** Claude Agent SDK / `claude -p`, Codex App Server, and ACP for others. Each runs in a container + worktree. Use Claude Code Remote Control as the free mid-mission chat cockpit for Claude-based EMs. Consider OpenHands Agent Canvas as an optional backend or reference, not a dependency.
4. **Cockpit v1:**
   - Telegram bot: personal domain plus pointer-only pings.
   - A 4-screen PWA over Tailscale: approvals, missions, spend, kill switch.
   - SSH/tmux CLI.
   - Defer Slack, and any custom "mission control" beyond those 4 screens.
5. **Observability:** your own receipts and cost tables first. OTel export to Phoenix (or nothing) second. Pin GenAI semconv v0.1.0 names behind constants. Avoid Helicone. Avoid Langfuse until you need evals.
6. **Design against the documented failure modes from day 1:**
   - Out-of-band kill switch.
   - Policy outside the context window.
   - No marketplace skills.
   - Nothing on public interfaces.
   - Agents can't edit their own config.
   - Dead-man's-switch on every scheduled job.
   - Per-agent budget caps in the proxy.
   - Trifecta separation per agent.
   - API-key cost model.

---

## 11. Decision-critical claims to double-check

1. NanoClaw's credential gateway + `--internal` egress lockdown + fail-closed approval coordinator work as documented **[SRC: nanoclaw/docs/SECURITY.md; src/gateway-approval-coordinator.ts not read line-by-line]**. Read the coordinator code before copying the pattern.
2. Claude Code Remote Control server mode supports `--spawn worktree` and `--capacity` (default 32), is outbound-HTTPS-only, and stores transcripts on Anthropic servers **[DOCS: code.claude.com/docs/en/remote-control]**.
3. Current Anthropic policy: Agent SDK / `claude -p` / third-party app use draws from subscription limits (the metered change is paused). Separate monthly API credits exist for Max/Ultra/Team **[DOCS: support.claude.com/en/articles/15036540]**. This has flipped three times in 2026.
4. Hermes Agent has ≈20k open issues and ≈34.5k open PRs **[SRC: GitHub search API, 2026-11-29]**, plus a 2026 CVE cluster whose fix status is **[UNVERIFIED]**.
5. OTel GenAI semconv (including agent spans) is still "Development" status, with first release v0.1.0 on 2026-11-21 in a new repo **[SRC]**.
6. Langfuse self-hosting requires ClickHouse + Postgres + Redis + S3 **[DOCS]**. Phoenix runs on SQLite/Postgres under ELv2 **[DOCS/SRC]**.
7. The OpenClaw inbox-deletion incident was caused by compaction dropping a "don't act" instruction **[3P: victim's own account via TechCrunch/Simon Willison]**. Root cause is not fully established by the victim herself.
8. The ClawHub malicious-skill counts (341 vs ≥1,184) and exposed-instance counts (21k–135k+) vary widely by source and date **[3P]**.
9. "Lightweight" claws are no longer small: NanoClaw ≈50k LOC, nanobot ≈196k, ZeroClaw has 60k-line single files **[SRC: line counts on shallow clones; methodology is crude]**.
10. Codex App Server is the supported embedding interface (stdio JSON-RPC, WebSocket experimental) with server-initiated approval requests **[DOCS: developers.openai.com/codex/app-server]**.

---

## Sources

Primary (docs, changelogs, repos):
- https://code.claude.com/docs/en/remote-control
- https://code.claude.com/docs/en/channels
- https://code.claude.com/docs/en/monitoring-usage
- https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan
- https://platform.claude.com/docs/en/managed-agents/overview
- https://learn.chatgpt.com/docs/cloud (redirect from developers.openai.com/codex/cloud)
- https://developers.openai.com/codex/app-server
- https://help.openai.com/en/articles/20001545-using-codex-cloud
- https://help.openai.com/articles/12293630-chatgpt-pulse
- https://blog.google/technology/google-labs/cc-ai-agent/
- https://docs.openclaw.ai/gateway/heartbeat
- https://docs.openclaw.ai/channels/telegram/rich-messages
- https://core.telegram.org/bots/features
- https://letta.com/blog/our-next-phase
- https://www.letta.com/blog/introducing-the-letta-code-app/
- https://app.khoj.dev/ (Khoj Cloud sunset notice)
- https://langfuse.com/self-hosting
- https://langfuse.com/blog/joining-clickhouse
- https://clickhouse.com/blog/clickhouse-acquires-langfuse-open-source-llm-observability
- https://clickhouse.com/blog/clickhouse-acquires-librechat
- https://www.mintlify.com/blog/mintlify-acquires-helicone
- https://helicone.ai/blog/joining-mintlify
- https://arize.com/docs/phoenix/self-hosting
- https://arize.com/docs/phoenix/self-hosting/architecture
- https://github.com/open-telemetry/semantic-conventions-genai
- https://opentelemetry.io/docs/specs/semconv/gen-ai/ (moved notice)
- https://www.vibekanban.com/blog/shutdown
- Repos (cloned, read-only): github.com/nanocoai/nanoclaw, github.com/HKUDS/nanobot, github.com/zeroclaw-labs/zeroclaw, github.com/nearai/ironclaw, github.com/moltis-org/moltis, github.com/builderz-labs/mission-control, github.com/omnara-ai/omnara, github.com/slopus/happy
- Repos (GitHub API metadata/README only): openclaw/openclaw, NousResearch/hermes-agent, sipeed/picoclaw, nullclaw/nullclaw, TinyAGI/tinyagi, letta-ai/letta, letta-ai/letta-code, khoj-ai/khoj, leon-ai/leon, agent0ai/agent-zero, elizaOS/eliza, Significant-Gravitas/AutoGPT, open-webui/open-webui, LibreChat-AI/LibreChat, OpenHands/OpenHands, crewAIInc/crewAI, microsoft/autogen, BloopAI/vibe-kanban, langchain-ai/agent-inbox, humanlayer/humanlayer, abhi1693/openclaw-mission-control, crshdn/mission-control, agentclientprotocol/agent-client-protocol, a2aproject/A2A, langfuse/langfuse, Arize-ai/phoenix, lmnr-ai/lmnr, Helicone/helicone, openlit/openlit, traceloop/openllmetry, comet-ml/opik

Third-party:
- https://unit42.paloaltonetworks.com/openclaw-ai-supply-chain-risk/
- https://snyk.io/articles/clawdhub-malicious-campaign-ai-agent-skills/
- https://esecurityplanet.com/threats/hundreds-of-malicious-skills-found-in-openclaws-clawhub
- https://www.theregister.com/2026/02/09/openclaw_instances_exposed_vibe_code/
- https://siliconangle.com/2026/02/09/tens-thousands-openclaw-systems-exposed-due-misconfiguration-known-exploits/
- https://hunt.io/blog/cve-2026-25253-openclaw-ai-agent-exposure
- https://thehackernews.com/2026/06/new-attacks-trick-openclaw-ai-agent.html
- https://arxiv.org/pdf/2604.01438
- https://arxiv.org/html/2606.30306v1
- https://techcrunch.com/2026/02/23/a-meta-ai-security-researcher-said-an-openclaw-agent-ran-amok-on-her-inbox
- https://simonwillison.net/2026/Feb/23/summer-yue
- https://every.to/p/i-hired-an-ai-to-do-my-chores-now-i-maintain-the-ai
- https://www.forrester.com/blogs/openclaw-is-dead-long-live-openclaw
- https://vibecoding.app/blog/why-i-stopped-using-openclaw
- https://dev.to/helen_mireille_47b02db70c/why-openclaw-agents-fail-in-production-and-what-i-did-about-it-14ae
- https://leonisnewsletter.substack.com/p/openclaw-aka-clawdbot-and-the-ai
- https://www.notebookcheck.net/From-hype-to-wallet-drain-OpenClaw-can-quietly-burn-hundreds-of-Dollars-per-day.1219925.0.html
- https://dev.to/lars_winstand/my-openclaw-agent-looked-idle-overnight-and-still-burned-through-tokens-4ikj
- https://mrprompts.substack.com/p/openclaw-heartbeat-explained-costs
- https://www.theregister.com/2026/02/16/open_ai_grabs_openclaw
- https://thenewstack.io/openclaw-foundation-nonprofit-status/
- https://www.theregister.com/2026/02/20/anthropic_clarifies_ban_third_party_claude_access
- https://thenextweb.com/news/anthropic-openclaw-claude-subscription-ban-cost/
- https://venturebeat.com/ai/anthropic-reinstates-openclaw-and-third-party-agent-usage-on-claude-subscriptions-with-a-catch/
- https://techcrunch.com/2026/09/29/openai-gives-codex-reusable-cloud-environments-that-work-across-devices/
- https://github.com/NousResearch/hermes-agent/issues/40889
- https://www.rapid7.com/db/vulnerabilities/cve-2026-9352/
- https://www.tenable.com/cve/CVE-2026-9353
- https://www.incibe.es/index.php/en/incibe-cert/early-warning/vulnerabilities/cve-2026-10221
- https://blog.saner.ai/best-ai-chief-of-staff/
- https://get-alfred.ai/blog/what-an-ai-chief-of-staff-actually-does
- https://adviserry.com/blog/best-ai-chief-of-staff-tools
- https://opencloudai.substack.com/p/save-10-hours-a-week-build-an-ai
- https://dev.to/elenarevicheva/telegram-my-ai-agent-ops-dashboard-for-10-live-systems-15h2
- https://www.aimagicx.com/blog/openclaw-alternatives-comparison-2026
- https://coincodecap.com/nanobot-vs-nanoclaw-vs-ironclaw-vs-zeroclaw-vs-picoclaw-vs-tinyclaw
- https://hackernoon.com/two-acquisitions-deep-two-still-standing-whats-really-happening-to-open-source-llm-observability
