# Research

> **2026-12-04: superseded in part by the efficiency-first pivot (D-239 to D-246).** The verdicts below on Hermes
> and OpenClaw were weighted toward security, which no longer matters. The current stack research is
> [`docs/research/stack-pivot.md`](docs/research/stack-pivot.md) (French), with its notes in
> `docs/research/stack-pivot/`. Its conclusion is the same on adoption (no OpenClaw, no Hermes, D-244), for different
> reasons: their channels model a bot rather than the owner, sbrain already has the brain they lack, and their
> release churn would make running the system a job.

Snapshot date: **2026-11-29**. This space changes weekly, so re-verify anything marked here before relying on it
for an irreversible decision.

## How this research was done

- Ten independent research agents, one per dimension, plus an eleventh report on the execution plane (`ultracode-execution.md`, 2026-11-29), used current docs, changelogs, GitHub APIs and **shallow clones
  of the source code**. Cloned code was read, never executed.
- Independent **adversarial fact-checkers** re-verified the three most decision-critical reports (Hermes Agent,
  OpenClaw, coding agents) against fresh clones and primary sources. No architecture-relevant conclusion was refuted.
  Corrections are appended at the end of each report under "Verification pass (independent)".
- Every claim in the reports carries an evidence tag:
  - **[SRC]**: read in source code (path cited)
  - **[DOCS]**: official docs or changelog (URL cited)
  - **[3P]**: third-party report
  - **[UNVERIFIED]**: inference

| Report | Topic |
|---|---|
| [`docs/research/DIGEST.md`](docs/research/DIGEST.md) | Condensed summaries + verification results of everything below (start here) |
| [`hermes-agent.md`](docs/research/hermes-agent.md) | Hermes Agent (Nous Research): architecture, capability matrix, security, verdict |
| [`openclaw.md`](docs/research/openclaw.md) | OpenClaw: Gateway, agents, memory, approvals, channels, security record, verdict |
| [`coding-agents.md`](docs/research/coding-agents.md) | Claude Agent SDK, Codex app-server, ACP, OpenCode…; `CodingAgentDriver` design; ToS |
| [`orchestration.md`](docs/research/orchestration.md) | DBOS, Absurd, Hatchet, Temporal, Restate…; Pydantic AI and other agent frameworks; MCP/A2A |
| [`memory.md`](docs/research/memory.md) | Letta, Mem0, Graphiti, Cognee, Basic Memory, pgvector…; benchmark disputes; schema |
| [`comms-integrations.md`](docs/research/comms-integrations.md) | Slack, GitHub, Gmail, Calendar, Telegram, Signal, WhatsApp, Matrix; envelope; mocks |
| [`security.md`](docs/research/security.md) | Prompt-injection research, gateway, sandboxing, credentials, network, data domains |
| [`models.md`](docs/research/models.md) | Late-2026 model lineups and prices, per-role picks, routing layers, data policy, cost |
| [`meetings.md`](docs/research/meetings.md) | Native transcripts, bots, local capture, STT, diarization, consent law |
| [`landscape.md`](docs/research/landscape.md) | Similar projects (claw family, Letta, NanoClaw…), cockpits, observability, failure reports |
| [`ultracode-execution.md`](docs/research/ultracode-execution.md) | Claude Code ultracode, workflows and subagents as the execution plane; governance, caps, cost; §14 adversarial-review addendum (SDK options, measured workflow cost) |

---

## 1. Hermes Agent vs OpenClaw

Both are impressive, fast-moving, single-user "personal agent" runtimes. **Neither should be our foundation.**
The reason is not missing features. The reason is that both projects explicitly disclaim the properties our brief
requires as foundations: in-process permission enforcement, isolation between agents, and replayable durability.

### Side-by-side against the brief's checklist (brief §8)

