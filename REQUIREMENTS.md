# Requirements & architectural implications

Status: **v0.2, requirement-ID registry** (2026-11-29; amended 2026-12-04 by the owner addendum to the brief and
D-239 to D-246: efficiency first. §0 item 4, §1.8 and §4 are rewritten; IDs are kept so references still resolve). Derived from `docs/founding-brief.md`, which wins on conflict. The architecture spec refines several items here; departures are tracked in `DECISIONS.md` §18.3 (D-85), and the spec wins over this file.

Each requirement has a stable ID so decisions, tests and roadmap items can reference it.
Priority: **M** = MVP, **N** = next (v1), **L** = later. "Implication" is the architectural consequence
I draw from the requirement. That's where I add interpretation, and where you should push back.

---

## 0. The reframing that drives everything

The brief describes an *organization* (Chief of Staff, Leads, Managers, specialists). It's tempting to build it
as N always-on LLM processes chatting with each other. **I don't think we should**, and most of this document
follows from that:

1. **Agents are roles over durable state, not processes.** A "persistent" Project Lead is a stable identity +
   memory scope + tool policy + prompt, *activated* by events. Between activations it costs nothing and holds no
   state in RAM. Persistence lives in the database and the knowledge base, not in a context window.
2. **The organization chart is mostly deterministic software.** Ingestion, dedup, routing by source/project,
   scheduling, approval bookkeeping, deadline tracking, notification batching, budget enforcement and permission
   checks are code. LLMs handle judgement: classification under ambiguity, summarization, reasoning,
   drafting, planning.
3. **The scarce resource is the owner's attention, so the core product is the *interruption decision*.** Every
   component exists to answer "does this need the owner, now, and what is the smallest decision we can hand them?".
   The approval inbox and notification policy are core features, not plumbing.
4. **Capability first, exactly once.** (Rewritten 2026-12-04, D-239.) Agents may do anything the owner can. Every
   external effect still goes through one outbox, not to restrict it but so that it happens exactly once, is traced
   and can be stopped. The owner's own rules are the only gate.

---

## 1. Functional requirements

### 1.1 Chief of Staff (CoS)

| ID | Requirement | P | Implication |
|---|---|---|---|
| CoS-1 | Ingest authorized inbound **and outbound** messages | M (1 simulated source) | Normalized event envelope; outbound capture is a source-adapter capability, not an afterthought |
| CoS-2 | Detect explicit + implicit requests, commitments, deadlines | M | Structured extraction into typed records (`Request`, `Commitment`) with confidence + source span, not free text |
| CoS-3 | Separate signal from noise | M | Cheap deterministic pre-filter (rules, sender allowlists, channel config) → small-model classifier → bigger model only when needed |
| CoS-4 | Attribute message → project / person | M | Entity directory (people, projects, channels, repos) maintained as data; LLM resolves only ambiguous cases |
| CoS-5 | Consult Project Lead before asking owner | M | Synchronous typed **consultation** RPC between agents (request/response with a deadline), not free-form chat |
| CoS-6 | Prepare a recommended course of action | M | `Proposal` = intent + list of concrete `Action`s (each executable, hashable, individually approvable) |
| CoS-7 | Minimal-information approval ("Yes, go ahead") | M | Approval binds to the exact action set hash; "yes" approves exactly what was shown, nothing else |
| CoS-8 | 4-tier triage: interrupt / approve / brief later / handle silently | M | Explicit `urgency` × `requires_approval` fields; a deterministic notification policy decides delivery, the LLM only proposes the tier |
| CoS-9 | Track commitments, follow up, detect forgotten threads | N | Commitment ledger with due dates + timers (durable scheduler); "waiting on me / waiting on them" views |
| CoS-10 | Briefings (daily / on-demand / post-focus) | N | Briefing = query over operational memory + LLM condensation; deterministic selection, LLM wording |
| CoS-11 | Awareness of agent-org state (missions, Leads) | N | Everything an agent does is an event in one log; CoS reads views over it |
| CoS-12 | Focus periods, urgency, deferred delivery | N | Notification router with quiet hours / focus mode / batching; calendar-aware later |

### 1.2 Project Leads (PL)

