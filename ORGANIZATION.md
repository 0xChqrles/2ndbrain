# Agent organization

> The agent catalogue (roles, lifecycles, tools, Rule-of-Two profiles, memory scopes) and the inter-agent protocol. (Named ORGANIZATION.md rather than AGENTS.md because AGENTS.md is the de-facto instruction file read by coding agents; see DECISIONS.md D-83.)
>
> Spec status: **FINAL v1.1 (post-review)**. Section numbers (§) are global across the spec documents; a reference like "§9.4" lives in the file listed in the map at the bottom of this page. `docs/founding-brief.md` wins on any conflict. Evidence tags (`[R:<report>]`, `[ASSUMPTION]`, `[UNVERIFIED]`, `[graft:<proposal> §n]`) are defined at the top of [ARCHITECTURE.md](ARCHITECTURE.md).

---

## 4. Agents catalogue

### 4.1 What an agent is

An agent is a **definition file in the system repo** (`/srv/sbrain/system/agents/<id>.md`, YAML frontmatter plus charter), loaded into `agents` on deploy with its content hash. Agents cannot edit their definitions. The files are deploy-owned, not mounted writable anywhere, and no reasoning process has a DB write path to `agents` (D-08).

```yaml
# agents/pl-runtime.md (frontmatter)
id: pl:runtime
role: project_lead            # cos | project_lead | writer | qreader | meeting | em   (em = task agent; engine-native subagents are not roles, D-87)
runtime: harness              # step | loop | harness
runtime_engine: claude        # claude | loop | opencode | acp:gemini   (D-09 seam)
model_route: lead             # key into system/models.yaml (§12)
domain: synthetic
projects: [runtime]
memory_scope: {projects: [runtime], org: [people], max_sensitivity: 2, kinds: null, dm: []}   # grants: §8.7
allowed_actions: [memory.propose, consult, consult.reply]   # + doc.propose, repo.docs.propose (P1); mission.propose (P2); research.request (P3)
consult: {targets: ["pl:*"], max_depth: 1}   # hops THIS agent may add; §6.3 is the global ceiling
budget: {per_activation_usd: 1.50, per_day_usd: 8}
default_mode: discuss
wake: {owner_msg: true, consult: true, routed_events: digest_only, schedule: null}
```

```sql
CREATE TABLE agents (
  id text PRIMARY KEY, role text NOT NULL, runtime text NOT NULL, runtime_engine text NOT NULL,
  domain text NOT NULL, def jsonb NOT NULL, def_sha text NOT NULL,       -- loaded from git; deploy-only
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','retired')),
  loaded_at timestamptz NOT NULL DEFAULT now());
-- GRANT INSERT/UPDATE ON agents TO sbrain_deploy only. sbrain_gate, sbrain_orch: SELECT.
CREATE TABLE agent_overrides (agent_id text PRIMARY KEY REFERENCES agents, paused boolean NOT NULL,
  reason text, by_action uuid NOT NULL, at timestamptz NOT NULL DEFAULT now());
-- written by sbrain_gate only, on `sbrain agent pause|resume <id>` (owner CLI); checked at open_session, so pausing needs no deploy
```

### 4.2 Catalogue

**Rule-of-Two column key:** A = reads untrusted input, B = private data, C = external effect [R:security]. Each profile is enforced by which tools the gate exposes to the session and by the dynamic check in §9.4.

