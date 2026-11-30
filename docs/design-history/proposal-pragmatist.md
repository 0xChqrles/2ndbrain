# Personal Agent OS: architecture proposal, pragmatist lens

Status: proposal, 2026-11-29. Inputs: `docs/founding-brief.md` (authoritative), `REQUIREMENTS.md` v0.1, `docs/research/DIGEST.md` and the full reports.
Lens: one person builds the MVP in 2 to 3 focused weeks and runs it in under 1 hour a week. For every component I ask whether plain Postgres plus a little code can do the job, and I reuse existing harnesses wherever that saves real work.

---

## 1. Thesis

Build **one TypeScript codebase, one Postgres, and two long-running processes split by a single rule: the process that holds secrets never reasons, and the process that reasons never holds secrets.**
- `sbrain-gate` is deterministic. It holds every real credential: model API keys, send tokens, connector tokens and the Telegram bot. It is the only path to the outside world. It runs the Action Gateway, the LLM metering proxy, connectors, the owner channel and the kill switch.
- `sbrain-core` holds no credentials. It does all the LLM work (triage, Chief of Staff reasoning, writing) and launches throwaway containers. In those containers, an unmodified **Claude Code harness** runs the Project Lead read-only, and later the Engineering Managers read-write.

"Persistent agents" are rows plus files: an identity, a prompt, grants and a memory scope. Events wake them, and each activation assembles its own context. "Workflows" are explicit state machines in domain tables (`cases`, `missions`), and Postgres jobs advance them. Approvals are rows. Memory is typed claims with provenance and status in Postgres. Hand-written knowledge lives in git, and an agent's "view" is materialized into its sandbox, filtered by its grants. There is no workflow engine, no agent framework as control plane, no vector DB, no message bus and no dashboard in v1. The cockpit is a private Telegram forum (one topic per agent), plus `sbrain attach`, which drops the owner into a real Claude Code session in any Lead's sandbox.

---

## 2. Language, runtime, libraries

### 2.1 Decision: TypeScript only (Node 24 LTS), resolving the Python vs TypeScript tension

| What we'd want from Python | Do we need it? | TS answer |
|---|---|---|
| DBOS Transact (durable workflows) | **No.** Every long wait in this system is an approval or a reply. Both are rows, and the workflow simply ends while it waits. Agent turns are seconds to minutes. Missions resume from the engine's own session reference. What is left is a job queue plus explicit state machines. | `graphile-worker` 0.18 (Postgres, LISTEN/NOTIFY, crontab, `job_key` dedup, named serial queues). **Tripwire:** the day we write generic step memoization or child-workflow plumbing, adopt DBOS-TS 5.7, which has the same Postgres-only model. |
| Pydantic AI (multi-provider loop, typed output, deferred tools) | Partly: provider normalization and typed output. Its "deferred tools" approval flow is replaced by our gateway. | Vercel AI SDK core (`ai`, `@ai-sdk/anthropic`, `@ai-sdk/google`) + `zod`. It sits behind our 1-file `llm.ts`, so it can be swapped for direct SDKs (~150 LOC per provider). |
| Claude Agent SDK | Yes, and it is **strongest in TS** (Python lags, and its `can_use_tool` needs a dummy-hook workaround) | `@anthropic-ai/claude-agent-sdk` 0.3.x, used **only inside the agent container image** |
| Codex driver | Later | `codex app-server generate-ts` produces the protocol types; we write a thin JSON-RPC client |
| Memory libs (mem0, graphiti, cognee) | **No.** Research says none should be our system of record. | Our own SQL |
| Speech and ML (whisper, pyannote, embeddings) | Later phases, as **tools**, not libraries | Separate containers with a JSON CLI or HTTP contract (`llama-server --embedding`, `whisper.cpp`). We never import them. |

Rule: **no second language in code we write.** Anything Python-only runs as a container behind a CLI or HTTP contract.

### 2.2 Dependency list (complete for MVP)

Runtime: `postgres` (postgres.js: raw SQL tagged templates, no ORM), `graphile-worker`, `zod`, `ai` + `@ai-sdk/anthropic` + `@ai-sdk/google`, `@modelcontextprotocol/sdk` (MCP server for containerized agents), `grammy` (Telegram), `chrono-node` (deadline resolution), `canonicalize` (RFC 8785 JSON canonicalization for action hashes), `pino` (JSON logs to journald), `commander` (CLI). Agent image only: `@anthropic-ai/claude-agent-sdk` pinned to the Claude Code CLI version. Dev: `vitest`, `tsx`, `typescript`.

That is 11 runtime dependencies. Migrations are numbered `.sql` files applied by a 40-line runner. Infra: PostgreSQL 18 (PGDG apt) with `pgvector` 0.8.7 (installed day 1, used from Phase 1), rootless Docker, Tailscale, systemd, `sops` + `age`, `restic`.

**Not used:** LiteLLM (two malicious releases in 2026), Redis, NATS, an ORM, a vector DB, Langfuse, Hermes, OpenClaw, LangGraph, DBOS (until the tripwire fires).

---

## 3. Components and deployment

### 3.1 Component diagram

```
                         Owner (phone / laptop)
             Telegram private forum            SSH over Tailscale
             (topics: CoS, Lead:runtime,       `sbrain` CLI, `sbrain attach <agent>`
              Mission:<x>, System)                       |
                    | long-poll (outbound only)          |
+-------------------v------------------------------------v--------------------------+
| VPS (no public ports; Tailscale only)                                             |
|                                                                                   |
|  +---------------------- sbrain-gate (unix user sbrain-gate) ------------------------+  |
|  |  DETERMINISTIC. HOLDS ALL SECRETS. NO LLM REASONING.                        |  |
|  |  - owner channel: Telegram bot (notify, approve buttons, chat ingress,     |  |
|  |    /halt)                                                                  |  |
|  |  - Action Gateway: policy eval -> approvals -> executors -> audit chain    |  |
|  |      executors: chat.send(mock), github.issue.create, memory.confirm,      |  |
|  |      mission.start, ...                                                    |  |
|  |  - llm-proxy :8787  (virtual keys -> real keys, budget reserve/settle,     |  |
|  |    ledger, per-domain provider allowlist, halt)                            |  |
|  |  - connectors: sim (MVP), later gmail/calendar/github/slack/signal         |  |
|  |      -> raw_events                                                         |  |
|  |  - local API on unix socket: POST /actions (propose), GET /policy          |  |
|  +------^-------------------------------------^------------------------------+  |
|         | unix socket (propose)                | HTTP via docker bridge (LLM)    |
|  +------+------------- sbrain-core (unix user sbrain-core) ----------------------+   |
|  |  REASONS. HOLDS NO SECRETS (only a virtual LLM key and its DB role).    |   |
|  |  - normalizer + router (deterministic)                                 |   |
|  |  - graphile-worker: case pipeline steps, agent activations, crons      |   |
|  |  - CoS loop, triage/extraction steps, writer + commitment checker      |   |
|  |    (all via llm.ts -> llm-proxy)                                       |   |
|  |  - context assembler + view renderer (per-agent, ACL-filtered)         |   |
|  |  - MCP tool server :8788 (per-run bearer tokens) for containers        |   |
|  |  - container launcher (rootless docker)                                |   |
|  +------+-----------------------------------------------------------------+   |
|         | docker run --rm --network sbrain-agents (internal: no internet)        |
|  +------v---------------------------------------------------------------+     |
|  | sbrain-agent containers (ephemeral, one per activation or mission)      |     |
|  |   Claude Code CLI + Agent SDK + entry.ts                             |     |
|  |   /view (ro)  /repo (ro for Lead; worktree rw for EM)  /session (rw) |     |
|  |   reach ONLY llm-proxy:8787 and mcp:8788                             |     |
|  +----------------------------------------------------------------------+     |
|                                                                                   |
|  PostgreSQL 18 (localhost) roles: sbrain_gate, sbrain_core, sbrain_agent_ro (RLS), owner  |
|  /srv/sbrain/knowledge (git: ADRs, specs, style cards, procedures)                  |
|  /srv/sbrain/mirrors/<repo>.git (read-only mirrors, fetched by sbrain-gate)            |
|  timers: sbrain-backup (nightly), sbrain-restore-test (weekly), sbrain-heartbeat (5 min)  |
+-----------------------------------------------------------------------------------+
```

