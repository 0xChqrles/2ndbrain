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
row `pl:<name>`. A definition's body is its charter: an agent session's or a step's (since D-325 no definition names a
separate session charter). Since migration 0017 (D-277), `agents.runtime` stores `step` or `agent`; an older export's
`harness` or `loop` is imported as `agent`. The main agent works in the knowledge directory itself (`workdir:
knowledge`; `SBRAIN_KNOWLEDGE_DIR`, default `<data dir>/../knowledge`).

```yaml
# system/agents/main.md (frontmatter)
id: main
role: main                    # main | lead | mission | step
scope: null                   # null (everything) | project:<slug>  — ranks memory and routes events (§7.5)
runtime: agent                # agent | step
runtime_engine: claude        # claude | codex  (the pool may override, §12)
model_route: lead
workdir: knowledge            # a project Lead's is the repo worktree
default_mode: discuss
wake: {owner_msg: true, routed_events: all, heartbeat: true, schedule: [brief]}
```

### 4.2 Catalogue

| Agent | Owns | Wakes on | Runtime and route |
|---|---|---|---|
| **Main agent** (`main`) | The only agent the owner talks to, on every surface (D-325). Everything that comes in, and the owner's whole life, work and personal: commitments both ways, possibly-forgotten items, the daily brief, the attention budget, cross-cutting asks ("what's on this week", "free Thursday afternoon"), errands. Acts on its own initiative: answers, schedules, delegates to a Project Lead, starts missions, closes what needs nothing silently. Replaces the Chief of Staff's agent session, Lead Pro and Lead Perso (issue #83) | owner message in the `Main` topic, outside any topic, in the web cockpit or `sbrain chat`; heartbeat (every `heartbeat_minutes` when the SQL digest has something new, D-245, D-281; none in pull mode, D-427); brief cron; consult replies; mission reports | agent session (Claude Code, full tools), route `lead`; its charter is `system/agents/main.md` |
| **CoS case step** (`cos`) | Until the case pipeline goes (plan commit 4): decides the reply to one case (§7.8) | every case | step, route `cos`. *As built (D-325):* a step only; its agent session is the main agent's |
| **Project Lead** (`pl:<project>`) | Thinking partner and long-term memory of one project: architecture, specs, ADRs, RFCs, docs, feasibility, related work, consistency between decisions, docs and code, mission briefs and review of mission output. Works on a writable worktree of the real repo. The main agent hands a project's work to it or starts a mission on its repo | owner message in its topic, `sbrain attach`, project events (daily digest), mission reports | agent session, route `lead` (Opus 5.5), `lead_thorough` (Fable 5.2) for design and decide/plan (D-285) |
| **Mission** (`mission:<id>`) | One piece of work with a brief and a mode: code, research, an errand. Started by the main agent, any Lead or the owner, without approval (D-241) | `mission_start`; retired at the end | agent session in its own worktree (§10), profile `code` / `deepcode` / `ultracode`. *As built (D-281, D-282):* one `mission` agent row runs every mission; a mission is a run whose trigger is the mission's id, in a `mission/<id>` worktree of the brief's repo or a scratch directory `<data>/missions/<id>`; profiles are step 9. Its engine is picked on route `mission` before it starts (a Claude plan below 0.90, else a codex account) and pinned when it starts running; with no room it waits for the first reset (D-305, D-306) |
| **Reviewer** (`reviewer`) | The cross-vendor review of a mission that committed code (§10.7): the other vendor than the mission's author reads its commits and writes notes for the agent that owns it | a mission's end with commits (`mission.xreview`) | agent session in the mission's worktree, route `review` (the other vendor: Codex `review/start`, or Claude with a JSON schema). *As built (D-309):* one `reviewer` row runs every review; no headroom on that vendor skips it with the reason |
| **Q-reader** (`qreader`) | Reads pending items together by conversation and local day (D-387). Extracts each item's kind, asks, commitments, decisions, deadline text, people, project, with verbatim quotes; the fast first pass on inbound (noise, FYI, needs action) | every routed event the rules didn't settle | step, route `qreader` |
| **Writer** (`writer`) | Turns what the main agent or a Lead wants to say to a person into the owner's voice (EN/FR) without adding facts | called through the MCP tool `message_draft` (a brief, and the message answered or the conversation) | step, route `writer` (Gemini only: the owner's Google AI plan through the official Antigravity CLI, then the paid key, D-354). *As built (D-333):* its input is the brief, the conversation days in ARCHITECTURE §7.6 (D-387), the recipient's `people/` file, `STYLE.md`, the owner's own messages in that conversation on those days and, for a redo, the previous version with the feedback; the gate stores each draft (`message_drafts`), one per slot; a Writer error fails the call. *Send mode review (D-353):* the owner sees each draft on a card before it goes out; their Redo feedback runs the Writer again (job `send.redraft`), their Edits and Drops become `send_lessons` the curator turns into `STYLE.md` and `people/` edits. *The one exception (D-428):* a quick answer is written by a warm, tool-less Claude session of the main agent and reaches a person only when the owner taps Send on it |
| **Recap** (`recap`) | Extracts captures from a closed thread (the main agent's or a Lead's) and the fields of its note: summary, follow-ups, what it learned (D-343) | thread close | step, route `recap` |
| **Knowledge curator** (`curator`) | Synthesizes cited observations across sources and the day's notes into the memory files of one root of `knowledge/` (the root: `MEMORY.md`, `people/`, `topics/`, `USER.md`, `STYLE.md` from the owner's own messages of the day; a project: its `PROJECT.md` and folder), consolidates profiles across apps (D-391), keeps `## Now` current, moves stale fronts to `## Dormant`, dates superseded facts, lists contradictions under "To check" (MEMORY.md §8.5) | each owner-local night at `curator_time` (default 03:30), once per root with new notes, also on root inbox items, staged observations or changed days for sleep (D-388, D-390) | agent session (Claude Code, full tools) in its own worktree of `knowledge/`, route `curator` (Opus 5.5, high). *As built (D-346):* code commits its worktree, merges it and moves the watermark; its charter is `system/agents/curator.md`. D-392 adds a separate initial and monthly retrospective through the Codex driver, using the same evidence and identity rules. |
| **Meeting** (later) | Pre-meeting briefs (T-30 min), post-meeting extraction from transcripts | calendar, transcript import | agent session |