| Capability | Hermes Agent (v0.23.5, Python, MIT) | OpenClaw (v2026.11.12, TypeScript, MIT) |
|---|---|---|
| Persistent agent identities | Native: "profiles" (own persona, model, memory, skills, cron). **Not a security boundary** [DOCS SECURITY.md] | Native: multiple agents per Gateway with own workspace, model, tools, sandbox. Workspaces "not a hard sandbox" [DOCS] |
| Multi-agent orchestration | Native: `delegate_task`, durable Kanban board with dispatcher, bot rooms | Native: sub-agents, coordinator presets, "Swarm" fan-out (on by default) |
| Inter-agent communication | Awkward: `message_agent`, Kanban comments, A2A plugin | Native `sessions_*` tools; **cross-agent session access on by default** [SRC] |
| Memory | Two small markdown files injected per session + SQLite FTS of past sessions; one pluggable external provider. No provenance, typing, ACLs [SRC] | Markdown + SQLite/Postgres index; **strong provenance** (origin class set by code; untrusted never promoted) [SRC]; no typed epistemic status, no ACLs |
| Delegation / recursive subagents | Configurable depth with **no ceiling**, no $ budget; worktree isolation only on local backend (degrades silently elsewhere) [SRC] | Depth 5, 5 children, 8 concurrent by default, stop cascades [SRC]; no $ budgets |
| Durable task execution | Cron at-most-once with catch-up; Kanban recovers crashed work; **in-flight turns never replayed** [SRC] | Restart = one "inspect and continue" prompt to the agent; **no replay** [DOCS] |
| Human-in-the-loop | Shell-pattern approvals; default "smart" mode = **LLM approves**; grants once/session/always, **no expiry, scoped to a pattern category**; skipped on most container backends [SRC] | Exec approvals bound to exact command/cwd/env (good design) but **defaults: exec `full`, ask `off`, sandbox `off`** [SRC]; agents can reconfigure the Gateway via the built-in `openclaw` tool [SRC] |
| Communication integrations | Slack (bot), Telegram, Signal, WhatsApp (unofficial bridge or Cloud API), IMAP bot mailbox, Teams. Bot-to-chat model, not inbox observation [SRC] | Broadest: Slack (incl. read-only user token), Telegram, Signal (alpha), WhatsApp via Baileys (ToS/ban risk), IMAP, meeting bots [SRC] |
| Coding-agent integration | Skills that shell out to Claude Code / Codex CLIs; optional Codex app-server runtime | ACP (Claude Code, Codex, Gemini CLI, OpenCode), native Codex harness, managed worktrees. **ACP harnesses run outside its sandbox**; bundled skill launches Claude Code with `bypassPermissions` [SRC/DOCS] |
| Custom tools | Mature MCP client, plugins, skills | Plugins (in-process, fully trusted), skills, ClawHub marketplace (**ClawHavoc**: hundreds of malicious skills) [3P] |
| Model routing | 40+ providers, per-profile/cron/subagent, fallbacks | Per-agent, failover, many providers |
| Sandboxing | Terminal backends: local (default), Docker, SSH, Modal, Daytona, Vercel; credential-hiding egress proxy | Docker sandbox modes, tool policies. Off by default |
| Event-driven workflows | Cron, hooks, HMAC webhooks; default path is "event → LLM turn" | Hooks, webhooks, automations, heartbeat |
| Observability | OTLP export (note: a mandatory NeMo Relay dependency can auto-export prompts if OTEL env vars are set) [SRC] | OTel/Prometheus, metadata-only audit log |
| Extensibility | `pre_tool_call` plugin hook (fails open if hook machinery throws), MemoryProvider interface, ACP server | Plugin SDK, ACP, `openclaw policy` drift detection |
| Operational complexity | ~1.2M LOC Python; "patch" releases with thousands of commits; SQLite only | ~4M LOC TypeScript; ~2.6–2.9k commits/week; Node 24+; self-rated Alpha |
| Security record (2026) | 1 published GHSA, ~43 more cited in code but unpublished; third-party CVEs; vendor non-response reported [SRC/3P] | 723 advisories (14 critical, 250 high); 21k–135k exposed instances found in scans [DOCS/3P] |

### Verdict

- **Control plane, permissions, memory of record:** neither. Both security docs state that the OS is the only real
  boundary and that any authenticated caller is fully trusted. Our brief requires enforcement in the tool/infra
  layer, action-bound expiring approvals, domain isolation and replayable durability. Bolting those onto either
  project means fighting its defaults on every upgrade, and both upgrade at an extreme pace.
- **What we copy (ideas, not code):**
  - from OpenClaw: origin-tagged memory with untrusted-content exclusion, approvals bound to exact
    command/cwd/env, typed approval scopes, depth and fan-out caps with cascading stop, pairing for unknown senders;
  - from Hermes: the idempotent Runs API shape, the MemoryProvider seam, the credential-hiding egress proxy.
- **Contained use the research left open, and what the spec decided:** the research floated OpenClaw (pinned
  extended-stable, its own host, all tools denied) as a *channel bridge* if building Signal/WhatsApp adapters
  ourselves proved expensive, and Hermes as an optional *runtime behind our adapter* (Docker, no credentials, driven
  via `/v1/runs`). **The spec rejected both (D-02):** channels are built on the underlying libraries (grammY now;
  Slack Bolt and signal-cli later, `ARCHITECTURE.md` §2.3), and agents run on our runtimes or on Claude Code behind
  the `runtime_engine` seam (§5.1, §5.2). Revisiting either would take a new decision that supersedes D-02.