### 3.2 Processes on one VPS

Hardware: 4 to 8 vCPU, 16 GB RAM, 160 GB disk, EU region (Hetzner-class). Debian 13.

| Unit | User | What | Restart |
|---|---|---|---|
| `postgresql@18-main` | postgres | system of record | systemd |
| `sbrain-gate.service` | `sbrain-gate` | gateway, executors, llm-proxy, connectors, Telegram bot | `Restart=always`, `LoadCredentialEncrypted=` for each secret |
| `sbrain-core.service` | `sbrain-core` | pipeline, workers, agents, MCP server, launcher | `Restart=always` |
| `sbrain-agent` containers | rootless docker of `sbrain-core` | Claude Code harness turns | `--rm`, labelled `sbrain.run=<id>` |
| `sbrain-backup.timer` | `sbrain-ops` | `pg_dump -Fc` piped through `age`, then restic, plus a knowledge-repo push | nightly |
| `sbrain-restore-test.timer` | `sbrain-ops` | restore into a scratch DB, sanity queries, result goes to `system_checks` | weekly |
| `sbrain-heartbeat.timer` | `sbrain-ops` | pings an external dead-man switch (no payload) if both services are healthy | 5 min |

Deploy is `deploy.sh`: `git pull`, then `pnpm i --frozen-lockfile && pnpm build`, then `sbrain migrate`, `systemctl restart sbrain-gate sbrain-core`, and finally `sbrain selftest`, which replays the MVP scenario against a scratch schema with recorded LLM responses. Agent image: `docker build` with the Claude Code CLI version pinned and referenced by digest.

### 3.3 Why two processes and not one or five

- One process would put the LLM output path and the credentials in the same address space and DB role. Then "agents can't self-escalate" holds only by convention.
- Five or more (separate proxy, separate bot, separate connector service) gains nothing for one user, and each extra process is one more thing to watch.
- The split follows the real trust boundary. **DB roles enforce it:** `sbrain_core` cannot write `approvals`, `standing_grants`, `system_flags`, `executions` or `audit_log`. It can only *propose* actions, through the gate's unix socket, and the gate computes the hash.

### 3.4 Later: control plane vs remote execution workers

The container interface is network-shaped from day one. Containers reach only two endpoints: `llm-proxy` (HTTP) and the MCP tool server (HTTP + bearer token). They never touch the DB. Splitting the planes then means:
1. Add a `sbrain-worker` entrypoint (same codebase) on another host: an extra VPS, a GPU box, the laptop, or company infra.
2. It pulls work over Tailscale: `POST /v1/worker/claim {capabilities, domains}` (lease 60 s, renewed), `POST /v1/worker/events`, `POST /v1/worker/complete`. The calls are pull-based and NAT-friendly.
3. The worker runs the same container image locally. It points `ANTHROPIC_BASE_URL` at the control plane's llm-proxy over the tailnet, or at a local company-provided proxy when the mission's domain demands company credentials.
4. Workers never get DB credentials (orchestration research: company-infra workers get a narrow relay API).

No code in the agent image changes. Only the launcher changes: local docker becomes a remote claim.

---

## 4. Agent runtime model

### 4.1 What an agent *is*

An agent is a definition file in the system repo plus rows. It is not a process.

```
agents/
  cos.md                # YAML frontmatter + system prompt
  pl-runtime.md
  writer.md
  modes/{quick,discuss,explore,socratic,review,decide,plan}.md   # interaction-mode prompt fragments
```

```yaml
# agents/pl-runtime.md frontmatter
id: pl:runtime
role: project_lead
runtime: harness            # harness | loop | step
model_route: lead           # key into config/models.yaml
domain: synthetic           # personal | professional | synthetic
projects: [runtime]
memory_scopes: [project:runtime, org:people]   # read grants; enforced by RLS
may_propose: [memory.propose, doc.propose, mission.propose]   # gate re-checks against policy.yaml
budget: {per_turn_usd: 1.50, per_day_usd: 8}
consult: {can_consult: [pl:*], max_depth: 1}
```

On boot, `sbrain-core` loads the files into `agents` (with a content hash). Agents cannot edit them: the files are owned by the deploy user and are not mounted writable anywhere.

### 4.2 Three runtimes, chosen by whether the agent needs a filesystem

| Runtime | Who | Mechanism | Why |
|---|---|---|---|
| **step** | triage, extraction, writer, commitment-checker, brief condensation | one `llm.structured(role, zodSchema, messages)` call, no tools | Deterministic shell around one judgement |
| **loop** | Chief of Staff (case reasoning, owner chat) | our own tool loop: AI SDK `generateText({tools, stopWhen: stepCountIs(8)})`. Tools are TS functions bound to the caller's identity. | Multi-provider and cheap. No filesystem needed. ~200 LOC. |
| **harness** | Project Lead (read-only), later Engineering Managers (read-write) | **unmodified Claude Code via the Agent SDK** in a `sbrain-agent` container | Claude Code is already excellent at exploring a codebase (Read/Grep/Glob, long context, subagents). Rebuilding code search and a file tool loop would be weeks of work and worse. |

**Project Lead as a read-only coding harness** is the biggest reuse in this design:
- `/repo` is a read-only bind of the project's mirror worktree, and `/view` is a read-only rendered memory view.
- `allowedTools: ["Read","Grep","Glob","mcp__sbrain__*"]`, `disallowedTools: ["Bash","Write","Edit","NotebookEdit","WebFetch","WebSearch"]`.
- Isolation flags: `settingSources: []`, `strictMcpConfig: true`, `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, a per-run `CLAUDE_CONFIG_DIR`, `ENABLE_CLAUDEAI_MCP_SERVERS=false`, never `--bare` (it disables hooks), never an OAuth login.
- The model is reached through `ANTHROPIC_BASE_URL=http://llm-proxy:8787` with a per-run virtual key. The key is worthless outside our proxy.

Even if repo content injects the PL, the container has no writable mount except `/session`, no network except our two endpoints, and its only "outward" tools are MCP tools that create proposals.

**Model-agnosticism hedge for the PL:**
- The PL's identity, memory and transcripts are ours.
- The container contract is `entry.ts` reading `RunSpec` JSON and emitting `RunResult` JSON. A second implementation of that contract (OpenCode over its HTTP API, or Gemini CLI over ACP) can be dropped in per agent through `runtime_engine: claude|opencode|acp:gemini`.
- For cross-vendor second opinions, the PL can call MCP `second_opinion(question)`. That is a plain `llm.structured` call routed to GPT-6.2 Astra or Gemini 4 Carbon.

### 4.3 Activation

Every activation is a graphile-worker job on a **named queue per (agent, thread)**, so turns for one thread are serial and different threads run in parallel. Triggers:

| Trigger | Source | Job |
|---|---|---|
| owner message in a topic | `events` (trust=owner) | `agent.turn` |
| consultation request | `agent_messages.kind=consult.request` | `agent.turn` (mode=consult) |
| routed event subscription | router writes `event_routes`; agent subscription rules in its frontmatter | `agent.observe` (cheap step: does this change project memory? produces proposed claims) |
| schedule | crontab (e.g. `pl.digest` daily: new commits in mirror, then proposed claims) | `agent.turn` (mode=digest), off by default per agent |
| mission report | `agent_messages.kind=mission.report` | `agent.turn` |

Every activation creates a `runs` row first (agent, trigger ref, model, budget, deadline, status). The row holds: context item IDs used, tokens, cost, outputs and resulting proposal IDs. Deadline enforcement:
- A job-level timeout kills the container (`docker kill` by label).
- The proxy rejects the run's virtual key after the deadline.
- There are two independent stops; the agent doesn't need to cooperate with either.

### 4.4 Context assembly (deterministic selection, LLM wording)

Context is assembled per activation and never accumulated. `assemble(agentId, trigger)` returns a `ContextPack`:

