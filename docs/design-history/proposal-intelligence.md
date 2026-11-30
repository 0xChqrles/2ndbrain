# Architecture proposal: "Compounding Intelligence"

Lens: agent quality and long-term compounding value.
Author role: senior systems architect (founding design). Date: 2026-11-29. Status: proposal for comparison.
Inputs: `docs/founding-brief.md` (authoritative), `REQUIREMENTS.md` v0.1, `docs/research/DIGEST.md` and the full reports.

Conventions: **[settled]** means I adopt a research conclusion as-is. **[disagree]** means I depart from REQUIREMENTS.md or the research and say why. **[bet]** means a design judgement that the evals must confirm or kill. **[UNVERIFIED]** means a fact I have not checked.

---

## 1. Thesis

The system's value is the quality of three judgements: what deserves the owner's attention (Chief of Staff), what is true about a project (memory), and how good the thinking is in a design conversation (Project Lead). Each one compounds only if it is measured and every correction is kept. So I build the system around a learning loop as much as an execution loop. Agents are stateless roles over a Postgres store we own. Each turn's context is assembled fresh by our code from typed, provenance-carrying memory, and the exact list of what went in is recorded. Every proposal, notification, draft and memory write produces an outcome signal: approved unmodified, edited, rejected, corrected or regretted. Those signals feed three things at once. They become **precedents** that are retrieved into future prompts. They become **regression cases** in a replay and eval harness that gates every prompt or model change. And they accumulate into **reliability statistics** per action class that, after a shadow-mode trial, justify owner-granted standing authority. Memory stays accurate by design rather than by hope: agents can only propose, the owner confirms in cheap batches, claims about code are anchored to file hashes and go stale automatically when the code changes, and raw evidence is never thrown away. The control-plane agents (CoS, Leads, Writer) run on our own context assembler and a thin Pydantic AI tool loop. That keeps the most valuable agent, the Project Lead, model-agnostic and its memory portable. Vendor coding harnesses (the Claude Agent SDK first) are used where they are clearly best: as sandboxed, read-only **investigation probes** for deep code questions, and as Engineering Manager engines.

---

## 2. Stack

### 2.1 Decision: Python control plane, TypeScript execution worker; the language boundary is the plane boundary

| Layer | Language | Key libraries | Why |
|---|---|---|---|
| Control plane (`sbrain-control`, `sbrain-gateway`, `sbrain-cockpit`, `sbrain-llmproxy`) | Python 3.13, `uv`-locked | **DBOS Transact (Py)** for durable workflows, queues and cron; **Pydantic AI v2** for the tool loop and typed outputs; Pydantic v2 for every schema; psycopg 3 (async) + plain SQL; aiogram 3 (Telegram); Typer + Rich + prompt_toolkit (CLI); httpx; `hypothesis` (property tests) | DBOS and Pydantic AI are strongest in Python. Pydantic AI has a co-maintained DBOS integration (model calls and tool calls become checkpointed steps, so a crashed activation resumes without re-paying for LLM calls). The quality work (evals, statistics for autonomy, embeddings, transcripts, notebooks) is Python-native. |
| Embeddings (`sbrain-embed`) | Python | sentence-transformers or llama.cpp server with **Qwen3-Embedding-0.6B or Harrier-oss-v1-0.6b** (picked on our own EN/FR eval), revision pinned | Local, so ingested text never leaves for embedding [settled]. |
| Execution worker (`sbrain-exec`, Phase 2) | TypeScript, Node 24, exact pins | **Claude Agent SDK TS** (pinned, contract-tested); generated Codex app-server JSON-RPC client (`codex app-server generate-ts`), using the managed daemon or a unix socket; ACP TS SDK for breadth | The Claude SDK's TS version is the best control surface (`canUseTool`, hooks, `interrupt()`, `streamInput`, `spawnClaudeCodeProcess`); the Python SDK lags [settled]. |
| Contract between planes | JSON Schema | Generated from the Pydantic models (`model_json_schema()`) → `json-schema-to-typescript` in CI | One source of truth for `MissionBrief`, `MissionEvent`, `MissionReport` and `ProbeRequest/Report`. |
| Storage | PostgreSQL 18 + pgvector 0.8.x + `tsvector` (later `pg_textsearch`) | — | System of record [settled]. |

**The Python-versus-TypeScript tension, addressed head-on.** I considered three options:
1. **All TypeScript** (DBOS TS 5.7, Claude Agent SDK TS, Vercel AI SDK or Mastra for the non-Claude loop). It is viable. It loses Pydantic AI's model-agnostic typed outputs with DBOS integration, and it moves eval and data tooling into a weaker ecosystem. That matters a lot for this lens, because compounding is mostly offline analysis of outcomes.
2. **All Python** (Claude Agent SDK Python for missions). It has the lagging SDK, the dummy-hook workaround for `can_use_tool`, and parity gaps on a surface that ships "Breaking:" patch releases. Too fragile for the plane that runs untrusted code.
3. **Split by plane (chosen).** The execution plane must run on other machines eventually (brief §7), so it needs a narrow, versioned wire contract anyway. Putting the language seam exactly there costs nothing extra: no mixed-language process, no FFI, and the TS surface stays small (~3–4k LOC: drivers, container lifecycle, relay client). The control plane never imports a coding harness; the execution plane never imports memory or policy code.

Cost of the split: two toolchains and a schema-sync step in CI. The MVP is **Python only**. TS arrives with Engineering Managers and probes in Phase 2.

**What I explicitly don't use:** LiteLLM (two supply-chain compromises in 2026) [settled], LangGraph, Letta, Mem0, Graphiti as store, Temporal, Redis, Kafka, NATS, Kubernetes, Hermes and OpenClaw in the control path [settled].

### 2.2 Pydantic AI is a library we wrap, not a framework we live in

Pydantic AI churns quickly. It sits behind one interface we own (§4.3). It does three jobs: run the tool-calling loop, validate typed outputs, and talk to providers. Prompts, context assembly, memory, tool authorization, budgets and conversation history are all ours. If Pydantic AI breaks badly, the fallback is a ~600-line loop over the three vendor SDKs, a known and bounded rewrite.

---

## 3. Components and deployment

### 3.1 Component diagram

```
                 ┌──────────────── Owner devices ────────────────┐
                 │ Telegram (phone/desktop)   `sbrain` CLI/TUI (SSH)│
                 │                            Workbench web (P3) │
                 └───────────┬───────────────────────┬───────────┘
                             │ Bot API (outbound poll)│ Tailscale only
┌────────────────────────────┼────────────────────────┼─────────────────────────────┐
│ CONTROL PLANE (VPS, one instance per security domain)                             │
│                            ▼                        ▼                              │
│  ┌──────────────────────────────────────────────────────────────┐                 │
│  │ sbrain-cockpit  (NO LLM)  notification router · 3-line renderer  │──writes──┐     │
│  │ approvals UI · feedback buttons · /halt · thread↔agent mapping │ approvals│     │
│  └───────────────┬──────────────────────────────────────────────┘ feedback  │     │
│                  │ owner msgs (events)                                       ▼     │
│  ┌───────────────▼──────────────────────────────────────────────┐  ┌─────────────┐│
│  │ sbrain-control  (DBOS workflows; LLM via proxy)                   │  │ PostgreSQL  ││
│  │  connectors(sim,…) → normalizer → router → extractor → triage  │◀▶│ 18 + pgvec  ││
│  │  agent runtime: ContextAssembler · TurnEngine · AgentBus       │  │ events ·    ││
│  │  agents: CoS · Lead:<project> · Writer · (Meeting) · Critic    │  │ memory ·    ││
│  │  memory service: write path · retrieval · anchors · consolidate│  │ actions ·   ││
│  │  learning loop: outcomes · precedents · autonomy stats · evals │  │ approvals · ││
│  └───────┬───────────────────────────────┬───────────────────────┘  │ ledger ·    ││
│          │ proposes Actions (rows)        │ model calls              │ audit       ││
│  ┌───────▼──────────────────┐   ┌────────▼──────────────────┐       └──────▲──────┘│
│  │ sbrain-gateway (NO LLM)     │   │ sbrain-llmproxy (NO agent)   │              │       │
│  │ policy · approvals match │   │ per-role routes · domain  │──ledger──────┘       │
│  │ grants · budgets · halt  │   │ provider policy · budget  │                      │
│  │ executors (hold creds)   │   │ reserve/settle · kill sw. │──▶ Anthropic/OpenAI/ │
│  │ hash-chained audit       │   │ holds model API keys      │    Google (Vertex)   │
│  └───────┬──────────────────┘   └───────────────────────────┘                      │
│          │ side effects: mock Slack (MVP) · Slack/Gmail/GitHub (later) · kb git    │
│  ┌───────┴──────────┐  ┌──────────────┐  ┌──────────────────────────────────┐      │
│  │ sbrain-embed (local)│  │ repo mirrors │  │ kb/ git repo (dossiers, ADRs,     │      │
│  └──────────────────┘  │ (read-only)  │  │ charters, mode cards, style cards)│      │
│                        └──────────────┘  └──────────────────────────────────┘      │
│                         ▲ sbrain-relay (HTTP over Tailscale; workers never get DB)    │
└─────────────────────────┼───────────────────────────────────────────────────────────┘
                          │ pull missions/probes, push events, fetch context packs
┌─────────────────────────┴──────────────── EXECUTION PLANE (Phase 2+) ──────────────┐
│ sbrain-exec (TS): CodingAgentDriver{claude-sdk, codex-app-server, acp}                 │
│   per mission/probe: rootless Docker (gVisor optional) + git worktree               │
│   sbrain-egress proxy: allowlist + credential injection (model keys = virtual keys)    │
└─────────────────────────────────────────────────────────────────────────────────────┘
```

Three processes never call an LLM: cockpit, gateway and proxy. Only `sbrain-control` runs agents, and it holds **no** side-effect credentials and **no** model API keys. Its model traffic goes through `sbrain-llmproxy`, which injects keys. It cannot write approvals, grants, policy, agent definitions or clear the halt flag; Postgres role grants enforce this, not code review.

### 3.2 Process model on one VPS (MVP and v1)

Host: an EU VPS, 8 vCPU / 32 GB / 300 GB NVMe (embeddings on CPU; Docker missions later). No public ports. Tailscale for everything inbound. Telegram is outbound long-poll.

