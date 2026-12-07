# Agent organization

> The catalogue of the system's own agents (who does what, when each wakes, what each owns) and how they talk to
> each other.
>
> Spec status: **v2.0 (2026-12-04, D-239 to D-246)**. Section numbers are global (map at the bottom of
> [ARCHITECTURE.md](ARCHITECTURE.md)). v1.1 is archived in `docs/design-history/spec-v1.1/ORGANIZATION.md`.

---

## 4. Agents catalogue

### 4.1 What an agent is

An agent is a **definition file** (`system/agents/<id>.md`: YAML frontmatter plus charter), loaded into `agents` on
deploy, plus its rows: threads, memory, runs. Agents are roles over durable state, woken by events; they cost nothing
while idle. Any agent may edit any definition, including its own, through a normal commit to the system repo; the
owner sees the diff in the weekly report (D-239 withdraws D-08).

*As built (step 2, D-275):* `sbrain serve` loads every definition at boot (`orch/agents.ts`), so an edit applies after a
restart; a definition that does not parse is skipped and logged. The file name is the id with `:` as `-`. Project
Leads share one template, `system/agents/pl-template.md` (id `pl:<project>`), from which `sbrain project add` makes the
row `pl:<name>`. A definition whose body is a step's charter names its agent session's charter in `session_charter`
(the CoS: `cos.md` keys the case step's cassettes, `cos-session.md` is the session's). Since migration 0017
(D-277), `agents.runtime` stores `step` or `agent`; an older export's `harness` or `loop` is imported as `agent`.
Lead Pro and Lead Perso work in `<knowledge dir>/pro` and `<knowledge dir>/perso` (`SBRAIN_KNOWLEDGE_DIR`, default
`<data dir>/../knowledge`), the CoS in the knowledge directory itself (`workdir: knowledge`).

```yaml
# system/agents/lead-perso.md (frontmatter)
id: lead:perso
role: lead                    # cos | lead | mission | step
scope: perso                  # perso | pro | project:<slug>  — ranks memory and routes events (§7.5)
runtime: agent                # agent | step
runtime_engine: claude        # claude | codex  (the pool may override, §12)
model_route: lead
workdir: knowledge/perso      # a project Lead's is the repo worktree
default_mode: discuss
wake: {owner_msg: true, consult: true, routed_events: digest, heartbeat: false, schedule: []}
```

### 4.2 Catalogue

| Agent | Owns | Wakes on | Runtime and route |
|---|---|---|---|
| **Chief of Staff** (`cos`) | Everything that comes in. Triage, commitments both ways, possibly-forgotten items, the daily brief, the attention budget, routing work to the right Lead, cross-cutting asks ("what's on this week", "free Thursday afternoon"). Acts on its own initiative: answers, schedules, delegates, starts missions, closes cases silently | every case step, owner message in the `CoS` topic or outside any topic, heartbeat (every 30–60 min in waking hours when the SQL digest is non-empty, D-245), brief cron, consult replies, mission reports | agent session (Claude Code, full tools), route `cos`. *As built (D-286):* the session runs on `lead`; `cos` is the route of the CoS case step |
| **Lead Pro** (`lead:pro`) | The owner's working life outside specific projects: role and responsibilities, manager and colleagues, recurring meetings and their prep, hiring, reviews, career, company-wide topics, status reports across projects (consulting project Leads for content). Long-lived dossier in `knowledge/pro/` | owner message in the `Pro` topic, consult, events scoped `pro`, its own scheduled wake-ups | agent session, route `lead` |
| **Lead Perso** (`lead:perso`) | Personal life: admin and paperwork, purchases and errands, family logistics, health appointments, travel, finances and subscriptions, home. Runs long errands as missions (compare, buy, book, cancel). Dossier in `knowledge/perso/` | owner message in the `Perso` topic, consult, events scoped `perso`, its own scheduled wake-ups | agent session, route `lead` |
| **Project Lead** (`pl:<project>`) | Thinking partner and long-term memory of one project: architecture, specs, ADRs, RFCs, docs, feasibility, related work, consistency between decisions, docs and code, mission briefs and review of mission output. Works on a writable worktree of the real repo | owner message in its topic, `sbrain attach`, consult, project events (daily digest), mission reports | agent session, route `lead` (Opus 5.5), `lead_thorough` (Fable 5.2) for design and decide/plan (D-285) |
| **Mission** (`mission:<id>`) | One piece of work with a brief and a mode: code, research, an errand. Started by the CoS, any Lead or the owner, without approval (D-241) | `mission_start`; retired at the end | agent session in its own worktree (§10), profile `code` / `deepcode` / `ultracode`. *As built (D-281, D-282):* one `mission` agent row runs every mission; a mission is a run whose trigger is the mission's id, in a `mission/<id>` worktree of the brief's repo or a scratch directory `<data>/missions/<id>`; profiles are step 9. Its engine is picked on route `mission` before it starts (a Claude plan below 0.90, else a codex account) and pinned when it starts running; with no room it waits for the first reset (D-305, D-306) |
| **Reviewer** (`reviewer`) | The cross-vendor review of a mission that committed code (§10.7): the other vendor than the mission's author reads its commits and writes notes for the agent that owns it | a mission's end with commits (`mission.xreview`) | agent session in the mission's worktree, route `review` (the other vendor: Codex `review/start`, or Claude with a JSON schema). *As built (D-309):* one `reviewer` row runs every review; no headroom on that vendor skips it with the reason |
| **Q-reader** (`qreader`) | Reads one inbound item: kind, asks, commitments, decisions, deadline text, people, project, with verbatim quotes | every routed event the rules didn't settle | step, route `qreader` |
| **Writer** (`writer`) | Turns what the CoS or a Lead wants to say into the owner's voice (EN/FR) without adding facts | called through `draft_message` | step, route `writer` |
| **Checker** (`checker`) | Compares a draft with its spec (dates, numbers, promises); its result is a warning or a redraft (§9.3) | after each draft | step, other vendor than the Writer |
| **Recap** (`recap`) | Extracts captures from a closed thread | thread close | step, route `recap` |
| **Meeting** (later) | Pre-meeting briefs (T-30 min), post-meeting extraction from transcripts | calendar, transcript import | agent session |