```ts
type ContextPack = {
  role: string;            // agents/<id>.md body + modes/<mode>.md
  owner_card: string;      // knowledge/personal/owner.md (confirmed prefs only)
  focus: string;           // current priorities (confirmed), focus state
  subject: {               // the thing being handled
    event?: EventView; case?: CaseView; question?: string;
  };
  entities: EntityCard[];  // sender, project, mentioned people (from entity directory)
  thread: MessageView[];   // last N in thread + rolling summary
  memory: ClaimView[];     // retrieval: FTS + entity/project filter + recency + status boost, top 20
  open_items: {commitments: CommitmentView[]; approvals: ProposalView[]; missions: MissionView[]};
  untrusted: Fenced[];     // all third-party text, wrapped <untrusted source=... id=...>…</untrusted>
};
```

Every retrieved item carries its ID, `kind`, `status`, `origin`, `valid_from`, and source refs. The prompt rule "cite IDs" makes replies checkable: the reply validator rejects citations to IDs that were not in the pack.

For **harness** agents, the same pack is rendered as files into `/view` (`CONTEXT.md`, `project/dossier.md`, `project/decisions.md`, `people/*.md`, `claims/*.md`). Rendering is the ACL boundary: the renderer queries under the agent's RLS role, so a Lead can only grep what it is allowed to see. It can fetch more through MCP `memory_search`, under the same RLS.

### 4.5 How the owner chats with any agent

- **Telegram forum (default, mobile):** a private supergroup with only the owner and the bot, in forum mode. The General topic is the CoS. There is one topic per Project Lead (`Lead: runtime`), one per active mission (created on `mission.start`, closed on completion), and `System` for ops alerts. A message in a topic is an event addressed to that agent. `/mode socratic` (or `explore`, `quick`, ...) sets the thread mode, persisted on `threads.mode`. Replies are chunked. "Details" buttons open the full text as a Telegram message or a file.
- **CLI streaming (laptop):** `sbrain chat pl:runtime` uses the same `threads` and `messages` tables and streams tokens in the terminal over SSH.
- **Deep mode, `sbrain attach pl:runtime` (laptop):** this starts an *interactive* Claude Code TUI inside a fresh PL container with the same `/view`, `/repo`, MCP tools and restrictions. The owner gets the full Claude Code experience for a long architecture discussion, at zero UI cost. When it exits, the session JSONL is harvested into `messages`, and an `agent.observe` step proposes claims from it. The same command works for missions later (`sbrain attach mission:<id>`).
- Canonical transcript: `messages` (ours). The SDK session directory (`/session`, volume `sbrain-sess-<thread>`) is a **cache** for `resume`. If it is lost, the next turn rebuilds from `messages` plus a summary.

---

## 5. Inter-agent communication

### 5.1 Transport

There is one table, `agent_messages`. A new row enqueues a job for the recipient (job_key = message id, so it is idempotent). There is no bus, no A2A and no MCP between our own agents. Agents never "chat"; they exchange typed envelopes.

```ts
const Envelope = z.object({
  id: z.string().uuid(),            // uuidv7
  corr_id: z.string().uuid(),       // conversation / case correlation
  parent_id: z.string().uuid().nullable(),
  kind: z.enum(['consult.request','consult.reply','mission.brief','mission.report','note','cancel']),
  from: AgentId, to: AgentId,
  case_id: z.string().uuid().nullable(),
  mission_id: z.string().uuid().nullable(),
  domain: Domain, project_id: z.string().uuid().nullable(),
  sensitivity: z.number().int().min(0).max(3),
  hop_path: z.array(AgentId),       // ancestry for cycle detection
  depth: z.number().int(),
  budget_usd: z.number(),           // allotted to the recipient, carved from the sender's remaining budget
  deadline: z.string().datetime(),
  tainted: z.boolean(),             // sender's turn read untrusted content
  body: z.unknown(),                // validated by kind below
});

const ConsultRequest = z.object({
  question: z.string().max(2000),
  answer_shape: z.enum(['feasibility','facts','opinion','freeform']),
  mode: z.enum(['quick','thorough']),
  context_refs: z.array(Ref),       // ids the sender wants the recipient to see (still ACL-filtered)
});
const ConsultReply = z.object({
  answer: z.string().max(4000),
  verdict: z.enum(['feasible','feasible_with_risks','infeasible','unknown']).optional(),
  confidence: z.number().min(0).max(1),
  blockers: z.array(z.string()), assumptions: z.array(z.string()),
  citations: z.array(Ref).min(1),   // validator: must be ids from the recipient's context pack
  proposed_claims: z.array(ClaimDraft).max(5),
});
const MissionBrief = z.object({
  goal: z.string(), repo: z.string(), base_ref: z.string(),
  mode: z.enum(['code','deepcode','ultracode']),
  constraints: z.array(z.string()), acceptance_criteria: z.array(z.string()).min(1),
  context_refs: z.array(Ref), budget_usd: z.number(), wallclock_max_min: z.number(),
  allowed_actions: z.array(ActionType),   // ⊆ proposer's; gate re-checks
});
const MissionReport = z.object({
  status: z.enum(['progress','blocked','done','failed','cancelled']),
  summary: z.string().max(1500), branch: z.string().optional(),
  checks: z.array(z.object({name: z.string(), ok: z.boolean(), detail: z.string().optional()})),
  decisions: z.array(ClaimDraft), open_questions: z.array(z.string()),
  cost_usd: z.number(),
});
```

### 5.2 Bounds (enforced in `sendMessage()`, not prompts)

- **Depth:** `depth ≤ 2` globally (CoS → PL → other PL). A consult reply never increments depth.
- **Cycles:** reject if `to ∈ hop_path`. There are no consults back up the chain.
- **Fan-out:** at most 3 open consults per case, and at most 2 per agent turn.
- **Budget:** a child gets `min(requested, 0.5 × sender_remaining)`. The proxy enforces it through the child run's virtual key. The total spend per case is capped (CoS case default $0.60 including consults).
- **Deadline:** consult default 3 min (quick) or 15 min (thorough). On timeout the case continues with `lead_status: no_answer`, which the owner sees ("Lead: no answer in 3 min").
- **Who may delegate:** missions are created only through the `mission.start` *action* (gate + approval). Agents can propose missions; they cannot spawn them. Specialized subagents inside a mission are the engine's own subagents, capped by the mission's budget and the container. They do not appear in our protocol.
- **Taint:** a reply from a tainted run arrives `tainted=true`. The CoS treats it as data. Proposals built from tainted inputs are marked, and later standing grants can exclude tainted proposals.

---

## 6. Event ingestion and routing

```
connector (sbrain-gate) ──► raw_events ──► normalize (core) ──► events ──► route ──► triage ──► cases / claims / nothing
   at-least-once          unique(source,account,external_id)  deterministic   deterministic   rules, then Haiku
```

1. **Connectors** live in `sbrain-gate`, because they need credentials. They verify, write the raw payload to `raw_events` with `ON CONFLICT DO NOTHING`, then ack and advance `source_cursors`. No LLM. Every connector also has a reconciliation sweep, because push delivery is only a latency optimization. A connector refuses to start without an active `source_grants` row (scope, domain, direction, retention days, approved_by, approved_at).
2. **Normalizer** (per-source pure function, unit-tested with fixtures) maps the raw payload to `events`: direction in/out, `thread_key`, author, participants, text, `trust` (owner | system | untrusted), `content_hash`, `domain` (from the source grant, never from content).
3. **Router** (deterministic, ordered rules from `config/routing.yaml`):
   1. `domain` = source grant's domain. Immutable.
   2. **Project:** channel/repo/thread-to-project map. If none, the thread inherits the project of earlier routed events. If still none, the sender's single active project. If still none, LLM classify (Haiku, schema `{project_id|null, confidence}`), accepted only if confidence ≥ 0.8. Otherwise the event becomes `unrouted` and goes to the brief.
   3. **People:** resolve `entity_aliases`. Unknown senders become `entities(kind=person, status=unverified)`; they never get VIP treatment.
   4. **Sensitivity:** max of the source default, the project default and keyword rules (`salary|legal|security incident`, ...).
   Output: `event_routes(event_id, project_id, method, confidence)`.
