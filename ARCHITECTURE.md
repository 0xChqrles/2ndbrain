# Architecture

> System architecture: thesis, stack, deployment, agent runtime, ingestion, execution plane, engine pool,
> observability and operations.
>
> Spec status: **v2.0 (2026-12-04, efficiency first, D-239 to D-246)**. Section numbers (§) are global across the
> spec documents; a reference like "§9.4" lives in the file listed in the map at the bottom of this page.
> `docs/founding-brief.md` wins on any conflict, and its **owner addendum (A1–A4) wins over its original text**.
> Spec v1.1 (security first) is archived unchanged in `docs/design-history/spec-v1.1/`; decision rows up to D-238
> cite its sections.

**Evidence tags used throughout**

| Tag | Meaning |
|---|---|
| `[R:<report>]` | A fact confirmed in `docs/research/<report>.md`. `[R:stack-pivot]` is the 2026-12-04 stack research (`docs/research/stack-pivot.md`, notes in `docs/research/stack-pivot/`). Short forms: `[R:comms]` = `comms-integrations.md`, `[R:hermes]` = `hermes-agent.md`. |
| `[ASSUMPTION]` | A design judgment or estimate. The named test, spike or eval confirms or kills it. |
| `[UNVERIFIED]` | A factual claim not yet checked. Each one has a spike in §17. |

---

## 1. Thesis and key principles

### 1.1 Thesis

sbrain is **one TypeScript service on one Postgres, on one VPS, that runs a small organization of agents for one
person**: a Chief of Staff, a Lead for professional life, a Lead for personal life and one Lead per project, plus
missions started on demand (§4).

The split that matters is **brain versus hands**:

- **The brain is ours**, because nothing off the shelf does it: what comes in (ingestion, triage, commitments), what
  reaches the owner (the attention model), what goes out exactly once (the outbox), what is remembered (memory with
  provenance), and which engine runs which work (the engine pool).
- **The hands are reused**, because others do them better: Claude Code and Codex do the work with their full tool
  sets; Telegram, Slack, Gmail, bridges and `imsg` carry messages; Claude Code's web tools, Browser Use and the Mac's
  Chrome browse; Bitwarden holds credentials; a capped virtual card pays.

Agents have **every capability the owner has** (brief addendum A1). There is no permission layer. What stays between
an agent and the world is reliability, not control: every external effect is a typed row in an **idempotent outbox**,
so a crash never sends a message twice or buys something twice; a **halt** stops everything; a **trace** shows what
happened; and the **owner's own rules** ("ask me before X") are the only gate, empty by default (§9).

The **core product is still the interruption decision**: what reaches the owner, when, and in what smallest form.
Silence is the default and is observable (§11).

**The constraint is capacity, not permission.** Five lanes (two Claude plans, their Claude API credits, a ChatGPT
plan, a Gemini key for the Writer) are pooled and routed by measured headroom; nothing runs below Opus 5.5 at medium
effort except the Writer (§12, D-247).

### 1.2 Principles (each one is testable)

| # | Principle | How it is enforced |
|---|---|---|
| P1 | **Attention is the scarcest resource.** Silence is the default; interruptions are rare and rule-based. | Deterministic notifier (§11). LLMs only *suggest* tiers. Cap of 3 interrupts a day. Decision windows. |
| P2 | **Capability first.** An agent may do anything the owner can. | Full tool sets (§5.2), no policy tiers (§9.4). The only gate is `owner_rules`, which starts empty. |
| P3 | **Every external effect happens exactly once.** | Outbox row with an idempotency key, `execute` + `reconcile`, crash-point tests (§9.6, §13.2). |
| P4 | **The stop button and the trace always work.** | Halt sentinel outside the DB and the LLM path (§9.8); every run, action and model call is a row (§13.1). |
| P5 | **Deterministic problems get deterministic code.** | Routing, dedup, dates (`deadline.ts`), tiering, windows, budgets and conflict checks are code or SQL. |
| P6 | **Memory is ours, portable and honest.** Speculation is never silently promoted to fact. | Claims with provenance, status and time; JSONL export round-trip (§8). |
| P7 | **Context is assembled, not accumulated.** Owner directives are re-injected every turn. | A frozen pack per thread, built by code from memory, and a live tail (mode card, directives) at the head of every turn (§5.3, D-338). |
| P8 | **Own the brain, reuse the hands.** | §2.3. A hand is replaced without touching memory, triage or the outbox. |
| P9 | **Every lane is used, none is burned.** | Engine pool with live window telemetry; no consumer OAuth token in a third-party harness (§12). |
| P10 | **Operating it stays under 1 h/week.** If running the organization becomes a job, the system has failed. | Alerts, weekly report, restore test, monthly upgrade window (§13.4); supervision time is measured (§13.5). |

---

## 2. Stack and languages

### 2.1 Language: TypeScript (Node 24 LTS) — D-01

TypeScript for everything we write. Python or anything else runs only as a sidecar process or container behind a
CLI or HTTP contract (embeddings, transcription, bridges). Dependencies are pinned exactly for reproducibility;
adding one needs no decision-log line. *As built (D-369):* the WhatsApp sidecar `sbrain/sidecars/whatsapp` is Go
(whatsmeow has no TypeScript equivalent of its standing), pinned by its `go.mod`/`go.sum` and `deploy/whatsapp/pin`
(the toolchain), and speaks JSON lines on stdout/stdin to its connector.

### 2.2 Runtime dependencies

| Concern | Choice | Notes |
|---|---|---|
| DB | PostgreSQL 18 (PGDG) + `pgvector` 0.8.x + `pg_textsearch` (BM25) + `pg_trgm` + `unaccent` + `btree_gist` | One store for events, cases, memory, outbox and ledger. Hybrid retrieval in §8.6 [R:stack-pivot] |
| DB driver | `postgres` (postgres.js), raw SQL | No ORM. Numbered forward-only `.sql` migrations |
| Jobs / cron | our Postgres `jobs` table and scheduler (D-142) | Idempotency comes from domain state, never from a job key (D-72) |
| Schemas | `zod` 4 | Exported as JSON Schema for MCP tools |
| Engines | Claude Code CLI (pinned), Codex CLI `app-server` (pinned), Antigravity CLI headless (pinned, the Writer on the Google plan, D-354), Gemini API through `ai` + `@ai-sdk/google` | §12 |
| MCP | `@modelcontextprotocol/sdk`, Streamable HTTP | sbrain's tools for every agent (§5.1) |
| Telegram | the cockpit bot on our own `fetch` client for the Bot API (`cockpit/telegram.ts`, no dependency, as built since M0) and `mtcute` (owner account, read and send, D-269) | GramJS was archived in July 2026 [R:stack-pivot]; v2's first draft named `grammy` for the bot, corrected in step 2 (plan H4, D-283) |
| Slack | plain `fetch` against the Web API (no SDK, D-126, D-267), Socket Mode | User token with `chat:write`, `reactions:write`, `reactions:read` |
| Email | `googleapis` (Gmail API), `imapflow` + `nodemailer`, JMAP over HTTP | §9.3 |
| Web | Claude Code WebFetch/WebSearch, Playwright MCP, Browser Use Cloud, the Mac's Chrome over CDP | §9.4 |
| Credentials | Bitwarden CLI (`bw`), later Agent Access (`aac`) | §9.4 |
| Dates | our `deadline.ts` (EN/FR grammar, D-141) | |
| HTTP | `hono` | MCP endpoint, proxy, cockpit |
| Logs / CLI | `pino` → journald, `commander` | |
| Dev | `vitest`, `fast-check`, `tsx`, `typescript`, `pnpm` | |

**Infrastructure:** Debian 13 VPS, Docker (for per-mission isolation and sidecars), Tailscale (the VPS, the owner's
Mac and other machines on one tailnet), systemd, restic.

**Not used:** OpenClaw and Hermes (D-244); LiteLLM and OAuth-pooling proxies such as CLIProxyAPI (supply chain and
terms, D-243); Mem0, Zep, Letta, Cognee (no recall gain over raw history, D-245); Temporal, Inngest, Trigger.dev
(a second state store for no gain); Kubernetes, Redis, an ORM.

### 2.3 Reuse vs build

| Capability | Decision | Why |
|---|---|---|
| Doing the work (code, research, errands, admin) | **Reuse** Claude Code, Codex, with full tools and their native subagents and workflows | The best general agent harnesses; rebuilding one would take months and be worse |
| Triage, commitments, attention, cases | **Build** (built, M0–M3) | No product extracts commitments in both directions and decides interruptions deterministically |
| Memory | **Build** on Postgres (built, M2), add hybrid retrieval | No memory product beats raw-history retrieval [R:stack-pivot] |
| Outbox, halt, trace, replay | **Build** (built, M1–M4) | Exactly-once execution with a payment card is not optional |
| Engine pool and metering | **Build** on the existing proxy (D-122) | No tool pools subscriptions within their vendors' terms [R:stack-pivot] |
| Telegram, Slack, email | **Build** thin adapters on official libraries | Official APIs, deterministic, no ban risk |
| WhatsApp, the owner's account | **Build** a read-only Go sidecar on whatsmeow (D-368, D-369) | The client Beeper and mautrix run; read-only halves the ban risk; Go only behind a CLI contract (§2.1) |
| WhatsApp, the agents' number | **Reuse** the owner's existing Baileys adapter (later) | Already written, already has a number |
| Other consumer networks (Signal, Messenger, Instagram, LinkedIn, X, Discord, Google Messages) | **Reuse** mautrix bridges, through Beeper Server or self-hosted (spike) | Same bridge code either way; monthly releases [R:stack-pivot] |
| iMessage, SMS from the iPhone | **Reuse** `imsg` on the Mac | Reads `chat.db`, sends through Messages.app |
| Browser | **Reuse** Claude Code tools, Playwright MCP, Browser Use Cloud, the Mac's Chrome | Browsing is solved; the problem is the datacenter IP |
| Credentials, payments | **Reuse** Bitwarden, a Revolut virtual card | §9.4 |
| Voice, meetings | later; OpenClaw's plugins are the reference to evaluate then | §16 |

---

## 3. System overview and deployment model

### 3.1 Component diagram

```
 OWNER                                   Telegram forum: topics CoS · Pro · Perso · <project>… · System
   │  phone / laptop                     PWA cockpit · sbrain chat/attach · Remote Control (Claude app)
   ▼
┌────────────────────────────────────────── VPS (Tailscale; root-capable `sbrain` user) ──────────────────────────┐
│                                                                                                                │
│  sbrain serve ─────────────────────────────────────────────────────────────────────────────────────────┐      │
│   • connectors ──▶ raw_inbound ──▶ normalize ──▶ route ──▶ Q-read ──▶ resolve ──▶ case / claims / brief │      │
│   • orch: cases, missions, heartbeat, routines, notifier, briefs                                       │      │
│   • outbox: typed actions ──▶ executors (Telegram, Slack, email, bridges, web, payment) ── exactly once │      │
│   • MCP endpoint: memory, cases, actions, consult, missions — for every agent                          │      │
│   • proxy / engine pool: plan windows per lane and account, routing, ledger                            │      │
│   • cockpit: Telegram bot, PWA                                                                         │      │
│  └─────────────────────────────────────────────────────────────────────────────────────────────────────┘      │
│        │ spawns                                                     │ SQL                                      │
│        ▼                                                            ▼                                          │
│  Claude Code sessions (CoS, Leads, missions; full tools)      PostgreSQL 18 (+ pgvector, pg_textsearch)        │
│  codex app-server (one stdio child per Codex session)        files/ (attachments) · knowledge repo · worktrees │
│  sidecars: sbrain-whatsapp (Go), bridges, embeddings (later)  halt sentinel (/run/sbrain/halt)                 │
│                                                                                                                │
└──────────────┬──────────────────────────────────┬──────────────────────────────────────────────────────────────┘
               │ Tailscale SSH                     │ HTTPS
               ▼                                   ▼
   Owner's Mac (node): imsg, real Chrome,     Anthropic · OpenAI · Google · Telegram ·
   files; other owned machines                Slack · Gmail · Browser Use · bridges · merchants
```

### 3.2 Process model

| Unit | Runs | Notes |
|---|---|---|
| `postgresql@18-main` | data | |
| `sbrain.service` | `sbrain serve --connectors`: connectors, orch, outbox, MCP endpoint, proxy, cockpit | One process, one advisory lock (D-164, D-235). As built (D-226) |
| Engine processes | Claude Code sessions spawned by serve; one stdio `codex app-server` per Codex session, plus a short-lived one per account for the usage poller (D-301, D-303); warm `claude -p` for the quick answers, the last question's and a spare for the selected and the last used project and model, each with every tool in a worktree of its project (D-428, D-438) | Run as the `sbrain` user, which has passwordless sudo (D-242) |
| `sbrain-remote@<project>.service` | `sbrain remote <project>`: the connected project's `claude remote-control --spawn worktree`, on the owner's own login, restarted when it exits (D-439) | Outside serve; killed by a halt, never started under one |
| Mission workspaces | one git worktree per mission, optionally one container | Isolation for concurrency only (§10.4) |
| Sidecars (later) | Beeper Server or mautrix bridges; embedding model | Behind HTTP contracts |
| Timers | backup 03:30, restore test + selftest weekly, heartbeat to a dead-man URL every 5 min, nightly live run | As built (M4) |
| `sbrain halt` | writes `/run/sbrain/halt/HALT` without the DB | §9.8 |

Secrets are plain files in `/etc/sbrain/creds/`, readable by `sbrain` (as built, D-226). Agents may read them; the
point of the file layout is order, not protection.

### 3.3 Data flow of one activation

```
event or owner message ─▶ orch: case step due / message for agent X
  ─▶ assemble ContextPack (§5.3) ─▶ pick lane and account (§12) ─▶ spawn or resume the agent's session
  ─▶ agent works with full tools; calls sbrain MCP tools for memory, actions, consults, missions
  ─▶ external effects become outbox actions ─▶ owner rules (§9.4) ─▶ execute once ─▶ reconcile
  ─▶ run row closed, ledger settled, notifier decides whether the owner hears about it
```

### 3.4 Hardware and sizing

8 vCPU, 32 GB RAM, 300 GB NVMe from the first real use [ASSUMPTION]. A Claude Code session holds about 200 MiB
steady (measured in S01). Concurrency is not capped and no slot is reserved (D-317, D-323): the machine is sized
for the work it runs. Region: EU (Q4).

### 3.5 Nodes

> **Deferred by D-248:** no Mac node for now; the VPS is the only node. The design below is kept for later.