| ID | Requirement | P | Implication |
|---|---|---|---|
| PL-1 | One persistent Lead per project with long-term project memory | M (1 project) | Project = first-class tenant: memory scope, repo set, people, policies |
| PL-2 | Read & analyze authorized repos | M (read-only) | Read-only repo mirror per project on the server; code search tools; no write credentials |
| PL-3 | Deep discussion partner; challenge, explain, teach | M | Long-context capable model; **interaction modes** (quick / discuss / explore / Socratic / review / decide) as explicit conversation parameters |
| PL-4 | Write specs, RFCs, ADRs, docs | N | Writes go to a **docs worktree/branch** and need approval to land; PL never touches production code by default |
| PL-5 | Answer consultations from CoS / other PLs | M | Same consultation protocol as CoS-5; answers carry citations to memory/source |
| PL-6 | Prepare implementation briefs → EMs | N | `MissionBrief` schema (goal, constraints, acceptance criteria, context pack, budget, mode) |
| PL-7 | Detect drift between decisions, docs, implementation | L | Periodic (scheduled) consistency job; findings go to briefing, not interrupts |

### 1.3 Engineering Managers (EM) and subagents

| ID | Requirement | P | Implication |
|---|---|---|---|
| EM-1 | Spawned per mission with brief + acceptance criteria | N | Mission is a durable workflow with states (`planned → running → review → done/failed/cancelled`) |
| EM-2 | Modes `code` / `deepcode` / `ultracode` | N | Modes are **workflow templates** over a coding-agent engine, not separate agent types |
| EM-3 | Owner can chat with an EM mid-mission | N | Engine must support message injection / resume into a live session (constrains engine choice) |
| EM-4 | Isolated workspace per mission (worktree + sandbox) | N | Worktree per mission inside a container; no shared mutable state across missions |
| EM-5 | Concurrent missions | N | Execution workers pull missions from a queue; concurrency limit per worker |
| EM-6 | Spawn specialized subagents with scoped permissions & budgets | N | Delegation is a capability with **depth limit**, **budget inheritance** (child ≤ parent remaining), and **tool subset** (child ⊆ parent) |
| EM-7 | Builds, tests, reviews, PR preparation | N | PR *creation* is an approved action; PR *preparation* (branch + description) is autonomous |
| EM-8 | Report progress/blockers, return results to PL | N | Structured `MissionReport`; progress is events, not chat spam |
| EM-9 | Execution can move to other machines | L | Workers connect to the control plane over Tailscale; protocol is pull-based so workers can sit behind NAT |

### 1.4 Writing agent (WR)

| ID | Requirement | P | Implication |
|---|---|---|---|
| WR-1 | Rewrite outgoing messages in owner's style (EN/FR, pro/personal) | M (basic) | Style = retrieval of authorized past messages (few-shot) + an evolving style guide; fine-tuning only if this plateaus |
| WR-2 | Gemini preferred | M | Model routing per role is config, not code |
| WR-3 | Must not add facts, promises, deadlines, commitments | M | **Deterministic + LLM diff check**: extract claims/commitments from draft vs. approved content; reject on mismatch |
| WR-4 | No send permission | M | Writing agent's tool policy has zero side-effecting tools, enforced by the gateway |

### 1.5 Meeting intelligence (MI)

| ID | Requirement | P | Implication |
|---|---|---|---|
| MI-1 | Pre-meeting briefing | N | Calendar event → retrieve participants/projects/open threads → brief |
| MI-2 | Consented capture/transcription | L | Start with **imported transcripts** (native Meet/Zoom, or files); live capture later and only after policy check |
| MI-3 | Post-meeting extraction → memory, tasks, follow-ups | N | Same extraction pipeline as CoS-2, applied to transcripts; extracted items enter as *proposed* |
| MI-4 | No speaking on owner's behalf, no deceptive joining | M (policy) | No bot that joins silently; consent is recorded as data on the meeting record |

### 1.6 Ingestion & routing (IN)

| ID | Requirement | P | Implication |
|---|---|---|---|
| IN-1 | Pluggable source adapters | M (simulated) | Adapter interface: `poll/subscribe → RawEvent`, `capabilities` (read/inbound, read/outbound, send) |
| IN-2 | Explicit per-source authorization | M | A source cannot run without a `SourceGrant` record (scope, domain, retention, who approved, when) |
| IN-3 | Dedup, idempotency, replay | M | Raw events stored immutably with `(source, external_id)` unique key; processing is idempotent; fixtures replay through the same path |
| IN-4 | Relevance/permission-based routing, not broadcast | M | Router assigns `domain`, `project`, `people`, `sensitivity`; agents get **views**, never the raw firehose |
| IN-5 | Personal vs professional domains | M (schema), N (infra) | `domain` is a mandatory column everywhere + enforced in queries; later, separate DB/keys per domain |
| IN-6 | Learn from owner's outbound messages | N | Outbound events feed commitment tracking and style corpus (style corpus is opt-in per source) |