| Agent | Responsibilities | Lifecycle / activation | Runtime + model (§12) | Tools (gate-exposed) | Rule of Two | Memory scope |
|---|---|---|---|---|---|---|
| **Q-reader / triage** (`qreader`) | Classify one inbound item, extract asks, commitments, decisions and deadline *text* with verbatim quotes | step per routed event that rules didn't settle | step · Haiku 5.5 (strict JSON) → GPT-6 Luna | **none** (tool-less). Output enum fields constrained to enumerated project and person IDs [graft:security §6.1] | A + item-only B, no C | the item + candidate ID lists only |
| **Chief of Staff** (`cos`) | Understand the situation, consult Leads before asking the owner, build proposals, track commitments (mine and theirs) and possibly-forgotten items, write briefs, triage owner chat | per case step, per owner message in the CoS topic, brief cron | **MVP: two steps** (`cos.case`: pack + consult reply → ContentSpec + Proposal; `cos.chat`: owner message → reply + `captures[]`), orch runs the rule-driven consult and `draft_message` (D-52). **P1: loop** · Sonnet 5.5 → Gemini 4 Carbon; Opus 5.5 on rule-triggered multi-party cases | MVP: none (step). P1 loop: `memory_search`, `memory_get`, `org_view`, `thread_read`, `consult`, `consult_await`, `draft_message`, `propose`, `brief_add`, `followup_schedule`, `memory_propose`, `notify_rule_propose` | A + B, **C only via owner approval** (or, from P3, a parameter-determined grant) | its domain, per the grant rule in §8.7: `project:*` ≤ sensitivity 2, channels mapped to those projects, people, owner card, directives; `dm:*` only by explicit grant |
| **Project Lead** (`pl:<project>`) | Thinking partner, long-term project memory, feasibility consults (with related-work lookup, P1), ADR and spec drafts (P1), repo README/docs proposals (P1), decision–docs–code consistency checks (P3), research requests (P3), mission briefs (P2) | owner message in its topic, `sbrain attach`, consult, daily digest (P1, on once the project has a real source), mission report; **`lead_deep`** (P2, behind a flag, owner-triggered only: `/deep <question>` in its topic or `sbrain attach pl:<p> --deep`; never for consult callees, events, digests or CoS consults; D-91) | **harness** (Claude Code, read-only) · Opus 5.5 high effort; Sonnet 5.5 for quick consults; `lead_deep`: forced Sonnet 5.5 fan-out | built-ins `Read/Grep/Glob`; plus `Workflow` in `lead_deep` only (read-only, `small` size, concurrency 3). Gate MCP (snake_case names, D-73): `memory_search`, `memory_get`, `consult` (other Leads), `consult_reply`, `memory_propose`; P1: `doc_propose`, `repo_docs_propose`; P2: `mission_propose`; P3: `research_request`, `second_opinion` | A + B, **no C** | per §8.7: `project:<p>` for its project(s) + channels mapped to them + `org:people` + explicitly shared ADRs |
| **Writer** (`writer`) | Turn a ContentSpec into the owner's EN/FR voice without adding facts | step, called by the CoS via `draft_message` | step · Gemini 4 Hydrogen; route `writer_high_stakes` (Neon) for high-stakes recipients | **none**. Input: spec, the style card for (lang, register, relationship class), 5–10 deterministically retrieved exemplars (§8.2), thread excerpt | A (thread) + minimal B, no C | none (everything is passed in) |
| **Checker** (`checker`) | LLM claim-diff of draft vs spec (an extra fail-closed layer) | step after each draft | step · vendor ≠ the vendor the Writer actually used for this draft (from the ledger): Haiku 5.5 if the Writer was non-Anthropic, otherwise GPT-6 Luna (tested) | none | A, no C | none |
| **Meeting agent** (`meeting`, P1 prep / P5 transcripts) | Pre-meeting brief from calendar + memory; post-meeting extraction to *proposed* items with quote spans; **live assistance is deferred** (P5+, see below) | calendar cron (T-30 min); transcript import event | loop · Sonnet 5.5 | `memory_search`, `memory_get`, `consult`, `memory_propose`, `brief_add`, `propose` (follow-ups) | A (transcripts) + B, C via approval | participants' projects |
| **Task agent** (`em:<mission>`, the brief's Engineering Manager, P2) | Plan, implement, test, request reviews, prepare a PR, report to the Lead; in deepcode and ultracode, Claude Code itself breaks the work down, fans out, integrates and reviews | created by an approved `mission.start`, retired at the end | harness: **one Claude Code session per mission**, with mode profile `code`, `deepcode` or `ultracode` (§10.2, D-88); models per profile | full built-ins inside the container; `Agent` (deepcode, ultracode); `Workflow` (ultracode). Gate: `mission_report`, `mission_ask_owner`, `propose` (`git.push_branch`, `github.pr.create`) | A + **minimized B** (frozen context pack, no memory search) + **sandboxed C** (egress allowlist, push via gate) | frozen `context_pack_id` only |
| **Engine-native subagents and workflow agents** (*not our agents*) | Whatever Claude Code assigns inside a deepcode or ultracode session (or a `lead_deep` run) | spawned and retired by the engine (Agent tool; Workflow `agent()`/`parallel()`/`pipeline()`) | in-process in the parent's container, on the parent's proxy key; models per the mode profile (Sonnet by default) | ⊆ the parent session's tools (engine inheritance, our deny list, and the hook that denies `mcp__sbrain__*` to them); two deploy-owned read-only presets, `reviewer` and `security-reviewer` (D-97) | ⊆ parent | none of their own. No definition file, no `agents` row, no session, no consult rights, no per-child budget; bounded by §6.3 and §10.7 (D-87, D-90) |
| **Research worker** (P3) | Web research for a Lead (via `research_request`); a task agent that needs open-web research asks the owner (`mission_ask_owner`) or its Lead, and the report enters the mission as a `mission.amend{constraints}` reference | the gate spawns it outside missions for `research.request{question, max_usd ≤ 1, max_sources ≤ 10}` (≤ 2 per owner thread per day) | harness · Sonnet 5.5, egress through `sbrain-egress` (search API + GET of returned URLs) | `web_search`; fetch limited to URLs returned by search in this session, plus one hop [graft:security §8.4] | A + **no B** (empty grants, question only) + GET-only C | none |

Every row of this table is also encoded as data (`system/policy/roles.yaml`). A CI lint rejects any role profile whose union reaches A ∧ B ∧ C-autonomous (D-20).

**Lead capabilities beyond the MVP (D-76).**
- **Repo docs (P1, brief "maintain documentation and READMEs").** R2 action `repo.docs.propose{repo, base_sha, patch}`. The gate checks every path against a docs allowlist (`*.md`, `docs/**`, `README*`, `adr/**`) and rejects anything else; `sbrain-git` applies it in a hardened host-side clone on branch `lead-docs/<id>`; on approval `sbrain-push` pushes it and opens a draft PR. The PR body and patch are rendered in full (or on the Details message, §9.5) and pass containment and the exfil floor. Scenario S-docs: a patch that touches `src/x.ts` is rejected.
- **Daily Lead digest (P1).** A deterministic SQL selection per project of new PRs, issues, reviews, merged commits and mission events since the last digest, plus one `lead_quick` step that proposes edits to the dossier's `current-work.md`, batched into the existing brief line. It is on as soon as the project has a real source.
- **Related work (P1, brief "has someone already worked on this?").** Mirrors fetch all branches and `refs/pull/*/head`. Before a feasibility consult reaches the Lead, the gate runs a deterministic search of open PRs, issues, branches and missions whose text or touched paths match, and fills `ConsultReply.related_work`. The CoS L1 org view lists active implementations (human PRs and agent missions).
- **Consistency checks (P3, brief "inconsistencies between decisions, documentation, and implementation").** On each mirror sync with new commits: (1) deterministic `decision.checks` attached to confirmed decisions (dependency lists, forbidden imports, file existence); (2) one `lead_quick` step given the diff, the confirmed decisions/ADRs and the repo doc chunks (`README*`, `docs/**` are indexed into `doc_chunks` with `project_id` from P1). Output: proposed `risk` claims with anchors, to the brief, never to interrupts. Eval: planted drift (decision vs code, README vs ADR, an unimplemented ADR).
- **Research (P3).** `research_request` (R0) returns a ConsultReply-shaped `ResearchReport` with URL citations; the Lead may store it under `knowledge/research/` via `doc_propose`, so it becomes semantic memory.

**Meeting live assistance (deferred, P5+).** Live capture, live decision/disagreement detection and "discreet private assistance" are deferred until consented local capture exists (T17). Until then, during `meeting` mode the owner can `/ask` in the CoS topic and the answer uses the meeting's pre-brief and the participants' projects in L1. Where consented capture exists later, a rolling transcript window is added as untrusted context; live notifications stay off except on request.

### 4.3 Lifecycle states

```
agent:   active ⇄ paused (owner, via agent_overrides; no deploy) → retired   (persistent: cos, pl:*, writer, qreader)
em:      proposed → approved(mission.start) → running ⇄ awaiting_owner → review → done|failed|cancelled → retired
run:     queued → running → ok | failed | timeout | budget_exceeded | cancelled | halted
halted runs/cases → paused (on `sbrain resume`) → requeued only when the owner selects them (`sbrain resume --pick`)
```

An `em` run contains engine-native tasks (engine task type `local_agent` or `local_workflow`; not `MissionBrief.task_type`), tracked in `mission_events` (§10.7). They have no lifecycle of their own.

---

## 6. Inter-agent protocol

### 6.1 Transport (D-14)

- **Agents never talk directly.** Every inter-agent message is an `agent_messages` row **written by the gate**, which stamps the sender session's label, depth, tree and budget. A new row enqueues the recipient's job through `sbrain.enqueue()` (§9.2). Delivery is idempotent from domain state: the recipient run is keyed `UNIQUE (agent_id, trigger_kind='agent_message', trigger_ref=message_id)` in `runs`, and the message's `status` moves `open → answered` only by a guarded `UPDATE … WHERE status='open'`, so a re-run is a no-op (D-72).
- There is no A2A and no free-form chat. MCP appears only at the container boundary [R:orchestration].

```sql
CREATE TABLE agent_messages (
  id uuid PRIMARY KEY DEFAULT uuidv7(), tree_id uuid NOT NULL, corr_id uuid NOT NULL, parent_id uuid,
  kind text NOT NULL CHECK (kind IN ('consult.request','consult.reply','mission.brief','mission.report',
                                     'note','cancel')),
  from_session uuid NOT NULL, from_agent text NOT NULL, to_agent text NOT NULL,
  case_id uuid, mission_id uuid, domain text NOT NULL, project_id uuid,
  hop_path text[] NOT NULL, depth smallint NOT NULL,
  budget_usd numeric(8,4) NOT NULL, deadline timestamptz NOT NULL,
  label_integrity text NOT NULL, label_compartments text[] NOT NULL, label_sensitivity smallint NOT NULL,
  body jsonb NOT NULL, status text NOT NULL DEFAULT 'open'
    CHECK (status IN ('open','answered','timed_out','cancelled','rejected')),
  created_at timestamptz NOT NULL DEFAULT now());
```

### 6.2 Schemas (zod, versioned `v: 1`)

```ts
const Ref = z.object({ kind: z.enum(['event','claim','doc','code','run','action']), id: z.string() });

export const ConsultRequest = z.object({
  v: z.literal(1), question: z.string().max(2000), why: z.string().max(300),   // what decision it unblocks
  want: z.enum(['feasibility','facts','options','risk_check','review','estimate','mission_brief']), // mission_brief: P2
  mode: z.enum(['quick','thorough']),
  context_refs: z.array(Ref).max(20),            // refs only; callee re-reads under ITS grants
});
export const ConsultReply = z.object({
  v: z.literal(1), answer: z.string().max(1500),
  verdict: z.enum(['feasible','feasible_with_risks','infeasible','unclear','needs_owner','out_of_scope']),
  confidence: z.number().min(0).max(1),
  est_effort: z.enum(['hours','1d','2-3d','1w+','unknown']).optional(),
  blockers: z.array(z.string().max(200)), risks: z.array(z.string().max(200)),
  assumptions: z.array(z.string().max(200)), touched_components: z.array(z.string()).max(10),
  citations: z.array(Ref).min(1),                // citation rule §5.3: reads for claim/event/doc, SHA-verified for code
  related_work: z.array(Ref).max(10).default([]),// P1: FILLED BY THE GATE (deterministic PR/issue/branch/mission search)
  mission_brief_id: z.string().uuid().optional(),// P2: want='mission_brief' → gate-stored MissionBrief draft
  proposed_claims: z.array(ClaimDraft).max(5), needs_owner: z.string().max(300).nullable(),
});
export const ProposedAction = z.object({ type: ActionType, params: z.record(z.unknown()) });
export const Proposal = z.object({
  v: z.literal(1), case_id: z.string().uuid().nullable(), project: z.string().nullable(),
  what: z.string().max(90), why: z.string().max(90), recommend: z.string().max(90),   // 3 lines
  suggested_tier: z.enum(['interrupt','decide','brief','silent']),
  semantics: z.literal('all_or_nothing'),        // MVP; 'independent' returns in P1 (D-81)
  actions: z.array(ProposedAction).min(1).max(5),
  content_spec_id: z.string().uuid().nullable(), // required when any action carries free text
  details_md: z.string().max(8000),
});
// NOT agent-supplied (D-58, F07): respond_by is copied by the gate from cases.respond_by; bound claims are
// computed by the gate from the ContentSpec's commitments[] of this proposal (kind 'commitment' only).
export const MissionBrief = z.object({          // Lead → (owner-approved mission.start) → task agent, P2
  v: z.literal(1), goal: z.string().max(1500), non_goals: z.array(z.string()),
  repo: z.string(), base_ref: z.string(),        // branch is computed: agent/<mission_id>
  mode: z.enum(['code','deepcode','ultracode']), // an engine configuration profile (§10.2, D-88)
  task_type: z.enum(['small','normal','large','unknown_root_cause']),   // default mode via system/policy/modes.yaml (D-89)
  mode_reason: z.string().max(200).optional(),   // required only for a mode above the default
  effort: z.enum(['high','xhigh']).optional(),   // deepcode only; capped by the profile's maxEffortLevel
  workflow_size: z.enum(['small','medium','large']).optional(),          // ultracode only; never 'unrestricted'
  workflow_model: z.enum(['sonnet','opus']).default('sonnet'),           // ultracode; opus needs mode_reason (D-92)
  constraints: z.array(Ref),                     // confirmed decisions/ADRs that bind the mission
  acceptance: z.array(z.object({ id: z.string(), check: z.string(),
                                 kind: z.enum(['command','review','manual']), command: z.string().optional() })).min(1),
  context_pack_id: z.string().uuid(),            // frozen snapshot
  egress_profile: z.enum(['none','registries','registries+docs']),
  budget_usd: z.number().max(150), wallclock_max_min: z.number().max(24*60),
  deliverable: z.enum(['branch','pr_draft','report']), report_to: z.string(),
});
export const MissionReport = z.object({
  v: z.literal(1), status: z.enum(['progress','blocked','done','partial','failed','cancelled','budget','timeout']),
  summary: z.string().max(2000), branch: z.string().optional(), head_sha: z.string().optional(),
  brief_rev: z.number().int(),                   // FILLED BY TRUSTED CODE: the brief revision checks ran against
  checks: z.array(z.object({ id: z.string(), result: z.enum(['pass','fail','skipped']), evidence: z.string() })),
                                                 // FILLED BY TRUSTED CODE: worker reruns acceptance commands
  decisions: z.array(ClaimDraft), deviations: z.array(z.string()), open_questions: z.array(z.string()),
  cost_usd: z.number(),                          // FILLED FROM llmproxy LEDGER, never self-reported
  engine_usage: z.object({ workflows: z.number(), agents: z.number(),
                           failed_agents: z.number(), max_concurrency: z.number() }),   // FILLED BY TRUSTED CODE from mission_events
  review: z.object({ ran: z.boolean(), blocking: z.number(), findings_ref: z.string().optional(),
                     fix_round: z.boolean() }).optional(),                              // FILLED BY TRUSTED CODE (D-97)
});
```

`checks` and `cost_usd` are written by trusted code. The agent's own claims about tests are stored in `agent_claimed_checks(mission_id, run_id, check_id, claimed_result, at)` (written by the worker) for comparison only [graft:security §5.2]. Trusted reruns pin the test harness to `base_sha` (§10.4), and `MissionReport` cites the `brief_rev` it was judged against (§10.1).

**`ConsultReply` in M0 (D-TBD-harness-1).** `sbrain/src/core/protocol.ts` implements the schema above without `proposed_claims` (the claim model lands in M2) and `mission_brief_id` (P2). `blockers`, `assumptions` and `touched_components` default to `[]` and `needs_owner` to `null`. The Lead sends `ConsultReplyInput` (no `v`, no `related_work`); the gate stamps `v: 1` and `related_work: []` and discards any `related_work` the agent sends. Code citations are `path:start-end` at the mounted commit; the gate does not verify them against a mirror until M2.

### 6.3 Bounds (enforced in the gate's `consult` handler and per-session rate limits, from session rows the agent cannot edit)

| Bound | Default | Note |
|---|---|---|
| Max depth | global ceiling: 2 outside missions (event → CoS → Lead → other Lead). Inside a mission our recursion is **1 level** (gate → task agent); engine-native nesting is capped by the mode profile (spawn depth 2; workflow agents cannot nest; §10.2). An agent's YAML `consult.max_depth` is the number of hops *it* may add, capped by this ceiling | A reply never increments depth |
| Cycles | reject if `to_agent ∈ hop_path`; reject a duplicate `(tree_id, to_agent, sha(question))` | |
| Fan-out | ≤ 2 consults per turn, ≤ 3 open per case, ≤ 12 runs per tree | |
| Child budget | `min(requested, 0.5 × sender_remaining)`, enforced by the child's virtual key | Unspent budget is refunded at close |
| Tree budget | case $1.50 (including consults; recomputed from the M0 measured consult, §9.10: on the subscription a case tree is **400k weighted tokens**, so a consult child gets ≤ ≈ 200k; D-TBD-harness-4, S05), owner chat turn $3, brief $0.50, mission per brief | 402 from the proxy when exceeded |
| Consult deadline | quick: hold ≤ 90 s (only for step/loop callers; harness callers never hold, see below), then `pending`; thorough: answer within 15 min, else `timed_out` | §6.4 |
| Who may start missions | only the `mission.start` **action** (gate + owner approval). Agents propose; they never spawn | |
| Subagents | engine-native only. Bounded by the mode profile (§10.2), the mission budget at the llmproxy (every subagent call is metered on the session key, with a per-key in-flight cap), per-session gate rate limits (§9.10) and the container. No gate-level spawn handler (D-87, D-90) | the review pass has its own reserved sub-key (D-97) |
| Research (P3) | `research.request` ≤ 2 per owner thread per day, ≤ $1 and ≤ 10 sources each; no B (question only) | spawned by the gate outside missions |

**Session capabilities (F02).** `sessions.allowed_actions` is computed by the gate:
- **engine-native subagents** share the parent session (its token and `allowed_actions`); they get no session of their own. The in-container hook denies them `mcp__sbrain__*` (hygiene); the per-session gate rate limits are the boundary (§9.10, T24);
- **consult callee**: `(callee.def.allowed_actions ∩ R0_INTERNAL) ∪ {consult.reply}`. A consult callee never holds an action with an external effect, whatever its definition says, and always holds `consult.reply`.

**Consult tool surface (one list).** `consult` (an evaluated R0 action: bounds checked, `agent_messages` written), `consult_await(id, ≤ 90 s)` (a gate tool, not an action: it only reads the reply status), `consult_reply` (an evaluated R0 action, callee only).

**As built in M0 (D-TBD-harness-2; `sbrain/src/gate/consult.ts`).** The action types are `consult.request` and `consult.reply` (the registry requires dotted names, so `consult` in agent definitions reads `consult.request`). Both are evaluated by the policy evaluator against a consult-only registry and leave an `actions` row with a `builtin` execution. `consultRequest` checks the bounds above and, in the same transaction, mints the callee session (`origin_channel = consult`, `parent_id` = the sender, child budget on its `budget_tokens`) and writes the request, with the callee session id in `body.gate.callee_session`, so a session answers exactly one consult. Interpretations: "per turn" is per sender session (a step session is one turn); "≤ 12 runs per tree" counts consult requests per tree; the sender's remaining budget subtracts the full budget of each live child and the spend of each closed one (that is the refund); the hop path is the chain of agents from the session tree's root to the sender; a quick consult's answer deadline is 5 min [ASSUMPTION] (the 90 s is the caller's hold). `awaitConsultReply` is `consult_await`; past the deadline it marks the request `timed_out`, and a late reply is still stored, flagged `late` (§6.4 step 4).