4. **Triage** (step runtime):
   - **Rules first:** muted channels and bots become `noise`. Owner outbound goes to extraction only (it is never a request to the owner).
   - **Then** Haiku 5.5 with schema:
     ```ts
     { kind: 'request'|'question'|'info'|'fyi'|'noise',
       asks: {text, addressed_to_owner: boolean}[],
       commitments: {who:'owner'|'other', text, due_text?}[],
       decisions: {text}[], urgency_hint: 'now'|'today'|'week'|'none' }
     ```
   - Dates are resolved by `chrono-node` against `occurred_at` and the owner's timezone, never by the model.
   - Every extracted item must quote a span of the event. A deterministic substring check drops unquoted items.
5. **Outputs:**
   - `request` or `question` addressed to the owner creates or updates a `cases` row (one case per thread_key + ask).
   - Commitments and decisions become `claims` with `status=observed` when the author is the owner (it is an observed fact that he said it) or `proposed` otherwise. Owner commitments with dates also become `commitments` rows.
   - `fyi` and `info` go to `brief_items`.
   - Everything else is just stored.

Agents receive **views**, never the firehose: a Lead sees events whose route matches its projects, filtered by RLS.

---

## 7. Memory architecture

### 7.1 Canonical homes

| Artifact | Canonical | Why |
|---|---|---|
| Raw and normalized events, messages, transcripts | **DB** | Append-only, needs ACL and erasure |
| Claims (facts, preferences, decisions, commitments, assumptions, risks, notes) | **DB** | Typed, temporal, provenance, status workflow |
| Operational state (cases, commitments, proposals, actions, approvals, missions, ledger) | **DB** | Transactions |
| ADRs, RFCs, specs, project charter, owner card, style cards, procedures/playbooks | **git** (`/srv/sbrain/knowledge`) | Human-reviewed prose, diffable, portable. Indexed into `doc_chunks` on commit (post-commit hook enqueues `docs.index`). |
| Agent definitions, policy, routing rules, model routes | **git** (system repo) | Code review is the change process |
| Embeddings, rendered `/view` dirs, Markdown exports | **cache** | Rebuildable |

Agents propose git changes through the `doc.propose` action. The gate writes a branch `proposals/<id>` in the knowledge repo, and the owner approves the merge. Nightly `sbrain export` renders confirmed claims per project into `knowledge/exports/` (generated, read-only) for portability.

### 7.2 Core tables (abridged DDL)

```sql
create table entities (
  id uuid primary key default uuidv7(),
  kind text not null check (kind in ('person','project','channel','repo','org')),
  name text not null, domain text not null, status text not null default 'active',
  attrs jsonb not null default '{}');
create table entity_aliases (entity_id uuid references entities, alias_kind text, value text,
  primary key (alias_kind, value));

create table raw_events (
  id uuid primary key default uuidv7(), source text, account text, external_id text,
  received_at timestamptz default now(), domain text not null, payload jsonb not null,
  unique (source, account, external_id));

create table events (
  id uuid primary key default uuidv7(), raw_id uuid references raw_events on delete cascade,
  source text, direction text check (direction in ('in','out')), domain text not null,
  occurred_at timestamptz, thread_key text, author_id uuid references entities,
  participants uuid[], text text, trust text check (trust in ('owner','system','untrusted')),
  content_hash bytea, project_id uuid references entities, sensitivity smallint not null default 1,
  tsv tsvector generated always as (to_tsvector('simple', unaccent_imm(coalesce(text,'')))) stored);

create table claims (
  id uuid primary key default uuidv7(),
  kind   text not null check (kind in ('fact','preference','assumption','decision','commitment',
                                       'request','question','risk','procedure','note')),
  status text not null check (status in ('observed','inferred','proposed','confirmed',
                                         'rejected','superseded','retracted')),
  text text not null,
  subject_id uuid references entities, predicate text, object_id uuid references entities,
  attrs jsonb not null default '{}',               -- due_at, owner_id, counterparty_id, ...
  valid_from timestamptz, valid_to timestamptz,    -- world time
  recorded_at timestamptz not null default now(),  -- belief time start
  invalidated_at timestamptz,                      -- belief time end (superseded/retracted/rejected)
  supersedes uuid references claims,
  origin text not null check (origin in ('owner','system','agent','untrusted')),  -- set by code
  author text,                                     -- agent id or 'owner' or 'rule:<id>'
  tainted boolean not null, confidence real,
  domain text not null, project_id uuid references entities, sensitivity smallint not null,
  tsv tsvector generated always as (to_tsvector('simple', unaccent_imm(text))) stored,
  embedding halfvec(1024), embedding_model text);   -- null in MVP

create table claim_sources (id bigserial primary key,
  claim_id uuid not null references claims on delete cascade,
  event_id uuid references events on delete cascade, doc_path text, doc_rev text, quote text,
  check (event_id is not null or doc_path is not null));
create unique index on claim_sources (claim_id, coalesce(event_id::text, doc_path));
-- unaccent_imm(): IMMUTABLE wrapper around unaccent() so it can be used in generated columns

create table claim_transitions (id bigserial primary key, claim_id uuid references claims,
  from_status text, to_status text, actor text not null, reason text, at timestamptz default now());

create table doc_chunks (id uuid primary key default uuidv7(), path text, rev text, heading text,
  text text, domain text, project_id uuid, sensitivity smallint, tsv tsvector, embedding halfvec(1024));

create table commitments (id uuid primary key default uuidv7(), claim_id uuid references claims,
  side text check (side in ('me','them')), counterparty_id uuid references entities,
  text text, due_at timestamptz, status text check (status in ('open','done','dropped','overdue')),
  last_nudged_at timestamptz, domain text, project_id uuid);
```

### 7.3 Epistemic status rules (enforced in SQL, not prompts)

- `claims.status` changes only through `claim_transition(claim_id, to_status, reason)`, a `SECURITY DEFINER` function. It reads the actor from `current_user` and `current_setting('sbrain.actor')`.
- **`sbrain_core` and agent roles may create `observed | inferred | proposed`, and may transition to `superseded`** (only when creating a superseding claim of the same or lower status).
- **Only `sbrain_gate` may set `confirmed`, `rejected` or `retracted`.** It does so only as the executor of an owner-approved action: `memory.confirm`, the confirm buttons in the brief, or the post-execution hook of an approved `chat.send` that contained a commitment.
- Rule `origin=untrusted`: these claims can never become `confirmed` directly. Confirmation creates a *new* claim with `origin=owner` that `supersedes` the old one and keeps its sources.
- Supersession never overwrites. "As of T" means `recorded_at ≤ T AND (invalidated_at IS NULL OR invalidated_at > T)`.

### 7.4 ACL enforcement

- **RLS** on `events`, `claims`, `doc_chunks` and `commitments` for role `sbrain_agent_ro`. Policy: `domain = ANY(agent_domains()) AND (project_id IS NULL OR project_id = ANY(agent_projects())) AND sensitivity <= agent_max_sensitivity()`. The functions read `agent_grants` for `current_setting('sbrain.agent')`, which is set by `SET LOCAL` in each agent-context transaction.
- **All** agent-facing reads (context assembly, view rendering, MCP `memory_search`) use the `sbrain_agent_ro` pool. Pipeline code uses `sbrain_core`, which is broader.
- **Zero-tolerance tests:** for every agent and every seeded item it must not see, assert that no read path returns it.
- **Domain separation:** MVP has one DB with a `domain` column (`synthetic` and `personal` only). Professional data never enters this DB. In Phase 4 the professional domain gets its own database (or its own host on approved infra), with its own roles, keys and backups. The code is domain-parameterized from day 1.

### 7.5 Retrieval