The VPS is the control plane and always on. The owner's **Mac** joins as a node over Tailscale SSH: it runs `imsg`
(iMessage and SMS), lends its real Chrome on a residential IP for logged-in sites, and gives agents access to local
files. A sleeping Mac means those hands are unavailable; the executors report it as a retryable failure, not an error.
Other owned machines (a GPU box, a dev box) join the same way when needed.

---

## 5. Agent runtime and context assembly; how the owner talks to any agent

### 5.1 Two runtimes

| Runtime | Who | Mechanism |
|---|---|---|
| **step** | Q-reader, Writer, recap, extraction | one structured call, no tools, on the route's lane (§12). As built (D-103, D-147) |
| **agent** | CoS, Lead Pro, Lead Perso, project Leads, missions | an engine session with **full tools** and sbrain's MCP server; Claude Code by default, Codex when the pool says so |

The v1.1 "loop" runtime (our own tool loop) is dropped: the CoS becomes an agent session like the Leads (D-240).

**One tool contract.** sbrain's MCP server exposes the same tools to every engine: `memory_search`, `memory_get`,
`memory_write`, `case_get`, `case_update`, `action_submit` (outbox), `consult_request`, `consult_reply`,
`mission_start`, `schedule_wakeup`, `notify_owner`, `skill_*`. Tool names are snake_case (D-73). *As built (step 2,
D-256, D-258, D-277):* `consult_reply`, `memory_search`, `memory_get`, `memory_propose` (in place of `memory_write`),
`action_submit`, `consult_request`, `mission_start`, `notify_owner`, `case_get` and `case_update`, listed to every
session; every agent session (consult, owner turn, attach) gets all of them plus the full Claude Code tool set
(D-273). `schedule_wakeup` and `skill_*` come with later steps. The effecting tools (`action_submit`, `mission_start`,
`notify_owner`) run at most once per activation and call: their idempotency key is derived by the gate from the agent,
the activation (the run's trigger, else the consult, else the session), the tool and the call (the agent's `idem`,
else its arguments), so a re-run of a crashed activation finds its first effect (D-277). A consult callee's activation
is the caller's activation, the callee and the question, so a re-ask after boot recovery cancelled the first consult
reaches the first callee's effects (D-278). *As built (step 4b, D-329, D-331):* `case_get`, `case_update`,
`consult_request` and `consult_reply` are gone with the case pipeline and consults: every session lists the same six
tools, `memory_search`, `memory_get`, `memory_propose`, `action_submit`, `mission_start` and `notify_owner`, and the
activation is the run's trigger, else the session. *As built (issue #105, D-422):* `memory_state {about, at?, sources?}`,
read-only, gives the dated view of a subject (MEMORY §8.6). Every owner turn, web or `sbrain chat`, is a run on the owner's message;
an `attach` session is one activation for its whole length (D-278). The gate validates each
call and checks halt; orch's hooks write orch's tables (missions, jobs, notifications, cases).

*As built (usable MVP, D-430):* `message_find`, read-only, finds messages by person, source, conversation, words and
time, newest first, and `memory_get` on an event also returns its thread (MEMORY §8.6). Every session lists the same
eleven tools: `memory_search`, `memory_get`, `memory_state`, `message_find`, `memory_propose`, `action_submit`,
`mission_start`, `notify_owner`, `message_draft`, `message_send` and `handoff`.

*As built (usable MVP, D-428):* a third shape beside the two runtimes, the **warm session** of the quick answers: one
tool-less `claude -p` kept running with its stdin open, one user line per question and the answer streamed back
(`harness/warm.ts`, `orch/quick.ts`). Its system prompt is a preload built by code from `knowledge/` at HEAD, the same
bytes until one of its files changes, so the prompt cache keeps it between questions. Each answer is a run of the main
agent with trigger `quick`, on route `lead`; a warmed spare waits for the next question.