### 6.4 Async consult path (D-15)

1. The CoS (in the MVP, orch on the CoS session's behalf, D-52) calls `consult(...)`. The gate validates the bounds, writes `agent_messages`, and orch launches the Lead.
2. The caller long-polls `consult_await(id, ≤90s)`. If the reply arrives, it is inlined.
3. Otherwise it gets `{status: 'pending'}`. The CoS step ends with case state `awaiting_consult`.
4. **MVP (the CoS is a step, D-52):** there is no separate resume machinery. The case waits in `awaiting_consult`; orch runs `cos.case` once, when the reply lands or when the consult deadline passes (`consult_status=timed_out`, line 2 says `Lead: no answer`), whichever comes first. The run is keyed on `(case, revision)`, so a late reply after a timeout bumps the revision and triggers one recheck. **P1 (CoS loop):** a landed reply enqueues `case:<id>:resume`, a fresh CoS loop activation with the reply in L4.
5. **Urgent cases:** if `respond_by` falls before the expected answer time, the CoS may propose only a **holding reply** whose actions don't depend on feasibility ("Got it, checking with the code and confirming by 15:00"). Line 2 of the card then says `Lead: no answer yet (pending)`. A feasibility-dependent commitment can never be proposed without a feasibility answer; the gate enforces this by refusing a `content_spec` with commitments when `case.consult_status ∈ {pending, timed_out}` and the case has a Lead.

**Harness callers and Lead↔Lead consults (P2, D-76).** A harness caller (Lead A consulting Lead B from an owner chat or `sbrain attach`) never block-waits inside its container, because that would hold a container slot and can deadlock the pool of 3. It gets `pending` at once and ends its turn; the gate stores `threads.awaiting_consult`, and the reply enqueues `thread:<id>:resume`, which runs Lead A again and posts into its topic through the notifier. Claims Lead A derives from Lead B's reply inherit Lead B's project compartment (label join) and need owner confirmation before they land in project A. Acceptance: scenario S-lead2 with a second synthetic project and a cross-project question (P2 exit).

---

## Spec section map

| § | Section | File |
|---|---|---|
| 1 | Thesis and key principles | [ARCHITECTURE.md](ARCHITECTURE.md) |
| 2 | Stack and languages (decided) | [ARCHITECTURE.md](ARCHITECTURE.md) |
| 3 | System overview and deployment model | [ARCHITECTURE.md](ARCHITECTURE.md) |
| 4 | Agents catalogue | [ORGANIZATION.md](ORGANIZATION.md) |
| 5 | Agent runtime and context assembly; how the owner talks to any agent | [ARCHITECTURE.md](ARCHITECTURE.md) |
| 6 | Inter-agent protocol | [ORGANIZATION.md](ORGANIZATION.md) |
| 7 | Ingestion and routing pipeline | [ARCHITECTURE.md](ARCHITECTURE.md) |
| 8 | Memory architecture | [MEMORY.md](MEMORY.md) |
| 9 | Action Gateway, permissions and approvals | [SECURITY.md](SECURITY.md) |
| 10 | Execution plane (Phase 2+) | [ARCHITECTURE.md](ARCHITECTURE.md) |
| 11 | Cockpit, UX and notification policy | [INTERFACE.md](INTERFACE.md) |
| 12 | Model routing per role | [ARCHITECTURE.md](ARCHITECTURE.md) |
| 13 | Observability, testing (replay and evals), operations | [ARCHITECTURE.md](ARCHITECTURE.md) |
| 14 | Security threat model summary and controls | [SECURITY.md](SECURITY.md) |
| 15 | MVP definition | [ROADMAP.md](ROADMAP.md) |
| 16 | Roadmap after the MVP (each phase useful on its own) | [ROADMAP.md](ROADMAP.md) |
| 17 | Risks and unknowns register | [ROADMAP.md](ROADMAP.md) |
| 18 | Decision log | [DECISIONS.md](DECISIONS.md) |
| 19 | Questions for the owner | [DECISIONS.md](DECISIONS.md) |