## 2. Reusable components (research recommendations and the spec's choice)

The first four columns are what the research recommended. The last column is what the spec decided
(`ARCHITECTURE.md` §2, `DECISIONS.md`); where they differ, the spec wins.

| Need | Component (research) | Status | Notes | Spec decision |
|---|---|---|---|---|
| System of record | PostgreSQL 18 + pgvector 0.8 (+ `tsvector`, later `pg_textsearch`) | mature | Temporal constraints, `uuidv7()`, HNSW + iterative scans for filtered ANN | Adopted (§2.2); pgvector installed day 1, used from P1 only if the retrieval eval says so |
| Durable workflows | DBOS Transact (MIT core, Postgres-backed library) | mature | Absurd as fallback; approvals as rows avoids needing DBOS Enterprise "suspend" | **Not adopted.** graphile-worker + explicit state machines, approvals as rows (D-03). DBOS-TS (or Absurd for missions) only if D-03's tripwire fires; it is listed under "Explicitly not used" in §2.2 |
| Coding engine (primary) | Claude Agent SDK (TS) → unmodified Claude Code CLI | mature, very fast cadence | `canUseTool`, fail-closed hooks, `interrupt()`, mid-run messages, session store | Adopted: Lead harness (§5.2, D-09) and task agents (§10, D-87) |
| Coding engine (secondary) | Codex `app-server` (JSON-RPC), or stable `openai-codex` Python SDK | app-server labelled experimental | Use daemon / unix socket for disconnect tolerance | Codex app-server only, from P5 (`CodexAppServerDriver`, §10.3). The Python SDK is not used: TypeScript only (D-01) |
| Breadth engines | Agent Client Protocol (ACP v1) | stable | Gemini CLI, OpenCode, Goose…; cannot express "approve with edits" | Adopted for P5 (`AcpDriver`, §10.3) |
| Sandbox / egress | Rootless Docker (optionally gVisor) + Anthropic `sandbox-runtime`-style credential-masking proxy | maturing | Firecracker usually unavailable on VPSs (no `/dev/kvm`) | Adopted: rootless Docker from the MVP; runsc and `sbrain-egress` (srt vs mitmproxy spike) from P2 (D-27, D-31) |
| Network | Tailscale (grants, SSH, Serve, never Funnel) | mature | No public ports | Adopted (§2.2) |
| Secrets | sops + age at rest, systemd-creds delivery | mature | | Adopted (§2.2) |
| Backups | restic → append-only target, per-domain keys | mature | | Adopted (§2.2, §13.4) |
| Embeddings | Self-hosted multilingual (Qwen3-Embedding-0.6B / Harrier / BGE-M3), chosen by our eval | mature | Vectors tagged with model+revision; rebuildable | P1 and conditional on the retrieval eval; the shortlist is Qwen3-Embedding-0.6B or Harrier-oss-v1-0.6b (§8.6, §12). BGE-M3 is not on it |
| Transcription (later) | parakeet-tdt-0.6b-v3 / whisper-large-v3-turbo local; pyannote community-1 | mature | Deepgram as hosted fallback | P5 (`transcribe` route, §12) |
| Meeting capture (later) | Anarlog (ex-Hyprnote) CLI, pinned | young | Proposals workflow maps to our proposed→confirmed | P5 (§2.3) |
| Observability (optional) | Arize Phoenix (single container) via OTel | mature | Our own action/cost tables stay the source of truth | Optional, P3 (§16) |

## 3. Rejected or deferred (and why)