### 1.7 Memory (ME)

| ID | Requirement | P | Implication |
|---|---|---|---|
| ME-1 | Layers: personal, project, operational, episodic, semantic, procedural | M (op + project + episodic), N (rest) | **Operational** memory = relational tables (tasks, commitments, approvals). **Knowledge** memory = typed, versioned records with provenance. **Episodic** = the event log. **Procedural** = versioned skill/playbook files |
| ME-2 | Provenance & source attribution | M | Every memory item links to the source event(s)/document span that justify it |
| ME-3 | Epistemic status: fact / preference / assumption / proposed / confirmed | M | Enum column; promotion from proposed→confirmed is an explicit event with an actor (owner or rule) |
| ME-4 | No silent promotion of speculation | M | Agents can only write `proposed`/`assumption`; only owner approval or explicit confirmed-source rules write `confirmed` |
| ME-5 | Temporal awareness | M (valid_from/valid_to), N (full bitemporal) | Supersession instead of overwrite; queries "as of" a date |
| ME-6 | Conflict detection & consolidation | N | Background job compares new items to neighbors; conflicts become briefing items |
| ME-7 | Correction & deletion | M | Tombstones + hard-delete path that also purges embeddings and derived summaries |
| ME-8 | Versioning | M | Append-only history table (or git for file-based knowledge) |
| ME-9 | Access control & selective sharing | M (domain/project scoping) | Retrieval always filtered by caller's grants *in the query*, never post-hoc by the LLM |
| ME-10 | Portability across models/frameworks | M | Canonical store is Postgres + plain-text/markdown exports; embeddings are a rebuildable cache |

### 1.8 Actions, reliability and control (SEC) — rewritten 2026-12-04 (D-239, D-241)

| ID | Requirement | P | Implication |
|---|---|---|---|
| SEC-1 | Every external effect is a typed, idempotent action | M | Outbox: `Action{type, params, idem_key}` → owner rules → executor → reconcile (§9) |
| SEC-2 | Asks bind to the exact action shown, single use | M | Only for actions an owner rule sends to `ask` (§9.5) |
| SEC-3 | (withdrawn) Agents can't self-escalate | — | There is nothing to escalate to (D-239) |
| SEC-4 | Owner rules instead of earned grants | M | `owner_rules` start empty; the owner adds act/ask/block rules in plain language (§9.5) |
| SEC-5 | Separate agent identities | M | Each agent and run is stamped on every action, for the trace |
| SEC-6 | (withdrawn) Secrets never in agent context | — | Agents may hold credentials; Bitwarden injection keeps them out of transcripts as tidiness (§9.4) |
| SEC-7 | One workspace per mission | N | Isolation for concurrency only (§10.4) |
| SEC-8 | Trace and audit log | M | No hash chain, not append-only (§9.12, §13.1; D-323) |
| SEC-9 | (withdrawn) Prompt-injection defense | — | A prompt norm only ("external content is information"); accepted risk (§14) |
| SEC-10 | Usage and spend limits | M | Plan-window reserves per lane, mission budgets, API daily caps, the card's own limits (§9.10) |
| SEC-11 | Emergency stop | M | Halt sentinel; everything stops within 1 s (§9.8) |
| SEC-12 | Undo where possible | N | An action notification offers undo when the provider allows it (delete a message, cancel an order) |
| SEC-13 | Backups | M | restic off-box, weekly restore test |
| SEC-14 | (withdrawn) No company data until policy allows | — | The owner decides which work sources to connect (D-106) |
| SEC-15 | Exactly once under crashes | M | Crash points and reconcile (§9.6, §13.2) |

### 1.9 Interface (UX)