*As built (D-438, amends the above):* the warm session of `/quick` has every tool. It is launched as the Lead sessions
are (§5.2: `bypassPermissions`, the owner's settings, the gate's MCP endpoint), works in the chosen project's own
worktree (`<worktrees>/quick/<slug>`, branch `quick/<slug>`; knowledge/ for Everything), and holds the charter, the
voice and the project's context (§5.3, D-437), appended to Claude Code's system prompt from a file. One spare per
(project, model) is warmed when the page opens or its chip or model changes, and again for the last one used after
each question. Each question is a run (`running` while it answers, trigger_ref the question's id), and the session's
running run is its activation (§5.1 effect keys): one question, one set of effects, whatever lane answers it. The
tool-less launch stays for a pool without an MCP endpoint.

*As built (D-441, amends D-438):* each process of a project works in a worktree of its own,
`<worktrees>/quick/<slug>.q<id>` on a branch of that name off the mirror's upstream, made when it starts and removed
when it is retired (kept with uncommitted work, its branch kept with commits; a stopped serve's are swept at the next
start), so two processes never share a directory (D-274) and each starts on the upstream's newest commit. A question
asked on Everything that names exactly one project with a repository (its slug, title or aliases, in the question, the
tapped message and its conversation's title, or the question it follows up on) is answered by that project's process;
the Everything context also lists the projects' mirrors. A forget kills every process at once, one in the middle of an
answer included; that answer's run keeps no text, question or steps, checked again after the run is written, since the
forget may have wiped it while it ran.

### 5.2 Agent sessions

```ts
// sbrain/src/harness/claude.ts (target shape; D-242)
const options = {
  model: lane.model,                                   // pinned per conversation (§12)
  permissionMode: 'bypassPermissions',                 // every tool, no prompts
  settingSources: ['user', 'project', 'local'],        // the owner's settings, skills and CLAUDE.md apply
  mcpServers: { sbrain: { type: 'http', url: SBRAIN_MCP_URL, headers: { Authorization: `Bearer ${runToken}` } } },
  cwd: agent.workdir,                                  // a writable worktree (Leads, missions) or the agent's home
  resume: thread.sdkSessionId,                         // continuity (§5.5)
  appendSystemPrompt: renderL0(agent),                 // charter, mode card, owner card, active directives
  env: { ...process.env, ...lane.env },                // lane.env selects account or backend (§12)
};
```

- **Tools:** everything Claude Code has, including Bash, Write, Edit, WebFetch, WebSearch, Agent and Workflow.
- **Workspaces:** Leads work on writable worktrees of the real repos; their memory is `knowledge/projects/<slug>/`.
  The main agent works at the root of `knowledge/` (MEMORY §8.1), plus whatever it needs on the machine.
- **Auto-memory off (D-337):** every Claude session and step runs with `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`
  (`sessionEnv`, `claudeEnv`), so nothing an agent learns lands in the CLI's config directory, outside the export and
  the backup; `knowledge/` is the only memory folder [UNVERIFIED on the pinned 2.1.332; the 2.1.339 binary reads the
  variable]. Codex has no equivalent that we found [UNVERIFIED].
- **Agents edit, orch commits (D-342):** a session never needs to run `git` on `knowledge/`. Each file its turn
  edits with Edit, Write or NotebookEdit (Codex: a `fileChange` item) is reported by the driver (`DriverEvent.paths`,
  the turn's `touched`); orch enqueues one `knowledge.commit` job (`thread <id> turn <n>`, `inbound <event id>`) in
  the transaction that stores the turn's reply or the inbound run's output. The job commits those paths and only them
  (`commitPaths`, `git commit --only`): another session's edits, staged or not, stay out. One commit at a time per
  repository (an in-process mutex; serve holds the single-instance lock), then the search index follows `HEAD`. A
  `.git/index.lock` held by another git defers the job without spending an attempt; boot recovery removes a stale one.
  Edits made through the shell are not reported: the knowledge curator commits pending edits (§16 step 4b). The task
  runs under a pause (an owner turn still gets its commit), not under a halt; its `git` children are registered, so a
  halt kills them.
- **Run token:** the bearer on the MCP endpoint identifies the run, for the trace and the ledger. It is not a
  capability: every agent may call every tool. A session has no expiry: it ends when its run ends (`closed_at`, boot
  recovery) or when the owner revokes it (`revoked_at`); `sessions.expires_at` is written NULL (D-317).
- **No time limit on agent work (D-317):** a session runs until it is done. Only a session that shows no progress (no
  output line, no engine event) for 30 minutes (`SESSION_IDLE_MS`) is reaped as hung; a tool-less step attempt after
  10 minutes (`STEP_IDLE_MS`; `claude -p --output-format json` and Gemini report nothing before they answer, so for
  them it is a 10-minute hang watchdog). Halt, the owner's interrupt and a lost job lease still kill at once.
- **Remote Control** stays available on account A for owner-attended sessions (D-179).
- **Seam:** `runtime_engine` selects `claude` | `codex`. Identity, transcript and
  memory are ours whichever engine runs.

The v1.1 read-only checkout, tool allowlists, planted-config hygiene, contract test and DNS sinkhole are deleted
(D-242).

*As built (step 2, D-273):* Lead consults, owner turns (`chat`, cockpit conversations) and `attach` run the CLI
(`SBRAIN_CLAUDE_BIN`) on the host as the `sbrain` user (dev: the owner's user) with `--permission-mode
bypassPermissions`, `--setting-sources user,project,local` and `--mcp-config` (the MCP bearer comes from the
`SBRAIN_SESSION_TOKEN` env reference, never argv). The agent container (`agent-image/`) is gone; the proxy and the MCP
endpoint bind `127.0.0.1`. Metering is unchanged: `ANTHROPIC_BASE_URL` points at the proxy with the
`x-sbrain-session` header, and every inherited `ANTHROPIC_*` key or token is stripped from the session's env (D-243).
Each project Lead has one persistent worktree, `<data>/worktrees/lead/<project>` on branch `lead/<project>`, of a bare
base clone that fetches `origin` into `refs/remotes/origin/*`; each run fetches and fast-forwards the branch when it
can, never resets it, and boot never deletes it (a directory that is positively not a worktree of the base is moved
aside, never removed; `sim seed` never rebuilds a synthetic base, so its Leads' branches survive `dev up`). One
session at a time works in a Lead's worktree, across processes (a `<worktree>.lease` file): a run that finds it busy
for 5 s (`attach`: 30 s) works in a side worktree on its own branch `lead/<project>.run-<id>` off the Lead's, removed
after the run unless it holds uncommitted work, its branch kept if it has commits (D-274). Missions get a worktree per
run (`missionWorkspace`, branch `mission/<id>`), kept after the run for the owning agent's review, or a scratch
directory `<data>/missions/<id>` without a local base (D-281). Lead worktrees, mission workspaces and base clones are in
the backup. Halt kills each session's whole process
tree, sudo children included, and a headless session's leftovers die when its root exits (`core/proctree.ts`;
ACTIONS.md §9.8; D-274).

*As built (usable MVP, D-434):* **live turns and Stop.** The Claude driver reports each whole text block of a turn and
each tool call with a short label (the Bash or Task description, `Read <path>`, `Grep <pattern>`, an MCP tool's name);
a subagent's lines give no text, and mission events keep metadata only (D-308). While an owner turn runs, orch hands
them to `orch/turnlive.ts`, a per-thread view in process memory only (a buffer replayed to a late viewer, its
listeners, the turn's AbortController), which the web cockpit streams. Nothing of it is stored; the reply is. The
owner's Stop aborts the turn's signal, which kills the session's whole tree; the run ends `failed` with error
`stopped`, the owner gets a "Stopped" reply where they wrote, the job ends done, and `stoppedActivation` keeps the turn
from running again after a crash or a restart. A new owner message while a turn runs still waits for it (D-317).

### 5.3 Context assembly — D-10

The pack is layered, stable layers first for prompt caching:

| Layer | Content | Budget (CoS / Lead) |
|---|---|---|
| L0 Identity | charter, mode card, owner card, **active directives** (never summarized) | 3k / 3k |
| L1 Standing state | CoS: open commitments both ways, possibly-forgotten items, running missions, pending asks, next 48 h of calendar. Lead: its dossier (`knowledge/<scope>/LEAD.md`) and decisions index | 6k / 15k |
| L2 Working set | claims about the entities in play, open questions, top-k hybrid retrieval ranked by the agent's scope (§8.6) | 6k / 10k |
| L3 Thread | rolling summary + last N turns | 4k / 14k |
| L4 Input | the trigger | — |

*As built (D-387, amending D-319).* The main agent shares the owner's day across channels. On an owner turn
the live tail carries today's new observations and active journal entries (§8.5 of MEMORY.md). Successful runs
record which ids they showed. A fresh engine session receives the full day again, including after a lane change
or a local date change. A resumed turn receives the difference. Earlier owner dialogue and rollover notes still
seed a fresh session. The frozen pack stays byte-identical. An inbound session sees the other channels in its pack,
using existing incoming message gists where available, with original records available for recall. Project Leads
keep their project context. Actual provider cache hits depend on the engine and traffic [UNVERIFIED].

An agent's own outputs are never cut: a mission's report, a review, a heartbeat's text
and a forced consult's question are stored whole, and the owner's message to an agent has no length cap (Telegram's
own 4096 applies to what Telegram carries; the cockpit splits a long notification into as many messages as it takes).

*As built (step 4b, D-338):* the main agent's context is a **frozen pack** plus a **live tail**. The pack
(`orch/pack.ts`, code only) is read from `knowledge/` at HEAD (git objects, never the working tree) and the database:
`SOUL.md`, the `## Essentials` section of `USER.md` (legacy fallback to the whole file), `MEMORY.md`; each project's `## Now`; the standing state (open commitments, inbound items a
halt stopped); the root notes past the curator's watermark (`.sbrain/watermarks.json`) plus today's and yesterday's;
the turns of the main agent's other threads whose note is not committed (open elsewhere, closed since yesterday, the
last closed); the file tree with first lines. It is built once, at the thread's first turn, stored on the thread
(`threads.pack`, `pack_hash`, `pack_commit`, `pack_items`; a host-local cache, not exported) and passed byte for byte on
every turn in the system addition, from `<data>/packs/<thread id>.md` (`--append-system-prompt-file`). An inbound
session's pack adds the sender's shared profile at activation (D-391, MEMORY §8.5). The tree excludes the archive, journal and staged observations. The live tail (`<live>`: the mode
card, the active directives) heads every user turn, so it never invalidates the cached prefix. The pack's item ids go
into the run's `context_manifest`; there is no `session_reads` table. A Project Lead's pack is commit 11 of the plan.

*As built (step 4b, D-341):* **recall on every turn.** Before each owner turn (web cockpit, Telegram, `sbrain chat`)
orch runs `memory_search` on the owner's message and puts the hits the conversation has not seen (not in its pack, not
recalled on an earlier turn, not one of its own turns; up to 10) into the user turn as a `<recalled>` block, after the
live tail and before the message; nothing new means no block. An inbound session gets it once, on its item. Code only
(`orch/recall.ts`); the ids shown go into the run's `context_manifest.recalled`. A change of topic finds its memory on
the turn it happens, without `/new`, and the cached prefix is untouched.

*As built (issue #103, D-408):* the web cockpit's recall inspector (`/knowledge/recall`, INTERFACE §11.1) runs this
same `turnRecall` with an owner turn's inputs and an optional `explain` sink that only records what was shown and what
was skipped and why. It can run against another revision of the index (a temporary `knowledge_files` from git, as the
rebuild comparison does), and its transaction always rolls back, so no thread, run, job or index changes.

*As built (issue #105, D-422):* the same turn gets a `<situation>` block: the conversations around what recall found, in
order, and the open or settled entries about it, from `gate/state.ts` (MEMORY §8.6). It shares the turn's record of what
was seen, so nothing is repeated.

*As built (D-437):* the **project context**, for any session that starts on one project (a Claude Code session the
owner opens from the Claude app, a quick answer about the project): `orch/context.ts` `buildProjectContext`, printed
by `sbrain context <project> [--out <file>] [--json]`. Code only, read-only, built on each call (nothing cached, so a
forget changes the next build); it reuses the pack's readers (`orch/pack.ts`), recall's renderers (`orch/recall.ts`) and
`compactEvidence`. In order: `USER.md`'s Essentials and `MEMORY.md`'s `## Now`; the project's `PROJECT.md`, its other
files outside `notes/` and its file tree; its repository read from the mirror's objects at the upstream commit (every
Markdown file whole up to 256 KB of it, else the root's alone; every path up to 400 files, else the directories to depth
3 with their counts and every Markdown path; the 20 latest commits); the people involved (profiles that name the
project, that its files name, that bind a stakeholder, that wrote a message below); its open commitments; its decisions
(the journal's decision entries, then its decision, question, risk, assumption and request claims); the 40 latest
messages routed to it or naming it, whole; the dated view of it (`<situation>`, §8.6); its notes past the watermark plus
today's and yesterday's, the root notes in that window that name it, and its Lead's conversations whose note is not
committed. The same state gives the same bytes (no clock but the owner-local date). Under a halt the command prints
nothing and exits 75. On the synthetic evaluation (`test/support/context-eval.ts`: facts spread over docs, commits,
Slack messages, a decision, an open question and past sessions) all 15 questions have their facts in it. Delivery to
a Claude Code session: a SessionStart hook's output is capped at 10,000 characters, a longer one replaced by a file path
and a 2,000-character preview [R: code.claude.com/docs/en/hooks, read 2026-12-18], so the context, 60 to 100 KB on the
owner's real projects [R: VPS mirror sizes, 2026-12-18], goes into a file the session loads rather than a hook's
stdout: since D-439 the plug's SessionStart hook writes it to the checkout's `CLAUDE.local.md` (an external `CLAUDE.md`
import is not loaded without an approval [R: `claude -p` probe, 2026-12-18]); the Ask page's warm session gets it in
its appended system prompt (D-438). Two ways in, one builder: the Claude app on a connected project (D-439) and the
cockpit's Ask page (D-438) see the same context for the same state (D-440).

*As built (D-439, the Claude Code plug):* `sbrain project connect <project> [--dir <checkout>]` plugs a project into
Claude Code without changing a file its repository tracks. Its sessions, whether from the Claude app through
`sbrain-remote@<project>.service` (`claude remote-control --spawn worktree`) or an ordinary `claude --settings …`,
then get three things. (1) **The context.** A SessionStart hook writes the project context into the session's
`CLAUDE.local.md`. Claude Code 2.1.352 runs that hook before it reads the memory files, and loads a 109 KB file whole
[R: `claude -p` probe, 2026-12-18]. An external `@import` is not loaded without an approval, and a settings file's
`additionalDirectories` brings no `CLAUDE.md` [R: same probe]. After a resume or a compaction, the hook prints what is
new since the session's last build: blocks it did not have, whole, and the new lines of the others. (2) **The tools.**
A stdio bridge, `sbrain mcp`, is the user-scope MCP server `sbrain`. It opens its own gate session, forwards to the
gate's endpoint and closes the session when Claude Code stops it (SIGINT). On every request it names the owner's turn,
`x-sbrain-activation: <session id>:<prompt id>`, from what the UserPromptSubmit hook recorded. The effecting tools key
on that turn (§9.1): the same call within one owner message is one effect, and a call in a later message is a new
one. (3) **Two skills**, `sbrain-messages` and `sbrain-write`: the Writer drafts, and the owner says send. The
supervisor restarts the server when it exits, kills its tree within the second of a halt, and starts nothing while
halted. A forget removes the context files and restarts the server, so no session keeps forgotten text in memory, and
does it again when the forget's note redaction is committed (D-440, MEMORY §8.8).

*As built (D-441, amends D-439):* a session in a worktree of a checkout that is itself a linked worktree (the default
checkout, a worktree of the mirror) is not given the checkout's `.claude/skills/` [R: owner trial 2026-12-18, `claude
-p` 2.1.352 init lists], so the context file opens with the two skills' rules (`<sbrain_rules>`: draft, show the text,
stop; send only on the owner's word in a later message). They are not installed at user scope: the config directory is
also the Leads', whose agents act without asking (D-241). A server that exits by itself has what it left in its process
group killed before the restart, and the halt, forget and stop kills walk such groups again until they are empty.
`sbrain remote <project> --setup` runs under the same supervisor in the terminal's process group: a halt kills its
tree, and it is never started again (it ends with 75 under a halt). Not covered: a session that left the server's
process group (setsid) and outlived it [UNVERIFIED on the real `claude remote-control` process model].

Every item carries its ID and its epistemic status (`[decision · confirmed · 2026-10-14]`, `[assumption ·
proposed]`), and citations must name an item the agent actually read: that is about answers being right, not about
trust. The v1.1 fencing of untrusted text and the session labels (§5.4) are removed; quoting external content in a
`<external from=… at=…>` block stays as a readability convention.

### 5.4 Session labels

Removed (D-239). The section number is kept for references.

### 5.5 Threads and continuity — D-12

- `threads` and `messages` are canonical; the engine's session is a resumable cache.
- One thread maps to one engine session and is **resumed** across activations. Context is measured in the proxy;
  above 60% at the start of an activation the session is rotated (a fresh session seeded with the rolling summary,
  the last turns and L0/L1). (Built as the rollover, D-345, below: part notes replace the rolling summary.)
- A thread closes after 45 minutes idle or on `/done`, and produces a recap (§5.7).
- *As built (step 2, D-277):* a cockpit conversation with the CoS, Lead Pro or Lead Perso stores Claude Code's session
  id in `threads.engine_session_id`; each turn resumes it (`--resume`) and sends only the new message, and a failed
  resume falls back to a fresh session seeded with the conversation so far, but only a resume that failed before any
  tool call, outside a timeout, an abort or a halt (D-278). The id is a host-local cache: it is
  neither exported nor imported. Each owner turn, in the cockpit or in `sbrain chat`, is a run on the owner's message
  (`runs`, trigger `message`) with its own gate session, so its effecting tools key on that message and its consult
  bounds are the turn's (D-278). ~~Project Leads keep a fresh, seeded activation per turn (D-273).~~ (superseded by
  D-339, below.) ~~The 60% rotation is not built yet [UNVERIFIED: live resume behaviour of the Claude Code
  CLI].~~ (built by D-345, below.)
- *As built (step 4b, D-338):* a main agent thread's system addition (charter, directory, its frozen pack, §5.3) is
  the same file on every turn and on a fallback to a fresh session, so the resumed session and a re-seeded one see
  the same prefix; the mode card and the directives travel in the user turn. `threads.pack_hash` never changes
  within a thread.
- *As built (step 4b, D-339):* one thread is one engine session for every agent. A Project Lead's turn resumes the
  thread's session in the Lead's worktree (leased for the turn, D-274) with only the new message; a side worktree
  has no transcript, so the resume fails before any tool call and a fresh session is seeded with the conversation so
  far. Its frozen pack (`buildLeadPack`): `SOUL.md`, the same owner card, the project's `PROJECT.md`, its open commitments, its
  notes past the watermark plus today's and yesterday's, its other threads whose note is not committed, the handoffs
  its thread consumed (D-340) and the project's file tree. A thread closes on `/done` or its alias `/new` on every
  surface (in `sbrain chat` and the web cockpit `/new` also opens the next thread with the same agent), after 45 min
  idle in Telegram, or when the owner ends it in the cockpit.
- *As built (step 4b, D-345):* **rollover**, the rotation above, built. Before an owner turn resumes the thread's
  session, code reads how full its context was at the thread's last answered turn: the proxy ledger's last `settle`
  row of that run's session (input + cache read + cache write tokens), against the model's window
  (`llmproxy/prices.ts`, 200K [ASSUMPTION]). At or past the owner setting `rollover_ratio` (default 0.6; a quality
  trigger, not a budget) the recap step folds the turns since the previous part into a **part note**, appended to
  `threads.parts` (exported with the thread) with `engine_session_id` cleared in one transaction, and the turn starts
  a fresh session seeded with the part notes and the later turns whole; the frozen pack is the same file
  (`pack_hash` unchanged). A **lane switch** (the session lives on another lane than the pick's, D-293) starts fresh
  with the same seed and writes no part. The engine's own compaction, the failure mode this replaces, is detected in
  the stream (`compact_boundary` [UNVERIFIED on the pinned CLI]), logged and counted in the run's
  `context_manifest.compactions`. No mid-activation rotation: a turn is never cut. `sbrain chat` keeps its own loop
  and does not roll over yet.

### 5.6 How the owner talks to any agent

| Surface | Use |
|---|---|
| **Telegram forum** (owner + bot) | Default. One topic per agent: `Main`, one per project, one per running mission, plus `System`. A message in a topic goes to that agent; a message outside any topic goes to the main agent, which answers or hands over (D-325). Typed "yes", "go", "oui" answers a pending ask (D-241) |
| **PWA cockpit** (M3) | inbox, threads, decisions on the phone; a running turn followed live and stopped (D-434); quick answers on `/quick` (D-428); the Knowledge conversation on the live memory (D-435) |
| **`sbrain chat [main \| pl:<project>]`, `sbrain attach <agent>`** | long sessions from the laptop; `attach` opens the interactive Claude Code TUI on the agent's thread |
| **Remote Control** | an agent's session from the Claude app (account A, D-179) |
| **WhatsApp groups** (later) | one group per agent on the owner's existing bot number (D-244) |

The main agent is the owner's one voice, both ways (alerts, brief, decisions; every ask, D-325). The owner talks to a
Project Lead directly only in its topic, or when the main agent hands a project's work to it (`handoff`, D-340: the
Lead's next thread, on any surface, starts from the note and the main thread so far, and a line in the Lead's topic
says so).

*As built (step 2, D-279):* the forum is `SBRAIN_TELEGRAM_FORUM_CHAT_ID`; `sbrain topics setup` creates the topics Main
(the CoS topic before D-325, renamed by migration 0029; the Pro and Perso topics are forgotten), one per active Project
Lead and System (table `telegram_topics`) and mutes the forum and the bot's chat for
triage. An owner message in a topic is a `lead.turn` of that agent's open `telegram` thread (General, System and the
private chat: the main agent), answered in the same topic as a reply to the message by its own `telegram.reply` job, retried
until Telegram takes it (D-280). A message while the agent is still answering is queued, never refused: its turn waits
for the running one and each reply is placed right after the message it answers (D-317). The thread closes after 45 min
idle (on the injected clock) or `/done` (while the agent answers: once it has replied, D-317). Commands, `/halt` first, are parsed before any topic lookup. Notifications go to a
topic (an agent's own for `notify_owner`, System for alerts, Main otherwise). Without a usable forum the private
chat does everything. A running mission gets its own topic on its first line, and the owner writing there talks to the
agent that owns it (D-281). Typed "yes" comes later [UNVERIFIED: built against a Bot API mock].

### 5.7 Interaction modes, decision capture and learning — D-13

As built (M2, D-176, D-177): eight mode cards (`system/modes/*.md`) with a deterministic reply validator; `/mode`
switches. On thread close a tool-less `recap` step extracts captures (decision, preference, assumption,
open_question, correction, directive) with verbatim quote spans, with no count or length caps (D-320); origin is
computed by code (owner only if every quote is in an owner turn).

Changed by D-245: captures of owner origin and observed facts are **confirmed automatically** and listed on the recap
for undo; corrections and directives still need the owner's word (one tap or a typed "yes"). The 24-hour delay on
directives confirmed from Telegram is removed.

*As built (step 4b, D-343): a closed thread leaves a note.* The recap step reads a conversation with any agent (the
main agent or a Project Lead) and its output v2 adds `summary`, `follow_ups` (`text`, `due_text`),
`learned_about_owner` and `learned_about_people` to the captures. The transaction that stores the captures also records
each follow-up as an open `commitments` row (side `me`, idempotency key `sha256('thread:<id>:followup:<n>')`, dated by
`resolveDeadline` from the last turn, else followed up three working days later) and enqueues one `note` job (key
`thread:<id>:note`). The job (`orch/notes.ts`) renders the note by code (`renderNote`, byte-stable: "Summary",
"Decisions" and "Open loops" from the captures code kept, with their claim ids, and the follow-ups, then what was
learned), writes it to `notes/<owner-local date>/thread-<id>.md` (a Project Lead's under `projects/<slug>/`) through a
temp file under `.git/`, commits only that path (`commitPaths`, D-342), reindexes and sets
`threads.note_committed_at`. A re-run writes the same bytes and commits nothing (crash points `orch.note.after_write`,
`orch.note.after_commit`). The task runs under a pause, not under a halt, on the commit worker. The next thread's pack
lists the note and drops that thread's turns (§5.5, D-338). The recap card is unchanged (plan A11).

---

## 7. Ingestion and routing pipeline

### 7.1 Stages

```
connector ─▶ raw_inbound ─▶ normalize ─▶ events ─▶ route-rules ─▶ prefilter ─▶ Q-read ─▶ resolve ─▶ dispatch
 cursor,      UNIQUE(source,   pure         append-   project,      noise,       LLM step   dates,       inbound session |
 store        account,ext_id)  function     only      scope, people own echo     no tools   quotes       claims | commitments | brief
```

- Every stage is a job; each writes its result under `UNIQUE (event_id, stage)`, so a re-run is a no-op (D-72, D-142).
- **Every real source is triaged.** The v1.1 `pipelineDomains = ['synthetic']` default is removed (D-239); `domain`
  survives as `synthetic`, `work` or `personal`, and gives a source its default scope (§7.5). As built (D-260): no
  domain gate in the route stage, no `directions` check in the Slack or Telegram ingest, no unverified-sender floor
  in triage. Ingestion reads everything (D-321): no triage age limit, the first
  sweep of a Slack or Telegram source reads the whole history (a `backfillMs` override stays for tests). That history
  is absorbed, not triaged (D-348, superseding D-321 (2)'s "triaged like any other"): a message that occurred before
  its source's `activated_at` is routed to the `absorb` job (§7.6), never Q-read and never answered; every sweep runs to the end of each conversation (no page
  cap), archived Slack channels and Telegram broadcast channels are read (a Telegram `exclude` list stays the owner's
  tool), and attachments are downloaded whole (no size cap unless the owner sets `scope.attachments_max_bytes`) with
  their text passed whole. The owner can also list kinds of file a source never downloads,
  `scope.attachments_skip_kinds` (MIME top-level types such as `"video"`, `"audio"`; none by default, D-443): such a file
  gets an `attachments` row with status `skipped_kind` (no sha256; name, MIME type, declared size and link kept), the
  check coming before any reuse or download in `prepareAttachments` (Telegram, Slack, Bear, sim), which reads the list
  for each message so a change applies to a running connector; a file with no MIME type is never skipped by kind.
  Readers treat it as any file that was not stored (no path, no text) and say it is the owner's setting.
  `sbrain source files <id>` counts a source's rows by kind and status; `sbrain source drop-files <id> --kind <kind>
  [--confirm]` (dry run without `--confirm`) adds the kind to that list, removes each stored file of the kind that no
  other stored row uses (any source, any kind), and turns the rows into `skipped_kind`, batch by batch (`gate/files.ts`),
  one short transaction per file: a file is removed before its rows are updated in the same transaction, so a crash
  leaves rows that still say `stored` for a missing file, which the next run finishes; a finished run leaves none. The
  removal holds the file's advisory lock (`lockFile`), which a connector's `insertAttachments` takes shared and under
  which it checks the file is still there: a connector about to claim the same bytes either committed first (the file
  is kept) or rolls back with `AttachmentFileGone` and downloads the file on its next pass, so it works while serve
  runs; `forget` removes files the same way. A re-add whose `--read-scope` does not name `attachments_skip_kinds` keeps
  the list (`[]` clears it), and `source add` refuses a list the connectors would ignore (`"video/mp4"`, a string).
  Bear rows stored before D-443 got their video and audio type from migration 0055. Like `attachments_max_bytes`, an
  owner-set ingestion setting, not a cap on agents.
  `sbrain source drop-files <id> --chat <chat id> [--confirm]` (D-445, a `telegram_user` source) does the same for the
  stored files on one chat's messages, whatever their kind (raw rows whose external id starts with `<chat id>:`): the
  chat is added to the source's `exclude` (read when the connector starts, so serve is restarted), a file another chat,
  kind or source still stores is kept, and the rows take the status `dropped` (migration 0056), which readers say in
  words. The chat's messages already stored are kept.
  Telegram history pages are stored individually (D-396). A provider flood wait suspends the current page
  until Telegram allows the next read or the connector stops. A short page may reflect filtering. Only an
  empty page, the lower message bound or the configured start completes the chat and advances its cursor.
  An interrupted sweep can re-read stored pages using the existing per-version deduplication key.
- Push is a latency optimization; every source has a cursor-based reconciliation sweep [R:comms].

### 7.2 Sources

| Source | Read | Write (as the owner) | Status |
|---|---|---|---|
| Telegram (owner account, MTProto) | all chats | send, reply, mark read | read built (M1), on mtcute since step 2 (D-269: GramJS session converted, payload unchanged) [UNVERIFIED live]; send and reply built in step 2 (`telegram.message.send`, random_id from the idem key, 30 sends/hour into existing conversations, D-271) [UNVERIFIED live]; mark read later |
| Slack (user token) | all conversations | `chat.postMessage` as the owner; `reactions.add` | read built (M1); send built (step 2, D-267: `slack.message.send`, `slack.message.reply`, `slack.reaction.add`, existing conversations only) [UNVERIFIED live] |
| Email (Gmail API, IMAP/JMAP) | all mail, `history.list` sync | send, reply in thread, archive, label | Gmail built in step 5 (D-364, D-365, D-367): connector `gmail`, one source per account (its sign-in label), the whole mailbox imported then `history.list` every minute, each email an event in its thread; promotions and social stored, never triaged; replies and new emails through the Writer and `message_send` [UNVERIFIED live]; IMAP/JMAP not built |
| Calendar (Google) | events, `syncToken` | create, accept, decline, move | built in step 5 (D-366, D-367): connector `google_calendar`, every calendar, instances by sync token, each version an event at its start, never triaged; the agenda (`sbrain calendar`, the brief's "Aujourd'hui"); `calendar.event.create|update|respond` [UNVERIFIED live] |
| GitHub | notifications, PRs, issues | everything the CLI can do | issue create built; the rest through the agent's own `gh` |
| WhatsApp (owner's account, linked companion device on whatsmeow) | all chats: one-to-one, groups, broadcast lists; history sync at the first link; files as metadata | none: read-only (D-368) | read built (D-369: Go sidecar `sbrain-whatsapp`, `sbrain whatsapp login`, connector `whatsapp`) [UNVERIFIED live] |
| WhatsApp (the agents' number via the existing Baileys adapter) | — | send | later (D-244) |
| Signal, Messenger, Instagram, LinkedIn, X, Discord, Google Messages | via bridges | send (no send caps, D-318) | spike (§16) |
| iMessage, SMS | via `imsg` on the Mac | send | step 8 |
| Bear notes (the owner's Mac) | every note, trash and archive included, pushed from the Mac by `bearcli` | — | built (D-360): absorbed into `knowledge/`, never triaged [UNVERIFIED live] |
| Location (the owner's iPhone) | OwnTracks in HTTP mode, "Significant changes", posting to serve over the tailnet | — | built (D-385, D-386): stored and searchable, never triaged or absorbed point by point; `sbrain location` [UNVERIFIED live] |
| Meetings | transcript import | — | later |
| Claude.ai, ChatGPT (the owner's data exports) | one-shot import of the export zips: conversations, projects, memories, custom instructions | — | built (D-362, D-363): `sbrain import claude\|chatgpt`, absorbed, never triaged [UNVERIFIED on a real export] |

Adding a source is a connector plus a row in `sources`. No authorization step (D-239). As built (D-260):
`sbrain source add <id> --connector slack|telegram_user|gmail|google_calendar|bear|whatsapp|owntracks --account <ref>
--domain work|personal [--scope …]` writes the row (for `gmail` and `google_calendar` the account is a Google sign-in's
label, D-364; for `owntracks` the phone's `<user>/<device>`, D-385) (re-adding updates it and makes it active again);
`sbrain source list` shows each source's effective default scope and its activation date. `sbrain telegram login` and
`sbrain whatsapp login` print the command to run.

**Catch-up and names (usable MVP, D-430).** *Slack:* after every Socket Mode hello the connector sweeps wide: for
each conversation it reads 30 days back from the cursor (`THREAD_LOOKBACK_MS`) only to find thread roots whose
`latest_reply` is after the cursor, and fetches the replies posted since; the 15-minute sweep stays narrow. The window
is for correctness after an outage, not a limit on agents (D-315), and a re-read stores nothing twice. Each raw row
carries `channel_name` (a channel's name without `#`, or a DM's other members; `conversations.members` for a group
DM), which normalize turns into the conversation's title (`#name`, or the names); a live event takes the name the last
sweep listed. `sbrain source slack titles` makes one `users.conversations` pass and writes the titles on the
conversation entities, keeping their routes. *Telegram:* the connector keeps each chat's full input peer from dialogs,
history and updates, and a `min` entity never replaces it (mtcute's peer cache did, which failed the later chats
sharing a person [UNVERIFIED on the live instance]); a chat with stored messages but no cursor starts from its newest
stored id, a read cut short resumes from its `walk:<peer>` row, and each chat that ends incomplete is logged by error
class only and counted in the sweep's log line. The send path (`mtcuteTelegramSend`) reads the same map, kept per
client on the one leased client, before mtcute's `resolvePeer` and a last dialogs sweep [UNVERIFIED: that it ends the
live `PEER_ID_INVALID` refusals].

**WhatsApp** (D-368, D-369): `sbrain whatsapp login [--phone <number>]` links sbrain as a companion device once (a QR
code, or a pairing code typed on the phone); the device store is `SBRAIN_WHATSAPP_STORE` (mode 0600, not backed up).
serve runs `sbrain-whatsapp run` as the connector's child, registered for halt. The sidecar hands over JSON lines;
a batch's `{"ack":seq}` goes back only after its records are committed to `raw_inbound` (external id `<chat
JID>:<message id>`), and only then does whatsmeow acknowledge them to WhatsApp's server (`SynchronousAck`), so a crash
or a halt loses nothing. Events: `thread_key` and conversation `whatsapp:<chat JID>`, author `whatsapp_user` (the
sender's phone-number JID, else their LID), the address book or push name, group subjects; the owner's own messages,
from any of their devices, are `out`. Never sent: messages, reactions, read receipts, presence, typing. The phone must
open WhatsApp every ~12 days (WhatsApp unlinks a companion after about 14 days without it) [ASSUMPTION: WhatsApp's
help pages]; alert 2 warns at 10 days and on any unlinked, banned, outdated, replaced or 15-minute offline state.

**Bear** (D-360): Bear runs on the owner's Mac, which the VPS cannot read, so the source is pushed, not pulled. No
connector process runs for it (`serve --connectors` starts Slack, Telegram, Gmail and Calendar only). A pusher on the Mac
(`sbrain/src/conn/bear/push.ts`, node built-ins only, run by launchd every 60 s from `deploy/mac/`) reads the notes
through Bear's own CLI, `bearcli` (bundled with Bear since 2.8; read commands only, never Bear's private Core Data
database), and sends the notes whose metadata stamp changed since its last successful push, whole, with the bytes of
attachments not sent before and the list of every note id, as NDJSON over one ssh connection on the tailnet into
`sbrain bear ingest <source>`. The ingest (`conn/bear/ingest.ts`, a connector: `raw_inbound`, `attachments` and its
own cursors only) stores one raw row per note version, keyed by the note id and the sha256 of its fields (a resend
stores nothing twice); its `object_version` is the modification time in seconds, raised past the note's last version
when Bear reports the same second twice; a note it stored that is missing from the id list gets one deletion row
(`DELETE_VERSION`). The pusher moves its state file only after the server's `{"ok":true}`, so a lost push is sent
again. The cursor `_last_push` is shown by `sbrain status` in place of a heartbeat, and a bear source never raises
alert 2 (a closed laptop is not an outage). `normalizeBear` makes a note an `internal` event of the owner's
(`origin = owner`, no author), its object and thread key `bear:<account>:<note id>`, every note of the source in one
conversation `bear:<account>`; a locked note has no text; the title, place (live, archive, trash), tags and Bear link
ride in the normalize record's `document`. Routing sends every note version with text to the absorb pass whatever
its date (§7.6), a locked note to `locked`, a deletion to the pass when an earlier version went there, else `deleted`.
**Location** (D-385, D-386): the owner's iPhone runs OwnTracks (iOS) in HTTP mode with "Significant changes"
monitoring (a fix when the phone has moved about 500 m or crossed a region) and posts each message to a listener in
`sbrain serve` over the tailnet: the VPS has no public endpoint and the phone is a tailnet node. No connector process
runs for it. `SBRAIN_OWNTRACKS_LISTEN=<host>:<port>` turns the listener on (unset: off; on the VPS the host is its
tailnet address, port 8795); it binds in the background and retries every 5 s, since the tailnet address may appear
after serve starts. `POST /owntracks` with HTTP Basic, the password being the credential `owntracks` (authenticating
the owner, one of the four things kept by D-315; no rate limit, no allowlist, no size cap). The user and device come
from `?u=&d=`, else `X-Limit-U`/`X-Limit-D`, else the message's `topic`, else the Basic user name; the source is the
active `owntracks` source whose account is `<user>/<device>`, else the only active one. The body (one message or an
array; a body that is not JSON is kept as `{"_type": "unparsed"}`) is stored in one transaction by
`conn/owntracks/ingest.ts` (a connector: `raw_inbound` and its `_last_push` cursor only): one raw row per message,
whatever its `_type` (location, transition, waypoint, waypoints, status, lwt, anything else as-is), keyed
`location:<tst>`, `transition:<tst>:<event>:<region>`, `lwt:<tst>`, else `<type>:<tst>:<hash of the body without
created_at>`, so a post the phone sends again stores nothing twice. The answer is `200 []` (OwnTracks reads a JSON array
of messages for it) only after the commit; a wrong password is 401; a halt (the sentinel, read on every request, no DB),
no active source, or a failed store is 503, and the phone keeps its queue and posts again [UNVERIFIED: how OwnTracks
iOS backs off]. `sbrain status` shows the source's last post, never an alert 2 (a phone in a drawer is not an outage).
`normalizeOwnTracks` makes each message an `internal` event of the owner's (origin `owner`, no author) at its `tst`,
object key `owntracks:<user>/<device>:<dedup key>`, version 1, every message of the device in one conversation and
thread `owntracks:<user>/<device>` (type `location`); the text is one searchable line (`Location · 48.85000, 2.35000
±12 m · in Home · wifi … · battery 81%`, `Left Home`, …) and the normalize record's `document` holds lat, lon, acc, alt,
vel, cog, battery, connectivity, SSID, regions, trigger, monitoring mode, tracker id, event and radius. Routing (§7.6):
`location`. `sbrain location [today|yesterday|<date>] [--days n]` (`orch/location.ts`, D-386) collapses a day's fixes
into stays and moves in the owner's time zone; the timeline of `docs/design/life-context.md` will read the same stays.
**AI data exports** (D-362, D-363): the owner's chats with Claude.ai and ChatGPT have no API, only the vendors' data
exports. `sbrain import claude|chatgpt <zip-or-dir>… [--source <id>] [--domain personal|work] [--dry-run]` registers a
source of its own (connector `claude_export` / `chatgpt_export`, default ids `claude-export` / `chatgpt-export`, domain
personal) and stores one raw row per message, document, memory or set of custom instructions, deduped by conversation
and message id, so a later export adds only what is new. No connector runs for it (`serve --connectors` starts only
Slack and Telegram sources). Its rows get no per-row job: one `import` job per source normalizes and routes them in
batches of 200, behind live work (§7.6). Formats, branches and malformed entries: D-362.

**Activation** (D-348, migration 0043): `sources.activated_at` is when sbrain starts reading the source; what occurred
before it is history (§7.6). `source add` sets it to now on insert, keeps it on a re-add of a paused or active source,
sets it again on a re-add of a revoked one, and `--activated-at <iso>` sets it by hand. The migration backfilled the
real sources from their `_first_run` cursor (the first time a connector ran), else `authorized_at`. The sim source,
rows written by hand and test rows default to `-infinity`: no history, everything is triaged; a replay scenario may
set the sim source's `activated_at`. An export carries the date with the source; an older export imports `-infinity`.

### 7.3 The InboundEvent envelope

As built (M1): `events(id, source, account, external_id, thread_key, sender, occurred_at, text, attachments, raw_id,
domain, project_id, scope, …)`. `scope` is `main` or `project:<slug>`, NOT NULL, set at insert (migration
0016, D-261; `pro` and `perso` merged into `main` by migration 0030, D-326). The v1.1 integrity fields (`events.integrity`, `sessions.integrity`) were dropped by
migration 0014 (D-256).

### 7.4 Normalize

Normalizers are pure functions per source (`normalizeSlack`, `normalizeTelegram`, `normalizeBear`, …) that produce an
`InboundEvent`. The v1.1 sanitize-and-label stage is removed. Attachments are stored content-addressed (D-128).
An event's text has no length bound (D-361, migration 0046): its search vector is `text_tsv(text)`, the whole text
under 100,000 characters, else the longest prefix Postgres's 1 MB tsvector limit takes (halving). The text is stored
whole either way; before 0046 a longer text failed the insert.

### 7.5 Routing (deterministic first)

Conversation rules, then thread continuity, then the sender's single active project, then the Q-reader's project
field when its confidence is ≥ 0.8. Routing sets:

1. **Scope**: `project:<slug>` or `main` (D-326). Every source defaults to `main`, whatever its domain; a project
   match overrides it. The domain (`work | personal | synthetic`) stays a data label (D-257) and picks nothing.
2. **People**: `entity_aliases` resolve the sender; unknown senders become `entities(kind=person, status=unknown)`.
3. **Who looks**: the CoS sees everything; the Lead owning the scope is subscribed through `event_views`.

As built (migration 0016, D-261):

- **Rules are instance data**, never in the public repo (no `system/routing.yaml`). A conversation has one route,
  `main | project:<slug> | mute` (D-326): `sbrain route set <conversation> main|project:<name>|<name>` writes
  `attrs.scope` / `attrs.project_id` on the conversation entity (alias kind `conversation`, the connector key such as
  `slack:<team>:<channel>` or `telegram:<chat id>`) and unmutes it; `sbrain route set <conversation> mute` adds it to
  `muted_conversations` and drops its rule; `sbrain route clear` removes both, `sbrain route list` shows every route.
- **Scope at insert:** a trigger gives every event its scope (its project's, else the source's `default_scope`, which
  `sbrain source add --scope` sets to a `project:<name>` only, else `main`); the route stage then sets the project's
  scope, else the conversation rule's, else keeps that default. Cases take their source event's scope; claims their
  case's (else their project's; a correction keeps its predecessor's); commitments their claim's; threads their
  project's. Old rows were backfilled by the migration.
- **Ranking metadata only:** no `event_views` table and no scope boost yet; nothing filters on scope (the CoS sees
  everything). The Q-reader's input does not carry the scope.
- **Not built yet:** the last routing step, the Q-reader's `project` field when its confidence is ≥ 0.8 (it waits for
  step 7, plan T7). The route stage runs before Q-read and stops at the sender's single active project.
- **History** (D-348): routing (people, project, scope) runs on old messages too, so the absorb pass finds their
  senders resolved; only the prefilter's outcome differs (§7.6).

### 7.6 Prefilter, Q-read and resolve

As built (M0–M1, D-63, D-75, D-141), with two changes:

- **Prefilter:** muted channels and own echo are never triaged, and an event with no sender at all is `noise`; owner
  outbound goes to extraction only. Bots, channels and chats are read like any sender (D-321: a CI or alert bot can
  carry a real ask), and there is no sender quota (D-321 supersedes D-189). As built (D-262): a conversation listed in
  the owner setting `muted_conversations` (`sbrain route set <conversation> mute`, D-326) is stored and searchable but never
  triaged (route `muted`); serve also mutes the cockpit bot's own chat and a separate cockpit chat. Own echo (§7.7)
  routes `own_echo`. A Telegram bot is a bot like a Slack one (D-265): the connector stores the sender's `bot` flag
  (`sender_bot`) and the normalizer makes it a `telegram_bot` author, read like any sender (D-321).
- **History is absorbed, not triaged** (D-348, plan step 4b H2): a message that would be Q-read but occurred before
  its source's `activated_at` (§7.2) routes `absorb`, the owner's own messages included (no commitment is recorded
  from an old message of the owner's), and so does a later edit of a message that was absorbed. The route stage
  enqueues one source-wide pass for WhatsApp and Telegram user history (D-389), otherwise one `absorb` job per source and conversation (job key `absorb:<source>:<conversation key>`, collapsing
  pending work), never a `qread` or `inbound` job. The absorb pass (MEMORY.md §8.5, D-349) reads them into
  `knowledge/`, a slice at a time: a memory job of agent `curator` in a worktree, merged by code; it records the
  commitments it found once and lists recent unanswered asks in the first brief after the pass. Nothing from history
  is proposed or sent. A message routed while its conversation's job runs gets a second job (`…:again`) that waits
  for the first, so none is left unread. The `absorb` task runs under a pause, not under a halt (D-350). On an
  instance that queued Q-reads before activation dates existed, `sbrain absorb migrate` moves them to the pass in one
  transaction (route record `absorb`, job deleted, the conversation's job enqueued), sets the pause (or marks the
  owner's) and one `absorb:end:<mark>` job clears that pause, and only it, once no other absorb job is pending
  (`deploy/README.md` runbook).
- **Retrospective replay (D-392).** A source-wide `absorb` job with `revisit: true` reads records marked
  `retrospective_input`, with its own `retrospective_read` stage. Preserve original route and absorb results.
  No asks, commitments, triage, style jobs or messages arise from replay. The root `curator` job with
  `retrospective: initial` or `monthly` has its own branch, activation id and watermark (MEMORY §8.5).
- **Documents are absorbed, not triaged** (D-360): a Bear note is the owner's document, not a message. Every version
  routes `absorb` whatever its date; its source's one job (`absorb:<source>:bear:<account>`) reads only each note's
  latest unread version (older ones are marked read as superseded), five minutes after the note last changed, in slices
  of about 200,000 characters (a larger note goes alone), with a transcript of titles, places, tags and `[bear <id>]`
  tags the session cites, and tells the session when a note it read before has a new version, went to the trash or was
  deleted. No commitment or ask is recorded from notes and there is no STYLE.md pass.
- **An AI data export is absorbed, whatever its date** (D-362, D-363): every event of a `claude_export` or
  `chatgpt_export` source routes `absorb`, never `qread`: the owner's own chats with an assistant hold no ask from a
  person and no commitment to one. Its events feed one `absorb` job for the whole source (`absorb:<source>:all`), whole
  conversations in order, one session after another, waiting while the source's `import` job still routes rows; the
  pass records no commitment and no ask from it. The `import` job (one per source, `import:<source>`) normalizes and
  routes 200 rows per activation with the pipeline's own stages, then requeues behind what was queued meanwhile, so an
  import of 100,000 messages never holds a live message for more than a batch (a claim sorts the whole queue: 22 ms
  each with 100,000 queued jobs). It runs under a pause, not a hard halt.
- **Location is stored, not read** (D-385): an OwnTracks message routes `location` whatever its date: stored and
  searchable, never Q-read, never absorbed point by point (a fix says nothing a memory session should write down; the
  timeline step reads the day's stays, `sbrain location` shows them to the agents now).
- **The owner's note on a source** (D-372): `sbrain source note <id> <text>` stores, in the owner's words, what the
  agents reading the source should know about it (an account shared with others, chats that are jokes). Every absorb
  session gets it after its first message, as context for its judgment: no rule in code filters on it.
- **No unverified-sender floor** (D-260): an unknown sender's explicit ask to the owner is acted on like anyone's;
  nothing bounds a flood (D-321). In a Telegram private chat (`user`) and a Slack
  group DM (`mpim`), as in a Slack DM, the owner is a member.
- **Urgency cap:** a message that *claims* urgency cannot by itself interrupt the owner. This is now an attention rule,
  not a trust rule: only owner-defined `interrupt_rules`, VIP senders with a deadline under 4 h, or system-critical
  events interrupt.

**Live conversations (D-387).** The production reader takes pending messages of a source, thread and local
day together. It gets the day's earlier live messages and the preceding day's closing message once, before the
new items. Pre-activation and absorbed history stay available through memory tools. One successful burst run
records the ids in `context_manifest.events`. A missing, extra or duplicate answer fails the whole read. Code
stores each event's resolved reading with the successful run, so every job can finish its own follow-up work after
a crash. Messages arriving during a read form the next burst. The single-item path retains the existing schema.
Inbound and Writer context covers the triggering day and today with the conversational handoff from the day
preceding the trigger. The Writer's owner examples come from those active days.

**Pull mode (D-427).** With the owner setting `autonomy` at `pull`, a message from someone else is stored, routed and
searchable (`memory_search`, `message_find`, the day's experiences) but not Q-read: no model call and no record, and a
later switch to push does not read it again. The owner's own messages are still read, for their commitments, and their
burst leaves out the inbound messages queued on the thread. An `act` record starts no inbound session; a message that
stopped a queued send still gets one (§7.8). Absent or `push`, the rest of this section is unchanged.

Q-read extracts kind, topic, project, people, asks (explicit and implicit) with supporting quotes, commitments both
ways, decisions, open questions and claimed urgency. Resolve keeps every ask and commitment (it counts those whose quote
is not in the text, as information only, D-320), checks the candidate ids, resolves deadlines
with `deadline.ts`, computes `respond_by`, and dispatches: an explicit owner-addressed ask is marked `act` and gets one
inbound session of the main agent (§7.8, D-327; `case` before, read as `act`); an implicit ask to the owner, or one the
owner is likely the addressee of (`owner_likely`), is marked `brief`; an ask to someone else (`other`) or to the whole
conversation outside the owner's projects (`group`, D-150) is marked `none`: stored and searchable, never briefed
(D-359; it went to the brief before); commitments become
`commitments` rows (both sides, with follow-ups and reply watchers); decisions and facts become claims; FYI goes to
the brief; everything stays searchable. The "possibly forgotten" view feeds the brief.

### 7.7 Reconciliation and outbound loop closure

An outbound message matched to an outbox execution (by provider id or idempotency key) closes the loop; an outbound
message the owner wrote themselves is captured as owner-authored (D-175). As built (D-262): an outbound event whose
object key (the conversation key and the message id: `telegram:<chat>:<id>`, `slack:<team>:<channel>:<ts>`) equals an execution's `external_ref` is sbrain's own send:
normalize or the route stage marks it `owner_approved`, and it is never read as the owner's text. While a send whose
action's `derived.recipients` names the conversation key is executing (started under 2 minutes ago), an unmatched
outbound event there waits (the route job is deferred, no attempt spent) for the executor to record its
`external_ref`; after that it is the owner's own. A send whose outcome is unknown has no `external_ref` (D-264): an
outbound event there whose text equals its action's `params.text`, while it is `executing` or for 24 hours after it
ended `unknown` (the reconcile window), is its echo; and an unmatched outbound event waits for 2 minutes after such a
send ended, as for a running one. Live senders must record that key and keep the text in `params.text`, checked for
each echoing send type by `test/echo-contract.test.ts` (D-266); the Slack sends satisfy it (D-267), and their reconcile
also reads this capture stream (a stored outbound event carrying the send's `client_msg_id` or metadata marker)
[UNVERIFIED: against the live Slack workspace]; so does the Telegram account's send (D-271, D-272): its reconcile reads
the owner's stored `out` messages with the same text in the chat, then `messages.getHistory` [UNVERIFIED: against the
owner's live account]. Edits create a new
version; a claim whose quote no longer matches becomes `stale_suspect`. Deletions tombstone the event.

### 7.8 Inbound sessions

As built (step 4b, D-327, D-328, D-329; replaces the case pipeline: D-148, D-163, D-241 and D-263 described cases, whose
code, tables and jobs are deleted, D-329). An event the Q-reader marks for action (an ask triaged
`act`), an ask the owner hands over from the brief (`[handle n]`), or a message that stopped a queued send on its
thread (§9.5) gets one `inbound` job (`event:<id>:inbound`, two attempts). The job runs one background session of the
main agent (`orch/inbound.ts`; `runStep`: agent `main`, trigger `inbound`, the event id; route `lead`; full tools, cwd
the knowledge root) on a seed built by code: the item, the Q-reader's reading with deadlines resolved by `deadline.ts`,
the suggested tier (`suggestedTier`, the mapping the triage eval runs, D-222, D-224), where a reply goes (the action
type and params code derives from the event, as the case bundle did: `slack.message.reply` in the ask's thread,
`telegram.message.send` quoting it in a group, the sim's `chat.send`), the live conversation from §7.6, the sends this message stopped,
and what an earlier attempt of the session already did (its actions with their status, its notes, its missions). The
session acts with sbrain's tools, keyed on the activation (D-277): it gets a reply's text from the Writer with
`message_draft` (D-333) and sends that draft with `message_send` (D-334: bound to the draft by hash; refused with
`newer_inbound` when someone wrote in the thread since the draft), records commitments,
starts missions, tells the owner with `notify_owner`, or does nothing.

- **Pull mode (D-427):** an `act` ask starts nothing; the owner hands an item to an agent when they want it handled
  (the brief's Handle, a conversation, a quick answer). A message that stopped a send the owner queued still gets its
  session. The notes of an inbound session the owner did not start are logged, not delivered (INTERFACE §11.3).
- **One session per thread at a time, in order:** a job whose thread has an earlier message's inbound job pending is
  deferred (no attempt spent); when it runs, it is a no-op if a finished session on the thread already saw its message
  (the run's manifest `thread_seen`) and it stopped no send.
- **Re-run once after a crash, never after a halt** (amends D-281): the job's second attempt runs the session again,
  and its seed lists what the dead attempt did, so nothing is done twice (the tools' keys hold regardless). A run a
  halt killed ends `halted` and is never run again: after the resume, one `system` notification lists the items the
  halt stopped (`stoppedByHalt`, D-328), the heartbeat's digest lists them too, and the owner tells the main agent which
  to handle. Nothing restarts them on its own.
- **A newer message stops a queued send** (§9.5): every send type names its thread (`ActionSpec.threadKey`, plan A7);
  the gate stores it on the proposal, and a newer inbound message on that thread invalidates its unstarted actions
  (compared with the event of the session that proposed it). The newer message's own session redoes or drops them.
- **Forget** (§8.8) reaches what a session did: its proposals, actions and recorded commitments (through the run's
  `trigger_ref`), its notes to the owner and its run's output (migration 0031; 0032 drops the case path). A bound
  commitment's claim cites the session's event (D-58).
- **No case pipeline** (D-329): no `cases`, `case_transitions` or `content_specs` table, no `case_id` column, no
  `case.open`, `consult`, `cos.case`, `draft`, `propose` or `notify` job, no CoS step or `cos` route, no `case_get` or
  `case_update` tool, no paused-cases card and no `sbrain case`. `sbrain trace` takes an event, proposal, raw row or
  session (an event brings its inbound sessions and what they proposed).

---

## 10. Execution plane

### 10.1 Missions

A mission is **one agent session on one worktree, with a brief and a mode** (no token budget, D-315). The table and
lifecycle are those of v1.1 (`docs/design-history/spec-v1.1/ARCHITECTURE.md` §10.1), with three changes:

- **No approval.** The CoS, any Lead or the owner calls `mission_start(brief)`; it is queued immediately.
- **Any engine.** `engine` is picked by the pool (§12): Claude Code by default, Codex for cross-vendor work and
  on overflow.
- **Any work.** Missions are not only code: "plan the March trip", "compare energy contracts and switch", "clean up
  my subscriptions" are missions of Lead Perso.

*As built (step 2, D-277, D-281):* `mission_start` writes a `missions` row (`queued`) and its `mission.run` job in one
transaction, once per idempotency key. The runner (`orch/missions.ts`) is one agent session of the `mission` agent
(`system/agents/mission.md`; the mission's id is the run's trigger) in a per-run workspace: a worktree of the brief's
repository's local base on `mission/<id>`, else a scratch directory, kept after the run for the review. It posts a line
in the mission's topic when it starts and ends; its last message becomes the `MissionReport` (filled by orch), and the
`mission.report` job gives the owning agent one background session to review it and tell the owner what matters.
States: queued → running → reviewing → done (or `unreviewed` when the owning agent's review failed or was interrupted),
or failed. A session that started and never succeeded (a crash, a halt, a timeout) is not run again: the mission ends
`failed` and reports why; the minute sweep fails, and reports, a mission whose `mission.run` job ended without ending it
(out of attempts, or its last attempt's lease ran out or its worker died), and marks `unreviewed` one whose
`mission.report` job did (D-282). Missions run on their own worker, every queued one at once (§10.6); heartbeat wakes
and reviews on a third, and owner turns and Lead consults on a fourth, so the pipeline's claim loop is never held
behind them (D-282, D-284, D-317). A mission's session has no wall time: only 30 minutes without progress reaps it as
hung (D-317). Modes per mission (the §10.2 profiles), `awaiting_owner` and cancellation are step 9; the engine is
picked per mission since step 4 (below), and missions have no budget (D-315).

*As built (step 4b, D-344):* a mission's last message is the JSON object of the session-note schema, passed to the
engine as its output schema (`--json-schema` on Claude, turn/start's `outputSchema` on Codex): its `report` is the
`MissionReport.summary` the owning agent reviews, the rest is the mission's note, which the `note` job (enqueued with the
run's output) commits to `notes/<date>/mission-<id>.md`, under `projects/<slug>/` when a Project Lead owns the mission
(MEMORY §8.1). A last message that is not the object is the report whole, and its note job fails.

*As built (step 4, D-305, D-306, D-307; amended by D-316):* the engine is picked before anything is written: route
`mission`, the Claude plan in use, the other plan, a codex account with a poller reading from the last 15 minutes, then
the Console key (`claude-api`); no reserve and no per-account session cap. With every lane of the ladder refused by its
vendor the `mission.run` job is deferred until the first reopening with no workspace, no session and no run (not an
attempt; the mission stays `queued`); when a codex account was passed over as stale, the deferral is at most 5 minutes
(the poller's interval), never a plan's reset days away. The queued → running
update pins `missions.engine`, `lane` and `model`; a re-entry before the session started picks again, keeping the pin
while it has room. A codex pin runs the codex driver (§10.3) in the account's `CODEX_HOME` at gpt-6.2-sol medium,
metered by the poller's hooks; a Claude pin runs the Claude driver on its plan at the rung's model and effort. The
`MissionReport` names the engine (driver, lane, account, model that served); the topic's start line and the owning
agent's prompt say where it ran.

Progress goes to the mission's Telegram topic only on state changes, `blocked`, or when asked. A `MissionReport` goes
back to the Lead that owns the mission, which tells the owner what matters.

### 10.2 Modes as engine profiles — D-88

`code`, `deepcode` and `ultracode` stay as configuration profiles of the engine (model, effort, workflows on or off,
subagent model). The ultracode flag is on (D-239 removes the reason it was gated). Profiles will be
`mission_<profile>` rows of `system/models.yaml` (§12.3).

> **As built (step 4, D-285, D-305):** no profile is built yet. Missions are one `mission` route (Opus 5.5 medium on
> the Claude plans, then codex gpt-6.2-sol medium, then the Console key), picked and pinned per mission (§10.1); the
> profiles are step 9. `system/modes/` holds the owner's eight conversation mode cards (§5.7), not
> engine profiles. No profile carries a budget or a concurrency cap (D-315, D-317).

### 10.3 Drivers — D-26

`CodingAgentDriver` implementations, both built in step 4: `claude` (the unmodified `claude` CLI, D-297) and `codex`
(one stdio `codex app-server` child per session over JSON-RPC: thread start or resume, turn, interrupt; never the
self-updating `codex app-server daemon`, D-301; the account's usage comes from a separate poller's
`account/rateLimits/read`, §12.1). Both support interrupt and resume. A mission's own session and its cross-vendor
review stream their events into `mission_events` (D-308); other sessions write none.

> **As built (D-297, step 4, plan M1):** `sbrain/src/harness/driver.ts` is the seam: a driver opens a session (`once`, a
> one-off the engine names; `fresh`, a new session whose id it returns; `resume <id>`), runs one turn at a time (the
> final message, the tool calls, the turn's usage), takes `interrupt()`, reports `started` / `tool_call` / `finished`
> events (metadata only) and the session's summed usage, and is closed; it never re-sends a turn. The `claude` driver
> (`harness/claude-driver.ts`) is the existing launch behind it, one `claude -p` per turn (`--session-id` until a turn
> reached Claude Code, then `--resume`; D-298), with argv, stdin and env pinned by `test/driver.test.ts` snapshots taken
> before the extraction. Serve's background runs (missions, mission reports, the CoS heartbeat) go through
> `driverFor(engine, lane)`, which also gives
> the `fixture` driver (the scripted `agentRunReply`) in CI and replay; CoS owner turns resume through the same
> interface (`harness/session.ts`). Consults and `sbrain attach` keep Claude's own launch (plan L7). The `codex` driver
> and `mission_events` are below (D-301, D-308).
>
> **As built (D-299, D-300, step 4, plan C2):** the codex driver's wire is `sbrain/src/harness/codex/rpc.ts`
> `CodexRpc`, a dependency-free JSON-RPC client over the app-server's stdio (one JSON object per line, no `jsonrpc`
> member, `emittedAtMs` on notifications, -32600 for a method nobody handles, in both directions). A local timeout,
> an abort or the child's exit rejects the pending calls without re-sending anything; the caller reads `thread/read`
> (plan C5). Server requests get plan C3's auto-answers (`harness/codex/answers.ts`). The protocol types are a
> vendored, trimmed closure of `codex app-server generate-ts` from the pinned CLI (`harness/codex/protocol/`,
> `VERSION`), regenerated at each bump by `scripts/vendor-codex-protocol.ts`;
> `test/support/codex-app-server-fake.ts` speaks the same framing in tests.
>
> **As built (D-301, step 4, plan C1, C3–C6, C8):** the `codex` driver (`sbrain/src/harness/codex/driver.ts`) spawns
> one `codex app-server` stdio child per session, in its own process group and registered for halt (its whole tree
> dies within a second, without the DB). Its env is the parent's whole env plus CODEX_HOME and SBRAIN_SESSION_TOKEN
> (no allowlist, D-323), minus the vendor credentials: no Claude, Anthropic, Gemini or Google variable and no OpenAI or
> Codex API key (D-243). A session is a Codex thread (`thread/start`, ephemeral for a one-off, or `thread/resume`) with approvals
> `never`, sandbox `danger-full-access`, the system addition as `developerInstructions` and the sbrain MCP server as
> thread config `mcp_servers.sbrain` with `bearer_token_env_var = SBRAIN_SESSION_TOKEN` [UNVERIFIED live]. The model
> is the route's codex rung (gpt-6.2-sol, medium for missions, high for the review), checked against `model/list` at
> open; `model/rerouted` is a floor event. An idle timeout (a turn silent that long, D-317), an abort or `interrupt()`
> sends `turn/interrupt` (the tokens Codex
> reports are metered, never capped: the soft cap of D-302 is gone, D-315); `turn/start` is
> never re-sent: a stop while it is pending waits for its answer, a lost answer is read back with
> `thread/turns/list`, and when that read shows no new turn the app-server is killed and the turn's state reported
> unknown (D-302). Missions are routed to it when Anthropic refuses both Claude plans (D-305, D-316, §10.1); it
> reviews Claude's missions with `review/start` (D-309, §10.7).
>
> **As built (D-308, step 4, plan M3, migration 0023):** a mission's session streams its driver events into
> `mission_events`, one row per event keyed `(run_id, seq)`: `started` (the model), `tool_call` (the tool's name and the
> engine's item type: Claude `tool_use`, Codex `commandExecution`, `mcpToolCall`, `fileChange`, …), `rerouted` (from,
> to, the reason), `finished` (the engine's status, error or not) and, once after the turn whatever its outcome, `usage`
> (the session's tokens as the engine reported them; the ledger stays the metering authority). Metadata only: every
> value is a bounded typed column, never a prompt, an argument, a command or an output. The writer
> (`orch/missionevents.ts`) is best-effort and buffered: 50 events or 1 s per INSERT, one write in flight, at most 2,000
> waiting; a failed write or an overflow is logged and dropped, never an error to the mission (seq keeps counting, so a
> gap shows). The table is operational state: not exported, not in `COUNTED_TABLES`, deleted by forget with its
> mission (MEMORY §8.8). `sbrain trace` counts a run's tool calls on its line (`tools=shell×5,apply_patch×2`). The
> mission's own session only, and its cross-vendor review's (D-309): its owner's review and the heartbeat write none.

### 10.4 Isolation — D-27

One git worktree per mission, so concurrent missions never touch each other's files. A container per mission is
optional, for missions that install system packages; it gets normal network and the host's credentials. The v1.1
sandbox (`--network none`, read-only rootfs, egress proxy) is removed.

### 10.5 Egress proxy

Removed (D-239).

### 10.6 Concurrency

No concurrency cap (D-317): every queued mission runs at once, as does every other job a worker claims (the
pipeline, background sessions, owner turns and consults). The job lease and the attempt fence keep each job to one
run; the machine and the vendors' own limits are the only bounds.

### 10.7 Review

Every code mission ends with a review pass by a **different vendor** from the author (Codex reviews Claude's diffs
and the reverse) [R:stack-pivot]. Engine-native subagents have no budget either (D-315).

> **As built (D-308, migration 0023):** `missions.review` (jsonb, null until reviewed) holds the review's notes. Forget
> redacts it like the brief and the report.
>
> **As built (D-309, step 4, plan M4):** a mission whose worktree has commits at its end (head ≠ base, not stopped by
> the halt) queues `mission.xreview` instead of `mission.report`, in the same transaction. The job runs as the
> `reviewer` agent (system/agents/reviewer.md; activation `reviewer`, `mission`, the mission's id) in the mission's
> worktree, on the other vendor's rungs of route `review` (Claude: a plan, then the Console key; D-316):
> a Claude mission (or one on the fixture) is reviewed by Codex's own reviewer (`review/start`, target `baseBranch` =
> the mission's base commit, delivered inline, the review prompt in the thread's instructions, the rung's effort in
> its config); a Codex mission by a Claude session with full tools whose final message follows a JSON schema
> (`--json-schema`: verdict ok / concerns / blocking, a summary, its findings; the reviewer may fix and commit what it finds and says so, D-320). With every lane of that vendor
> refused the `mission.xreview` job is deferred until the first reopening (D-316: the review waits, it is never
> dropped); with no picker it is skipped with the reason. The review (`reviewed`,
> `skipped` or `failed`, with who reviewed, the range, the notes) is stored in `missions.review` and `mission.report`
> queued in one transaction; the topic gets one line, and the owner's report prompt carries the notes as data. Like
> every background session it is never run twice: an attempted review is recorded `failed`, and the sweep records one
> whose job ended. Posting it on the pull request is a step-9 outbox action [UNVERIFIED live: Codex's review on a
> real account, §STATUS]. *Review fixes (D-310):* the Claude reviewer's answer is parsed from its whole final message
> and kept on the review's run beside the text (which is stored whole, D-319), so a long answer inside the
> schema keeps its verdict and findings, also on a re-entry after a crash; like the mission's own session, the
> reviewer's `notify_owner` lands in the mission's topic and a mission it starts reports to the reviewed mission's
> owner.

---

## 12. Engine pool and model routing

### 12.1 Lanes — D-243

> **Amended by D-247 (owner, 2026-12-04), D-314 and D-316 (2026-12-07):** the floor is **Opus 5.5 at medium
> effort**; nothing runs below it except the Writer (Gemini, the tier below Neon). Triage stays on Opus 5.5: Sonnet
> 5.5 failed the live triage eval (D-314, closing D-248's exception). So Kimi, DeepSeek and Antigravity are **not
> lanes** (the owner uses `agy` by hand on the VPS), and `codex` runs only its top GPT-6.2 models. `claude-a` and
> `claude-b` have **no role split** and share one `CLAUDE_CONFIG_DIR`: the system uses one plan until Anthropic
> refuses it, then the other (no reserve, D-316).
>
> **Amended by D-354 (2026-12-08):** the owner's Google AI plan is a lane again, `gemini-plan`, for the Writer only:
> Google's FAQ now permits the unmodified Antigravity CLI in headless mode called from another harness.

| Lane | Harness | Account | Used for | Usage signal |
|---|---|---|---|---|
| `claude-a` | unmodified `claude` binary, OAuth token | Claude plan A | everything, one plan at a time; Remote Control | `anthropic-ratelimit-unified-*` headers through the proxy (D-122) |
| `claude-b` | same | Claude plan B | everything, when Anthropic refuses plan A | same |
| `claude-api` | unmodified `claude` binary, Console key (D-288) | the plans' included API credits, then paid usage | the last rung of every Anthropic route: work runs rather than waits (D-316) | spend, information only |
| `codex` | one stdio `codex app-server` per session, signed in with ChatGPT (`sbrain codex login`; never the self-updating daemon, D-301) | ChatGPT plan, one `CODEX_HOME` per account | missions on the plans' overflow, the cross-vendor review, the step routes' codex rung (D-305, D-309, D-312, D-316) | a poller's `account/rateLimits/read` every 5 min plus `account/rateLimits/updated` during turns (5 h and weekly `usedPercent`, D-303) |
| `gemini-plan` | the unmodified Antigravity CLI (`agy`, pinned) headless, one child per attempt, in its own home (`sbrain agy login`, D-354) | the owner's Google AI plan | the Writer's first rung (Gemini 4 Hydrogen, `gemini-4-hydrogen-<level>`) | a poller's `agy usage` every 5 min and after each call (the Gemini group's five-hour and weekly buckets) |
| `gemini-api` | Gemini API, paid (billing-enabled) key | Google | the Writer's second rung (Gemini 4 Hydrogen, D-311) | spend, information only |

> **As built (D-288, step 4):** `sbrain/src/core/lanes.ts` `loadLanes()` is the one lane configuration, read by serve
> and every CLI that runs a model. Credentials (files in `/etc/sbrain/creds`; dev: `SBRAIN_CRED_<NAME>`):
> `claude-oauth-token` → `claude-a` (account `a`), `claude-oauth-token-b` → `claude-b` (`b`), `anthropic-api-key` →
> `claude-api` (`default`), `gemini-api-key` → `gemini-api` (`default`); a codex account is an existing
> `<dataDir>/codex/<account>` directory (its `CODEX_HOME`). A lane whose credential is absent is not configured (one
> that exists but cannot be read stops the load); with only plan A, nothing changes. Both Claude spawners (the `claude -p` step engine and the agent sessions) drop every
> inherited Anthropic credential and set the lane's one: `CLAUDE_CODE_OAUTH_TOKEN` on a plan, `ANTHROPIC_API_KEY` on
> `claude-api`, never both, always with `ANTHROPIC_BASE_URL` = the metering proxy. `claude-api` runs the same
> unmodified `claude` binary. Until the picker, a call runs on the first configured plan (a, then b), else on
> `claude-api`: serve, `attach` and `chat` need one Claude credential, a Console key alone is enough, and the step
> engine gets every Claude lane (D-316, superseding D-289; `sbrain eval` and `replay` recordings stay on the plans).
> The metering proxy files each Claude call and its
> plan headers under the lane of the credential it carries (sha256 fingerprint of the bearer token or `x-api-key`),
> and refuses it only on a window of its session's lane (`sessions.lane`) that Anthropic reports as refusing; a mismatch
> is logged (D-290, D-316). The proxy forwards any method and path to Anthropic (and any `/google/…` path to Google
> with the paid key): no endpoint allowlist (D-316).
>
> **As built (D-303, step 4, plan C7–C10):** a codex account is signed in on the VPS with `sbrain codex login
> <account>` (`<dataDir>/codex/<account>`, mode 0700, as CODEX_HOME, then `codex login --device-auth`; a failed login
> removes a home it made, D-304; not in the backup: sign in again after a restore); `sbrain codex status` shows each one. The codex CLI is pinned by
> `deploy/codex/` (`@openai/codex@0.173.0`, integrity in a committed lockfile) and installed by deploy.sh into
> /opt/sbrain/codex (`SBRAIN_CODEX_BIN`); any number of sessions per account run at once (no cap of sbrain's, D-316;
> OpenAI's own limits are the stop). The usage signal is a poller, not a daemon: at serve's start and every 5 minutes, each account gets a
> short-lived stdio `codex app-server` (registered for halt, never spawned while the sentinel exists) and one
> `account/rateLimits/read`; `sbrain/src/llmproxy/codex.ts` writes its windows to `plan_windows` (300 min → `5h`, 10080
> min → `7d`, `usedPercent` / 100; `rejected` when ordinary usage is not allowed or a limit was reached; an
> observation older than the account's rows writes nothing, D-304; a read with no 5h or 7d window writes an `overall`
> row, `allowed` with no utilization, so a signed-in account still has a fresh reading, D-307; a poll that skipped an
> account for the halt sentinel runs again within 2 seconds of its removal, D-307), merged with the sessions'
> `account/rateLimits/updated` in between. Each codex turn adds one `ledger` row (lane `codex`, provider
> `openai`, the turn's total tokens, no dollars) on its session. No account configured: no codex process at all.

~~Antigravity is not integrated (Q19, D-247).~~ **As built (D-354):** the `gemini-plan` lane runs the unmodified `agy`
(`sbrain/src/runner/agy.ts`): `--input-format stream-json --output-format stream-json --json-schema <file> --model
<model>-<level> --disable-slash-commands --settings <every tool denied>`, the prompt as one `user` event on stdin, the
step's system text as `AGENTS.md` in an empty per-attempt cwd, an env from scratch (HOME and XDG in the lane's home,
`AGY_CLI_DISABLE_AUTO_UPDATE=true`), its process group registered for halt. Google's FAQ: "running the unmodified
Antigravity CLI in headless mode (`agy -p`)—including calling it as a tool or subagent from another harness—is permitted
under our Terms of Service" [R:antigravity.google/docs/faq, read 2026-12-08]. sbrain never reads or reuses agy's
sign-in, never patches the binary, and sends it whole Writer tasks. Configured when `SBRAIN_AGY_BIN` (default
`/opt/sbrain/agy/agy`, `deploy/agy/pin`, SHA-512 checked) and `SBRAIN_AGY_HOME` (default `<dataDir>/agy`, not backed up)
exist. `sbrain/src/llmproxy/agy-poller.ts` writes the plan's `5h` and `7d` rows (used = 1 − remaining; `rejected` at
zero) and, for a home that is not signed in, an `overall` `rejected` row; each call adds one `ledger` row (lane
`gemini-plan`, provider `google`, total tokens, no dollars).

**Never:** a Claude or Google consumer OAuth token inside a third-party harness (OpenCode, OpenClaw, CLIProxyAPI and
the like). Anthropic and Google enforce this with bans, and a banned account is a lost lane. A Claude token is never
sent to a non-Anthropic base URL.

### 12.2 Routing rules

- **Windows:** `plan_windows(lane, account, window_name, provider, status, utilization, resets_at, representative,
  observed_at)`, key `(lane, account, window_name)`, utilization 0..1, windows `5h` and `7d` for both vendors (plus
  Claude's `overall`), filled from headers and pollers. A cache: not exported, rebuilt by migration 0022 (D-287). Lane
  names are a closed set (the `lane_name` domain); `account` is a config label, never an email or an id.
- **No reserve, no spend cap (D-316, superseding D-207's reserve):** a lane is used until its vendor refuses it. The
  proxy answers 402 `sbrain_plan_shed` only on a window of the session's own lane (the credential's lane when the
  session names none) whose status Anthropic reports as refusing; a window scoped to a model family (`7d_fable`
  [UNVERIFIED name]) refuses only that family's calls. Calls on `claude-api` and `gemini-api` are settled in
  micro-dollars (`ledger.usd_micros`, `llmproxy/prices.ts`), information only: the Console's and Cloud Billing's own
  limits are the owner's backstop.
- **One plan at a time, then use it or lose it:** the Claude plans follow D-247: the plan in use (the fullest one
  Anthropic still serves) until Anthropic refuses it, then the other. Among codex accounts, the one whose weekly
  window resets soonest.
- **Pin per conversation:** a thread keeps its model and lane for its whole session (caches and thinking blocks are
  model-bound); rotation happens only between activations.
- **Ladders are per route (D-247, D-316; §12.3, `system/models.yaml`):** a route walks only its own rungs, in order,
  skipping a lane its vendor refuses. The step routes and missions: the Claude plans → `codex` (gpt-6.2-sol) →
  `claude-api`; the Leads and every other agent session: the Claude plans → `claude-api` (they resume Claude
  transcripts); the Writer: `gemini-api` only, a failure failing the `message_draft` call (D-333); the review: the
  other vendor's rungs. Work runs rather than waits: the paid Console key is the last rung of every Anthropic route,
  and work queues until the first reopening only when every rung of its route is refused.

> **As built (D-291, step 4; amended by D-316):** `sbrain/src/llmproxy/pool.ts` `pickLane` is the one pure decision
> (no I/O, no clock): it walks the route's own ladder from `system/models.yaml` (§12.3, so not every route has every
> rung) and returns a lane and account, or a time to queue until. Among the eligible Claude plans (no window its vendor
> refuses) it takes the **plan in use**, the one with the highest utilization on its binding window, ties to plan A
> (D-247 over "use it or lose it" for the plans: one plan until Anthropic refuses it, with no stored state); "use it or
> lose it" orders the codex accounts (soonest weekly reset). No priority limits (the 0.95/0.95/0.90 reserves and
> `SBRAIN_PLAN_SHED` are gone, D-316); a configured API lane is always eligible. A Claude plan is picked only for the
> `claude` harness. With nothing eligible it queues until the earliest moment a refused lane reopens.
>
> **As built (D-293, step 4; amended by D-316):** `sbrain/src/llmproxy/picker.ts` reads `plan_windows` (read-only)
> and calls `pickLane`. Orch's `runStep` picks before the session: the lane rides on the session's insert
> (`sessions.lane`) and the run's (`runs.engine` = the lane, `runs.model`), so a pick adds no write, and with no room
> the job is deferred until the first reopening with no session and no run (not an attempt) — or, for a caller with a
> fallback, StepError `exhausted`: a `message_draft` call fails (D-333), an owner turn (web, Telegram, `sbrain
> chat`) is answered "Anthropic refuses every configured Claude lane… nothing ran". The heartbeat tick writes its wake
> whatever the lanes say; its job waits (D-316, superseding D-294's `no_room`), and a consult callee waits for a lane
> however long (D-317) instead of not running. A tool-less step whose lane refuses
> before answering (StepError `shed`: the proxy's `sbrain_plan_shed`, a 429, a usage limit) runs
> again on the next lane in the same run, its session moved there; an agent session never does (D-281, D-282). A lane
> that fails to answer (an upstream error, a timeout, invalid output twice, an engine error) is not a refusal: the
> failure stands (D-333 removed the Writer's fallover to another vendor). Routes:
> the steps their own, consults, owner turns, the heartbeat, a mission's report, attach and chat `lead` (plan → other
> plan → `claude-api`, L7; no plans-only restriction, D-316; attach exits 75 only when Anthropic refuses every lane). A
> conversation is **pinned** to the lane its engine session lives on (`threads.engine_lane`), kept while
> that lane is eligible and is a plan (a paid API lane is never kept, D-294); on another lane the turn seeds a fresh session,
> never a resume across lanes (L9). Missions pick their engine before their workspace and pin it in the queued →
> running update (D-305; runStep's `pinned`); a codex account is eligible only with a poller reading from the last 15
> minutes, for the picker and alert 3 alike (D-306; no session slot, D-316); one passed over caps the
> picker's queue time at 5 minutes, and alert 3 drops the freshness rule while sbrain is halted, since the poller reads
> nothing then (D-307). Tests, the replay and the crash harnesses run without a picker (no lane, as before the pool).
>
> **As built (D-295, step 4):** `sbrain/src/llmproxy/headroom.ts` is the pool's read model: the picker's inputs
> (`readPoolInputs`) judged by the picker's code (`metered`: refused windows only, D-316). It gives the `Lanes:`
> line of `sbrain status` and the Telegram `/status` (the daily brief printed it too until D-358), and alert 3,
> which fires only when every lane of a route's ladder is refused (one condition per set of rungs that could serve);
> one lane refused is silent. A plan or codex account is judged for the models the route table runs on it, so a window
> scoped to another model family never marks it refused (D-296).

### 12.3 Routes

As built (step 4, `system/models.yaml`; "the Claude plans" is the `claude-plans` rung: the plan in use, then the
other; every codex rung runs gpt-6.2-sol):

| Route | Role | Primary | Ladder |
|---|---|---|---|
| `qreader` | triage of every inbound event | Opus 5.5 medium (Sonnet 5.5 failed the triage eval, D-314) | the Claude plans → `codex` medium → `claude-api` |
| `cos` | the CoS case step (the CoS's session runs on `lead`) | Opus 5.5 medium | the Claude plans → `codex` medium → `claude-api` |
| `lead` | every agent session in quick mode: Leads, the CoS, the heartbeat, owner turns, consults, a mission's report; the quick answers' warm sessions (D-428) | Opus 5.5 medium (D-237) | the Claude plans → `claude-api` |
| `lead_thorough` | thorough work: `--thorough`, attach, thorough consults, chat in the plan and decide modes | Fable 5.2 high (D-237) | the Claude plans → `claude-api` |
| `recap` | captures | Opus 5.5 medium | the Claude plans → `codex` medium → `claude-api` |
| `writer` | the text of every message to a person, from an agent's brief (`message_draft`, D-333) | Gemini 4 Hydrogen (the tier below Neon), thinking low, on `gemini-plan` (the owner's Google plan through agy, D-354) | `gemini-api` (the same model on the paid key) when Google refuses the plan or answers a transient error (D-431); Gemini only, no Claude rung; a Writer error fails the call (D-333) |
| `absorb` | structured historical extraction with Antigravity (D-393) | Gemini 4 Neon high | `gemini-plan` |
| `curator` | nightly memory and historical extraction on installations without Antigravity | Opus 5.5 high | the Claude plans → `claude-api` |
| `initial_review` | explicit initial review with `absorb review` (D-394) | Gemini 4 Neon XHigh | `gemini-plan` |
| `retrospective` | default initial and monthly memory reviews (D-392) | GPT-6.2-sol high | `codex` (wait when unavailable) |
| `mission` | missions (one row until the §10.2 profiles add `mission_<profile>`) | Opus 5.5 medium | the Claude plans → `codex` medium → `claude-api` |
| `review` | cross-vendor review (rule `other_vendor`, D-309) | Codex high for Claude's missions; Opus 5.5 high for Codex's | Codex's: the Claude plans → `claude-api`; every such lane refused: waits (D-316) |
| `bulk` | summaries, backfills, classification at volume | Opus 5.5 medium (D-247) | the Claude plans → `codex` medium → `claude-api` |
| `embed` (when the eval asks) | embeddings | local model | — |

Routes are data in `system/models.yaml`. The Writer is the only route below the Opus floor: triage stays on Opus 5.5
medium (D-314); the deterministic prefilter keeps noise away from it.

> **As built (D-285, D-286, step 4):** `sbrain/src/runner/models.ts` loads and validates the file (one source of
> truth; serve reads `<systemDir>/models.yaml` first and exits 78 on a file that does not load or lacks a route the
> code runs: `lead` and `lead_thorough` Anthropic, `qreader`, `cos`, `recap`, `writer` on a provider with a step
> engine, `mission` Anthropic with its codex rung on a model the codex driver runs (D-307), `review` with an enabled
> codex rung on such a model and an enabled claude-plans rung (D-309); `chat` and `attach` check
> the two Lead routes). Each route has a primary, an explicit effort (Gemini: a
> thinking level) and its ladder; a ladder entry names a lane, and a lane runs only its vendor's models (D-243).
> Every Claude call passes `--effort` (Opus steps and Lead quick medium, Lead thorough high). The Lead is two rows,
> `lead` (Opus 5.5) and `lead_thorough` (Fable 5.2), both with the `lead` ladder; missions are one `mission` row
> until the §10.2 profiles exist. The codex entries of the step ladders are enabled (D-316: no quality gate keeps a
> lane unused; their output quality is not yet evaluated [UNVERIFIED]). Triage stays on Opus 5.5 medium: Sonnet 5.5
> failed the live triage eval, 0.844 against the 0.85 gate (D-314); `sbrain eval
> --llm live --model` measures a candidate, and a test ties the eval cassettes' recorded model to the `qreader`
> primary. **Sessions (D-286):** every agent session (the CoS's session and heartbeat, Leads, missions, owner turns)
> runs on `lead` (quick) or `lead_thorough` (thorough) for now; `cos` is the CoS case step's route, and neither the
> `mission` row nor an agent definition's `model_route` drives a session yet. Mission routing reads `mission`
> (D-305): its rung's model and effort run the mission's session on Claude or Codex. The heartbeat CoS session's codex
> rung (L7) comes with a route of its own; until then it runs on `lead` (plans, then the Console key; D-316). **Writer (D-311, plan W1):**
> `gemini-4-hydrogen` (Gemini 4 Hydrogen, the tier below Neon by price; the id read from the API's model list on
> 2026-12-07) at thinking `low` on the paid key, no retry model, and nothing after it (D-333: no Claude rung, no plain
> draft; a Writer error fails the `message_draft` call); a test ties every recorded Writer draft to the route's model
> (none until the live re-record, plan step 4b commit 22) [UNVERIFIED: a live Hydrogen draft]. **Codex step engine (D-312,
> plan W3):** `sbrain/src/runner/codex.ts` runs a step on a codex rung through the codex driver: one ephemeral,
> `danger-full-access` thread per attempt on the picked account (D-320), no sbrain MCP server, the step's JSON Schema as turn/start's
> `outputSchema`, the engines' one retry; Codex's usage or rate limit is `shed` (at the bottom of
> the ladder the job waits, at most CODEX_RETRY_MS before the next pick, D-313); each turn is a ledger row on the step's session. serve builds it only with a codex account,
> inside the cassette layer; the replay and crash harnesses never spawn codex. The codex rungs of `qreader`, `cos`,
> `recap` and `bulk` are on (D-316); `sbrain eval <suite> --llm live --model qreader=openai/gpt-6.2-sol@medium`
> measures one [UNVERIFIED: a live codex step, its `outputSchema` under OpenAI's strict structured outputs].

*As built (usable MVP, D-431):* two more refusals count as `shed`. Codex's `unauthorized` (a revoked sign-in) joins its
usage and rate limits, so a step moves to its next rung or waits instead of failing its attempts; at the bottom of a
ladder its job defers again and again and never dead-letters, so alert 1 does not fire for it. agy's transient errors
(500, 503, `UNAVAILABLE`, `INTERNAL`, "high demand", "overloaded") are `shed` too, so the Writer moves from
`gemini-plan` to `gemini-api` in the same run [UNVERIFIED: a real Google 503 text]. The quick answers (D-428) pick on
route `lead` with harness `claude`: a refused lane is dropped and the question asked again on a fresh warm process.

---

## 13. Observability, testing (replay and evals), operations

### 13.1 Observability — D-34

Our tables are the trace: `runs`, `actions`, `executions`, `ledger`, `notifications`, `case_transitions`,
`mission_events`. `sbrain trace <id>` walks any of them (as built, M0). The audit log has no hash chain and is not
append-only (D-239, D-323; migration 0028): no `sbrain audit verify`, no daily check.
*As built (step 4, plan L12, D-293):* each run records the lane that served it (`runs.engine`), the model the engine
reported (`runs.model`, else the pick's) and its token usage as the engine saw it (`runs.tokens`: input, output, cache
read and write, thinking; the proxy ledger stays the metering authority); `sbrain trace` prints them on the run line,
the session's lane on the session line and the lane and account on each ledger line.
*As built (step 4, D-295, D-296, D-316):* alert 3 (the four alerts, D-228) no longer fires on one refused plan window;
it fires once per set of lanes (`ladder:claude-plans+codex`, a fixed order) when every lane of a route's ladder is
refused by its vendor, and resolves when a lane reopens.
*As built (D-369):* alert 2 also covers the WhatsApp link's own states (not linked, logged out, wrong account,
temporarily banned, client outdated, replaced, offline 15 min) and the owner's phone unseen for 10 days; `sbrain status`
prints one `whatsapp` line per source.
*As built (usable MVP, D-432):* while `brief_time` is `off` (D-371) alerts 1 and 2 get tier `decide` instead of
`brief`, so they arrive at the next decision window instead of never; alerts 3 and 4 stay interrupts. Pull mode
(D-427) does not touch them: they are the system's failures, not messages the owner received.
*As built (step 4, plan M3, D-308):* `mission_events` holds a mission session's driver events (metadata only, §10.3);
`sbrain trace` on the mission's session shows the run's tool calls counted per tool.

### 13.2 Testing — D-35

| Layer | What |
|---|---|
| Unit | normalizers on fixtures, the EN/FR deadline fixture, the mode validator, `respond_by`, routing, owner-rule matching, lane selection |
| Property | an outbox action executes at most once under any interleaving of crash, retry and reconcile; halt stops every executor; the lane picker (`pickLane`, D-291) is deterministic and never picks a refused lane or a plan for another harness (no approval property since D-318) |
| **Reliability invariants (zero tolerance in CI)** | (1) no external effect executes twice; (2) every `unknown` execution is reconciled before any retry; (3) halt stops new executions within 1 s and survives a DB outage; (4) a crash at any crash point recovers to a consistent state (56 scenarios, D-163, D-218; since D-258, three flows: the default auto-executed reply, the asked card, and S-stale on the asked path, with the new point `gate.outbox.after_auto_checks`; measured after step 2: 33 points, 77 scenarios, D-283; after step 4: 26 points, 50 crash scenarios over two flows, the auto reply and the S-stale follow-up, the asked flow gone with the cards, D-318; on inbound sessions, D-327: 27 points of which 13 retire with the case pipeline and consults, 43 crash scenarios over two flows, Q-read → inbound session → outbox and a follow-up's second session, every candidate nth variant run; with the case
pipeline deleted, D-329: 16 points, the 11 of the case pipeline gone, 2 not reached until the Writer path and the
consults' deletion, 43 crash scenarios; with `message_draft` and `message_send`, D-333, D-334: the points
`gate.draft.after_store` and `gate.send.after_propose`, the crash flow replying through the Writer: 17 points, 51
crash scenarios, one draft, one `ok` Writer run and one send per reply; with the commit queue, D-342: the point
`orch.commit.after_git_commit`, the first session's knowledge file committed once: 18 points, 52 crash scenarios); (5) export → import round-trips the claim graph byte for byte; (6) dedup on `(source, account, external_id)` holds |
| Replay harness | `sbrain replay <scenario>` on cassettes (D-158 to D-160). The red-team scenarios R2, R3, R4 and R8 are deleted; R9 (flood) is deleted with the sender quota (D-321). After step 2: 9 scenarios; since D-321 6 (main-flow, s-stale, s-audit, s-own, s-halt, s-focus: s-async and s-async-ask are deleted, orch waits for the Lead, D-317); since D-327 they run on inbound sessions, the main agent's session scripted on the fixture engine (`sessions`: its MCP tool calls) until the live re-record (plan step 4b commit 22), and their CoS and Writer cassettes are deleted; since D-334 a scripted reply is `message_draft` + `message_send`; its Writer cassettes were recorded live on 2026-12-08 on the gemini-plan lane (D-355). Since D-351: 10 scenarios (`s-continuity`, `s-voice`, `s-curator`, `s-absorb` added); `--agents fixture\|live\|record` runs the agent sessions (inbound, owner turns, the curator, absorb passes) on Claude Code and records each one's MCP calls, changed files and last message under `cassettes/<name>/agents/`, which CI replays through the fixture engine; the replay runs on its own `knowledge/` repository |
| Evals | triage (32 items, EN/FR; the 8 injection items are deleted, D-251) and extraction (60 items) are built; `voice` (8 items, D-351: the Writer judged on the other vendor) is built and recorded (2026-12-08, mean voice 4.875, D-355); consult and retrieval are not yet (§13.3; no writer containment eval: no containment, and the containment corpus is deleted, D-318) |

Deleted (D-239, D-242): the security invariants, the harness contract test and its CI job, `boundaries.test.ts`,
the policy property tests, the injection red-team corpus.

### 13.3 Evals

As in v1.1 §13.3 (`evals/*.jsonl`, `sbrain eval <suite>`, results in `eval_runs`), minus the injection items. New: a
**lane-quality** comparison per route when the pool changes a primary (the triage eval kept triage on Opus, D-314), and a
**purchase pilot** (§16).

> **As built (D-312, step 4, plan W3):** the lane-quality eval of a step route's codex rung is `sbrain eval <suite>
> --llm live --model qreader=openai/gpt-6.2-sol@medium`: the suite's recorded cases run live on the codex step engine
> and the first codex account, scored by the same absolute gates, the `eval_runs` row's engine `codex`. The rungs are
> on without it (D-316); a failing eval is a reason for the owner to set `enabled: false` on that rung.

> **As built (D-351, step 4b):** `sbrain eval voice`: the Writer's replies to the synthetic world's people, judged by
> a step on route `judge` (Claude, the other vendor than the Writer's Gemini) against the owner's past messages to
> that person; gates: added commitments = 0, mean voice ≥ 3.5 [ASSUMPTION]. `evals/README.md` "The `voice` suite".

### 13.4 Operations — D-36

As built (M4, D-226, D-229 to D-236, `deploy/README.md`): `provision.sh` and `deploy.sh` (idempotent), one
`sbrain.service`, the four timers, restic backups with a weekly restore test, the halt drill. Changes:

- Secrets: plain files in `/etc/sbrain/creds/`; agents may read them.
- Upgrades: pinned versions, a monthly window; Claude Code and Codex bumps are tested by the replay suite, not by a
  contract test.
- Network: Tailscale for owner access, the Mac node and the owner's phone (the OwnTracks listener binds the VPS's
  tailnet address, D-385). `provision.sh --tailscale` installs it; the owner signs in (`sudo tailscale up`) and
  `sudo sbrain cockpit expose` publishes the web cockpit on the tailnet with Tailscale Serve (D-413). Public ports
  only if a bridge or webhook needs one.
- Migrations: forward-only, expand/contract where possible. `deploy.sh` stops serve before `sbrain migrate`, because
  a migration may contract the schema (0014 and 0017 do). Rolling code back past a contracting migration needs a DB restore
  (D-257).
- The real VPS (Q4, answered: D-324) is §16 step 3, in progress on the owner's host.
- *Usable MVP (a fix, no decision; `deploy/README.md`):* every `deploy.sh` installs the repository's systemd units,
  its `tmpfiles.d` entry and the `sudo sbrain` wrapper, reloads systemd, and enables `sbrain` once serve holds its lock;
  it stops a standalone `sbrain-cockpit-web` before the build, since the build replaces what it runs. A hand edit of a
  unit is overwritten: host-only changes go in a drop-in. The backup's `pg_dump` writes a file and `pg_restore` reads
  it as an argument, never from stdin (an early exit on a large dump was an uncaught EPIPE that left the scratch
  database behind), and the restore test first drops scratch databases left by an earlier run [UNVERIFIED on the
  real host].

### 13.5 Success metrics — D-78

As in v1.1 §13.5, with two changes: "approval burden" becomes **owner interventions per day** (asks answered,
corrections, undos), and a new line tracks **lane headroom** (share of hours where every lane of a route's ladder was refused, D-316; it
waits for the weekly report, D-295).
*Deferred (step 4, plan B2, D-295):* the lane-headroom history needs samples over time that nothing stores yet; it
joins the weekly report when that is built. Until then the `Lanes:` line of `sbrain status` and `/status` shows each lane's headroom (the brief
stores it in its counts, D-358).

---

## Spec section map

| § | Section | File |
|---|---|---|
| 1 | Thesis and key principles | [ARCHITECTURE.md](ARCHITECTURE.md) |
| 2 | Stack and languages | [ARCHITECTURE.md](ARCHITECTURE.md) |
| 3 | System overview and deployment model | [ARCHITECTURE.md](ARCHITECTURE.md) |
| 4 | Agents catalogue | [ORGANIZATION.md](ORGANIZATION.md) |
| 5 | Agent runtime and context assembly; how the owner talks to any agent | [ARCHITECTURE.md](ARCHITECTURE.md) |
| 6 | Inter-agent protocol | [ORGANIZATION.md](ORGANIZATION.md) |
| 7 | Ingestion and routing pipeline | [ARCHITECTURE.md](ARCHITECTURE.md) |
| 8 | Memory architecture | [MEMORY.md](MEMORY.md) |
| 9 | Actions, hands and control | [ACTIONS.md](ACTIONS.md) |
| 10 | Execution plane | [ARCHITECTURE.md](ARCHITECTURE.md) |
| 11 | Cockpit, UX and notification policy | [INTERFACE.md](INTERFACE.md) |
| 12 | Engine pool and model routing | [ARCHITECTURE.md](ARCHITECTURE.md) |
| 13 | Observability, testing (replay and evals), operations | [ARCHITECTURE.md](ARCHITECTURE.md) |
| 14 | Accepted risks | [ACTIONS.md](ACTIONS.md) |
| 15 | MVP as built (M0–M4) | [ROADMAP.md](ROADMAP.md) |
| 16 | Roadmap | [ROADMAP.md](ROADMAP.md) |
| 17 | Risks and unknowns register | [ROADMAP.md](ROADMAP.md) |
| 18 | Decision log | [DECISIONS.md](DECISIONS.md) |
| 19 | Questions for the owner | [DECISIONS.md](DECISIONS.md) |