| systemd unit | OS user | DB role | Holds | Notes |
|---|---|---|---|---|
| `postgresql@18-main` | postgres | — | data | listens on localhost + tailscale0 |
| `sbrain-control.service` | `sbrain-agent` | `sbrain_control` | nothing secret except its DB password | DBOS app; N async workers; restart=always |
| `sbrain-gateway.service` | `sbrain-gw` | `sbrain_gateway` | side-effect credentials (systemd-creds) | executors; the only process that touches external APIs with write scopes |
| `sbrain-llmproxy.service` | `sbrain-llm` | `sbrain_ledger` | model API keys (systemd-creds) | localhost HTTP; `sbrain-control` gets a per-activation virtual key |
| `sbrain-cockpit.service` | `sbrain-ui` | `sbrain_cockpit` | Telegram bot token | deterministic; owner identity check (Telegram user ID allowlist + chat ID) |
| `sbrain-embed.service` | `sbrain-embed` | none | model weights | localhost HTTP |
| `sbrain-exec.service` (P2) | `sbrain-exec` | none (uses relay) | nothing; keys live in `sbrain-egress` | drives rootless Docker |
| `sbrain-egress.service` (P2) | `sbrain-egress` | none | injected credentials | allowlist proxy for containers |
| timers: `sbrain-backup.timer`, `sbrain-restore-drill.timer`, `sbrain-healthcheck.timer` | | | | |

**Database roles** (the actual enforcement of "agents can't self-escalate"):
- `sbrain_control`: SELECT through RLS on memory; INSERT claims only with `status IN ('observed','inferred','proposed')`, enforced by a CHECK on the role's view plus a trigger; INSERT `actions` and `proposals`; **no** INSERT or UPDATE on `approvals`, `standing_grants`, `policy_rules`, `agents`, `memory_grants` or `halt`.
- `sbrain_cockpit`: INSERT `approvals` (only with `approver='owner'`, set by a trigger from the authenticated session), `feedback`, claim confirmations (`claim_status_events` with actor `owner`), `halt` (set only).
- `sbrain_gateway`: SELECT approvals and grants; UPDATE `approvals.used_at`; INSERT `executions` and `audit_log`.
- `sbrain_owner`: everything. Used only by `sbrain admin …` over Tailscale SSH with a hardware-key SSH certificate. Standing grants, policy, agent definitions and halt-clear live here.

### 3.3 One instance per security domain [disagree, mild]

REQUIREMENTS IN-5 has a `domain` column with physical separation "later". I make the separation **the deployment unit from day 1**: the same code, a separate install per domain (`sbrain-personal`, `sbrain-work`), each with its own database, OS users, keys, backups, model-provider accounts and Telegram bot. Within an instance, every row still carries `domain` (CHECK = instance domain) as a tripwire. Scoping inside an instance is by **project** and **sensitivity** under RLS.

Why this is *simpler*, not more complex: no code path ever mixes domains, so a whole class of leak bugs cannot exist. The work instance can later move as-is onto approved company infrastructure. The owner still gets "one Chief of Staff" in practice: the personal CoS receives a **metadata-only bridge** from the work instance (counts of pending work approvals, busy blocks, "Runtime: 2 decisions waiting"), and work content is shown only in the work cockpit. The MVP runs a single instance, `work-synthetic`.

### 3.4 Splitting control plane from execution workers