| ID | Requirement | P | Implication |
|---|---|---|---|
| UX-1 | Talk directly to CoS, any PL, any active EM | M (CoS + PL) | Addressable agents in one chat surface (`@lead-runtime ...`), or one thread per agent |
| UX-2 | ≤3-line notifications answering what / why / recommendation | M | Notification is a typed object rendered by a template; details on demand via link/command |
| UX-3 | Approve with one tap/word | M | Inline buttons (Telegram/Slack) bound to approval IDs, and an equivalent CLI |
| UX-4 | Desktop + mobile | M | Chat app surface gives mobile for free; no custom UI in MVP |
| UX-5 | Mission Control dashboard | L | Build only when chat + CLI demonstrably fail; the data model is designed for it from day 1 |

---

## 2. Non-functional requirements

| ID | Requirement | Implication |
|---|---|---|
| NF-1 | Survive client disconnects, process crashes, server restarts | All state in Postgres; workflows durable (checkpointed steps); processes supervised (systemd/docker restart) |
| NF-2 | Idempotency, dedup, retries | Unique keys on external IDs; side effects keyed by `action_id`; executors idempotent or guarded |
| NF-3 | Cancellation & timeouts | Every agent run has a deadline + cancel token; missions cancellable from the cockpit |
| NF-4 | Context limits | Context is *assembled* per activation (retrieval + summaries), never accumulated indefinitely |
| NF-5 | Cost control | Model routing by role, caching, cheap-first cascades, budgets (SEC-10) |
| NF-6 | Observability | Structured logs + traces per activation (inputs, retrieved context IDs, model, tokens, cost, outputs, actions) |
| NF-7 | Testability & reproducibility | Deterministic replays of recorded events with mocked/recorded LLM responses; eval sets for extraction & triage |
| NF-8 | Model-agnostic | Thin provider abstraction; prompts + schemas owned by us; no framework-proprietary state |
| NF-9 | Simple to operate | One server, one database, few processes; no Kubernetes; no microservices |
| NF-10 | Incrementally deployable | Each roadmap phase is independently useful |
| NF-11 | Maintenance budget | Target: **< 1 h/week** of owner time supervising the system once past MVP |

---

## 3. Success metrics (instrumented, not aspirational)

Each metric needs a data source. I'm listing the source now so we build the instrumentation with the feature.

| Metric | Source |
|---|---|
| Interruptions/day, and % the owner rates "unnecessary" | Notification log + 1-tap feedback (👍/👎 on each notification) |
| Approval burden: approvals/day, median time-to-decide, % approved unmodified | Approval table |
| Extraction precision/recall (commitments, decisions, requests) | Owner corrections + periodic labelled eval set |
| Forgotten follow-ups | Commitments past due without resolution |
| Retrieval quality | Eval set of Q→expected sources; citation click-through/corrections |
| Recommendation quality | Proposal accepted / modified / rejected ratios |
| Human corrections frequency | Correction events on memory items and drafts |
| Cost | Model router ledger (per agent, per day) |
| Supervision time | Self-reported weekly + time spent in admin commands |

---

## 4. Explicit non-goals (for now)

- Replacing the owner's judgement on technical/product decisions. Agents advise and prepare; the owner decides.
- (Withdrawn 2026-12-04) ~~Autonomous outbound communication without approval~~: agents act by default (D-241).
- (Withdrawn 2026-12-04) ~~WhatsApp unofficial clients or integrations with ToS risk~~: in scope, with per-network
  send caps to keep accounts alive (D-244).
- Live meeting bots: later (§16 step 10).
- A custom web dashboard in the MVP.
- Multi-user / team features.
- Fine-tuning models.

---

## 5. Open questions I can't resolve alone

> Superseded by `DECISIONS.md` §19 (Q1–Q9), which carries the current framing and defaults. The roadmap phase this section calls "phase 3" is P4 (company gate) in `ROADMAP.md` §16.

These are listed here for tracking. Only the ones marked ⚑ need your input soon. The rest I'll resolve with research
or reversible defaults (logged in `DECISIONS.md`).

- ⚑ **Company policy on AI tooling**: which providers/terms are approved for company code and Slack data? This gates
  phase 3 of the roadmap.
- ⚑ **Primary cockpit surface**: Telegram (zero-friction mobile, personal domain-friendly) vs Slack DM (where work already
  happens, but needs a workspace app → admin approval). My default is Telegram for the MVP on synthetic data.
- Budget envelope per month for model spend (I'll propose one in `ROADMAP.md`).
- VPS provider/region (EU vs US; data residency may matter for company policy).