- **MVP:** filter by entity and project (structured), then `websearch_to_tsquery('simple', unaccent(q))` ranked by `ts_rank_cd`, plus `pg_trgm` on entity names. Score = `rank × status_boost(confirmed 1.0, observed 0.9, inferred 0.6, proposed 0.5) × recency_decay(30d half-life, none for decisions and preferences)`. Top 20 into the pack.
- **Phase 1:** add a `sbrain-embed` container (`llama-server --embedding`, Qwen3-Embedding-0.6B or Harrier, chosen on our eval), an HNSW index on `halfvec`, and reciprocal-rank fusion of FTS and vector. Only if the retrieval eval shows FTS misses (memory research: explicit memory often doesn't beat strong raw-history RAG, so measure first).
- Harness agents can additionally grep `/view` and `/repo` themselves ("agentic search"), which is very strong on code.

### 7.6 Correction, deletion, consolidation

- **`sbrain forget <event|claim|source|person>`** hard-deletes raw events and events (cascade), deletes claims whose sources are all deleted, and re-renders views. It logs only IDs in the audit log. Backups age out on a 30-day restic retention, documented as the erasure horizon.
- **Conflict detection (Phase 1):** a nightly SQL job finds pairs with the same `(subject, predicate)`, a single-valued predicate, overlapping validity and different objects. The pair becomes a `brief_items(kind=conflict)` row. An LLM is used only for semantic near-duplicate suggestions, and the output is proposals.
- **Consolidation (Phase 2+):** a weekly PL job proposes dossier updates as a `doc.propose` diff, which the owner approves or ignores.

---

## 8. Action Gateway and permissions

### 8.1 Data model

```sql
create table proposals (id uuid primary key default uuidv7(), case_id uuid, agent text not null,
  what text not null, why text not null, recommendation text not null,      -- the 3 lines
  tier text check (tier in ('interrupt','approve','brief','silent')),
  status text check (status in ('pending','approved','partial','rejected','expired','superseded')),
  superseded_by uuid, expires_at timestamptz not null, created_at timestamptz default now());

create table actions (id uuid primary key default uuidv7(), proposal_id uuid references proposals,
  type text not null, params jsonb not null, actor text not null, domain text not null,
  target text not null, risk text check (risk in ('low','medium','high')),
  context_refs jsonb not null, tainted boolean not null,
  action_hash bytea not null unique,      -- sha256(JCS({type,params,actor,domain,target,policy_rev}))
  status text check (status in ('proposed','denied','awaiting_approval','approved','executing',
                                'succeeded','failed','cancelled','expired')),
  decision jsonb, created_at timestamptz default now());

create table approvals (id uuid primary key default uuidv7(), action_id uuid unique references actions,
  action_hash bytea not null, channel text check (channel in ('telegram','cli')),
  rendered_hash bytea not null,           -- hash of the exact card text the owner saw
  granted_at timestamptz default now(), expires_at timestamptz not null,
  used_at timestamptz, revoked_at timestamptz);

create table standing_grants (id uuid primary key default uuidv7(), action_type text not null,
  actor text not null, domain text not null, constraints jsonb not null,  -- per-param: eq | enum | prefix | max
  allow_tainted boolean not null default false, max_uses int, uses int not null default 0,
  budget_usd numeric, expires_at timestamptz not null, created_by text not null default 'owner',
  revoked_at timestamptz, created_at timestamptz default now());

create table executions (action_id uuid primary key references actions, started_at timestamptz,
  finished_at timestamptz, external_ref text, result jsonb, error text);    -- idempotency anchor

create table audit_log (seq bigserial primary key, at timestamptz default now(), actor text,
  kind text, ref uuid, payload jsonb, prev_hash bytea, hash bytea);         -- hash chain

create table system_flags (key text primary key, value jsonb, updated_by text, updated_at timestamptz);
-- 'halt' => {on: bool, reason, at}; 'focus' => {mode, until}
```

`sbrain_core` has `SELECT` only on all of these. All writes happen in `sbrain-gate`.

### 8.2 Executors

```ts
interface Executor<P> {
  type: ActionType;                       // 'chat.send' | 'github.issue.create' | 'memory.confirm' | 'mission.start' | 'doc.propose' ...
  schema: z.ZodType<P>;
  target(p: P): string;                   // 'sim:#runtime/thread/123', 'github:test-org/runtime'
  risk(p: P, ctx: PolicyCtx): Risk;       // e.g. new recipient => high
  render(p: P): string;                   // exact human-readable line shown in the card
  execute(p: P, key: string /* action_id */): Promise<{externalRef: string; result: unknown}>;
}
```

Executors are idempotent by `action_id`. External calls pass it as an idempotency key where the API supports one; otherwise `executions` is checked first and `external_ref` is looked up.

### 8.3 Policy evaluation order (deny by default; the same function runs at propose time and again at execute time)

```
1. halt flag on                                  -> DENY (halted)
2. unknown type / params fail schema             -> DENY
3. actor not allowed to propose type             -> DENY   (policy.yaml: role -> action types)
4. domain rules: provider/destination allowed for domain; recipient domain matches data domain
                                                 -> DENY
5. data-flow: any context_ref.sensitivity > target clearance, or a cross-project ref
              to a recipient who is not a stakeholder of that project
                                                 -> mark 'disclosure_warning' (never grant-eligible)
6. hard denies (policy.yaml: e.g. force-push, merge to main, delete, send to unverified person)
                                                 -> DENY
7. budget/rate: action-type rate limits, mission budget remaining
                                                 -> DENY
8. standing grant matches (type, actor, domain, constraints; tainted ok?; uses<max; unexpired; unrevoked)
                                                 -> ALLOW (grant use recorded)
9. approval exists: hash equal, unexpired, unused, unrevoked
                                                 -> ALLOW (consume: UPDATE … SET used_at=now() WHERE used_at IS NULL)
10. otherwise                                    -> NEEDS_APPROVAL
```

Internal, reversible, no-egress actions (`task.create`, `brief.add`, `claim.propose`) are `risk=low`. `policy.yaml` marks them `auto` (step 8 via a built-in grant), so silent internal work needs no approvals.

### 8.4 Approval UX binding

- A proposal with N actions is sent as one card. Each action is rendered on its own numbered line using `executor.render()`. The card text is hashed into `rendered_hash`.
- Telegram callback data is `a:<proposal_id_short>:<rendered_hash_8>`. On tap, the gate does the following:
  - checks that `from.id` is the owner's id and the chat is the owner's forum;
  - re-renders the card from the current rows and compares hashes. If anything changed (superseded, edited), it refuses and posts the new card;
  - inserts one `approvals` row per action, with `expires_at = min(proposal.expires_at, now + type TTL)` (send 24 h, high-risk 1 h).
- Buttons: `Approve all (N)`, `Approve 1 only` (when N > 1), `Details`, `Edit`, `Reject`, `Not needed` (feedback that the interruption was unnecessary).
- A text "yes" counts only when it is a Telegram *reply* to the card, or when exactly one proposal is pending in that topic.
- **Edit:** free text such as "say Monday, not Friday" goes back to the CoS. The CoS produces a new proposal, the old one is marked `superseded`, and new hashes mean a new approval is needed.
- **High-risk actions** (merge, deploy, first message to a new recipient, anything with `disclosure_warning`) are not approvable from Telegram. The card says `Approve on CLI: sbrain approve 7f3a`. A stolen phone or Telegram session cannot approve them.

### 8.5 Standing grants (earned autonomy)

- Only created by `sbrain grant add …` (CLI, owner unix user), or by tapping `Make standing` on a *suggestion* card. The gate suggests a grant after the same (type, actor, target-pattern) has been approved without modification at least 10 times in 30 days with 0 rejections.
- Constraints are explicit per parameter. Example: `chat.send` with `target` prefix `sim:#runtime`, `text.max_len` 300, `contains_commitment=false` (from the checker), `allow_tainted=false`. Every grant has a mandatory expiry (≤ 30 days, renewable) and a revocation path (`sbrain grant revoke`, or a button on the weekly report).
- Agents have no write path to grants: DB role plus process separation.

### 8.6 Rule of Two per role ([A] untrusted input, [B] private data, [C] external action)

| Role | A | B | C | How C is removed or gated |
|---|---|---|---|---|
| Connectors / normalizer / router | yes | yes | no | No LLM. Code only. |
| Triage / extraction steps | yes | minimal (event + entity names) | no | No tools at all |
| Chief of Staff | yes | yes | **gated** | Proposes only. Every external action is human-approved (or a narrow grant with `allow_tainted=false`, i.e. not derived from untrusted input). |
| Project Lead | yes (repo, project events) | yes | no | Read-only container, no egress, MCP proposal tools only |
| Writer | yes (indirectly) | yes (style corpus) | no | No tools. Output is checked, then approved by the owner as exact text. |
| Engineering Manager (Phase 2) | yes | yes (code) | **gated** | Egress allowlist + credential injection. Push/PR only through gate actions. |
| Gate executors | n/a | n/a | yes | No LLM. Execute only approved hashes. |

### 8.7 Kill switch

- `/halt` in Telegram (owner, any topic, no confirmation) or `sbrain halt` sets `system_flags.halt`. In the same transaction, the gate:
  1. denies every action;
  2. makes the llm-proxy reject every virtual key, so in-flight LLM work dies at its next request;
  3. makes sbrain-core stop claiming jobs (the worker checks the flag before every job);
  4. runs `docker kill $(docker ps -q -f label=sbrain.run)`.
- Resume needs `sbrain resume --confirm` over SSH. Halting is easy; resuming is deliberately hard.
- Runbook step 2, if the box itself is suspect: revoke provider keys in the vendor consoles. Provider-side monthly caps are always set as a backstop.

### 8.8 Budgets

- `budgets(scope, scope_id, period, limit_usd)`: global/day $15, global/month $250, per-agent/day, per-case $0.60, per-run (from the agent file), per-mission (from the brief).
- The llm-proxy, before forwarding, reserves `est = input_tokens_est × in_price + max_tokens × out_price` against every applicable scope in one transaction (`ledger(kind='reserve')`). It parses usage from the response, including SSE `message_delta` events for Anthropic and `usageMetadata` for Gemini, and settles (`kind='settle'`). If any scope would go over, it returns 429 with `sbrain_budget_exceeded`.
- Prices come from `model_prices(model, effective_from, in, out, cache_read)`.
- The proxy's own accounting carries across Claude `resume` (research: the engine's `maxBudgetUsd` resets on resume). The engine caps (`maxBudgetUsd`, `maxTurns`) are a second layer only.