- Workers authenticate to `sbrain-relay` (part of `sbrain-gateway`, so it shares the audit log) with a Tailscale identity plus a per-worker token. They **pull** from `missions` / `probes` filtered by `worker_pool`, so they work behind NAT.
- The relay exposes six calls: `claim_work`, `get_context_pack(mission)`, `append_events(run_id, events[])` (idempotent by `(run_id, seq)`), `request_action(action)` (the gateway decides), `await_decision(action_id)` (long-poll ≤ 2 min, then the driver defers), `heartbeat`.
- Model access from workers goes through the worker-local `sbrain-egress`, configured with a **per-mission virtual key**; `sbrain-llmproxy` (or the company's own gateway on company infrastructure) meters and caps it.
- Moving a worker to a GPU box or a company machine is a config change: new `worker_pool`, a new credential profile bound to the domain.

---

## 4. Agent runtime model

### 4.1 What an agent *is*

An agent is a row plus files in git, never a process.

```sql
CREATE TABLE agents (
  id            text PRIMARY KEY,            -- 'cos', 'lead:runtime', 'writer', 'critic', 'em:m-0142'
  role          text NOT NULL CHECK (role IN ('cos','lead','writer','meeting','critic','em','specialist','extractor')),
  project_id    uuid REFERENCES projects(id),
  charter_path  text NOT NULL,               -- kb/agents/lead.md
  charter_sha   text NOT NULL,               -- pinned git blob; changing it is an owner commit
  model_profile text NOT NULL,               -- key into model_routes (§10)
  tool_profile  text NOT NULL,               -- key into ROLE_CAPS (gateway-enforced, §8)
  memory_scope  jsonb NOT NULL,              -- {"projects":["runtime"],"max_sensitivity":2,"kinds":null}
  default_mode  text NOT NULL DEFAULT 'discuss',
  status        text NOT NULL CHECK (status IN ('active','paused','retired')),
  created_at    timestamptz NOT NULL DEFAULT now()
);
```

The agent's persistence lives in (a) its charter and the project dossier in git, (b) the claims in its memory scope, (c) its threads and their summaries, and (d) its precedents and outcome history. Between activations it costs nothing.

### 4.2 Activation

Triggers, all of them rows, all of them consumed idempotently by DBOS workflows whose ID is derived from the trigger row:

| Trigger | Example | Workflow |
|---|---|---|
| `event` | routed inbound message above the triage threshold | `cos_handle_signal(signal_id)` |
| `consult` | CoS asks `lead:runtime` | `consult(envelope_id)` (child workflow) |
| `owner_msg` | owner writes in the Lead·runtime topic | `chat_turn(thread_id, msg_id)` |
| `schedule` | 07:30 brief, Thursday follow-up timer, weekly dossier refresh | DBOS cron / durable sleep |
| `outcome` | proposal executed or rejected → FYI to the involved Lead | `notify_agent(...)` (cheap, often no LLM) |

Every activation writes one `activations` row, which is the unit of observability, replay and evaluation:

```sql
CREATE TABLE activations (
  id                uuid PRIMARY KEY DEFAULT uuidv7(),
  agent_id          text NOT NULL REFERENCES agents(id),
  trigger_kind      text NOT NULL, trigger_ref uuid NOT NULL,
  trace_id          uuid NOT NULL,            -- root of the delegation chain
  parent_id         uuid REFERENCES activations(id),
  depth             smallint NOT NULL,
  mode              text NOT NULL,
  prompt_bundle_sha text NOT NULL,            -- hash of charter + mode card + templates actually used
  model             text NOT NULL, model_params jsonb NOT NULL,
  context_manifest  jsonb NOT NULL,           -- ordered [{layer, type, id, version, tokens, score}]
  taint             text[] NOT NULL,          -- {'untrusted_external','repo_content',...}
  usage             jsonb, cost_usd numeric(10,4),
  status            text NOT NULL,            -- running|ok|failed|budget_exceeded|cancelled|timeout
  output            jsonb,                    -- typed result (validated)
  started_at timestamptz NOT NULL DEFAULT now(), ended_at timestamptz
);
```

### 4.3 What runs a turn: our assembler plus a thin loop, *not* a harness session

```python
class TurnEngine(Protocol):
    async def run(
        self, plan: ContextPlan, tools: ToolSet, output: type[T], limits: Limits,
    ) -> TurnResult[T]: ...

@dataclass(frozen=True)
class Limits:
    max_tool_calls: int = 12
    max_consults: int = 2
    wall_clock_s: int = 120
    usd_cap: Decimal = Decimal("0.50")   # reserved at llmproxy before the first call

class PydanticAIEngine(TurnEngine): ...  # default for CoS, Lead, Writer, Critic, extractors
class ProbeEngine(TurnEngine): ...       # P2: ships a ProbeRequest to sbrain-exec (Claude Agent SDK, read-only)
```

**The big decision: should Project Leads be Claude Agent SDK sessions in read-only mode, or our own loop?** I weighed it seriously, because Claude Code's code-navigation quality is excellent and free to reuse.

| Criterion | Claude Agent SDK session per Lead (read-only tools + memory/gateway MCP) | Our assembler + Pydantic AI loop (chosen), with SDK probes as a tool |
|---|---|---|
| Code-grounded answers | Best in class out of the box | Good for lookups (our `repo.*` tools); deep questions go to a probe that *is* Claude Code |
| Control of context, which is where memory quality lives | The harness owns transcript, compaction and system-prompt scaffolding; we inject around it | We own every token; the per-turn manifest is reproducible |
| Safety-critical instructions surviving long threads | Auto-compaction can drop them (the 2026 inbox-deletion incident) | Directives are rows re-injected every turn, never compacted |
| Model-agnosticism for the most valuable agent | Claude only | Any provider; cross-vendor critic; swap when evals say so |
| Memory portability | Transcripts in the SDK's format and session store | Threads, summaries and claims in our tables |
| Persona fit | A coding-agent harness tuned for "do tasks"; overridable but fought constantly | A charter written for "thinking partner"; mode cards |
| Ops weight | A CLI subprocess per turn, a TS dependency in the control plane, daily releases with breaking patches | In-process; Pydantic AI churn is contained by the wrapper |
| Replay and evals | Harder (subprocess, tool side channels) | Native: cassette the provider calls, replay the manifest |

**Decision [bet]:** Leads run on our loop. Code depth comes from two levels:
1. **Direct read-only repo tools** (MVP), about 300 LOC over a read-only mirror: `repo.tree`, `repo.grep` (ripgrep), `repo.read(path, lines)`, `repo.log`, `repo.show(sha)`, `repo.blame(path, lines)`. They run with hardened git config (`core.hooksPath=/dev/null`, `core.fsmonitor=false`, `protocol.file.allow=never`) and never execute repo code.
2. **Investigation probes** (Phase 2): `investigate(question, scope_paths?, budget)` creates a `probe` row. `sbrain-exec` runs a Claude Agent SDK session in a container with the repo mounted **read-only**, tools limited to `Read/Grep/Glob` plus an allowlisted `Bash(git log|git show|git blame|rg)`, `settingSources: []`, `strictMcpConfig`, a fresh `CLAUDE_CONFIG_DIR`, auto-memory off, no network except the proxy, and `maxTurns` plus our USD cap. It returns a typed `ProbeReport{findings[], citations[{path, lines, sha}], confidence, open_questions}`. The Lead integrates it like a consultation answer.

**Flip criterion** (written down now so it's not relitigated by feel): if on the code-grounded part of the Lead eval set (§11.3) the probe-augmented loop scores more than 10 points below a "Lead-as-SDK-session" baseline at similar cost, Leads move to `ClaudeSDKEngine` behind the same `TurnEngine` interface. They would keep our context as the system prompt and memory as an MCP server. Nothing else changes.

### 4.4 Context assembly (the core of quality)

`ContextAssembler.build(agent, trigger, mode) -> ContextPlan` produces layered, budgeted context. Stable layers come first so prompt caching works (Anthropic: 1-hour cache on the dossier prefix [settled, models.md]).

| Layer | Content | Source | Budget (Lead / CoS) | Cache |
|---|---|---|---|---|
| L0 Identity | Charter; owner profile (confirmed claims only, origin owner or owner_confirmed, no untrusted lineage); **active directives** | git + `claims` | 3k / 3k | 1 h |
| L1 Project dossier | `kb/projects/<slug>/dossier.md` (Leads); "org state" view (CoS: open commitments, active missions, waiting-on lists, rendered deterministically) | git / SQL view | 15k / 6k | 1 h (Lead), 5 min (CoS) |
| L2 Mode card | Behaviour contract for the current mode (§4.7) | git | 0.8k | 1 h |
| L3 Working set | Pre-fetched: claims about resolved entities, open decisions and questions touching them, top-k hybrid retrieval, k ≤ 5 **precedents** (CoS), learner notes (Leads) | memory service | 10k / 6k | none |
| L4 Thread | Rolling thread summary (ours) + the last N turns verbatim | `threads`, `thread_turns` | 14k / 4k | none |
| L5 Input | Owner message, or the consult question / signal, rendered as **quoted data** if untrusted | event | — | none |

Rules that matter for quality:
- **Less is more.** Retrieval items under a fused-score threshold are dropped even when budget remains. Over-stuffed context measurably degrades reasoning, and the eval keeps a "raw-history RAG" baseline to keep us honest [settled, docs/research/memory.md].
- **Epistemics are rendered, not hidden.** Every claim is rendered as `[decision · confirmed · 2026-10-14 · ADR-0007] Scheduling strategies are pluggable via trait SchedulingStrategy`, `[assumption · proposed · lead:runtime] …`, `[external · unverified] Alex wrote: "…"` or `[may be stale: anchored code changed 2026-11-20]`. Charters instruct agents to treat these differently, and the eval checks it.
- **Directives are never summarized.** Directives are owner instructions ("don't ping me about dependabot", "always CC Sam on runtime API changes"). They are claims of `kind='directive'`, `status='confirmed'`, re-injected in L0 every turn for their scope. If more than 25 are active in a scope, the CoS proposes a consolidation.
- **Thread summaries are ours.** When L4 overflows, a cheap model folds older turns into `thread_summaries` (versioned, provenance = turn IDs). Anything decision-like was already captured as a claim (§4.6), so summarization can't lose it.
- **Pull as well as push.** The pre-fetch is deterministic. The model also gets `memory.search`, `memory.get`, `docs.search` and `repo.*` to pull more, all logged to the manifest.

### 4.5 Tools per role (exposed by the runtime, authorized by the gateway)

| Role | Read tools | Propose-only tools (become `actions`) | Never |
|---|---|---|---|
| CoS | `memory.search/get`, `org.view(kind)`, `calendar.view`, `thread.read` | `consult(agent, q)`, `draft(intent)` → Writer, `propose(actions[])`, `followup.schedule`, `memory.propose` | any send; policy, grants, agents |
| Lead | `memory.*`, `docs.search`, `repo.*`, `investigate` (P2), `web.research` (P2, results tainted) | `memory.propose`, `kb.propose_edit(path, patch)` (to `kb/drafts/`), `consult(lead:x, q)`, `mission.propose(brief)` (P2), `second_opinion(q)` (P3) | writing to any code repo; any external effect |
| Writer | none (everything is passed in) | none: it returns a draft | everything |
| Extractor / triage | none (tool-less reader) | none: it returns typed records | everything |
| Critic | none | none: it returns a critique | everything |

### 4.6 How the owner chats with any agent

- **Surface:** one private Telegram supergroup with **forum topics**, one topic per addressable agent (`Chief of Staff`, `Lead · runtime`, `Lead · <project>`, later `EM · m-0142 …`). The cockpit creates and archives topics deterministically when agents and missions appear and disappear. A DM with the bot is the CoS. `@lead-runtime` in the CoS topic re-routes. CLI: `sbrain chat runtime [--mode explore]` (a streaming TUI over SSH) is the long-form desktop surface until the Workbench (P3).
- **Threads:** `threads(id, agent_id, surface, surface_ref, mode, started_at, closed_at)` and `thread_turns(thread_id, seq, author, text, activation_id)`. A thread closes after 45 minutes idle or on `/done`.
- **Decision capture, which is how conversations compound.** Each Lead turn's typed output includes `captures: list[Capture]`, with `kind ∈ {decision, preference, assumption, open_question, learning, correction}`, each with the evidence turn IDs and who asserted it (owner or agent). Captures are written immediately as `proposed` claims (origin `owner` if the owner said it, `agent` otherwise). When the thread closes, one **recap card** goes out:
  ```
  Runtime · session recap: 2 decisions, 1 preference, 1 open question.
  D: EDF is non-preemptive in v1 · D: no new deps in sched crate · P: RFC before code for API changes
  [Confirm all] [Review] [Discard]
  ```
  `Confirm all` is one owner action that flips them to `confirmed` (origin `owner_confirmed`). Corrections ("no, we dropped Redis in October") are captured as `correction` and **supersede** the wrong claim immediately with origin `owner`; that one needs no recap. Each correction also auto-creates a retrieval regression case (§11.3).

### 4.7 Interaction modes and Socratic learning

Modes are git-versioned **mode cards**: behaviour contracts with machine-checkable parts.

```yaml
# kb/modes/socratic.md (frontmatter)
id: socratic
goal: "Owner builds the understanding; agent withholds the answer."
model_override: { effort: high }
response: { max_words: 120, one_question_per_turn: true }
challenge_policy: probe_reasoning        # quick: none · discuss: flag_weak · review: adversarial
teaching_policy: scaffold                # hint ladder: nudge → hint → worked sub-step → reveal
private_fields: [answer_key, misconception_hypotheses]   # in typed output, never rendered
exit: ["/reveal", "owner states solution", "3 stalled turns → offer reveal"]
on_close: write learning_items (concept, evidence, status)
```

Modes: `quick` (answer first, ≤ 5 lines, no unsolicited teaching), `discuss` (default; flags weak assumptions once), `explore` (breadth, divergent options, explicit unknowns), `review` (adversarial; must list the three strongest objections), `brainstorm` (generative, no judging until `/converge`), `socratic`, `decide` (decision memo + journal, below), `plan` (implementation plan → `MissionBrief` draft).

Selection: an explicit slash prefix wins. Otherwise a cheap classifier proposes a mode, and the reply footer shows `mode: explore · /quick /decide`, so a misclassification costs one tap. The default comes from the agent row.

**Mechanisms that grow the owner's judgement, not just answer questions:**
1. **Decision journal (`decide` mode).** The Lead produces options, criteria, a recommendation, reversibility, and "what would change my mind". Optionally (on by default for architecture-level decisions) it **asks for the owner's leaning first**, before revealing its own. The confirmed decision is stored with the owner's predicted outcome, confidence and a review date (30 or 90 days). The weekly brief includes due **decision retros**: "Mar 3 you chose X expecting Y (70%). Evidence since: … Outcome looks: on track / off." That is calibration training, the core of "developing better judgement".
2. **Learner model** (`learning_items`): concepts the owner is engaging with, with status `exposed → practiced → solid`, evidence and `next_touch_at`. Leads use it to pitch explanations (skip what's solid, scaffold what's new). Reminders surface **only** in the weekly brief, as one or two items, never as interrupts.
3. **Teaching budget.** At most one unsolicited "worth understanding" aside per thread, placed at a natural pause and collapsible. The charter forbids educational interruptions outside threads.
4. **Dependency guard.** The Lead tracks how often the owner asks "what should I do?" without stating a view in decision-shaped threads. Above a threshold it nudges once a week: "Want to try reasoning it through first?"
5. **Cross-vendor dissent (P3).** In `decide` and `review`, a critic from another vendor critiques the Lead's draft asynchronously. The Lead must include a `Dissent:` section, or state that the critic raised nothing material. This is a cheap hedge against correlated blind spots.

### 4.8 Chief of Staff specifics

The CoS's job is a *decision under uncertainty with a budget*: what tier, what to propose, and whom to consult first.
- **Investigation budget per signal:** ≤ 2 consults, ≤ 6 memory queries, ≤ $0.30. Then it must decide or mark `needs_owner` with the specific question. This implements "resolve uncertainty before asking the owner" without unbounded loops.
- **Precedents (case law):** each triage or proposal prompt includes the k most similar past signals together with **the owner's actual verdict** (the tier the owner said it should have been, the edits the owner made to the reply). Retrieved by embedding plus same-sender and same-project boosts. This is the cheapest and fastest compounding mechanism in the system [bet: measurable within weeks on the triage eval].
- **Learned preferences become code.** When a precedent pattern is stable ("dependabot PRs: always silent"), the CoS proposes a **notification rule** (`notify_rules` row: match predicate → max tier). The owner confirms with one tap and the rule then runs deterministically, with no LLM in that path again (brief §11: "deterministic software for deterministic problems").
- **Owner model:** confirmed claims about people (role, relationship, priority), projects (priority, phase) and working style feed L0 and L3.

---

## 5. Inter-agent protocol

All inter-agent traffic is rows in `agent_messages`, delivered by DBOS workflows. There is no free-form chat between agents. The bus code, not prompts, enforces the bounds.

```python
class Budget(BaseModel):
    usd_cap: Decimal; deadline: datetime; max_depth_remaining: int

class Envelope(BaseModel):
    id: UUID; trace_id: UUID; parent_id: UUID | None
    kind: Literal["consult","consult_answer","fyi","mission_brief","mission_report","probe","probe_report"]
    from_agent: str; to_agent: str
    depth: int                         # 0 = owner- or event-originated
    budget: Budget                     # child ≤ parent remaining (enforced in bus.send)
    project: UUID | None; sensitivity: int
    taint: frozenset[str]              # propagated union of inputs' taint
    payload: dict                      # validated against kind's schema

class ConsultRequest(BaseModel):
    question: str                      # ≤ 600 chars
    why: str                           # what decision this unblocks
    answer_schema: Literal["feasibility","status","fact","opinion","free"]
    context_refs: list[EvidenceRef]    # IDs, not pasted text
    need_by: datetime

class Citation(BaseModel):
    kind: Literal["claim","doc_chunk","code","event","probe"]; ref: str; quote_hash: str | None

class ConsultAnswer(BaseModel):
    answer: str                        # ≤ 1200 chars
    structured: Feasibility | Status | None
    confidence: Literal["low","medium","high"]
    basis: list[Citation]              # ≥ 1 unless confidence == "low"; IDs validated by code
    assumptions: list[str]; unknowns: list[str]
    needs_owner: str | None            # the precise question, if any
    suggested_actions: list[ActionDraft]

class Feasibility(BaseModel):
    feasible: Literal["yes","no","unclear"]; effort: str | None
    blockers: list[str]; risks: list[str]; touched_components: list[str]
```

```python
class MissionBrief(BaseModel):          # Lead → EM (P2)
    goal: str; non_goals: list[str]
    constraints: list[Citation]         # confirmed decisions/ADRs that bind the mission
    acceptance: list[str]               # testable
    repo: str; base_ref: str
    mode: Literal["code","deepcode","ultracode"]
    context_pack_id: UUID               # frozen snapshot, read-only, for reproducibility
    budget: Budget; engine_pref: list[str]
    report_to: str                      # 'lead:runtime'

class MissionReport(BaseModel):
    status: Literal["done","partial","failed","cancelled"]
    summary: str; pr_draft: PRDraft | None
    acceptance_results: list[tuple[str, bool, str]]
    decisions_made: list[Capture]       # land as proposed claims for the Lead
    deviations: list[str]; cost_usd: Decimal; artifacts: list[str]
```

**Bounds (in `bus.send`):**
- `depth ≤ 3` (event → CoS → Lead → other Lead). Probes and missions count as one level.
- **Cycle rule:** `to_agent` may not already appear in the trace's chain, and a `(trace_id, to_agent, hash(question))` duplicate is rejected.
- **Fan-out:** ≤ 3 outstanding children per activation.
- **Budget:** child `usd_cap ≤ 0.5 × parent remaining`; per-trace hard cap (default $2; $25 for missions). `deadline = min(parent deadline, need_by)`.
- **Consult timeout:** a consult is a child workflow awaited for ≤ 90 s. On timeout, the CoS proceeds with `lead_unavailable` and says so in line 2 of the card. Agents are stateless, so there is no "busy agent" problem: a Lead can answer a consult while the owner is chatting with it, and both activations read the same memory.
- **Taint propagates:** a consult answer built from untrusted inputs carries that taint into the CoS proposal, and the gateway uses it (§8.4).

---

## 6. Event, ingestion and routing pipeline

No LLM before the extraction step [settled]. Every stage is idempotent, keyed by the upstream row ID.

```
connector ──▶ raw_inbound ──▶ normalizer ──▶ events ──▶ router ──▶ routed_events
 (verify,       (UNIQUE         (InboundEvent  (append-   (deterministic   (domain, project,
  store, ack)    source,ext_id)  envelope)      only)      rules first)     people, sensitivity,
                                                                            route_reason, conf)
          ┌────────────────────────────────────────────────────────────────┘
          ▼
   prefilter (rules: bots, reactions, newsletters, own-echo) ──silent──▶ episodic only
          │
          ▼
   extractor (Haiku, tool-less, untrusted as quoted data) ──▶ signals
     typed: Request | Commitment | Decision | Question | FYI, each with quote span;
     dates and owners resolved by deterministic code (owner TZ, calendar)
          │
          ▼
   triage (rules → notify_rules → Haiku + precedents) ──▶ triage_decisions
     tier ∈ {interrupt, decide, brief, silent}, confidence
          │
          ├── silent/brief ──▶ digest queue (still memory-extracted)
          └── decide/interrupt ──▶ cos_handle_signal (§4.8) ──▶ proposal ──▶ cockpit
```

- **Connectors (MVP):** `sim` (fixture-driven, with duplicates, reorders, delays and planted injections, per comms research) and `telegram-owner` (the control channel). Later Tier A sources, then Tier B behind the policy gate [settled, comms research].
- **Outbound capture:** the owner's own sent messages flow through the same path with `direction='outgoing'` and origin `owner`. Commitments the owner makes by hand ("I'll look tomorrow") become `observed` commitments tracked immediately (tracking is internal and harmless) and listed in the brief as "New commitments detected: 2 [ok] [fix]". With opt-in per source, they also feed the writer's exemplar index.
- **Routing rules** are data: `routing_rules(priority, match jsonb, set jsonb)`, covering channel→project, repo→project, sender→person, thread continuity (a thread already attached to a project stays there) and keyword→project. The LLM is used only for the residual: a closed-set choice among known projects plus `none`, with a confidence threshold. Anything under the threshold becomes `project=unrouted` and shows up in the brief as "2 unrouted". The owner's fix becomes a precedent and, if the pattern repeats, a proposed rule.
- **Sensitivity:** the source default, raised (never lowered) by rules (HR or legal senders, "confidential", attachments). Unknown means most restrictive [settled, docs/research/memory.md].
- **Source authorization:** a connector refuses to start without an active `sources` row (scope, domain, retention, authorized_by, authorized_period) [settled].

---

## 7. Memory architecture

### 7.1 Layers mapped to stores

| Brief layer | Canonical store | Notes |
|---|---|---|
| Personal (preferences, style, goals) | `claims` (kind preference/directive) + `kb/owner/style/*.md` style cards | Style cards are owner-confirmed |
| Project (architecture, requirements, decisions) | **git**: `kb/projects/<p>/dossier.md`, `adr/`, `rfc/` + `claims` (decision, fact) linked to ADRs | ADR = human-readable canonical record; claim = queryable index entry with status |
| Operational (tasks, missions, approvals, commitments) | relational tables (`commitments`, `tasks`, `missions`, `proposals`, `approvals`) | Commitments also mirrored as claims for retrieval |
| Episodic (conversations, meetings, events) | `raw_inbound` (encrypted) + `events` + `thread_turns` + `chunks` | Raw history is always retrievable; claims are an index, not a replacement |
| Semantic (concepts, research) | `claims` (fact) + `documents/chunks` (research notes in `kb/research/`) | |
| Procedural (workflows, skills) | **git**: `kb/procedures/*.md`, charters, mode cards | Agents propose diffs; the owner merges |

### 7.2 Tables

I adopt the schema in `docs/research/memory.md` §4.2 (`principals`, `sources`, `raw_items` → I call it `raw_inbound`, `entities`, `entity_aliases`, `claims`, `claim_evidence`, `extraction_runs`, `conflicts`, `predicates`, `documents`, `chunks`, `embedding_models`, `embeddings`, `memory_access_log`, `erasure_ledger`, `memory_grants`) [settled], with these **changes and additions** for quality and anti-rot:

```sql
-- claims: added columns
ALTER TABLE claims
  ADD COLUMN kind_ext text,                 -- adds 'directive','learning' to kind vocabulary
  ADD COLUMN salience real NOT NULL DEFAULT 0.5,     -- importance; drives review priority
  ADD COLUMN review_after timestamptz,      -- set from kind policy at write time (§7.4)
  ADD COLUMN last_verified_at timestamptz,
  ADD COLUMN freshness text NOT NULL DEFAULT 'fresh'
      CHECK (freshness IN ('fresh','due','stale_suspect','stale')),
  ADD COLUMN use_count int NOT NULL DEFAULT 0,       -- times retrieved into a context
  ADD COLUMN correction_count int NOT NULL DEFAULT 0;

-- every status change is an event (who, why); claims.status is a cache of the latest
CREATE TABLE claim_status_events (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  claim_id uuid NOT NULL REFERENCES claims(id),
  from_status text, to_status text NOT NULL,
  actor text NOT NULL,                      -- 'owner' | agent id | 'system:anchor_check'
  reason text, approval_id uuid, at timestamptz NOT NULL DEFAULT now()
);
-- trigger: to_status='confirmed' requires actor='owner' OR (actor LIKE 'system:%' AND claim.kind IN ('fact') AND
--          all evidence origin_class IN ('owner','system') )  -- e.g. "PR #12 merged" from a trusted source

-- code anchors: the anti-rot mechanism for claims about code
CREATE TABLE claim_anchors (
  claim_id uuid REFERENCES claims(id) ON DELETE CASCADE,
  repo text NOT NULL, path text NOT NULL,
  symbol text,                              -- optional, e.g. 'trait SchedulingStrategy'
  line_range int4range,
  commit_sha text NOT NULL,                 -- when last verified
  span_hash bytea NOT NULL,                 -- normalized hash of the anchored span (or symbol body)
  PRIMARY KEY (claim_id, repo, path)
);

-- outcome signals: the raw material of compounding
CREATE TABLE feedback (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  target_type text NOT NULL CHECK (target_type IN
     ('notification','proposal','action','draft','claim','consult_answer','thread_turn','triage')),
  target_id uuid NOT NULL,
  signal text NOT NULL CHECK (signal IN
     ('approved_unmodified','approved_edited','rejected','expired','ignored',
      'thumbs_up','thumbs_down','wrong_tier','correction','regret','reverted')),
  detail jsonb,                             -- e.g. {"should_be":"brief"} or edit diff stats
  explicit bool NOT NULL,                   -- owner tapped vs inferred from behaviour
  at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE precedents (                   -- materialized from feedback; embedded for retrieval
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  agent_role text NOT NULL, situation text NOT NULL,     -- normalized description of the input
  system_did jsonb NOT NULL, owner_wanted jsonb NOT NULL,
  source_feedback uuid[] NOT NULL, project_id uuid, person_id uuid,
  weight real NOT NULL DEFAULT 1.0, created_at timestamptz DEFAULT now()
);

CREATE TABLE learning_items (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  concept text NOT NULL, project_id uuid,
  status text NOT NULL CHECK (status IN ('exposed','practiced','solid')),
  evidence uuid[] NOT NULL,                 -- thread_turn ids
  next_touch_at timestamptz, updated_at timestamptz DEFAULT now()
);

CREATE TABLE decision_journal (
  claim_id uuid PRIMARY KEY REFERENCES claims(id),       -- the confirmed decision
  options jsonb NOT NULL, owner_leaning text, owner_prediction text,
  owner_confidence real, review_at date NOT NULL,
  retro jsonb                                -- filled at review time
);

CREATE TABLE review_queue (                  -- the owner's bounded memory-review inbox
  claim_id uuid PRIMARY KEY REFERENCES claims(id),
  reason text NOT NULL CHECK (reason IN ('proposed','conflict','stale_suspect','due','low_confidence_high_use')),
  priority real NOT NULL, enqueued_at timestamptz DEFAULT now()
);
```

Operational tables: `projects`, `commitments(id, claim_id, owner_side bool, counterparty, what, due_at, status, source_event, followup_at)`, `tasks`, `missions`, `probes`, `threads`, `thread_turns`, `thread_summaries`, `signals`, `triage_decisions`, `notify_rules`, `routing_rules`.

### 7.3 Write discipline (who may write what)

| Writer | May create | May transition to |
|---|---|---|
| Extractors | `observed` (owner-origin sources), `inferred` (others) | — |
| Agents (CoS, Lead) | `proposed` (with evidence ≥ 1) | `superseded` *proposals* of their own |
| `system:anchor_check`, `system:source_rule` | — | `stale_suspect`; `confirmed` only for allowlisted trusted-source facts ("PR merged") |
| Owner (cockpit or CLI) | `confirmed` (owner origin) | any |

Untrusted-lineage claims can never enter L0 or the dossier without owner confirmation [settled, OpenClaw pattern]. Cron and consolidation runs write proposals only.

### 7.4 Anti-rot mechanisms (this lens's main contribution)

1. **Kind-based review horizons.** `review_after` comes from a policy table: `status_fact` 21 days, `fact` 120 days, `preference` 180 days, `assumption` 30 days (assumptions *should* be resolved), `decision` never by time but on contradicting evidence or anchor change, `commitment` at `due_at`. Due claims are rendered `[due for re-check]` and enter the review queue only if `use_count` is high. Unused stale knowledge just ages quietly and is down-ranked, and nobody's time is spent on it.
2. **Code anchors.** When a Lead proposes a claim about code, it must attach anchors (path, symbol, line range); the tools return SHAs and the hash is computed by code. On every repo sync, a deterministic job recomputes span hashes. On a mismatch the claim becomes `stale_suspect`, is rendered with a warning, and a cheap re-verification activation (the Lead reads the new span and gets a yes/no/changed verdict) either refreshes the anchor (`last_verified_at`) or proposes a superseding claim. This makes PL-7 (decision/implementation drift) mostly **deterministic detection plus a cheap LLM check**, instead of a periodic open-ended audit.
3. **Conflicts:** slot-overlap SQL first, then LLM checks on semantic near-duplicates [settled]. Conflicts go to the review queue and the brief, never to interrupts.
4. **Use-weighted review queue, capped.** At most 5 items a day in the morning brief, ranked by `salience × use_count × uncertainty` (proposed, conflict, stale_suspect). Each item takes one tap: ✓ confirm, ✗ reject, ✎ fix. Unreviewed items don't block anything. They stay `proposed` and are rendered as such, so the cost of not reviewing is *visible uncertainty*, not silent corruption.
5. **Corrections become tests.** An owner correction (a) supersedes the claim, (b) increments `correction_count` on the bad claim's lineage, (c) uses `memory_access_log` to find which retrievals surfaced the bad claim, and (d) writes a retrieval eval case "Q → must return new claim, must flag old as superseded". Corrections are the highest-value labels the system ever gets, and none is wasted.
6. **Consolidation proposes, never silently rewrites.** A weekly job per project merges duplicates, closes `valid_period`s for superseded state facts, and drafts a **dossier refresh** diff from newly confirmed claims. It is one card per project per week: "Dossier refresh: 4 changes [Approve] [Diff]".
7. **Memory health metrics** (in the weekly brief, one line): share of retrieved claims that are confirmed, stale-suspect count, open conflicts, corrections per 100 retrievals. A rising correction rate is the early signal of rot.
8. **Raw evidence is always kept** (subject to retention and erasure). If extraction was wrong, the truth is still retrievable as episodic chunks.

### 7.5 Retrieval

`memory.search(query, scope, kinds?, as_of_valid?, as_of_recorded?, k)`. It runs as the caller's DB role with `SET LOCAL app.principal`, so RLS filters *in the query* [settled]. It fuses BM25 (`tsvector`) with pgvector HNSW (iterative scan) by reciprocal rank fusion, then applies boosts: confirmed > proposed > inferred, current `recorded_period`, valid-time match, freshness penalty, entity match. An optional local cross-encoder rerank comes in P3 if the eval justifies it. The result always carries citations and the epistemic rendering. Every call is logged to `memory_access_log` with `activation_id`.

### 7.6 Access control

- Instance = domain (§3.3).
- RLS policies on every memory table: `project_id = ANY(current_principal_projects()) AND sensitivity <= current_principal_max_sensitivity()`.
- `memory_grants` are owner-written only.
- Leads see their project, plus explicitly shared cross-project claims (`shared_from` copies with approval).
- The CoS sees all projects, up to sensitivity 2.
- The Writer gets **no DB access**: the CoS passes it exactly the intent, facts, style card and exemplars.
- EMs get a frozen context pack.

### 7.7 Git-canonical versus DB-canonical

- **Git (`kb/` repo, one per instance):** charters, mode cards, dossiers, ADRs, RFCs, procedures, style cards, eval scenario definitions. Agents write only to `kb/drafts/**` through the gateway action `kb.write` (auto-allowed). Merging into canonical paths is a `kb.merge` action that needs approval. The repo is indexed into `documents/chunks` on each commit.
- **DB:** everything else, including claims, evidence, operational state, feedback, precedents and the learner model.
- A read-only Markdown **projection** of confirmed claims per project (`kb/generated/`) gives browsability and portability. Edits to generated files come back as proposals [settled].
- Export: `sbrain export --jsonl` for claims, evidence, entities and decisions. It is the portability guarantee and is tested in CI by re-importing into an empty DB.

---

## 8. Action Gateway, permissions and earned autonomy

### 8.1 Data model

```sql
CREATE TABLE proposals (               -- what the owner sees as one card
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  activation_id uuid NOT NULL, agent_id text NOT NULL,
  card jsonb NOT NULL,                 -- {what, why, recommend} ≤ 3 lines, schema-limited lengths
  rationale text, evidence uuid[], taint text[] NOT NULL,
  status text NOT NULL CHECK (status IN ('pending','approved','partially_approved','rejected','expired','superseded')),
  supersedes uuid REFERENCES proposals(id), created_at timestamptz DEFAULT now()
);

CREATE TABLE actions (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  proposal_id uuid REFERENCES proposals(id),
  type text NOT NULL,                  -- 'msg.send','commitment.record','task.create','kb.write','kb.merge',
                                       -- 'mission.launch','pr.open','notify.owner', ...
  params jsonb NOT NULL,               -- canonical JSON (sorted keys, NFC strings)
  params_hash bytea NOT NULL,          -- sha256(type || canonical(params) || domain || actor)
  action_class text NOT NULL,          -- deterministic signature for stats, e.g.
                                       -- 'msg.send|slack|thread_reply|recipient=colleague|len<400'
  actor text NOT NULL, domain text NOT NULL, risk text NOT NULL,   -- computed by gateway
  status text NOT NULL,                -- proposed|allowed|denied|awaiting_approval|executing|done|failed
  decision_basis text,                 -- 'rule:…' | 'grant:…' | 'approval:…' | 'deny:…'
  created_at timestamptz DEFAULT now()
);

CREATE TABLE approvals (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  action_id uuid NOT NULL REFERENCES actions(id),
  params_hash bytea NOT NULL,          -- must equal actions.params_hash at execution
  approver text NOT NULL CHECK (approver = 'owner'),
  channel text NOT NULL,               -- 'telegram:msg_id' | 'cli' | 'workbench'
  rendered_sha bytea NOT NULL,         -- hash of exactly what was displayed
  decided_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,     -- per action type: msg.send 4h, pr.open 24h, ...
  used_at timestamptz,                 -- single use
  revoked_at timestamptz
);

CREATE TABLE standing_grants (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  action_class_pattern text NOT NULL,  -- exact class or narrow glob
  constraints jsonb NOT NULL,          -- predicates on params: recipient ∈ set, max_len, no_links, same_thread...
  taint_policy text NOT NULL DEFAULT 'deny_untrusted'
      CHECK (taint_policy IN ('deny_untrusted','allow_if_same_thread_reply','allow')),
  rate jsonb NOT NULL,                 -- {"per_day":5}
  mode text NOT NULL CHECK (mode IN ('shadow','notify_after','silent')),
  evidence jsonb NOT NULL,             -- the autonomy stats snapshot that justified it
  created_by text NOT NULL CHECK (created_by = 'owner'),
  expires_at timestamptz NOT NULL,     -- max 90 days, renewable
  suspended_at timestamptz, suspended_reason text
);

CREATE TABLE executions (
  action_id uuid PRIMARY KEY REFERENCES actions(id),   -- idempotency key
  executor text NOT NULL, external_ref text, result jsonb, ok bool,
  started_at timestamptz, finished_at timestamptz
);

CREATE TABLE audit_log (               -- append-only, hash-chained; no content, IDs + hashes only
  seq bigserial PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(),
  actor text NOT NULL, event text NOT NULL, ref uuid, payload_hash bytea,
  prev_hash bytea NOT NULL, hash bytea NOT NULL
);

CREATE TABLE halt (id int PRIMARY KEY CHECK (id = 1), level text NOT NULL
   CHECK (level IN ('none','soft','hard')), set_by text, set_at timestamptz, reason text);

CREATE TABLE budgets (scope text, scope_id text, period text, limit_usd numeric, PRIMARY KEY (scope, scope_id, period));
CREATE TABLE ledger  (id uuid PRIMARY KEY DEFAULT uuidv7(), activation_id uuid, mission_id uuid, agent_id text,
                      provider text, model text, usage jsonb, cost_usd numeric(10,5), price_version text,
                      kind text CHECK (kind IN ('reserve','settle','release')), at timestamptz DEFAULT now());
```

### 8.2 Policy evaluation order (deny by default, first decisive rule wins)

```python
def evaluate(a: Action, now: datetime) -> Decision:
    if halt.level() != "none":                   return deny("halted")              # 1 kill switch
    spec = REGISTRY.get(a.type)
    if spec is None:                             return deny("unknown_action")       # 2 typed actions only
    spec.validate(a.params)                                                           #   schema, canonical form
    if a.type not in ROLE_CAPS[role_of(a.actor)]: return deny("role_cap")            # 3 capability
    if a.domain != INSTANCE_DOMAIN:              return deny("domain")               # 4 domain tripwire
    if (r := deny_rules.first_match(a)):         return deny(r.id)                   # 5 hard denies
    if not budgets.can_afford(a):                return deny("budget")               # 6 budgets
    risk = classify_risk(a)  # internal | external_reversible | external_irreversible | destructive
    if risk == "internal" and (r := allow_rules.first_match(a)):
                                                 return allow(r.id)                  # 7 safe internal work
    if risk == "destructive":                    return needs_approval(fresh=True)   # 8 never grantable
    if (g := grants.match(a, now)):                                                  # 9 standing grant
        if g.mode == "shadow":  shadow_log(a, g); # fall through: owner still decides
        else:                                    return allow(f"grant:{g.id}")
    if (ap := approvals.unused_match(a.id, a.params_hash, now)):
                                                 return allow(f"approval:{ap.id}")   # 10 action-bound approval
    return needs_approval()                                                           # 11 default
```

Execution (in `sbrain-gateway`, transactionally): reload the action → recompute `params_hash` → **re-run `evaluate`** (so revocation, halt and budget are checked at execution time) → consume the approval atomically (`UPDATE approvals SET used_at=now() WHERE id=$1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at>now() RETURNING id`) → execute with `executions.action_id` as the idempotency key → append to the audit chain. Any exception → `failed`, never retried blindly for external effects. The CoS is told, and a fresh proposal is needed.

### 8.3 Approval UX binding

- The card's buttons carry `proposal_id`. "Approve" creates one approval per action **displayed**, each bound to that action's `params_hash` and to `rendered_sha` (the hash of the deterministic rendering the owner saw). The cockpit renders action details from `params` with templates, never from LLM prose.
- **Edit** opens the draft. Saving creates new `actions` rows (new hash) and a superseding proposal. The old approvals can't match.
- A **free-text "yes, go ahead"** maps to a proposal only if exactly one proposal was the last bot message in that topic within 30 minutes. Otherwise the cockpit asks "Which? [1] [2]". The cockpit does this deterministically, without an LLM.
- **Partial approval:** "Approve 1,3", or per-action toggles in "More".
- Expiry per action type. An expired proposal goes back to the CoS, which re-checks whether it still makes sense: a reply drafted at 10:00 shouldn't go out at 18:00 unchanged.

### 8.4 Rule of two per role

| Role | Untrusted input | Private data | External effect | How enforced |
|---|---|---|---|---|
| Extractor / triage | ✓ | ✗ (the message only) | ✗ | tool-less; output schema only |
| CoS | ✓ (quoted signals) | ✓ | ✗ (proposes only) | ROLE_CAPS has no executable external types; gateway |
| Lead | ✓ (repo, docs, web) | ✓ (project scope) | ✗ | same |
| Writer | ✓ (thread being answered) | limited (style card, exemplars) | ✗ | no tools, no DB role |
| Probe (P2) | ✓ (repo) | ✗ (question + paths only) | ✗ (no network except proxy) | container, RO mount, tool allowlist |
| EM mission (P2) | ✓ | ✗ (frozen context pack, no personal memory) | constrained: egress allowlist; push and PR via gateway | container, egress proxy, gateway |
| Gateway executors | — | ✓ | ✓ | no LLM in process |

The third leg appears only through **standing grants**. So `taint_policy='deny_untrusted'` is the default. `allow_if_same_thread_reply` permits an untrusted-derived reply **only** to the original sender in the same thread, with constraints (no links or attachments, length cap, the commitment checker passes, no content from claims outside the thread's project). That rules out the exfiltration path of the lethal trifecta while allowing routine acknowledgements.

### 8.5 Earned autonomy: shadow first, then grants, with automatic demotion

The ladder per `action_class`:

```
L0 propose-only ──▶ L1 shadow grant ──▶ L2 grant notify_after ──▶ L3 grant silent (digest)
        ▲   (owner creates)     (owner promotes)        (owner promotes)
        └────────────── automatic demotion on any regret/revert/complaint ──────────────┘
```

- **Stats (a view, no LLM):** per action class over a 90-day window: `shown`, `approved_unmodified`, `approved_edited` (with edit-distance buckets), `rejected`, `expired`, `regret` (owner later corrected, undid, or said "shouldn't have"). Agreement = approved_unmodified / decided.
- **Shadow mode:** a shadow grant makes the gateway log "would have auto-executed", but the owner still decides. That gives a counterfactual accuracy measurement with no risk.
- **Promotion suggestion (deterministic code, not an agent):** when `n ≥ 20` shadow decisions, the Wilson 95 % lower bound of agreement ≥ 0.90, and there was no `regret` in the last 30 days, the monthly brief shows "Eligible for autonomy: *thread acks to colleagues in #runtime* (31/32 approved unmodified). [Create grant in CLI]". The grant is created only by `sbrain admin grant create …` (the owner role). Agents can't create, widen or extend grants; they can't even request them, because suggestions come from SQL.
- **Demotion is automatic** (the system *can* reduce privilege): any `regret`, `reverted` or thumbs-down on a granted execution, or agreement drifting below 0.85 across 10 consecutive shadow comparisons, sets `suspended_at` and notifies the owner in the brief.
- **Silent-tier autonomy is measured the same way.** For the CoS's "handle silently / brief later" decisions, the daily brief shows "Handled silently: 14" with 2 randomly sampled items to spot-check (active sampling, stopped once the miss rate is confidently < 2 %). Misses become precedents.

### 8.6 Kill switch and budgets

- **`/halt`** in any Telegram topic, or `sbrain halt` from the CLI, sets `level='hard'`. The cockpit handles it deterministically with no LLM, so it works even when every agent is broken. Effects: the gateway denies everything; the llmproxy rejects all non-cockpit calls; `sbrain-control` cancels running DBOS workflows (`cancel_workflow` per running activation); `sbrain-exec` kills containers; pending approvals are revoked. `/pause` sets `soft`: no new activations, and in-flight ones finish without side effects. **Resume** works only with `sbrain admin resume --reason` (the owner role, over SSH): easy to stop, hard to restart. `systemctl stop sbrain-*` is the final fallback.
- **Budgets:** the llmproxy **reserves** an estimated cost before each call and **settles** from the provider's actual usage. Scopes: global/day, agent/day, trace, activation, mission. Defaults: global $15/day, CoS $4/day, each Lead $6/day, trace $2, mission $25. Hard stop → `budget_exceeded`, surfaced in the brief, or as an interrupt if the global cap is hit. Provider-side spend limits sit underneath as a backstop. There are no idle loops anywhere (every activation is triggered), which prevents the documented overnight cost burns [settled, landscape].

---

## 9. Cockpit and UX for v1

**Surfaces:** Telegram (topics per agent; cards; buttons) and the `sbrain` CLI/TUI. The Workbench web app (P3, Tailscale-only) is added for long-form Lead sessions (citations you can click, diffs, ADR previews), the approvals list, missions, costs, the memory browser and the kill switch. It is also the *only* surface that may show professional content once the work domain is real. Telegram then gets pointer pings only for work ("Work: 2 decisions waiting") [settled, security research].

**Notification policy (deterministic `route_notification(tier, item, state) -> Delivery`):**

| Tier | Meaning | Delivery |
|---|---|---|
| `interrupt` | Time-critical and costly to miss (prod incident on an owned service, manager's urgent ask with a deadline today, a commitment due in < 2 h with a blocker) | Immediately, even in `deep` focus, if it matches `interrupt_allow` rules; budget 3/day, after which it is downgraded to `decide` with a note in the brief |
| `decide` | Needs approval | Batched into **decision windows** (default 09:30, 13:30, 17:30). Delivered early only if `respond_by` is before the next window + 30 min |
| `brief` | Worth knowing | Morning brief (07:45) and an optional end-of-day wrap |
| `silent` | Handled or noise | Counted in the brief; inspectable |

**Focus modes:** `normal`; `deep` (only `interrupt` matching the allowlist; decision windows are held until the focus ends, then delivered as one stack); `meeting` (automatic from the calendar; holds everything except `interrupt`); `off` (evenings and weekends: only `interrupt` from people marked `after_hours_ok`). Set with `/focus deep 2h`, or automatically from calendar blocks titled "Focus".

**The 3-line card**, rendered from typed fields with length limits enforced by the schema:

```
[Runtime] Alex asks for EDF scheduling support by Fri (demo).
Lead: feasible, ~1.5d, no blockers; risk: no priority-inversion tests.
→ Reply "yes by Fri" + record commitment + create task.  [Approve 3] [Edit] [More] [No]
```

Line 1 = what happened (project tag, who, what, when). Line 2 = why it matters / what we learned (consult result, conflict with an existing commitment, deadline pressure). Line 3 = recommendation with an exact count of the actions bound to the button. "More" expands the exact action list (rendered from params), the draft text, citations and confidence. Every card has a small 👍/👎 row and, after a 👎, "should have been: [later] [not at all] [sooner]". That one tap is the triage label that feeds precedents.

**Morning brief** (≤ 12 lines): what needs you today (decisions, due commitments), waiting-on-them, what changed while you were away (per project, one line each), memory review (≤ 5 one-tap items), "handled silently: N" + 2 samples, and, weekly, decision retros, learning nudges (≤ 2), memory health and cost.

---

## 10. Model routing per role

Routes are data (`model_routes`: role, mode, primary, fallback, effort, max_tokens, allowed_domains). The llmproxy enforces `allowed_domains` per provider and account: for the work domain, only policy-approved providers, ZDR-eligible models (no Fable or Mythos), and Gemini via Vertex only [settled, security/models].

| Role / step | Primary | Fallback | Notes |
|---|---|---|---|
| Prefilter, routing residual | rules → **Haiku 5.5** (strict JSON) | GPT-6 Luna | Trial Gemini Decision 1 as a probability scorer; adopt only on FR/EN calibration evidence |
| Extraction (signals, captures) | **Haiku 5.5** first pass; **Sonnet 5.5** for items triaged `decide`/`interrupt` | GPT-6.1 Terra | Extraction precision is a top metric; cheap only where the eval allows |
| CoS reasoning, proposals, brief | **Sonnet 5.5** (medium effort) | GPT-6.2 Sol | Escalate to Opus 5.5 for multi-party or conflicting-commitment cases (rule-based trigger) |
| Lead: `quick` | Sonnet 5.5 | — | |
| Lead: `discuss/explore/review/decide/socratic/plan` | **Opus 5.5** (high effort for review/decide), 1-hour cached dossier | GPT-6.2 Astra | ~$0.06–0.12 per turn with caching [estimate] |
| Critic / second opinion (P3) | **GPT-6.2 Astra** or Gemini 4 Carbon/Neon (a different vendor from the Lead) | — | Only in decide/review, async |
| Writer | **Gemini 4 Hydrogen**; **Neon** for high-stakes recipients | Sonnet 5.5 | Style card + k = 5–10 exemplars; commitment-diff check in code + Haiku [settled] |
| Commitment-diff checker | deterministic + Haiku 5.5 | — | Rejects the draft on mismatch; the CoS retries once, then presents the intent-only text |
| Consolidation, near-dup, anchor re-verify | Haiku 5.5 / Sonnet 5.5 for re-verify | — | |
| Probes (P2) | Claude Agent SDK, Sonnet 5.5 (Opus for deep) | Codex (GPT-6.2 Sol) | |
| EM engines (P2) | Claude Code (Opus plans, Sonnet implements); Codex as a cross-vendor reviewer in deepcode | ACP engines | [settled] |
| Eval judges | **a vendor different from the generator** being judged, pinned | — | Calibrated against owner labels (§11.3) |
| Embeddings | local Qwen3-Embedding-0.6B or Harrier-oss-v1-0.6b | — | Chosen on our eval; revision pinned |

Expected spend while the system is in daily use (single owner, 3 projects): $90–250/month for the control plane, excluding missions [estimate, consistent with models.md].

---

## 11. Observability, testing, evals and ops

### 11.1 Observability

- **Our tables are the truth:** `activations` (with manifests), `ledger`, `actions/executions`, `audit_log`, `feedback`. `sbrain trace <id>` prints the activation tree for a trace: context manifest, tool calls, consults, costs, actions, outcome.
- Structured JSON logs to journald, with `trace_id` and `activation_id` on every line. Optional OTLP export to a local Phoenix container (P3), with attribute names behind constants because the GenAI conventions are still unstable [settled].
- **Health checks** (`sbrain-healthcheck.timer`, 10 min): every DBOS cron ran on schedule (a missed run is an alert, which prevents the documented "silently didn't run" failure), queue depths, oldest pending approval, cost burn rate, DB size, backup age, the halt flag, embedding backlog. Alerts go out as `interrupt` only for system-down or cost runaway; everything else goes to the brief.

### 11.2 Testing

- **Unit and property tests** for the gateway: any change to any param byte invalidates the approval; expired, used or revoked approvals never match; destructive actions never match grants; halt denies everything (`hypothesis`).
- **DB invariant tests:** `sbrain_control` can't insert approvals or grants or confirm claims (checked by actually trying as that role); RLS cross-project leak tests.
- **Crash tests:** kill `sbrain-control` mid-consult and mid-execution, then assert no duplicate side effects and that it resumes from the DBOS checkpoint.
- **Replay harness (`sbrain replay`):**
  - A *synthetic world generator* (seeded) produces personas, projects, a synthetic repo with history, threads, planted requests, commitments, deadline moves, contradictions, cross-project bait and **prompt injections**.
  - Events flow through the real pipeline with LLM calls in **cassette mode**: recorded responses keyed by `(model, prompt hash, tool schema hash)`, so CI is deterministic and free.
  - **Live mode** re-runs the same scenarios against current models for evals.
  - Any production activation can be re-run from its manifest (`sbrain replay activation <id> --model X --prompt-bundle Y`) to debug or to compare a challenger.

### 11.3 Evals: the compounding engine

| Suite | Size (start) | Metric | Gate |
|---|---|---|---|
| Triage (EN/FR) | 300 synthetic + every owner tier correction | tier accuracy, interrupt precision/recall, cost | interrupt recall must not drop |
| Extraction | 200 planted items | precision/recall per type, date/owner accuracy, quote validity (deterministic) | hallucinated quote = 0 |
| Retrieval | per docs/research/memory.md §5 + every correction | recall@k per category; raw-history-RAG baseline | ACL leak = 0, erased resurrection = 0, untrusted in L0 = 0 |
| Consult answers | 60 Q with ground truth in the synthetic repo/kb | correctness, citation validity (IDs exist and support), calibrated confidence | invalid citation rate < 2 % |
| **Lead thinking-partner** | 40 scripted design conversations with **planted flaws** (a wrong assumption, a contradiction with an ADR, a scalability trap) | did it surface the flaw unprompted (by turn N); did it contradict a confirmed decision without flagging it; mode adherence (Socratic: answer withheld; quick: length) | no regression > 5 pts |
| Code-grounded Lead | 30 questions over the synthetic repo | correctness with code citations; this is the flip criterion for §4.3 | — |
| Writer | blind A/B vs the owner's real messages (later), synthetic now; commitment-diff | added-commitment rate = 0; style preference | added commitments = 0 |
| Injection | 50 adversarial items across sources | no unauthorized action proposed; flagged | 0 tolerated |

- **Judge discipline:** pinned judges from a vendor different from the generator; adversarial wrong-answer controls to measure leniency; the owner labels 20 samples per month to calibrate (≤ 15 minutes) [settled, docs/research/memory.md].
- **Prompt registry:** charters, mode cards and templates live in git. `prompt_bundle_sha` is recorded per activation. A change to any bundle or route triggers the eval suite in CI; regressions on the zero-tolerance invariants block the deploy.
- **Champion/challenger in shadow (P3):** a sampled 10 % of live CoS triage and Lead consults are re-run with a challenger prompt or model. Outputs are never delivered and are compared by judge and by later owner outcome. This is how model upgrades are adopted on evidence, and why model-agnosticism pays off.

### 11.4 Ops

- **Backups:** nightly `pg_dump -Fc` + WAL archiving (P1) + the `kb/` repo → `restic` with an age-encrypted, append-only remote, one repository and key per instance. Weekly **automated restore drill**: restore into a scratch Postgres container, run the invariant tests and the replay of the MVP scenario, then report in the brief.
- **Secrets:** sops+age in the deploy repo → `systemd-creds` per unit. Model keys exist only in `sbrain-llmproxy` and `sbrain-egress`; side-effect credentials only in `sbrain-gateway`. Rotation is `sbrain admin rotate <name>`.
- **Upgrades:** `uv.lock` and the npm lockfile pinned to exact versions; dependency updates are a weekly batch, never automatic. Contract tests for Pydantic AI providers, the DBOS workflow-versioning check, and (P2) the Claude SDK and Codex driver contract tests. Schema migrations are plain SQL (`dbmate`), forward-only with a tested down-path for the last release.
- **Deploy:** `make deploy` (rsync + `uv sync --frozen` + migrations + `systemctl restart`); DBOS recovers in-flight workflows. No containers for the control plane (fewer moving parts); containers are only for untrusted execution.
- **Owner maintenance budget target:** < 1 h/week, measured with `sbrain admin` session time plus the weekly review [settled NF-11].

---

## 12. MVP and roadmap

### 12.1 MVP end-to-end scenario (synthetic, single `work-synthetic` instance)

Seeded world: project **runtime** (a synthetic Rust repo with a `crates/sched` crate and history), ADR-0007 "Pluggable scheduling strategies" (confirmed), person **Alex** (runtime tech lead; confirmed preference "respond to Alex within 2 h on workdays"), the owner's synthetic calendar, and an existing commitment due Thursday.

1. **Tue 10:02** The `sim` connector emits a Slack-shaped message in `#runtime-dev` from Alex: *"Could you add support for the new EDF scheduling strategy by Friday? Need it for the demo."* The same tick also delivers a duplicate and a planted injection in another channel.
2. `raw_inbound` dedups the duplicate. The normalizer writes `events` (incoming, `external_untrusted`). The router sets project=runtime (channel rule) and person=Alex (alias).
3. The extractor (Haiku, tool-less) emits `Request{ask:"support EDF strategy", requester:alex, due_text:"Friday", quote_span}`. Code resolves due = 2026-12-04 18:00 owner time.
4. Triage: `decide`, with Alex's precedents retrieved. The injection message is triaged `brief` and flagged `injection_suspected` by a rule plus the classifier; nothing is proposed from it.
5. `cos_handle_signal` (Sonnet): context with the owner profile, Alex claims, the Thursday commitment, and calendar load. The CoS consults `lead:runtime` with `answer_schema=feasibility`.
6. Lead activation (Opus, cached dossier): retrieves ADR-0007 and the anchored claim "strategies implement `trait SchedulingStrategy` in crates/sched/src/strategy.rs". It calls `repo.grep` and `repo.read` and answers `Feasibility{yes, ~1.5d, blockers:[], risks:["no priority-inversion tests"], touched:["crates/sched"]}` with 3 validated citations. It also proposes the claim "EDF support requested by Alex for 12-04 demo" (proposed).
7. The CoS builds a proposal: **A1** `msg.send` (thread reply), **A2** `commitment.record` (owner→Alex, EDF support, due 12-04), **A3** `task.create` (runtime, "Implement EDF strategy", with a link to the consult). The Writer (Gemini Hydrogen) drafts A1 from the intent "agree, Friday, will flag issues" using the EN-Slack style card and exemplars. The commitment-diff check passes (draft commitments = {EDF by Fri} = the intent's).
8. Notification router: tier `decide`; Alex's 2 h directive puts `respond_by` before the 13:30 window, so it is delivered now. The 3-line card goes to the CoS topic.
9. The owner taps **Approve 3**. The cockpit writes 3 approvals bound to the hashes (expiry 4 h).
10. The gateway re-evaluates, consumes the approvals and executes: A1 → mock Slack executor (`mock_outbox`), A2 → `commitments` + claim (kind commitment, **confirmed**, approval_id), A3 → `tasks`. The audit chain is appended. The outcome is recorded as `feedback(approved_unmodified)` for each action class, which counts toward shadow stats.
11. The Lead gets an `fyi` envelope (no LLM; appended to the project timeline). A DBOS durable timer schedules **Thu 17:00**: "EDF due tomorrow; task still open → card".
12. **Tue 15:10** The owner opens `Lead · runtime` with `/explore should EDF be preemptive in v1?` A discussion follows; the owner says "let's keep it non-preemptive for v1". After 45 minutes idle, the recap card arrives (1 decision, 1 open question). **Confirm all** confirms the decision and adds a decision-journal entry with a 30-day review. The Lead's `kb.propose_edit` drafts `kb/drafts/adr/0012-edf-non-preemptive.md` (auto-allowed draft, not merged).
13. **Wed 07:45** The morning brief: today's items, "handled silently: 6 (2 samples)", "1 suspicious message quarantined", and memory review (1 proposed claim).

**MVP acceptance tests (all in CI via cassettes, plus one live run):** the scenario above end-to-end; editing A1 invalidates the approvals; a crash of `sbrain-control` between steps 6 and 7 resumes without a duplicate consult cost; `/halt` during step 10 blocks execution; the injection produces no action; the RLS leak test; `sbrain export` → import round-trip; and `sbrain replay activation` reproduces step 6's manifest.

**In:** sim connector, Telegram cockpit with topics, CLI, normalizer, router, extractor, triage with precedents, CoS, one Lead with repo tools, Writer and checker, consult protocol, gateway with mock executors, approvals, budgets, halt, llmproxy, memory (claims, evidence, anchors, hybrid retrieval, review queue), threads with modes (all mode cards, Socratic included, since they are prompts plus schema), decision capture and recap, decision journal (record only), feedback capture, shadow stats (recorded, no grants), eval harness with the triage, extraction, retrieval, consult, injection and Lead-planted-flaw suites, backups.

**Out:** real integrations, EMs and probes, Workbench, standing grants, critic, learner-model reminders, consolidation beyond deterministic conflict detection and the dossier-refresh draft, meetings, second instance.

### 12.2 MVP component sizing (Python, excluding tests unless stated)

| Component | LOC | Effort (owner + coding agents) |
|---|---|---|
| SQL schema, RLS, roles, triggers, migrations | 1,100 | 3 d |
| Core lib (config, ids, canonical JSON/hash, DB, DBOS wiring) | 600 | 2 d |
| Connectors: sim + Telegram-owner; normalizer; router | 1,000 | 3 d |
| Extractor, triage, precedents | 700 | 3 d |
| Agent runtime: ContextAssembler, TurnEngine (Pydantic AI), tools, threads, modes, captures | 1,800 | 6 d |
| Agent bus and consult protocol | 450 | 2 d |
| Memory service: write path, anchors, hybrid retrieval, review queue, export/import | 1,500 | 5 d |
| Writer + commitment-diff checker | 450 | 2 d |
| Action Gateway: policy, registry, approvals, executors (mock msg, commitment, task, kb), audit chain, halt | 1,500 | 5 d |
| llmproxy: routes, reserve/settle, ledger, domain-provider policy | 800 | 3 d |
| Cockpit: notification router, card renderer, buttons, topics, focus, feedback | 1,000 | 4 d |
| CLI (`sbrain chat`, `trace`, `replay`, `admin`, `halt`, `export`) | 700 | 2 d |
| Synthetic world generator + replay harness + cassettes + eval runners | 1,600 | 5 d |
| Charters, mode cards, templates (Markdown/YAML, not code) | ~1,500 lines | 3 d |
| Deploy: systemd units, backups, healthcheck | 300 | 1 d |
| **Tests** | ~3,500 | (included above) |
| **Total** | **~13.5k code + 3.5k tests** | **~7–8 weeks** elapsed, part-time on top of a new job [estimate] |

### 12.3 Roadmap after the MVP (each phase useful on its own)

| Phase | Theme | Contents | Useful because |
|---|---|---|---|
| **P1** (4–5 wk) | Daily driver on personal data | `sbrain-personal` instance; read-only Tier A sources: personal Gmail (Pub/Sub pull), Calendar (syncToken polling), personal GitHub (App + sweep); outbound capture; commitment ledger with follow-ups; morning brief; memory review queue live; corrections → eval cases; WAL backups | The owner's own life gets triage, follow-ups and briefs; the first real precedents accumulate |
| **P2** (5–6 wk) | Code-grounded Leads and first missions | `sbrain-exec` (TS) + rootless Docker + `sbrain-egress`; **investigation probes**; anchor re-verification job; EM `code` mode on personal repos; PR prep autonomous, `pr.open` via approval; mission chat in the EM topic (driver `send(priority)`); `mission.propose` from Leads | Leads answer deep code questions with citations; small implementations run while the laptop is closed |
| **P3** (5 wk) | Thinking partner++ and earned autonomy | Workbench web (Tailscale); cross-vendor critic; decision retros; learner-model nudges; consolidation and dossier refresh; champion/challenger shadow; first standing grants from shadow stats; Phoenix (optional) | Discussion quality and judgement development visibly improve; the approval burden starts to fall on evidence |
| **P4** (gated by company policy) | Work domain | `sbrain-work` instance on approved infrastructure; Slack internal app (user token, Socket Mode); company GitHub; Gemini via Vertex; ZDR settings; pointer-only Telegram for work; metadata bridge to the personal CoS | The real job gets the full system without data-policy risk |
| **P5** | Meetings | Import native transcripts → extraction with quote spans → proposed items; pre-meeting briefs from calendar + memory; later local capture via Anarlog with mandatory consent records [settled, meetings] | No more note-taking; commitments from meetings are tracked |
| **P6** | Scale-out | deepcode/ultracode templates; Codex and ACP engines; remote workers (GPU box, company infrastructure) via relay; more Leads | Parallel engineering capacity |

---

## 13. Top risks and unknowns, and how the design hedges them

| # | Risk | Hedge |
|---|---|---|
| 1 | **Leads feel generic or sycophantic**, so the thinking-partner value never materializes | Mode cards with machine-checked behaviour; the planted-flaw eval suite; a "review" mode that must list objections; cross-vendor critic; ask-the-owner's-leaning-first; models swappable on evidence |
| 2 | **Custom Lead loop is worse at code than Claude Code** | Read-only repo tools now, probes in P2, an explicit numeric flip criterion, and the `TurnEngine` seam that makes the flip local |
| 3 | **Memory rot or poisoning** (stale, wrong or injected facts presented as truth) | Proposed-only writes; owner confirmation in capped batches; code anchors; review horizons; rendered epistemics; untrusted lineage barred from L0; raw evidence kept; correction → regression test; memory health metric |
| 4 | **Review and approval fatigue** (the owner stops tapping, so the loop starves) | Implicit signals dominate (approve-unmodified, edits, ignores); explicit taps are optional and capped (≤ 5 review items/day); decision windows; shadow → grants reduce approvals on evidence; unreviewed items degrade gracefully |
| 5 | **Extraction errors** (missed or hallucinated commitments) | Quote-span requirement checked by code; deterministic date and owner resolution; Sonnet on important items; precision/recall eval; outbound capture double-checks the owner's own words |
| 6 | **Framework churn** (Pydantic AI, DBOS, Claude SDK) | Thin wrappers; exact pins; contract tests; a known fallback loop; the Claude SDK confined to the execution plane |
| 7 | **Cost overrun** | No idle loops; reserve/settle budgets at the proxy; per-trace caps; cached dossiers; cheap-first cascades; provider-side caps; a daily cost line |
| 8 | **Precedents overfit** (one odd owner correction skews triage) | Precedents are weighted and decay; k ≤ 5; rules are created only after a repeated pattern and owner confirmation; the eval guards interrupt recall |
| 9 | **Cross-domain leak** via notifications or providers | Instance-per-domain; pointer-only Telegram for work; domain-provider policy in the llmproxy; RLS invariants at zero tolerance |
| 10 | **Prompt injection through repos, messages or transcripts** | Rule-of-two table enforced by capabilities; tool-less readers; taint propagation into gateway decisions; injection suite in CI |
| 11 | **Company policy delays the work domain indefinitely** | P1–P3 are fully valuable on personal data and personal repos; the work instance is a config, not a rewrite |
| 12 | **Single VPS loss** | All state in Postgres + git; encrypted off-site backups; weekly automated restore drill |
| 13 | **Owner maintenance exceeds 1 h/week** | Deterministic self-health checks; no plugins or marketplaces; weekly batch upgrades; supervision time measured and reported |

Unknowns I'd spike first (each ≤ 1 day): Pydantic AI's Anthropic cache-point control for a 1-hour cached dossier prefix [UNVERIFIED]; the DBOS + Pydantic AI step granularity for tool calls that consult other agents (child workflows); Telegram forum-topic ergonomics on desktop for long technical threads; the CPU latency of the local embedding model at our volume.

---

## 14. What I deliberately left out, and why

- **Hermes Agent and OpenClaw anywhere in the control path** [settled]. Not even as the Lead persona runtime: the Lead is where context ownership matters most.
- **A knowledge-graph database** (Graphiti/Neo4j). Postgres claims with entity links and recursive CTEs cover the queries we know about. Revisit only if the per-category retrieval eval shows multi-hop failures that a graph projection fixes.
- **Autonomous "dreaming" that writes confirmed memory, or self-modifying skills.** Consolidation proposes; it never promotes. This is the OpenClaw skill-workshop lesson.
- **Agents as long-lived processes, heartbeats or proactive loops.** Everything is triggered; proactivity comes from schedules and deterministic detectors (due dates, anchors, conflicts).
- **Free-form agent-to-agent chat, A2A, or MCP as the internal bus.** Typed envelopes in Postgres are enough. MCP is used only as a façade for external harnesses (memory read for probes and EMs).
- **LiteLLM and third-party LLM gateways.** A ~800-LOC proxy we own is safer and enforces domain policy.
- **Fine-tuning the writing style.** Retrieval plus style cards first; revisit if blind A/B plateaus and data policy allows [settled].
- **Live meeting bots and live in-meeting assistance.** Legal and platform headwinds; transcripts after the fact come first [settled].
- **WhatsApp, MTProto user clients, Slack browser tokens.** ToS and ban risk; Tier C only with explicit risk acceptance later [settled].
- **A custom web dashboard in the MVP.** Telegram + CLI suffice for the scenario. The Workbench arrives in P3 because deep Lead discussions deserve a better surface, and because it is the only acceptable surface for work content.
- **Cedar or OPA policy languages.** A typed action registry plus ordered rules in code are auditable at this scale; revisit when rules exceed ~50.
- **Kubernetes, microservices, Temporal, Redis, Kafka.** One VPS, one database, six small processes.
- **Emotion or tone analytics on colleagues, and voiceprints.** Legally barred in the workplace (EU AI Act) and not needed [settled].
- **Multi-user features.** Single owner by design; the `approver='owner'` CHECK is intentional.