*As built (usable MVP, D-427, D-428, D-430).* **Pull mode:** with the owner setting `autonomy` at `pull`, the main
agent acts when the owner asks it: no heartbeat wake, no inbound session for an ask, no Q-read of other people's
messages, and the notes of a background session are logged, not delivered (ARCHITECTURE §7.6, INTERFACE §11.3).
**Quick answers** are not an agent of their own: each is a run of `main` with trigger `quick`, in a warm tool-less
session, and its draft is the main agent's. **Project Leads** find what the owner points at: the charter
(`system/agents/pl-template.md`) says to find the message with `message_find`, read its whole thread with
`memory_get`, have an answer drafted with `message_draft` and sent with `message_send` (a review card) when one is
needed, then do the work, plan or discuss, and keep `PROJECT.md` current with Write and Edit. The charter is read at
every turn, so an edit reaches every Lead at its next turn; serve's boot updates the rows' `template_sha` and
`def_sha`. `sbrain project bootstrap <name>` opens a conversation with the Lead and posts
`system/prompts/project-bootstrap.md` as the owner's first message: the Lead reads the repository and the
conversations about the project and writes `PROJECT.md` and `topics/` (an ordinary owner turn, committed by
`knowledge.commit`); run again while that conversation is open, it posts nothing.

Engine-native subagents and workflow agents (Claude Code's Agent and Workflow tools) are not our agents: they live
inside a session; nothing caps their tokens (D-315).

**Which agent gets a message from the owner.** The main agent, always, except in a Project Lead's own topic (D-325).
The main agent hands a project's work to its Lead, which continues in its own topic. The owner never has to know the
routing.

**Who talks to the owner.** The main agent, by default: brief, interrupts, decisions to make. A Lead talks to the
owner in its own topic when the owner is talking to it, or when a mission it owns needs the owner.

### 4.3 Lifecycle states

```
agent:    active ⇄ paused (owner: /pause <agent> or `sbrain agent pause <id>`) → retired
mission:  queued → running ⇄ awaiting_owner → reviewing → done | failed | cancelled
run:      queued → running → ok | failed | timeout | cancelled | halted
halted runs and cases → paused (on resume) → restarted or closed by the owner
```

*As built (step 2, D-281; the main agent's since D-325):* the heartbeat wakes a fresh main agent session only when its SQL digest has something new (new
triaged events, every open dated commitment, cases waiting on someone, pending cards, each listed in full); the interval
is the owner's `heartbeat_minutes` (any positive number of minutes, default 45); a halt or pause skips it, quiet hours
do not (they hold what the main agent sends, D-322); in pull mode (D-427) it writes no row and wakes nothing, and a
wake queued before the switch is not run. A mission is a run of the one `mission`
agent: queued → running → reviewing → done, or failed; `awaiting_owner` and `cancelled` are not reached yet (step 9). A
mission's session, like a heartbeat's and a review's, is never run twice: one that started and did not succeed ends
the mission `failed` with a report saying why.

---

## 6. Inter-agent protocol

### 6.1 Transport — D-14 (consults deleted, D-331)

Agents do not message each other. Work moves between agents in two ways: a **mission** (`mission_start`, §10.1), whose
report reaches the agent that owns it through `missions.report` and the `mission.report` job, which wakes that agent
with the report (D-281); and a **handoff** from the main agent to a project Lead with a note (plan step 4b P7, D-340).
Every agent can read every thread and every memory item directly (§8).

*As built (step 4b, D-340):* the `handoff` tool (`to: pl:<slug>`, `note`) writes one `handoffs` row per call and
activation (a re-run of a crashed turn writes none) with the owner conversation it came from, and posts one line in
the Lead's topic through the notifier. The Lead's next thread, on any surface, consumes the pending rows at its first
turn: its frozen pack carries each note and the conversation up to the handoff. Nothing runs at handoff and no model
is called; work to be done without the owner is a mission.

*As built (step 4b, D-331):* consults are deleted. There is no `consult_request` or `consult_reply` tool and no
`agent_messages` table (migration 0033). For a project's content the main agent reads `knowledge/projects/<slug>/`
itself, starts a mission on the project's repository, or hands off to its Lead.

### 6.2 Schemas

`MissionBrief` and `MissionReport` keep their v1.1 shapes (`docs/design-history/spec-v1.1/ORGANIZATION.md` §6.2), with
these changes:

- `Proposal` loses `suggested_tier` as an agent field (the notifier decides) and gains nothing else: it is now what an
  agent submits, and it runs at once: there are no approval cards (D-318).
- `MissionBrief`: `budget_usd` and `egress_profile` are removed (no budget, D-315), `repo` and `base_ref` are
  optional (non-code missions), `owner` names the Lead the report goes to.
- `MissionReport`: `checks` and the cost stay filled by trusted code (the runner reruns acceptance commands; the
  ledger gives the cost), because a report must be right, not because the agent is distrusted.

`ConsultRequest` and `ConsultReply` are deleted with consults (D-331).

### 6.3 Bounds

None: missions have no depth, fan-out or concurrency bound (§10.6, D-317, D-319). Who may start a mission: any agent
and the owner (D-240, D-241).

### 6.4 Async consults — D-15

Deleted with consults (D-331).

---

## Spec section map

See the map at the bottom of [ARCHITECTURE.md](ARCHITECTURE.md).