Engine-native subagents and workflow agents (Claude Code's Agent and Workflow tools) are not our agents: they live
inside a session; nothing caps their tokens (D-315).

**Which agent gets a message from the owner.** The topic decides. Outside any topic, the CoS answers or hands the
thread to the right Lead, which continues in its own topic. The owner never has to know the routing.

**Who talks to the owner.** The CoS, by default: brief, interrupts, decisions to make. A Lead talks to the owner in
its own topic when the owner is talking to it, or when a mission it owns needs the owner.

### 4.3 Lifecycle states

```
agent:    active ⇄ paused (owner: /pause <agent> or `sbrain agent pause <id>`) → retired
mission:  queued → running ⇄ awaiting_owner → reviewing → done | failed | cancelled
run:      queued → running → ok | failed | timeout | cancelled | halted
halted runs and cases → paused (on resume) → restarted or closed by the owner
```

*As built (step 2, D-281):* the CoS heartbeat wakes a fresh CoS session only when its SQL digest has something new (new
triaged events, every open dated commitment, cases waiting on someone, pending cards, each listed in full); the interval
is the owner's `heartbeat_minutes` (any positive number of minutes, default 45); a halt or pause skips it, quiet hours
do not (they hold what the CoS sends, D-322). A mission is a run of the one `mission`
agent: queued → running → reviewing → done, or failed; `awaiting_owner` and `cancelled` are not reached yet (step 9). A
mission's session, like a heartbeat's and a review's, is never run twice: one that started and did not succeed ends
the mission `failed` with a report saying why.

---

## 6. Inter-agent protocol

### 6.1 Transport — D-14

Agents talk through `agent_messages` rows written by sbrain's MCP tools (`consult_request`, `consult_reply`,
`mission_report`, `note`). A new row wakes the recipient. Delivery is idempotent from domain state. Rows keep
`tree_id` and `depth` for loop control; the v1.1 label columns are dropped.

Every agent can also read every thread and every memory item directly (§8), so a consult is for asking another
agent to **think**, not for getting access.

*As built (step 2, D-281):* a mission's report reaches the agent that owns it through `missions.report` and the
`mission.report` job (which wakes that agent with the report), not an `agent_messages` row.

### 6.2 Schemas

`ConsultRequest`, `ConsultReply`, `MissionBrief` and `MissionReport` keep their v1.1 shapes
(`docs/design-history/spec-v1.1/ORGANIZATION.md` §6.2; as built in `sbrain/src/core/protocol.ts`), with these
changes:

- `ConsultRequest.want` adds `errand` (ask Lead Perso or Lead Pro to take something over) and `status` (ask for the
  state of a domain). *As built (D-277).*
- `Proposal` loses `suggested_tier` as an agent field (the notifier decides) and gains nothing else: it is now what an
  agent submits, and it runs at once: there are no approval cards (D-318).
- `MissionBrief`: `budget_usd` and `egress_profile` are removed (no budget, D-315), `repo` and `base_ref` are
  optional (non-code missions), `owner` names the Lead the report goes to.
- `MissionReport`: `checks` and the cost stay filled by trusted code (the runner reruns acceptance commands; the
  ledger gives the cost), because a report must be right, not because the agent is distrusted.

### 6.3 Bounds

| Bound | Default | Why |
|---|---|---|
| Depth | none (D-319): recorded as data | an agent consults as deep as its work needs |
| Cycles | reject a consult to an agent already in the hop path, or a duplicate question in the same tree | stops loops |
| Fan-out | none (D-319) | an agent consults as wide as its work needs |
| Concurrency | none (§10.6, D-317) | every claimed job runs at once |

*As built (step 2, D-277, D-278; D-319):* no depth or fan-out bound (the depth, three-per-session, five-per-case and
twelve-per-tree limits are gone, D-319); only the cycle and duplicate checks stop loops. A consult's question, why,
answer, lists, citations and proposed claims have no size or count caps, and a reply needs no citation (D-319): the
fields' types are the contract. Any active agent session (`runtime = 'agent'`: the CoS,
Lead Pro, Lead Perso, any project Lead) may be consulted through `consult_request`; a step may not. The caller holds
up to 90 s (`wait_s`), then gets `pending` and reads the answer by asking again. A consult has no deadline that ends it
(D-317): the 5 min (quick) and 15 min (thorough) `deadline` is a label only (a reply after it is flagged `late`); the
callee works until it answers, and a consult becomes `timed_out` only when its callee session ended (closed or revoked)
without answering.

Who may start a mission: any agent and the owner (D-240, D-241).

### 6.4 Async consults — D-15

As built (M0–M1, D-137, D-138, D-188): the caller waits up to 90 s for a reply; otherwise the case goes to
`awaiting_consult` and the reply wakes it later. Late replies are applied to the case's current revision.
*Since D-317:* a case's forced consult waits for the Lead's answer however long the Lead works (no 5 min wait, no
"Lead: no answer" on the clock); the CoS proposes without it only when the Lead's run ended with no answer (a hang
reaped after 30 min without progress, a failure). The S-async scenarios are deleted.

---

## Spec section map

See the map at the bottom of [ARCHITECTURE.md](ARCHITECTURE.md).