| Component | Why not (now) |
|---|---|
| Hermes / OpenClaw as core | See section 1 of this page |
| NanoClaw / nanobot / ZeroClaw etc. | No longer small (50k–200k LOC), weekly breaking changes. **NanoClaw's container-per-session + credential gateway design is a reference to read.** |
| Letta | V1 server retired; now a full TypeScript harness (letta-code) competing with Hermes/OpenClaw; `.af` export removed |
| Mem0 | OSS rewrite is ADD-only, graph memory moved to paid platform, `delete()` keeps text in history, telemetry on by default |
| Graphiti / Zep | Best temporal model (we **borrow it**), but requires a separate graph DB and many LLM calls per episode |
| Cognee, LangMem | Postgres backend is a "demo" / pre-1.0 |
| Temporal, Trigger.dev, Inngest, Restate | Operational weight, SSPL/BSL licences, or state outside Postgres |
| LangGraph (+ server) | Checkpoint-deserialization RCE history; self-hosted server needs enterprise key |
| LiteLLM | Two supply-chain compromises in 2026 (credential stealer on PyPI + Docker `latest`); a thin in-house model gateway is safer and small |
| A2A / MCP as internal bus | Cross-org protocols; a typed message table in Postgres is simpler. MCP is used only as the *tool surface* exposed to agents |
| Meeting bots (Recall, Attendee…) | Platforms now detect/block bots; local capture or native transcripts first |
| WhatsApp (Baileys), Telegram MTProto user client | ToS/ban risk; trojanized forks on npm. Only with explicit risk acceptance, much later |
| Consumer subscriptions for automated runs | Anthropic terms: Agent SDK should use API keys; policy changed 4× in 2026. Subscriptions only for runs the owner attends |
| Fine-tuning for writing style | Mostly closed (OpenAI closed to new users; Vertex excludes Gemini 4). Retrieval + style cards first |

## 4. Facts that shape the architecture (most surprising first)

1. **Data retention depends on which model you pick, and that matters for company data.**
   - Anthropic's newest "Covered Models" (Fable/Mythos 5.x) require 30-day retention and are excluded from ZDR.
   - Anthropic's own API has no EU residency.
   - On the Gemini API, logging is on by default (55 days) for projects created on or after 2026-10-26, and
     guaranteed ZDR means using Vertex.
   - So the Gemini-for-writing preference needs Vertex if it ever touches company messages. [DOCS]
2. **Capturing the owner's *outgoing* messages rules out bot-only integrations.**
   - Slack: needs a user token with `*:history` scopes in an internal app.
   - Telegram: a bot only sees its own chats.
   - WhatsApp: no official personal-account path at all.
   - Signal: a linked device does receive sent-message syncs.
3. **Slack's 2025 history rate-limit cut spares internal apps.**
   - The cut does not apply to internal (non-distributed) apps.
   - Slack's MCP / Real-time Search API forbids storing what it returns, so durable memory must come from the
     Events API + history calls.
4. **Both coding engines had 2026 sandbox escapes and approval bypasses.**
   - Several were git/worktree path confusion and repo-local git config attacks.
   - So: container per mission, hardened git config, fresh engine config per run, and the engine's own sandbox as a
     second layer only.
5. **Claude Agent SDK gotchas that dictate driver design.**
   - `--bare` disables hooks/defer, so use `settingSources: []` + `strictMcpConfig` instead.
   - `maxBudgetUsd` resets on resume, so our budget guard must accumulate.
   - HTTP hooks fail open by default.
   - On a claude.ai login the SDK inherits personal MCP connectors, so missions must use API keys and explicitly
     disable connectors and auto-memory.
6. **Memory benchmarks are weak evidence.**
   - LoCoMo's answer key is 6.4% wrong, and its judge accepts ~63% of wrong answers.
   - An Oct-2026 study finds no consistent advantage of memory systems over strong raw-history RAG.
   - So we build our own eval harness first and always compare against raw-history RAG.
7. **Real always-on-agent failure reports:**
   - overnight cost burns ($141–$380);
   - a "don't act without asking" instruction lost to context compaction, which led to mass email deletion that
     STOP messages could not halt;
   - silent cron failures.

   Our design answers each one structurally: budgets enforced in the model gateway, policy outside the context
   window, a kill switch that doesn't rely on the agent reading a message, and alerts on missed schedules.
8. **Meeting bots are increasingly blocked.**
   - Teams lobby-holds detected bots by default.
   - Zoom requires user-bound tokens or RTMS.
   - Google's Meet Media API shuts down on 2027-01-15.
   - Local capture plus explicit disclosure, or native transcripts, is the path.
   - French law (Code pénal 226-1, CNIL guidance) makes consent and retention limits non-negotiable.

## 5. Open research items

- Verify Slack user-event subscriptions deliver the owner's own messages over Socket Mode (sandbox test).
- Verify whether a Telegram Business connected bot receives messages the owner sends manually.
- Verify `spawnClaudeCodeProcess` works for a CLI inside a container (docker exec) with callbacks on the host.
- Measure real per-mission cost (replace the models report's guesses with ledger data).
- Read NanoClaw's `gateway-approval-coordinator.ts` before copying its fail-closed approval pattern.