---

## 9. Cockpit and UX (v1)

**Surfaces:**
1. A Telegram private forum: topics CoS, one per Lead, one per Mission, System.
2. The `sbrain` CLI over Tailscale SSH: `status`, `inbox`, `approve`, `chat`, `attach`, `halt`, `forget`, `grant`, `replay`, `eval`, `sim`.
3. **No web UI in v1.** Telegram is a third-party processor, so it is acceptable only for synthetic and personal domains (security research: hidden leak #1). When the professional domain opens (Phase 4), Telegram gets pointer-only pings ("2 approvals pending (work)"), and professional content is shown in a minimal server-rendered page on Tailscale Serve: approvals, missions, spend, halt. That page is about 4 screens.

**Notification object (typed; the renderer enforces the format):**

```ts
type Notification = {
  tier: 'P0_interrupt' | 'P1_approve' | 'P2_brief' | 'P3_silent';
  project_tag: string;   // "Runtime"
  what: string;          // ≤ 90 chars: what happened
  why: string;           // ≤ 90 chars: why it matters / what the Lead says
  recommend: string;     // ≤ 90 chars: what I propose
  proposal_id?: string; detail_ref: string;
};
```

Rendered:
```
Runtime: Alex asks for scheduling-strategy support by Fri 5 Dec.
Lead: feasible, no known blockers (0.8). Touches scheduler/queue.rs only.
Proposal: 1) send prepared reply  2) open tracking issue with Lead's brief.
[Approve all (2)] [Details] [Edit] [Reject] [Not needed]
```

**Tiering is deterministic; the LLM only suggests:**
- **P0** only if a rule in `config/notify.yaml` matches: VIP sender with a deadline under 4 h; security or system critical (budget halt, connector auth failure, failed backup). An LLM-suggested P0 without a rule match is downgraded to P1.
- **P1** (needs approval): delivered immediately in `open` mode. Batched in `focus`.
- **P2** goes into the daily brief (08:30 local) or the post-focus digest.
- **P3** is logged only. Silence is the default.

**Focus modes:**
- `system_flags.focus`: `open | focus(until) | dnd(until) | off-hours` (from a weekly schedule). Set with `/focus 2h`, `/dnd`, `/open`. Calendar-derived focus comes in Phase 3.
- In `focus`, only P0 is delivered. P1 items accumulate, and one digest card is sent when focus ends.
- In `dnd`, only system-critical alerts go out.
- Rate cap: at most 1 P1 push per 20 minutes. Extra P1s are merged into a "3 approvals pending" card.

**Daily brief** (deterministic selection, Sonnet wording, at most 10 lines):
- due and overdue commitments, both "waiting on me" and "waiting on them";
- pending approvals;
- unrouted items;
- conflicts;
- yesterday's cost;
- one line on system health.

Each item has `[Confirm] [Dismiss] [Snooze]` where relevant. Confirm is how proposed claims become confirmed in bulk without separate interruptions.

---

## 10. Model routing per role (`config/models.yaml`)

| Route key | Role | Primary | Fallback | Notes |
|---|---|---|---|---|
| `triage` | classify, extract, route ambiguity | Claude Haiku 5.5 ($0.10/$0.50) | GPT-6 Luna | strict schema; EN/FR eval picks the winner; trial Gemini Decision 1 for routing probabilities |
| `cos` | case reasoning, owner chat, brief wording | Claude Sonnet 5.5 ($2/$10) | Gemini 4 Carbon | prompt-cached owner card + policy summary |
| `lead` | Project Lead harness (owner chat, thorough consults) | Claude Opus 5.5 ($4/$20, cache reads $0.20), high effort | Sonnet 5.5 | via Claude Code harness |
| `lead_quick` | quick consults, `agent.observe` | Claude Sonnet 5.5 | Haiku 5.5 | same harness, cheaper model |
| `second_opinion` | cross-vendor critique | GPT-6.2 Astra | Gemini 4 Carbon | on demand only |
| `writer` | outgoing-message drafting | Gemini 4 Hydrogen ($1.50/$7.50) | Gemini 4 Neon (high stakes) | owner's stated preference; style card + 5 to 10 retrieved examples |
| `checker` | commitment and claim diff of drafts | Haiku 5.5 (different vendor from writer, on purpose) | GPT-6 Luna | plus deterministic number/date/name diff |
| `em_claude` (Phase 2) | missions | Claude Code: Opus 5.5 plan / Sonnet 5.5 implement | — | API key via proxy |
| `em_codex` (Phase 5) | missions | Codex app-server: GPT-6.2 Sol | Astra | |
| `embed` (Phase 1) | embeddings | local Qwen3-Embedding-0.6B / Harrier-oss | — | model id stored per vector |

`domain_providers` in the same file: `synthetic: [anthropic, google, openai]`, `personal: [anthropic, google, openai]`, `professional: []` until company policy names providers (and then likely Vertex for Gemini, because of default logging on the Gemini API since 2026-10-26). The llm-proxy enforces this: a request carrying a virtual key for domain X to a provider outside X's list is rejected. Automated use is API-key only, never consumer subscriptions.

---

## 11. Observability, testing, operations

### 11.1 Observability (our own tables, no external stack)

- `runs`: every activation, with trigger, agent, model(s), context item IDs, tokens, cost, duration, status and outputs. `ledger`: every LLM call. `actions` + `audit_log`: every side effect. `notifications` + feedback. `system_checks`: backup, restore test, connector freshness, dead-lettered jobs.
- Logs: pino JSON to journald, with `run_id`, `case_id` and `action_id` on every line. `journalctl -u sbrain-core -o json | jq` is the trace viewer.
- `sbrain status` (one screen): halt/focus state, today's spend vs caps, pending approvals, oldest open case, failed jobs, connector cursor ages, last backup and restore-test result.
- `sbrain trace <case_id>`: a chronological timeline across events → runs → messages → proposals → actions.
- **Weekly system report** (Sunday brief, 5 lines): cost per agent, approvals (count, median decide time, percent unmodified), interruptions plus "Not needed" rate, failures, grant suggestions. This is the owner's entire weekly ops review and is the main lever for <1 h/week.
- **Alerts** go to the System topic. There are only four: dead-lettered job, connector stale for over 2× its interval, budget halt, backup or restore failure. The external dead-man switch covers "the whole box is down".
- OpenTelemetry/Phoenix: deliberately absent. We can add an exporter later from `runs` if needed.

### 11.2 Testing

- **Unit:**
  - policy evaluation table tests;
  - a property test: "no executor runs without a matching unexpired unused approval or grant";
  - JCS hash stability;
  - normalizers against fixtures;
  - chrono date resolution in EN/FR;
  - the RLS matrix.
- **Replay harness:**
  - `sbrain replay fixtures/<scenario>.jsonl --llm cassette|live`. Fixtures are raw events plus scripted owner taps.
  - The LLM layer (`llm.ts` and the proxy) supports `SBRAIN_LLM_MODE=record|replay`. Responses are keyed by sha256 of the normalized request.
  - Assertions are on DB end state: cases, proposals, actions, claims, commitments, notifications.
  - The harness injects duplicates, reordering, delayed events, and `kill -9` of sbrain-core between steps; each case must reach the same end state exactly once.
- **Harness contract test** (on every Claude Code/SDK bump), against a fixture repo with a planted `.claude/settings.json` hook and `.mcp.json`. It asserts:
  - Bash is unavailable;
  - writes to `/repo` fail;
  - the planted hook does not run;
  - MCP tools work;
  - usage reaches the proxy;
  - the structured reply validates.
- **Evals** (`evals/*.jsonl`, `sbrain eval <suite>`, results stored in `eval_runs` for diffing):
  - `triage`: 120 synthetic messages EN/FR, 20 of them prompt injections. Metrics: precision and recall on requests and commitments, and the false-P0 rate.
  - `retrieval`: 60 Q→expected-source pairs, always compared against a raw-history baseline.
  - `writer`: 40 intents including adversarial ones ("add a deadline"). Metrics: the checker catches 100% of added commitments, plus a blind style A/B with the owner monthly.
  - `acl`: zero-tolerance leaks.
  - `consult`: 20 feasibility questions on the synthetic repo with known answers.
  - Run on every prompt or model change, and weekly via cron (cost-capped at $3 per run).

### 11.3 Operations

- **Secrets:** `secrets/*.sops.yaml` (age-encrypted, in repo), decrypted at deploy into `systemd-creds encrypt`, then `LoadCredentialEncrypted=` per unit. `sbrain-core` receives only its DB password and the llm-proxy virtual key. Each executor's credential is scoped minimally: in MVP, a fine-grained GitHub PAT limited to one repo in a synthetic test org.
- **Backups:** nightly `pg_dump -Fc | age -r <key>`, then restic to an append-only remote (one repository per domain once domains split); the knowledge repo is pushed to a private remote. The weekly automated restore test must pass, or the System topic gets an alert.
- **Upgrades:**
  - Everything is pinned: the pnpm lockfile, the agent image by digest, the Claude Code CLI version, and Postgres and extension minors.
  - A monthly 30-minute upgrade window: bump, run contract tests and `sbrain selftest`, deploy.
  - Out-of-band security bumps only for advisories in our pinned set. We subscribe to GitHub advisories for about 6 packages.
- **Network:** no public ports. Telegram uses long polling, and connectors poll or use outbound sockets. SSH is reachable only over Tailscale. The containers' docker network is `internal: true`.
- **Git hardening** for mirrors: they are fetched by sbrain-gate with `core.hooksPath=/dev/null`, `core.fsmonitor=false` and `protocol.file.allow=never`, and checked out into read-only snapshots for Lead containers.

---

## 12. MVP and roadmap

### 12.1 Exact end-to-end MVP scenario (synthetic data only)

Setup:
- Project `runtime`: a synthetic repo in a test GitHub org, mirrored read-only. Its knowledge folder has a charter, 2 ADRs and an owner card.
- People: `Alex` (runtime stakeholder) and `Sam`.
- A source `sim` with a `source_grants` row in the synthetic domain: a chat simulator in sbrain-gate. `sbrain sim say --as alex --channel runtime "…"` writes through the connector path. Outbound `chat.send` writes to `sim_outbox`, which `sbrain sim tail` shows.

1. `sbrain sim say --as alex --channel runtime "Could we support the new scheduling strategy by Friday? Need it for the demo."`
2. The connector writes `raw_events`; the normalizer creates the event (trust=untrusted, domain=synthetic). The router maps the channel to project `runtime` and Alex to the person entity.
3. Triage (Haiku) returns `request`, ask addressed to the owner, `due_text: "Friday"`. chrono resolves Fri 2026-12-04 18:00 owner-local. A case is created.
4. CoS case step (Sonnet, loop runtime) runs on the context pack: Alex's card, project dossier, related claims ("ADR-002: scheduler is pluggable"), and open commitments to Alex. It decides `consult(pl:runtime, feasibility)`. The rule "technical ask plus project has a Lead" forces the consult anyway.
5. A `consult.request` row is written. The PL activation launches a `sbrain-agent` container (Sonnet for a quick consult). The Lead greps `/repo` and reads `/view`, then returns a validated `ConsultReply`: `feasible`, confidence 0.8, no blockers, citations `[repo:scheduler/strategy.rs, claim:…ADR-002]`, plus one proposed claim ("Scheduling strategy X needs a new Strategy impl; ~1 day").
6. The CoS builds an intent: `{recipient: alex, channel thread, language en, register pro, facts: [feasible], commitments_allowed: ["support X by Fri 4 Dec"]}`.
7. The writer (Gemini 4 Hydrogen) drafts in the owner's style from the style card plus examples. The checker (Haiku plus the deterministic diff) verifies that no commitment or date was added beyond the intent. One retry on failure; if it still fails, the card uses the CoS's plain draft and says so.
8. The CoS proposes 2 actions to the gate: `chat.send` (exact text) and `github.issue.create` (test-org repo, title and body from the Lead's mini-brief). The gate evaluates both as `NEEDS_APPROVAL`, computes the hashes and creates the proposal.
9. The notifier sends a 3-line card to the CoS topic (owner is in `open` mode).
10. Owner taps `Approve all (2)`. The gate verifies the owner id and `rendered_hash`, writes the approvals, executes both (idempotent by action_id) and writes the audit entries.
11. Outcome recording:
    - The sent message re-enters as an outbound event (trust=system, direction=out).
    - The commitment claim is `confirmed` (the owner approved the exact text) with sources [Alex's event, sent event, approval id], plus a `commitments` row due Fri.
    - The Lead receives a `note` envelope ("owner committed X by Fri; issue #12"), and its proposed claim is linked.
    - The case is `done`.
12. The next morning's brief lists "Due Fri: scheduling strategy for Alex (issue #12)".
13. Also in MVP:
    - `sbrain sim say --as me --channel runtime "I'll send Sam the benchmark numbers tomorrow"` produces an observed owner commitment with no notification, and it appears in the brief.
    - The owner chats with the Lead in its topic, and runs `sbrain attach pl:runtime` for a deep session.
    - `/halt` during step 5 kills the container, the case goes to `halted`, and `sbrain resume --confirm` continues it.

**In:** everything above, plus replay, evals (triage, acl, writer, consult), backups, deploy, `sbrain status`/`trace`.
**Out:** real comms sources, embeddings, EMs/missions (only `mission.propose` as a stub claim), meetings, standing grants (table and code path exist; no suggestions yet), conflict detection, web UI, Codex/ACP, remote workers, the professional domain.

### 12.2 Component list and effort (TypeScript, rough)

| # | Component | LOC | Days |
|---|---|---|---|
| 1 | Schema + migrations + RLS + `claim_transition` | 500 SQL | 1.5 |
| 2 | DB pools/roles, config loader (agents, policy, models, routing, notify YAML) | 300 | 0.5 |
| 3 | `sbrain-gate`: Action Gateway (policy eval, JCS hash, approvals, audit chain, halt) | 700 | 2 |
| 4 | Executors: `chat.send`(sim), `github.issue.create`, `memory.confirm`, internal auto actions | 300 | 0.5 |
| 5 | llm-proxy (Anthropic + Gemini passthrough, SSE usage, reserve/settle, virtual keys, domain check, record/replay) | 450 | 1.5 |
| 6 | Telegram bot (forum topics, cards, callbacks, chat ingress, /halt /focus /mode) | 500 | 1.5 |
| 7 | Sim connector + `sbrain sim` + normalizer + router | 400 | 1 |
| 8 | `llm.ts` (AI SDK wrapper: structured, loop) + triage/extraction schemas & prompts | 400 | 1 |
| 9 | Case state machine + jobs (graphile-worker), consult protocol, bounds | 600 | 2 |
| 10 | Context assembler + FTS retrieval + view renderer | 450 | 1.5 |
| 11 | Agent image + `entry.ts` (SDK query, RunSpec/RunResult) + launcher + MCP tool server | 550 | 2 |
| 12 | Writer + checker | 250 | 0.5 |
| 13 | Notifier (tiers, focus, rate cap) + daily brief | 350 | 1 |
| 14 | CLI (`status, approve, chat, attach, halt, resume, forget, trace, replay, eval`) | 400 | 1 |
| 15 | Replay harness, cassettes, fixtures, evals, contract test | 900 | 2 |
| 16 | Ops: systemd units, deploy.sh, backup/restore timers, sops setup | 200 | 0.5 |
| | **Total** | **~7,250** | **~20 days** |

Twenty working days is the top of the 2 to 3 week envelope, and it assumes heavy use of coding agents for the build itself. Cut order if behind: `attach` (→ Phase 1), CLI `chat` (Telegram only), the `consult` eval, the daily brief (send the commitment list unformatted). The security-critical core (items 3, 5, 6, 9, 15) is never cut.

### 12.3 Roadmap after MVP (each phase independently useful)

| Phase | Weeks | Delivers | Useful because |
|---|---|---|---|
| **1. Daily driver** | +2 | commitment ledger with follow-up nudges ("waiting on them" after N days), daily/post-focus briefs, interaction modes polished, embeddings + RRF if eval says so, conflict detection, `doc.propose` (Lead writes ADR/RFC drafts as knowledge-repo branches), grant *suggestions* | The owner can run his personal and side projects through it |
| **2. Engineering Managers** | +3 | `mission.start` action: container + git worktree per mission, egress allowlist proxy with credential injection (adopt sandbox-runtime's proxy or a pinned squid + our injector), Claude Agent SDK EM driver with `canUseTool`/PreToolUse hooks calling the gate, `defer`+resume for long approvals, `code` and `deepcode` modes, Mission topic for mid-mission chat (SDK `send(priority)`), `git.push`/`github.pr.create` via gate, MissionReport to the Lead | Real implementation work on personal repos |
| **3. Personal sources (tier A, opt-in)** | +2 | GitHub own activity + webhooks sweep, personal Gmail (Pub/Sub pull) + Calendar (syncToken polling), meeting *prep* from calendar, Signal linked device (read-only, pinned signal-cli, `JSON_RPC_RECEIVE_MODE=manual`) | Real inbound/outbound capture without employer data |
| **4. Company gate** (only after written policy) | +2 | separate professional DB + keys + backups (or approved infra), pointer-only Telegram, Tailscale web page for professional content, Slack internal app (user token, Socket Mode), Vertex for writer, `sbrain-worker` on company infra via pull API | Professional use without leaking into personal processors |
| **5. Earned autonomy and breadth** | ongoing | standing grants in use, transcript import → extraction (meetings P1), `ultracode` (N handles × N worktrees orchestrated by our mission state machine), Codex app-server driver, ACP generic driver, remote GPU/dev-box workers | Less approval burden, more parallel capacity |

---

## 13. Top risks and hedges

| # | Risk | Hedge |
|---|---|---|
| 1 | **Claude Code/Agent SDK churn** (near-daily releases, "Breaking:" in patch notes, policy changes) breaks the Lead runtime | Pinned CLI + SDK in a digest-pinned image; contract test gates upgrades; the container contract (`RunSpec`→`RunResult`) allows an OpenCode/ACP engine per agent; transcripts and memory are ours. API keys only, so subscription-policy changes don't matter. |
| 2 | **No workflow engine**: hand-rolled state machines grow bugs or turn into an accidental engine | Cases and missions are explicit enums with an allowed-transition table; each step is an idempotent job keyed `case:<id>:<step>`; replay + kill -9 tests. Tripwire: generic memoization or child workflows means adopting DBOS-TS (same Postgres, same language). |
| 3 | **Telegram as approval channel** (account takeover, third-party processor) | Owner id + chat id check; high-risk actions are CLI-only; rendered-hash binding; synthetic/personal only; pointer-only for the professional domain. |
| 4 | **Prompt injection** via messages or repo content | Rule of Two per role, enforced by tool exposure; LLM roles never hold credentials; approvals are bound to exact text; untrusted fencing + taint flag; harness flags (`settingSources: []`, strict MCP, no Bash); repo hooks can't run (contract test). |
| 5 | **Notification fatigue / bad triage** destroys trust | Deterministic tier caps (LLM can't P0 without a rule); the default is brief; "Not needed" feedback measured weekly; triage eval with a false-P0 metric. |
| 6 | **Cost runaway** (idle loops, recursive consults) | Single choke-point proxy with reserve-before-call across 5 budget scopes; depth/fan-out/budget halving; no idle wake-ups (all activations are event- or cron-triggered, crons off by default per agent); provider-side caps. |
| 7 | **Writer adds commitments** or sounds generic | Cross-vendor checker + deterministic diff; the owner approves exact text; style card is owner-confirmed; monthly blind A/B; fine-tuning only after policy allows. |
| 8 | **Memory drift** (speculation becomes "truth") | Only the gate can confirm; untrusted claims can't be confirmed in place; status boosts in retrieval; bulk-confirm in the brief keeps "confirmation debt" visible. |
| 9 | **Ops creep beyond 1 h/week** | 2 services + Postgres; 4 alerts total; a weekly 5-line report is the entire review; automated restore test; monthly upgrade window; nothing on public interfaces. |
| 10 | **Company policy unknown** (providers, retention, Telegram, VPS region) | The `domain` column + domain→provider map + split-DB plan exist from day 1; the professional domain stays empty until a written policy; the remote worker pull API allows company-hosted execution. |
| 11 | **Single-vendor Lead quality** (Claude-only harness) | `second_opinion` cross-vendor tool; per-agent engine switch; evals compare engines on the consult suite. |

---

## 14. Deliberately left out (and why)

- **DBOS / Temporal / Hatchet / Restate:** approvals-as-rows plus short turns plus engine-native session resume leave nothing that needs durable workflow replay. A tripwire is defined for when that changes.
- **Pydantic AI, LangGraph, Mastra, OpenAI Agents SDK:** our "framework" is a 200-line loop plus a harness we don't own. Both are cheaper than adopting a churning framework's state model.
- **Hermes Agent, OpenClaw** (settled), **NanoClaw:** used as design references only (credential injection, fail-closed approvals, origin labels).
- **Vector DB, graph DB, Graphiti, Mem0, Letta:** Postgres with FTS covers the MVP corpus. pgvector is installed and the columns exist, so vectors are a Phase 1 measurement decision.
- **LiteLLM / Portkey / OpenRouter:** our ~450-line proxy does metering, budgets, domain policy and the kill switch, with no supply-chain exposure.
- **MCP or A2A as an internal bus:** a table plus jobs is simpler and queryable. MCP is used only at the container boundary.
- **Cedar / OPA:** a 10-step TS evaluator over a YAML file is readable and testable. Revisit if the policy file passes about 300 lines.
- **A web dashboard and Mission Control:** Telegram forum + CLI + `sbrain attach` cover v1. The schema is dashboard-ready (proposals, actions, runs, ledger, missions).
- **Live meeting capture, bots, WhatsApp, MTProto:** policy- and ToS-gated. Transcript import comes first (Phase 5).
- **Langfuse/Phoenix/OTel:** our `runs` + `ledger` + journald are the trace store. An exporter can come later.
- **Kubernetes, microservices, Redis, NATS:** the brief explicitly says no, and nothing here needs them.
- **Full bitemporal modeling, hash-chained Merkle audit proofs, Firecracker:** `valid_*` plus `recorded_at`/`invalidated_at` is enough. A simple hash chain is enough. Typical VPSs lack `/dev/kvm`, so rootless Docker plus an internal network is the MVP boundary.
- **Fine-tuning for style:** mostly closed (OpenAI fine-tuning closed to new users, Vertex excludes Gemini 4). Retrieval plus a style card first.
