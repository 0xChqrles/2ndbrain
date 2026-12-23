# Memory architecture

> Organizational memory: layers, canonical homes, schema, epistemic status, temporal model, retrieval, scope ranking, deletion, evals.
>
> Spec status: **v2.0 (2026-12-04, D-239 to D-246)**; v1.1 is archived in `docs/design-history/spec-v1.1/MEMORY.md`. Section numbers (§) are global across the spec documents; a reference like "§9.4" lives in the file listed in the map at the bottom of this page. `docs/founding-brief.md` wins on any conflict. Evidence tags (`[R:<report>]`, `[ASSUMPTION]`, `[UNVERIFIED]`, `[graft:<proposal> §n]`) are defined at the top of [ARCHITECTURE.md](ARCHITECTURE.md).

---

## 8. Memory architecture

> **v2 (D-245, 2026-12-04).** One memory for every agent. Provenance, epistemic status, the temporal model,
> correction, deletion and export stay: they keep answers right. What changes:
> - **Every agent reads everything.** A `scope` tag (`main`, `project:<slug>`; D-326) on events, claims, commitments
>   and documents ranks results for the agent whose scope matches; it never hides anything (§8.7). Compartments, RLS,
>   sensitivity and session grants are dropped.
> - **Agents write claims directly** through `memory_write`. Observed facts and owner-origin captures are confirmed
>   automatically; inferred claims stay `proposed` and are retrieved with their status. Corrections and directives
>   still need the owner's word, because they change what every agent believes (§8.4).
> - **Retrieval is hybrid** (pgvector + pg_textsearch BM25, fused by RRF) behind one `memory_search` tool (§8.6).
> - **Procedural memory is written by agents:** skills and procedures, with a curator (§8.1).
> - **`knowledge/` is the only memory folder (D-337).** Claude Code's auto-memory is off for every session
>   (`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`); what an agent learns goes into the repository, which is exported and backed
>   up. *(Was: auto memory pointed to a shared directory, D-245.)*
> - Text below that describes gate-only writers, session reads, labels or retention matrices is v1.1 history unless
>   marked as built and still true.

### 8.1 Layers mapped to stores

*As built (step 4b, D-337).* `<instance>/knowledge` is a git repository and the agents' only memory folder. `sbrain
serve` creates what is missing of this layout at boot and never overwrites a file (`harness/knowledge.ts`):

```
knowledge/
  SOUL.md                 # the main agent's voice and persona (owner-edited; the curator never edits it)
  USER.md                 # ## Essentials is the owner card, other sections stay searchable
  MEMORY.md               # the index: "## Now" (active fronts), durable facts, pointers; "## Dormant" at the end
  STYLE.md                # the owner's writing voice, for the Writer
  life/me.md  life/relations.md  life/<year>.md   # what every conversation about the owner starts from (about_owner, D-452)
  journal/YYYY/YYYY-MM-DD.md  # sleep, created for days with evidence (D-388)
  notes/YYYY-MM-DD/<thread|mission|inbound>-<id>.md   # daily notes, one file per session
  people/<name>.md        # one profile per known person, linked accounts or a cited mention (D-397)
  relationships/<hash>.md # dated connections between two profiles (D-402)
  archive/                 # searchable supporting detail outside the default pack
  .observations/           # cited import candidates awaiting synthesis (D-390)
  topics/<topic>.md       # durable topic files (work areas, personal areas, decisions, open questions)
  procedures/  research/
  projects/<slug>/
    PROJECT.md            # the Lead's index ("## Now" … "## Dormant"); created by `project add` and at boot
    notes/YYYY-MM-DD/<id>.md
  inbox/README.md         # the owner's drop folder: the curator files each item, then deletes it (D-357)
  .sbrain/watermarks.json # the knowledge curator's watermarks, written by code with the merge they describe
```

*As built (D-357).* **Synced with the owner's private remote.** With `SBRAIN_KNOWLEDGE_REMOTE` set (an https URL; the
`sbrain` user's git credential helper authenticates it), serve syncs the repository both ways at start, every 5
minutes and after each commit; `sbrain knowledge sync` runs one by hand. The owner clones the remote (Obsidian or any
editor), edits or drops material in `inbox/`, and pushes. A run fetches, merges, pushes, and loops when the owner pushed
meanwhile. **The owner wins:** a conflicting hunk takes the owner's side, a modify/delete too; the agents' version stays
in history, nothing is rewritten or force-pushed. The merge is computed off the working tree and applied under the
commit queue's lock to the changed paths only, so a session's uncommitted edits are never touched or committed; a
changed path a session is writing defers the run. What the owner wrote (an inbox item, any commit not by sbrain) is the
owner's word: confirmed, reshaped into the memory format at most, never reverted. `sbrain status` and /status show the
`knowledge_sync` check; no ok run for an hour is alert 1.

A thread's note is written by code when the thread closes (D-343): `notes/<owner-local date>/thread-<id>.md`, or
`projects/<slug>/notes/…` for a Project Lead's thread, rendered from the recap step's output and the captures code kept,
committed by the `note` job. A thread's follow-ups become open `commitments` rows in the same transaction as its
captures, so they reach the pack's standing state and the brief.

Inbound sessions and missions leave one too (D-344). Their last message is a JSON object, asked
for through the engine's output schema (`--json-schema` on Claude, `outputSchema` on Codex): `report`, `summary`,
`follow_ups`, `learned_about_owner`, `learned_about_people` (`SessionNote`). The `note` job, enqueued in the transaction
that stores the run's output, renders it by code into `notes/<owner-local date>/inbound-<event>.md` or
`mission-<id>.md`; a mission owned by a Project Lead writes under `projects/<slug>/notes/`, so the Lead's next pack lists
it. A last message that is not the object fails the note job and nothing is written; a mission still reports (its report
is then the message whole). Their follow-ups are in the note, not recorded as commitments.

A person's file is found by code from its entity line, never by its name (`findPersonFile`, `ensurePersonFile`: a
numeric suffix on a name collision). Project Leads keep the repository's `CLAUDE.md`/`AGENTS.md` for code rules; their
memory is `projects/<slug>/`. `sbrain knowledge migrate` moves the step-2 dossiers `pro/LEAD.md` and `perso/LEAD.md` to
`topics/work.md` and `topics/personal.md` (`git mv`, one commit, once). The table below is the v1.1 mapping; where it
names `knowledge/personal/owner.md`, `LEAD.md` dossiers or style cards, read `USER.md`, `PROJECT.md` and `STYLE.md`.

| Brief layer | Canonical store |
|---|---|
| Personal (preferences, style, goals) | `claims` (kind `preference`, `directive`) + `knowledge/personal/owner.md` and style cards (git, owner-confirmed) |
| Project (architecture, requirements, decisions) | **git** dossier `knowledge/projects/<p>/{LEAD.md, decisions/ (ADRs), open-questions.md, people.md, glossary.md}` + `claims` (decision, fact) linked to ADRs |
| Operational (tasks, missions, approvals, commitments) | relational tables. Commitments are also claims, for retrieval. **There is no separate tasks table (D-62):** a task is a `commitments` row (`side='me'` for the owner, `side='them'` for another person), a `cases` row (work the CoS is doing) or a `missions` row (work an agent is doing). `sbrain tasks` and the brief show their union. "Delegate" means: to an agent, a consult or a `mission.propose`; to a person, an outbound message plus a `side='them'` commitment with a reply watcher |
| Episodic (conversations, meetings, events) | `raw_inbound` (encrypted) + `events` + `messages`. Raw history is always retrievable; claims are an index over it, not a replacement |
| Semantic (concepts, research, documents) | `claims` (fact) + `doc_chunks` (`knowledge/research/`; from P1 also repo docs `README*`, `docs/**` and documents ingested with `sbrain ingest doc <file|url>`, each with `project_id`, `doc_rev` provenance and `retention_days`). A Drive/Docs read-only connector is deferred to P4/P5 (company docs need the policy gate first) |
| Procedural (workflows, skills) | **git**: `knowledge/procedures/*.md` and Claude Code skills (`skills/<name>/SKILL.md`), **written and refined by the agents themselves** (D-245). A nightly curator marks a skill `stale` after 30 days unused and archives it after 90; the weekly report lists new and changed skills |

### 8.2 Canonical homes (git vs DB) — D-16

| Artifact | Canonical | Write path |
|---|---|---|
| Events, messages, transcripts | DB | pipeline |
| Claims, evidence, transitions | DB | agents write through `memory_write`; confirmation rules in §8.4 |
| Operational state | DB | orch and gate |
| ADRs, RFCs, specs, dossiers, owner card, style cards, procedures; since D-337 every file of the layout in §8.1 (the agents' only memory) | **git** `/srv/sbrain/home/knowledge` | *As built (D-342): agents edit the files with their own tools and orch commits them: one `knowledge.commit` job per turn commits the paths that turn's Edit, Write and NotebookEdit calls named, and only those, one commit at a time, then reindexes (ARCHITECTURE §5.2). Shell edits are committed by the curator. With a remote configured, the owner's pushed edits come in through the sync (§8.1, D-357). The `doc.propose` path below is v1.1 and was never built.* v1.1: agents use `doc.propose` (P1), which makes the gate write branch `proposals/<id>` with a sidecar label; the owner approves the merge. Dossier edits whose label is `owner`/`system` integrity and whose compartments do not exceed the target file's are batched into **one brief line**: "Runtime dossier: 3 edits (+41/−7) · [Review] [Merge all]" [graft:contrarian §7.6]. Edits with an untrusted label are **never batchable**: they carry an `external content` badge and need per-hunk review in the CLI (web cockpit from P3); an edit that widens the file's compartments is a declassification (R3). Merged untrusted hunks are recorded in the sidecar and rendered fenced `<untrusted>` in L1 (SEC-03) |
| Agent definitions, routing, models, mode cards, notify defaults | **git** `/srv/sbrain/system` | owner commits and deploys; no agent write path. *(v1.1 also kept security-relevant owner settings here, `telegram_allowed_domains` and the Telegram content ceiling in `system/policy/floors.yaml`; both the file and the settings were removed in step 2, D-256.)* |
| Owner-tunable **attention** settings (interrupt senders, interrupt rules, after-hours list, focus schedule, decision windows, learned notify rules) | DB `owner_settings`, `interrupt_rules`, `notify_rules` | gate only, on an owner-authenticated command (§11.4); the key allowlist is attention-only |
| Style learning (P1, D-78) | style cards keyed by `(lang, register, relationship_class)` in git; exemplar pool = opted-in owner outbound events | exemplars are retrieved deterministically (same recipient, then relationship class, then lang/register; ranked by recency and length similarity). A weekly `style.refresh` step diffs `approved_edited` drafts against the sent text, proposes style-card edits via `doc.propose`, and adds owner-edited finals to the exemplar pool. Metric: edit distance of approved drafts (should fall), next to the monthly blind A/B |
| Embeddings, `/view` renders, Markdown exports | cache | rebuildable |

### 8.3 Core tables (DDL sketch)

```sql
CREATE TABLE entities (id uuid PRIMARY KEY DEFAULT uuidv7(),
  kind text NOT NULL CHECK (kind IN ('person','project','channel','repo','org')),
  name text NOT NULL, domain text NOT NULL, status text NOT NULL DEFAULT 'active', attrs jsonb NOT NULL DEFAULT '{}',
  merged_into uuid);
CREATE TABLE entity_aliases (entity_id uuid REFERENCES entities, alias_kind text, value text, PRIMARY KEY (alias_kind, value));
CREATE TABLE compartments (id text PRIMARY KEY, kind text NOT NULL,
  member_src text NOT NULL CHECK (member_src IN ('source_membership','thread_participants','owner_curated','none')),
  audience text NOT NULL DEFAULT 'members' CHECK (audience IN ('members','world')),   -- 'world' = public repo
  synced_at timestamptz);
CREATE TABLE compartment_members (compartment_id text REFERENCES compartments, entity_id uuid REFERENCES entities,
  status text NOT NULL CHECK (status IN ('confirmed','pending')), added_by uuid, since timestamptz NOT NULL,
  confirmed_by_action uuid, PRIMARY KEY (compartment_id, entity_id));          -- SEC-12: pending is never cleared

CREATE TABLE claims (
  id uuid PRIMARY KEY DEFAULT uuidv7(), lineage_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('fact','preference','directive','assumption','decision','commitment',
                                     'request','question','risk','procedure','learning','note')),
  status text NOT NULL CHECK (status IN ('observed','inferred','proposed','confirmed','rejected','superseded','retracted')),
  text text NOT NULL, subject_id uuid REFERENCES entities, predicate text, object jsonb,
  attrs jsonb NOT NULL DEFAULT '{}',                       -- due_at, owner_side, counterparty_id, ...
  valid tstzrange NOT NULL DEFAULT tstzrange(now(), NULL),          -- world time
  recorded tstzrange NOT NULL DEFAULT tstzrange(now(), NULL),       -- belief time
  supersedes uuid REFERENCES claims,
  origin text NOT NULL CHECK (origin IN ('owner','owner_confirmed','system','agent','untrusted')),  -- computed by code
  clean_chain boolean NOT NULL,                            -- no untrusted evidence and creating session not untrusted
  created_session uuid NOT NULL, author text NOT NULL,     -- agent id | 'owner' | 'rule:<id>'
  confirmed_by_action uuid,                                -- approval/confirm action that confirmed it
  confidence real, salience real NOT NULL DEFAULT 0.5,
  freshness text NOT NULL DEFAULT 'fresh' CHECK (freshness IN ('fresh','due','stale_suspect','stale')),
  review_after timestamptz, last_verified_at timestamptz, use_count int NOT NULL DEFAULT 0,
  domain text NOT NULL, project_id uuid REFERENCES entities, compartments text[] NOT NULL, sensitivity smallint NOT NULL,
  tsv tsvector GENERATED ALWAYS AS (to_tsvector('simple', unaccent_imm(text))) STORED,
  embedding halfvec(1024), embedding_model text,           -- NULL until P1 eval says otherwise
  UNIQUE (lineage_id, recorded WITHOUT OVERLAPS));         -- needs btree_gist; recorded bounds use clock_timestamp(),
                                                           -- and claim_transition refuses a supersession that would
                                                           -- produce an empty range (PG18 rejects empty ranges here)

CREATE TABLE claim_evidence (claim_id uuid REFERENCES claims ON DELETE CASCADE,
  event_id uuid REFERENCES events ON DELETE CASCADE, message_id uuid, doc_path text, doc_rev text,
  quote text, relation text NOT NULL DEFAULT 'supports' CHECK (relation IN ('supports','contradicts')),
  CHECK (event_id IS NOT NULL OR message_id IS NOT NULL OR doc_path IS NOT NULL));

CREATE TABLE claim_transitions (id bigserial PRIMARY KEY, claim_id uuid REFERENCES claims,
  from_status text, to_status text NOT NULL, actor text NOT NULL, action_id uuid, reason text,
  at timestamptz NOT NULL DEFAULT now());

CREATE TABLE claim_anchors (                               -- P1: code anchors (anti-rot)
  claim_id uuid REFERENCES claims ON DELETE CASCADE, repo text, path text, symbol text,
  line_range int4range, commit_sha text NOT NULL, span_hash bytea NOT NULL, PRIMARY KEY (claim_id, repo, path));

CREATE TABLE commitments (id uuid PRIMARY KEY DEFAULT uuidv7(), claim_id uuid REFERENCES claims,
  side text NOT NULL CHECK (side IN ('me','them')), counterparty_id uuid REFERENCES entities,
  text text NOT NULL, due_at timestamptz, dated boolean NOT NULL,
  status text NOT NULL CHECK (status IN ('open','done','dropped','overdue')),
  followup_at timestamptz, last_nudged_at timestamptz, thread_key text,      -- thread_key: reply watcher for side='them'
  case_id uuid, mission_id uuid, source_event uuid REFERENCES events,
  domain text NOT NULL, project_id uuid, compartments text[] NOT NULL, sensitivity smallint NOT NULL);

CREATE TABLE doc_chunks (id uuid PRIMARY KEY DEFAULT uuidv7(), path text, rev text, heading text, text text,
  domain text NOT NULL, project_id uuid, compartments text[] NOT NULL, sensitivity smallint NOT NULL,
  label_integrity text NOT NULL, retention_days int, tsv tsvector, embedding halfvec(1024));

CREATE TABLE session_reads (session_id uuid, item_kind text, item_ref text,   -- uuid, or doc:/code: path@rev
  served_at timestamptz DEFAULT now(),
  PRIMARY KEY (session_id, item_kind, item_ref));         -- = memory_access_log; drives labels, citations, evals

CREATE TABLE memory_grants (session_id uuid REFERENCES sessions, compartment text NOT NULL,
  PRIMARY KEY (session_id, compartment));                 -- written by sbrain_gate at open_session (§8.7 rule)

CREATE TABLE content_specs (id uuid PRIMARY KEY DEFAULT uuidv7(), session_id uuid NOT NULL, case_id uuid,
  spec jsonb NOT NULL, spec_hash bytea NOT NULL, commitments jsonb NOT NULL,   -- gate-parsed ContentSpec
  label_integrity text NOT NULL, label_compartments text[] NOT NULL, label_sensitivity smallint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now());         -- written by sbrain_gate

CREATE TABLE brief_items (id uuid PRIMARY KEY DEFAULT uuidv7(), kind text NOT NULL,   -- fyi | unrouted | implicit_ask
  ref_kind text, ref_id uuid, line text NOT NULL,                                     --   | sensitive | forgotten | ...
  domain text NOT NULL, project_id uuid, compartments text[] NOT NULL, sensitivity smallint NOT NULL,
  label_integrity text NOT NULL, brief_date date, created_at timestamptz NOT NULL DEFAULT now());   -- written by sbrain_orch

CREATE TABLE notify_rules (id uuid PRIMARY KEY DEFAULT uuidv7(), match jsonb NOT NULL,            -- P1, learned
  set_tier text NOT NULL, created_by_action uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT now());  -- sbrain_gate

CREATE TABLE context_packs (id uuid PRIMARY KEY DEFAULT uuidv7(), mission_id uuid, manifest jsonb NOT NULL,
  rendered_sha text NOT NULL, label jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now());  -- P2, sbrain_gate

CREATE TABLE feedback (id uuid PRIMARY KEY DEFAULT uuidv7(),
  target_type text NOT NULL CHECK (target_type IN ('notification','proposal','action','draft','claim',
                                                    'consult_reply','turn','triage','silent_sample')),
  target_id uuid NOT NULL,
  signal text NOT NULL CHECK (signal IN ('approved_unmodified','approved_edited','rejected','expired','ignored',
       'thumbs_up','thumbs_down','not_needed','should_be_later','should_be_never','should_be_sooner',
       'correction','regret','reverted','silent_ok','silent_miss')),
  detail jsonb, explicit boolean NOT NULL, at timestamptz NOT NULL DEFAULT now());

CREATE TABLE precedents (id uuid PRIMARY KEY DEFAULT uuidv7(),                       -- P1
  agent_role text NOT NULL, situation_digest jsonb NOT NULL,   -- STRUCTURED: sender, project, kind, tier... (no raw untrusted text)
  system_did jsonb NOT NULL, owner_wanted jsonb NOT NULL, source_feedback uuid[] NOT NULL,
  project_id uuid, person_id uuid, weight real NOT NULL DEFAULT 1.0, created_at timestamptz DEFAULT now());
CREATE TABLE review_queue (claim_id uuid PRIMARY KEY REFERENCES claims, reason text NOT NULL, priority real NOT NULL,
  enqueued_at timestamptz DEFAULT now());                  -- P1: ≤ 5 items/day surfaced
CREATE TABLE decision_journal (claim_id uuid PRIMARY KEY REFERENCES claims, options jsonb, owner_leaning text,
  owner_prediction text, owner_confidence real, review_at date, retro jsonb);             -- P1 record, P3 retros
```

**As built (M2, migration `0006_memory.sql`, D-172).** `claims`, `claim_evidence`, `claim_transitions` as above
without `compartments`, `sensitivity` and `embedding` (D-113), plus the kind `correction` (§5.7 captures) and a
`created_at`; the lineage constraint is an `EXCLUDE USING gist (lineage_id WITH =, recorded WITH &&)`. Each
`claim_evidence` row stores the origin the function computed for it. `sessions.integrity` (`owner` | `system` |
`untrusted`, default `untrusted`) was the session's starting integrity; a child was never above its parent (dropped
with `events.integrity` by migration 0014, D-256: an agent claim now starts at `agent` and is lowered by its evidence). New:
`threads` and `messages` (§5.5, no label columns), `proposal_claims` (bound claims, D-58), `content_specs` (D-174),
`recaps` (§5.7), `notifications.recap_id` / `claim_id`, and `commitments.claim_id` / `project_id`. `l0_directives` is the
L0 view. Not built: `memory_grants`, `session_reads`, `doc_chunks`, `claim_anchors`, `review_queue`, `precedents`,
`decision_journal` (D-113 or P1).

**Precedent poisoning fix** (security judge). Precedents store a **structured digest**: sender ID, project, kind, tier, action class and owner edit stats. They never store the raw untrusted text. A precedent therefore cannot re-inject an attacker's prose into future prompts (D-22).

### 8.4 Epistemic status rules (enforced in SQL, not prompts) — D-21

**v2 rules (D-245), which replace the writer restrictions below:**

| Write | Status it gets | Who |
|---|---|---|
| A fact verified from an owner-authored event (outbound capture) | `observed`, confirmed automatically | orch dispatch (as built, S-own) |
| A capture whose every quote is in an owner turn | `confirmed`, origin `owner`, listed on the recap for undo | recap step |
| A claim an agent writes from what it read or did | `inferred` (from evidence) or `proposed` (a guess), retrievable with its status | any agent, `memory_write` |
| A **correction** of an existing claim, or a **directive** | needs the owner's word: a tap or a typed "yes" | the owner; an agent may draft it |
| Retract, reject | the owner, or the agent that wrote it | |

Status is still rendered everywhere (`[assumption · proposed]`), so a guess never reads like a fact: that is the whole
point of the model, and it is about correctness. `memory never feeds policy` is moot (there is no policy, §9.5).
The 24-hour delay on directives confirmed from Telegram and the `clean_chain` requirement are removed.

**v1.1 rules and the M2 implementation, kept as history:**

- `claims.status` changes only through `claim_transition(claim_id, to_status, action_id, reason)`, and claims are created only through `claim_insert(...)`; both are `SECURITY DEFINER` functions that read the actor from `current_user` and enforce the limits below.
- **`observed`** (owner-authored evidence) may be created **only by `sbrain_orch` dispatch**, where code has verified the author against owner aliases through provider-authenticated fields (§7.4). Agent-session writes (through the gate's `memory.propose`) may create only `inferred` and `proposed`; an agent can never assert owner authorship. Both may transition only their own proposals to `superseded`. (This departs from REQUIREMENTS ME-4, which allowed agents only `proposed`/`assumption`: agents may also write `inferred`, recorded as D-67.)
- **Only `sbrain_gate` may set `confirmed`, `rejected` or `retracted`**, and only as the executor of an owner action:
  - `memory.confirm` from a card, a brief tap or a recap tap (subject to the bulk exclusions in §5.7);
  - the post-execution hook of an approved proposal, for its **bound claims**. Bound claims are **computed by the gate**, not listed by the agent: only claims of kind `commitment` whose text the gate derived from the `commitments[]` of this proposal's ContentSpec. Directives, corrections and every other kind are never bound. Each bound claim is rendered as its own line on the card, so `rendered_hash` covers it. **Approving a send confirms its bound commitment** at zero extra cost [graft:contrarian §7.3] (D-58).
    *As built (step 2, D-258 (7), plan G9):* only an asked, approved send confirms it. An auto-executed
    `commitment.record` (the default, D-241) links the commitment to its bound claim and leaves the claim `proposed`:
    the owner never confirmed it. Auto-confirmation rules come in step 7. *Amended by D-332:* with no approvals
    (D-318) nothing confirms a bound claim at execution; the approval branch of the hook is deleted (`boundClaim`).
- **Origin is computed by code (D-67).** Ordering, most to least trusted: `owner > owner_confirmed > system > agent > untrusted`. Event origins map as `owner → owner`, `system → system`, `owner_approved → agent` (its text was LLM-drafted, even though the owner approved it), `external → untrusted`. For a new claim, origin is the least-trusted origin among its evidence, lowered to `untrusted` if the creating session's integrity is `untrusted`. A capture is `owner` only when every quote is a substring of an owner-authored turn (D-21), and for `sbrain attach` owner turns are those recorded host-side (§5.6).
- **Untrusted-origin claims** (including bound commitments, whose evidence includes the external request) are never confirmed in place. Confirmation creates a new claim with `origin=owner_confirmed` that supersedes the old one and keeps its evidence. Because the evidence is untrusted, `clean_chain=false` [graft:pragmatist §7.3]. Such claims are rendered in L2 fenced, as `<untrusted confirmed_by_owner="…">`, not as plain confirmed context (SEC-16).
- **Core-memory purity:** L0 (owner card, directives) accepts only `status=confirmed AND origin IN ('owner') AND clean_chain`. Other confirmed claims appear in L2 retrieval with their citations, never as standing context [graft:security §7.3]. L1 dossiers keep merged untrusted hunks fenced (§8.2).
- **Directives and notify rules proposed by an agent** need an explicit, **non-batched** owner confirmation, in their own card [graft:security judge]; from Telegram, an L0 write takes effect after 24 h (§5.7). *Amended by D-318:* the owner's bulk confirm (recap `Confirm all`, the brief) takes every waiting claim, whatever its kind or origin (no `needs_own_tap`, no per-capture card), and a directive confirmed from Telegram enters L0 at once (migration 0025). Origin and the clean chain still decide what enters L0.
- **Memory never feeds policy.** No gate code path reads claims to make an authorization decision. Policy reads only git policy, `owner_settings` and grants.
- **As built (M2, D-172).** One service owns the database (D-119), so the actor is a checked argument of
  `claim_insert(actor, p)` / `claim_transition(actor, …)` instead of `current_user`, and `test/writers.test.ts` fails CI
  when a module passes an actor it doesn't own: `orch:dispatch` (`observed`, owner-authored event evidence whose text
  holds every quote, S-own), `orch:capture` (`proposed`, thread-message evidence, every quote checked; origin `owner`
  only when every quote is in an owner turn), `gate:agent` (`inferred` | `proposed` from an agent session; never above
  `agent`, `untrusted` with the session), `gate:bound` (the commitment claims of a proposal) and `gate:owner` (the only
  actor that confirms, rejects or retracts, always with an action id). A trigger refuses any other write to the three
  tables (usage counters and freshness excepted). L0 is `l0_directives`: confirmed `directive`s with origin `owner` and
  a clean chain; one confirmed from Telegram enters it at once (migration 0025, D-318; it waited 24 h before). *(Step 2, migration 0014, D-256: `gate:agent` no
  longer reads a session label, so an agent claim starts at `agent` and clean and is lowered by its evidence; the L0
  view drops the clean-chain test, which changed nothing since an `owner` claim has no untrusted evidence; the 24-hour
  Telegram delay stays until the v2 memory rules, step 7.)*

### 8.5 Temporal model, conflicts, consolidation, anti-rot

- **Time:** `valid` (world time) plus `recorded` (belief time), with `WITHOUT OVERLAPS` per lineage [R:memory]. "As of T" is `recorded @> T`. Supersession closes `recorded` and never overwrites.
- **Conflicts (P1):** a nightly SQL job looks for the same `(subject, predicate)` single-valued slot with overlapping `valid` periods and different objects. Hits go to the brief and the review queue, never to interrupts. An LLM is used only for semantic near-duplicate *suggestions* [R:memory].
- **Code anchors (P1):** claims about code must carry anchors. On every mirror sync, a deterministic job recomputes span hashes. On a mismatch the claim becomes `stale_suspect` and is rendered with a warning, and a cheap re-verify Lead step refreshes it or proposes a supersession [graft:intelligence §7.4].
- **Review horizons (P1):** `review_after` is set per kind (status-fact 21 d, fact 120 d, preference 180 d, assumption 30 d, decision only on contradiction or anchor change, commitment at `due_at`). The review queue has no daily cap (D-323): every due item is listed, ranked by `salience × use_count × uncertainty`. Unreviewed items stay `proposed` and are rendered as such. They block nothing [graft:intelligence §7.4].
- **Consolidation (P3):** a weekly job per project drafts one dossier-refresh diff ("4 changes [Approve] [Diff]"). It proposes and never promotes. *Superseded for `knowledge/` by the knowledge curator below (D-346).*
- **Sleep (D-387, D-388).** The owner-local day is the unit of experience. The root curator runs for changed
  days even without notes. It starts with yesterday, then covers intervening days and late routed material.
  Code assembles chronological live messages, calendar records, changed Bear notes, location stays and moves,
  and conversations with sbrain. Historical imports have their own pass. Each changed day gets a temporary
  JSON Lines file in the curator worktree. The curator reconciles plans with outcomes across sources, checks
  patterns against prior days, and files durable learning in the appropriate standing files. It writes one JSON
  report per day. Code reads every report without throwing and lists all its problems, per day and entry, in plain
  words (a missing or unparseable file, no summary, an entry that cannot be read, evidence outside the day's input, an
  end before the day, `open` on a non-situation). They go back to the same session, resumed, as a follow-up turn to
  correct only those reports, as long as a turn lowers their count (D-442). Code then settles what is left per entry:
  an unreadable entry is left out, evidence outside the day's input is dropped (an entry left with none is left out),
  `closes` and `against` keep their ids (they may name earlier days), `open` on a non-situation files it as a
  situation, an end before the day or not a date is the archive, an unreadable state is left out of its entry. Each is
  listed under "To check" with the day. A day still without a readable report or a summary is not filed: the root's
  watermark names it (`unfiled`) and the next night takes it again, while the other days are filed. Code renders
  Markdown and removes the working files before committing; nothing that failed validation is committed. The
  retrospective's findings and the relationships report get the same repair turn and per-entry settlement. A fingerprint
  of the day's input in the journal skips unchanged work. The journal and permanent edits share the curator's merge, search index and Git export.
  *First sleep (D-433):* before the first journal page exists, sleep starts from the earlier of the scheduled night's
  eve and the owner-local date of the root watermark's commit, so a first job that dead-lettered, or nights that never
  ran, lose no day. `sbrain absorb sleep` asks for the root's sleep now: it moves a postponed root job to now, says when
  one runs, or queues `curator:root:<today>`, which files every day before today; it only writes a job, so serve may run.
- **Visibility (D-388).** Each journal section cites source ids. A summary is active through the next local day.
  Observations, situations and inferred patterns have an inclusive local end date or enter the archive immediately.
  An open situation can instead stay visible until a later entry closes it by its first evidence id. Patterns are
  marked `[unverified]`. Active entries enter the main agent's awareness. Archived entries remain searchable by cue
  and readable by path, section or underlying record. Nothing expires from storage. Explicit owner forget also
  redacts journal lines carrying the forgotten event id or text. Commitments keep their own lifecycle.
- **Synthesis across sources (D-390).** A slice produces observations with a subject, an insight and evidence
  from that slice. Code attaches the source, time and author, validates the ids, and publishes only the candidates
  in `.observations/<run>.jsonl`. Those files are excluded from search and packs. The root curator groups them by
  person or topic, reads them alongside daily evidence, replaces superseded claims and preserves owner corrections.
  It can reorganize the files. A claim belongs in standing memory when it changes future help [ASSUMPTION].
  Archive details under `archive/` when useful for retrieval. The same merge publishes the synthesis and removes
  exactly its input files. Pending observations alone trigger the nightly root job.
- **Relationships across apps (D-391).** Sender entities remain distinct for routing. Match unique provider phone
  numbers on Telegram and WhatsApp and provider email addresses on Slack and email. Reject ambiguous contacts,
  changed metadata and WhatsApp LIDs as automatic joins. Names never serve as keys. The root curator consults
  the resulting directory before creating a meaningful profile. One leading `sbrain-entity: <uuid>` line per
  account makes a link durable across renames and exports. A new link beyond the directory requires a cited
  owner statement or evidence from each identity. Code checks the ids and the source authors, and the curator
  judges the meaning [UNVERIFIED]. Omit uncertain matches. Reconcile duplicate bindings before commit and drop
  empty stubs. The sender context and Writer resolve the same profile across apps.
- **People known through mentions (D-397).** Preserve distinct dated memories of shared life, changes,
  communication and the last known situation. Distinguish the speaker from the subject. A profile without
  a verified messaging identity starts with `sbrain-mention: <uuid>`, then `# Name`. The ID must occur in a
  citation and identify a non-erased event or an owner message. Such a profile is searchable and cannot select
  a sender or recipient. On explicit identification, replace the marker with verified entity lines in place.
  An explicit nonempty `## Essentials` in a detailed profile selects the opening and summary for inbound
  packs and the Writer. Without one, they receive the full profile. An owner mention can recall the full file.
  Check existing files first. The standalone initial review keeps ambiguous same-title mentions in its report.
- **Historical and monthly retrospective (D-392).** Schedule the initial pass with `sbrain absorb retrospective`.
  It keeps ordinary archive extraction and style jobs intact. A snapshot of older reads from before D-390 and
  recent routed conversation evidence gets memory-only replay, by source. Consider the latest non-erased
  versions and leave trashed Bear notes out of the replay. The root's nightly job defers until the initial review
  finishes, keeping the staged observations together. *Amended by D-433:* a queued monthly review no longer holds the
  nightly sleep back (the tick used to skip the night while any retrospective job was pending, and a monthly one waits
  for its Codex lane); it has its own worktree, branch and watermark and merges one at a time with sleep.
  Wait for imports and extraction to finish, including
  recovery of failed jobs and unread records. The default review runs through the Codex account with high effort and
  receives the grouped observations, source notes, identity directory, journal references, existing knowledge
  and, initially, the owner's conversations with the system. Separate speakers on shared accounts. Compare
  early preferences and plans with later decisions and outcomes. Update useful standing knowledge, preserve
  corrections and mark inferences. Code verifies that the cited event and message ids exist, then publishes
  `archive/retrospectives/initial.md`, the edits, removal of consumed observations and the separate
  `retrospective` watermark together. The normal note and sleep markers stay intact. Subsequent monthly
  reviews consider the journal for each completed owner-local month starting with the month of the initial
  review. The nightly tick catches up missed months oldest first. Each report is searchable at
  `archive/retrospectives/YYYY-MM.md`. [UNVERIFIED] Quality of attribution and of the conclusions.
- **Standalone initial review (D-394).** The owner can run that initial job on Gemini Neon XHigh through
  Antigravity. Present all staged observations inline, with source, date range and directory numbers, alongside
  standing knowledge, owner dialogue, journal entries and source notes. Resolve finding references to original
  records, keeping the earliest record and last per speaker for each observation cited. Append supported updates
  to the relevant sections and file historical findings in the report. Validate references and account bindings
  in the separate worktree before the usual D-392 merge. Scheduled monthly reviews keep their existing route.
- **Inline archive delivery (D-398).** For Google plan extraction and initial review, divide large inputs using
  the encoded prompt size. Keep every record. A long transcript entry can span parts with the same citation ID.
  Each part must return its unique end marker. Check citations within that part. A multi-part initial review
  reconciles non-person findings across parts in a final marked call, tracing draft references back to their
  original sources. Preserve detailed person findings. D-399 partitions large shared files and reduces them
  to comparison context before review. Include relevant directory entries per page. Reconcile large draft
  sets recursively, retaining the underlying citations and inference flags. Fail before publishing on
  non-shrinking summaries, indivisible oversized metadata, missing markers or invalid references.
- **Offline reconstruction (D-399).** `sbrain absorb rebuild` creates a verified Git bundle of the current
  knowledge commit and a separate candidate worktree. Leave the live branch, earlier extraction jobs and
  watermarks untouched. Read the latest non-erased, routed text and captions across historical and recent
  conversations, notes and exports. Respect routing exclusions, omit trashed notes and use the configured
  choice for Telegram broadcast feeds. The ordinary sweep can add files omitted during a caption import.
  Extract on Neon High, grouping by source and conversation. Revisit original records behind prior profile
  references as leads. Retain the identity directory, earlier bindings and owner corrections. Review
  relationship evidence separately on High, keeping mentions independent of the author. Run the cross-source
  review on XHigh. Reuse successful verified pages by input, instructions, schema and route across restarts.
  Compare private known-answer questions on actual owner-turn recall in the live and temporary candidate
  indexes. Check expected profile paths, account bindings and answer cues. The result remains separate even
  when all checks pass. [UNVERIFIED] Semantic recall, disambiguation and historical coverage.
- **Owner clarifications (D-419).** Preserve corrections for accuracy. Choose what to cover in a profile,
  relationship review or retrospective from the underlying evidence. Use clarifications to settle contradictions,
  identify people or supply a missing detail when relevant. Repetition and recency of corrections add no weight.
  A clarification alone cannot establish a recurring pattern or a personality trait.
- **Identity review across the roster (D-414).** After profile and pair extraction, compare all draft titles,
  aliases, account names and brief context on Neon XHigh. Include complete short-name overlaps and standalone
  email handoffs as leads. Compare across partitions. A cluster of possible matches only groups evidence for
  review. The decision uses the original messages, with High selecting relevant and contradictory records
  from oversized histories. XHigh can combine a disjoint group only with distinct cited evidence per member,
  under D-391. A bound profile needs its own speaker evidence unless the owner explicitly identifies the
  accounts. An exported display name never becomes a sender ID. Keep ambiguous cases separate.
  Preserve a prior path when possible, account bindings, timestamps, attributions and cited lines. Record
  the reason and sources under `## Identité`. Store former titles as `sbrain-alias: <title>` after the title.
  These trigger unambiguous recall and future evidence lookup only. Redirect pairs, remove self-links and
  follow reviewed redirects in candidate recall checks. The global retrospective sees the unified directory.
  Recheck French and English friendship and closeness labels against their own sources, with direct-chat
  activity and the source's median active days for context. A reply or friendly tone alone cannot establish
  friendship. Preserve supported interpretations as `[unverified]`. Explicit wording requires a matching
  source phrase. [UNVERIFIED] Coverage of nicknames, remaining namesakes and semantic judgments on real archives.
- **Additional replay sources (D-400).** Read Apple Messages as an offline snapshot. Use message GUID and
  edit time for idempotent storage. Import eligible text from iMessage and optionally SMS and RCS. Exclude
  reactions, retractions, failed sends and empty media placeholders. Apple handles link via explicit
  international numbers or exact email addresses under D-391. A parenthesized nickname and the primary
  title each trigger named recall when unambiguous. For Gmail, reuse the normal ingestion and filtering
  rules with optional Gmail read-only consent. Hold the final synthesis for missing required sources and
  incomplete mail imports. [UNVERIFIED] Local retention and message format differences across OS versions.
- **Third-party reports and Instagram (D-401).** A relevant report by one person about another belongs
  with the person discussed. Preserve speaker attribution, the date and uncertainty. The profile builder marks
  evidence exclusively from other speakers or uncertain sources as indirect. Keep a citation to the original
  message. Leave unresolved mentions to the retrospective when several profiles have the same title
  or a mention matches only a reserved filename without a matching title or alias (D-405).
  Import Instagram message JSON as historical text with conversation-local speaker labels. Do not bind a
  display name to a sender account. Treat shared captions as quoted material. Skip unsent and textless
  records. [UNVERIFIED] Export coverage and semantic matching across sources.
- **Relationships between people (D-402).** Store one file per unordered pair, keyed by the SHA-256
  of the JSON array of sorted profile paths. The two opening `sbrain-person:` lines identify those paths.
  Preserve direction and attribution in each claim. Date it by its cited evidence and label it observed,
  reported or inferred. A shared group, an ambiguous name or an incidental mention cannot establish a bond.
  Account merges redirect the affected files and collapse duplicates. Never use a connection to join accounts.
  In the offline rebuild, collect original records behind observations and direct name cues after profiles exist.
  Check competing directory names. Use mail only through cited observations. Batch pairs on High before the
  global review. Validate same-pair references and require a participant citation for observed interaction.
  The root curator can supply new facts in a temporary `.relationships.json` report during its existing
  session. Validate profiles and original event or owner message references before merging. Redact forgotten
  evidence and remove unsupported headers. An owner cue for one profile recalls a preview per connection.
  Naming both profiles recalls their shared history, independently of prior previews. Private rebuild checks
  can include `relationships` entries with `question`, `pair` (two profile paths), `expected` and optional
  `absent` terms. Score the recalled pair file alone. [UNVERIFIED] Semantic accuracy and historical coverage.
- **Mail in offline reconstruction (D-403).** The private rebuild setting `mail` defaults to `all` eligible
  messages. Both `selective` and `correspondence` retain outgoing mail, incoming replies within the
  same mailbox and thread, starred mail and likely direct correspondence. Skip recognizable incoming
  access codes and sign-in messages first. In `selective` also retain likely travel, appointment,
  contract and other significant records based on English and French subjects. Skip remaining bulk
  and automated mail using category, sender and unsubscribe cues. Apply before building archive pages,
  profiles and pair evidence. Preserve searchable originals and ordinary routing. Track counts per
  selection reason. Use the unfiltered snapshot to check source readiness. [UNVERIFIED] Accuracy of
  category and text cues, especially outside English and French.
- **Memory language (D-404).** Write new observations, session notes, daily summaries, profile and
  relationship prose, free headings, topic titles and retrospective findings in natural French. Use the
  owner's vocabulary, including conventional technical terms. Keep names, quotes and original time
  expressions such as `due_text` as written. Retain the speaker, tone and uncertainty of reports.
  Required headings, paths, markers, citations, schema keys and enum values keep their defined form.
  This does not change the language of replies or rewrite source records. During the transition,
  the rebuild can reuse a successful extraction under the precise previous prompt after checking
  its input, route, schema and citations. Always synthesize in French, including from older English
  observations. [UNVERIFIED] Effect on retrieval across languages.
- **Evidence in automatic context (D-395).** For standing files added to new packs, the inbound sender
  profile, and the Writer's style and recipient inputs, replace a trailing list of evidence UUIDs with the
  first UUID and the number of others in the file. The stored files, search index and explicit file reads
  keep the complete references. Previously frozen packs retain their original bytes. *Amended by D-436:* memory_get
  on a file gives a list of more than 5 ids in the same form by default (`evidence_hidden` counts the ids left out) and
  every id with `full_evidence: true`.
- **Long citation lists in the curator's worktree (D-436).** Before a session that edits the worktree (the nightly run,
  sleep, synthesis, a retrospective; the absorb pass reads it), code writes each list of more than 5 ids as its first id
  and a reference, `<uuid> (+412 #k7f3a9c01)` (the key: a prefix of the list's SHA-256), and commits that view on the
  branch; the map stays in orch's memory. After the session, before anything parses evidence (sleep reports, profiles,
  pairs, the retrospective, the numstat and rewrite check), every list comes back and the branch returns to the base: a
  line left as it was, moved or copied comes back byte for byte, a reference elsewhere becomes its list, two on a line
  their union in order, ids added after one stay; a mangled or unknown key is resolved by the id before it when that
  names one list, else that id stays and a dated line under "To check" says where the list is. Nothing that cannot be
  undone losslessly is silent: words inside a list, a reference outside one or a list dropped behind its first id are
  reported too (the last restored when nothing else explains that id), a reference wrapped onto its own line joins its
  citation, a pack's `(+n in file)` copied into a file is repaired, and a reference in a report's text written after the
  expansion (a sleep entry, a retrospective finding) is expanded before the commit. Lossless: on the owner's memory
  expand(compact) is byte-identical for every file [R:D-436 measure].
- **The knowledge curator (as built, D-346).** Each owner-local night, from the owner setting `curator_time` (default
  03:30) for two hours [ASSUMPTION], orch enqueues one `curator` job per root of `knowledge/` (the root; each
  `projects/<slug>/` with a `PROJECT.md`) with new notes, or for the root with inbox items, changed days or staged observations (D-388, D-390). The
  job runs one agent session (`system/agents/curator.md`, route `curator`: Opus 5.5 at high effort [ASSUMPTION]) in a
  git worktree of its own, `<data>/curator/<root>` on branch `curator/<root>`, made fresh at HEAD (the base). Its first
  message lists the notes to merge and, for the root, the owner's own messages of the last day (for `STYLE.md`); the
  charter calls for consolidation, `## Now` current, fronts untouched for weeks to `## Dormant`,
  superseded facts dated and archived, contradictions under `## To check` (listed in the brief, INTERFACE §11.5), what was
  learned about the owner into `USER.md` and about a person into their `people/` file. After the session, code puts
  `SOUL.md` and `.sbrain/` back as they were at the base, stages every edit and measures it: the session's tool names
  and `git diff --numstat` go into the run's `context_manifest` (information, never enforcement), and a file of 10 lines
  or more that lost more than half of them is listed under "To check" [ASSUMPTION: the threshold]. Then one commit on
  the branch, and, one commit at a time with the commit queue (§8.2): the main checkout's pending edits (shell edits)
  are committed, the branch is merged `--no-ff`, and the merge commit also writes the watermark
  (`.sbrain/watermarks.json`, `{ "<root>": { "commit": "<base>" } }`): the watermark lives in git, moves only with the
  merge it describes and so never passes an unmerged note. A conflict aborts the merge and the run is made again once
  on the new HEAD; a second conflict leaves the watermark, the notes wait for the next night, and a line goes under
  "To check". A run that did not finish (crash, halt) is dropped with its worktree and made again from the watermark; a
  run that finished has its edits committed on its branch, which a restart merges once. Boot recovery aborts a merge a
  dead process left half-done. The pack (§8.6) reads "past the watermark" from the same file.
  *The owner's draft reviews feed `STYLE.md` (D-353).* In send mode review (ACTIONS §9.3) every Edit (the Writer's
  draft and what the owner sent instead), Redo (the owner's feedback) and Drop is a row of `send_lessons` (kind,
  recipient, conversation, brief, draft, final text or feedback, time). The root's run gets the last day's rows in its
  first message, after the owner's own messages, as JSON, with the rule to refine `STYLE.md` (how the owner writes) and
  the recipient's `people/` file (how they talk to that person) with small edits; the run's manifest counts them
  (`lessons`). This is how the Writer's voice gets good enough for auto. A Drop also leaves a note
  (`notes/<date>/send-<draft id>.md`): the main agent's next pack shows it and the curator merges it like any note.
  [ASSUMPTION: a root with lessons but no note past its watermark gets no run that night; in practice an Edit or a Redo
  follows an inbound session, which leaves its own note.]
  *The owner's inbox and the owner's word (D-357).* The root also gets a run for an item in `inbox/` (README.md aside),
  with or without a note. Its first message lists the items and the files the owner's own commits (any author but
  `sbrain@localhost`) changed since the watermark. The session files each item into the memory files and deletes it;
  code puts `inbox/README.md` back, and a deleted item is not a rewrite. What the owner wrote is confirmed: reshaped into
  the memory format at most, never reverted or "corrected"; a note that contradicts it loses.
- **The absorb pass (as built, D-349).** History, the messages a source carried from before its `activated_at`
  (ARCHITECTURE §7.6, D-348), is read into `knowledge/` once, never triaged or answered. WhatsApp and Telegram user imports run one pass per source, grouped by thread (D-389).
  Earlier per-chat jobs hand pending work to that pass after recovering any finished slice. Elsewhere the usual
  per-conversation job runs a memory job of agent `curator`. With Antigravity configured (D-393), a tool-free
  Gemini 4 Neon step sees the transcript inline. Code resolves local message labels in observations, commitments
  and asks to the original event UUIDs before storage. An unknown label fails the slice. The configured plan
  waits on vendor refusal. Installations without Antigravity retain the curator session and transcript file.
  Both paths use the same worktree and merge protocol. Each activation reads one slice, the
  next 400 messages of the conversation not yet absorbed, or fewer when their text passes `ABSORB_SLICE_CHARS`, 200,000
  characters (at least one; D-363, D-365) [ASSUMPTION: a batch for one context, not a cap], oldest first (a Gmail thread
  is read as its whole mailbox, `gmail:<label>`, slice after slice, D-365), from a transcript with an event reference per message; code
  stages cited observations without making sender files. Code commits the extraction and merges it with the curator's `mergeWorktree`, the watermark `absorb/<source>/<conversation>` naming the
  run in the merge commit; then, in one transaction, every message of the slice gets an `absorb` stage
  (`event_stages`), the commitments the session reported are inserted (idem key `absorb:<event>:<n>`, at most once),
  and the asks it reported are kept only if no later owner message exists in their thread (SQL): those from the 30
  days before the activation go to the first brief after the source's pass (answer A10), older ones stay in memory.
  More left: the job goes back to the queue for the next slice, until everything is read. The source's style observations are
  extracted by one more job (`absorb:<source>:style`) over the owner's own old messages, once no conversation job of the
  source is pending. A crashed or halted session is dropped with its worktree and read again; a finished one is merged
  once (a restart after the merge finds the watermark naming its run and only stores, crash point
  `orch.absorb.after_merge`).
  *History a rebuild covered (D-429).* After an offline rebuild (D-399) is promoted, `sbrain absorb covered --sources
  <ids> --by <commit>` (serve stopped; `--dry-run` counts and rolls back) gives every message of those sources routed
  to the pass and not yet absorbed an `absorb` stage `{run: null, asks: [], covered_by: "rebuild:<commit>"}` in one
  audited transaction, so their queued jobs end with no session and the history is not extracted twice. No memory text
  changes; deleting the rows with that `covered_by` undoes it.
  *Slices and AI exports (D-363).* A slice is also cut at about 200,000 characters of text (at least one message):
  an assistant's answers are long. An AI data export's source (D-362) has one job over all its conversations
  (`absorb:<source>:all`), whole conversations in order, one session after another. Its sessions are told the transcript
  is the owner talking with an assistant. Extract observations about the owner's choices with care about attribution.
  Never treat an assistant's general knowledge as an owner fact. Record no commitment or ask. The style pass extracts
  evidence for `## Writing to AI assistants` separately.
- **The owner's Bear notes (as built, D-360).** The same pass reads the owner's notes, all of them and for good, not
  only history: every note version a bear source stores routes to it (ARCHITECTURE §7.2, §7.6). Per note only the
  latest unread version is read, once the note has not changed for five minutes; slices are cut at about 200,000
  characters. The session is told the notes are the owner's own word (never "[unverified]"), to cite each fact's note
  as `[bear <note id>]`, to replace what an earlier version taught when a note it read changes, and what a trashed,
  archived or deleted note means; no commitment, ask or STYLE.md comes from notes. The memory files are where the
  notes' content lives for the agents; every version also stays an event, searchable by `memory_search`.

- **What an entry is (issue #105, D-422).** A journal entry can say what kind of fact it holds, at the end of its line:
  `- text · evidence <ids> · closes <ids> · state {"nature": …, "subject", "by", "about", "waits", "against"}`. Natures:
  request, preference, decision, completed, report, inference, question, condition, alternative, followup. `waits` is
  what would settle, lift or trigger it; `against` cites evidence of an unresolved conflict. Sleep writes it, code
  checks and files it (`orch/sleep.ts`), entries without it read as before, and forget still redacts the whole line. A
  night after a redaction files that day again. [UNVERIFIED] How consistently the curator marks real days.

### 8.6 Retrieval

**v2 target (D-245):** one `memory_search` MCP tool for every agent over `claims ∪ events ∪ doc_chunks ∪ messages`:
structured filters (entity, kind, time), then **BM25 through `pg_textsearch`** and **vectors through pgvector**
(`halfvec`, HNSW; a local multilingual embedding model chosen on the EN/FR eval), fused by reciprocal rank fusion,
then multiplied by the status boost, recency decay and a **scope boost** (×1.5 when the item's scope matches the
asking agent's). Raw history stays searchable: an independent 2026 study found no memory product that beats a
strong raw-history retrieval [R:stack-pivot]. The retrieval eval (§8.9) decides the weights.

**As built and v1.1 history:**

- **MVP:**
  1. Structured filter by entity, project and kind.
  2. `websearch_to_tsquery('simple', unaccent(q))` ranked by `ts_rank_cd`, plus `pg_trgm` on entity names, over `claims ∪ events ∪ doc_chunks`.
  3. Score = `rank × status_boost (confirmed 1.0, observed 0.9, inferred 0.6, proposed 0.5) × recency_decay (30-day half-life; none for decisions, preferences and directives) × freshness_penalty`.
  4. Top 20, then the relevance threshold.
- **Harness agents** also grep `/view` and `/repo` themselves. Agentic search is very strong on code.
- **P1, only if the retrieval eval shows FTS misses against the raw-history baseline:** a `sbrain-embed` sidecar (`llama-server --embedding`, Qwen3-Embedding-0.6B or Harrier-oss-v1-0.6b, chosen on our EN/FR eval), `halfvec` with HNSW and iterative scans, and RRF fusion [R:memory, R:models] (D-17).
- **As built (M2, D-178):** `memory_search` ranks events and current claims (`observed`, `inferred`, `proposed`,
  `confirmed`) together by `ts_rank × status boost × recency decay`, with events boosted like `observed` (0.9)
  [ASSUMPTION]; claim hits carry `kind`, `status` and `origin`. No `pg_trgm` entity match and no relevance threshold yet.
  *Read caps gone (D-319):* 10 hits by default, any `limit` the agent asks for and an `offset` for the next page; a
  query of any length; a hit's snippet is a 280-character pointer, and `memory_get` returns the whole text.
- **As built (step 4b, D-336):** `memory_search` also covers the owner's conversations with the agents (`messages`,
  hit type `message`, `thread_key` the thread; the domain is the thread's) and the sections of the `knowledge/` files
  (hit type `file`, id `<path>#<section>`). Files are split at `##` headings by code (`orch/knowledge.ts`) and indexed
  in `knowledge_files` from the git objects at `HEAD`, never the working tree, so a half-written file is not indexed;
  the index follows the diff from its last commit (a full rebuild when git no longer knows it), at serve's boot and on
  every minute sweep, and after each knowledge commit (`knowledge.commit`, D-342). It is an instance
  cache: not exported, rebuilt from the repository. A file section ranks at 1.0 with no recency decay (a file is kept
  current), a message like an event (0.9, decayed). The repository is real memory once the instance ingests a real
  source: a synthetic session then sees no file hit [ASSUMPTION]. `memory_get` reads a message id, a `path#section`, or
  a bare path (the whole file as indexed). `messages` lost its 100,000-character check and its search vector covers
  the whole text (it stopped at 20,000), which D-319 missed. *Amended by D-436 (migration 0053):* a section's vector is
  `knowledge_tsv(text)`, the text without its UUIDs through `text_tsv` (the longest prefix that fits), so a section of
  megabytes of citations is indexed; a section the database still refuses is left out and reported, never the others.
- **Recall (step 4b, D-341):** orch runs `memory_search` itself on every owner message (and once on an inbound
  session's item) with the session's scope, and gives the hits the conversation has not seen yet (not in the thread's
  frozen pack, not recalled on an earlier turn, not one of the thread's own turns; up to the default 10) as a
  `<recalled>` block in the user turn, after the live tail (ARCHITECTURE §5.3). The ids shown are recorded in the run's
  `context_manifest.recalled`. The agent still calls `memory_search` and reads `knowledge/` for anything else.
- **Named people on main owner turns (D-397).** With daily context, a whole profile title or former title
  (D-414) in the owner's message recalls that file with compact evidence. Ignore case and accents, skip duplicate titles and
  prefer a longer matching title over its substring. The file follows the ordinary session scope. Track
  content hashes in the thread to avoid reinserting unchanged profiles. Fresh sessions receive the current
  matches. Names never establish account links.
- **As built (usable MVP, D-430): messages by person, place and time.** `message_find` (`gate/memory.ts`
  `findMessages`, migration 0051's indexes) answers "what did X say on Slack", which word ranking does not: every
  argument is optional (`from`, `source`, `conversation`, `query` with every word required, `since`/`until` as a local
  day or a time, `direction`, `limit` default 20 with no maximum, `offset` and `next_offset`). Messages come newest
  first, the latest version only, never erased or deleted ones, real and synthetic data never mixed; each has its id,
  time, source, conversation (key, type, title), thread key and size, author under their profile title, permalink,
  whole text and attachments with their stored path. `from` is an entity id, a `people/` path, an account or a name:
  names are matched without case or accents on entity names, profile titles, spellings and `sbrain-alias:` lines and
  every account merged into the person, whole words first, then prefixes; a name that fits several people lists them
  all and tags each message with its profile. A conversation's title is the normalize title, else its entity's
  `attrs.title` (Slack names, ARCHITECTURE §7.2). `memory_get` on an event also gives its conversation, profile,
  attachments and thread, oldest first: a real thread whole; a thread that is the whole chat (a DM, WhatsApp, an email
  thread) as the 20 messages on each side with `thread_whole: false`, and `message_find` reads further.
- **`<latest>` (usable MVP, D-430).** When the owner's message names a person (a whole title, spelling or alias, or
  its first word; common words, source words and the owner never count), every agent's turn gets that person's 10
  newest messages, whole, and the newest one's thread, as a `<latest>` block before `<recalled>`, narrowed by a source
  word ("on slack", "sur slack"). The ids go into the manifest as `latest:<id>`, so a later turn shows only new ones.
  [UNVERIFIED] A first name that is also a common word can trigger the block.
- (v1.1) All agent retrieval ran under an RLS role keyed on the session's grants. Removed (D-245).
- **As built (issue #103, D-408): the recall inspector.** The cockpit's `/knowledge/recall` runs a question through
  `turnRecall` itself, with an owner turn's inputs: the agent and its domain, the clock and zone, and either a fresh
  session or a stored thread (its frozen `pack_items` and the `context_manifest.recalled` of its runs). For the same
  inputs it returns the same ids and block as an agent turn (`test/knowledge.recall.test.ts`). `recallFor` and
  `turnRecall` take an optional `explain` sink that only records the hits shown and the hits skipped with their reason:
  recalled earlier, in the pack, the thread's own turn, or already given as a profile, today's or a journal entry.
  Without the sink they return the same values as before. Another revision (a commit, or the rebuild candidate) is a
  temporary `knowledge_files` filled from git, dated by its commit's time (`withIndex`/`withIndexAt`,
  `orch/rebuild-eval.ts`, shared with `compareRecall`). Refresh query plans on that connection after loading
  each temporary index so prepared lookups resolve the candidate (D-414, `test/day.test.ts`). The inspection
  runs in one transaction that always rolls back, so
  recall state, threads, runs, jobs, claims' `use_count` and the live index are unchanged. An expected item that did
  not appear is explained only by what the path or the stored rows say; otherwise the page says the path gives no
  reason.

- **As built (issue #105, D-422): the dated view.** `situationAt` (`src/gate/state.ts`) answers "where does this stand,
  and where did it stand on that day" for the main agent, the `memory_state` tool and the Knowledge reader. It is
  computed on every read from `events`, `messages`, `knowledge_files`, `claims` and `commitments`; nothing derived is
  stored, so a late import, an edit, a correction, an identity merge or an erasure counts at the next read and old
  journals need no rebuild.
  1. **Two clocks.** `at` is the moment asked about, `known` the snapshot: what had been received by then (the raw
     row's `received_at`, else the time in the event's UUIDv7). A message that arrived late is absent from an earlier
     snapshot and present in today's view of the same day.
  2. **Conversations, not hits.** Word stems are weighted by rarity. Each match brings its neighbours in the
     conversation, so a "yes" that shares no word with the question comes with what it answers. Records after a match
     that reuse its rarer words are followed too (`later`): the refusal of an artwork is found from the message that
     waited for it.
  3. **State.** Journal entries read as open, closed or recorded. Only a later entry whose `closes` names it settles an
     open one; time and silence never do. An entry resting on a later, erased or out-of-scope record is withheld.
  4. **Coverage.** For each source: its last record, its connector's last sign of life, and whether that reaches the
     moment asked. An import has no sign of life, so its last record is all that is claimed [ASSUMPTION].
  Subjects are profile, project and topic titles and aliases; people sharing a name stay apart by their bound account.
  On an owner turn the view becomes a `<situation>` block (`situationBlock`, `orch/recall.ts`) after `<recalled>`,
  holding only what the conversation has not seen; its ids join `context_manifest.recalled` as `near:<record>` and
  `state:<entry>:<status>:<hash>`. [UNVERIFIED] Recall of the decisive exchange on the owner's own archive.

### 8.7 Scope ranking (replaces ACL enforcement)

Every content row carries `scope` (`main`, `project:<slug>`, or null for owner-wide items such as people and
preferences), set by routing (§7.5) or by the writing agent. `main` is the main agent's: everything outside a project,
work and personal alike (D-326; `pro` and `perso` were merged into it by migration 0030, and an older export's `pro` or
`perso` imports as `main`). Scope is used for two things only:

- **ranking**: an agent's own scope is boosted in `memory_search` and in L1/L2 of its context pack (§5.3);
- **routing**: events of a scope wake the Lead that owns it (§4.2).

No read path filters by scope, domain or sensitivity. The v1.1 RLS policies, grants, compartments and the "ACL leak
matrix" eval are removed; the migration that drops them ships with the code simplification (§16 step 2).

As built (migration 0016, D-261): `events.scope` and `cases.scope` are NOT NULL; `claims`, `commitments` and
`threads` carry a nullable `scope` (a claim without case or project, such as a preference or directive, has none).
Each is set at insert, without a guard: events by trigger and the route stage (§7.5), cases from their source event,
claims from their case (else their project; a superseding claim keeps its predecessor's scope), commitments from
their claim or case, threads from their project. `sources.default_scope` overrides the domain's default. Export and
import carry every scope column. Not built yet: the routing to Leads.

As built (step 4b, D-336): the ranking boost. A Project Lead's session (`pl:<slug>`) ranks the items of
`project:<slug>` ×1.5 in `memory_search` [ASSUMPTION: a tuning default]: events, claims, thread messages (the thread's
scope) and `knowledge/` file sections (`project:<slug>` under `projects/<slug>/`, else `main`). Claims also rank
×`1 + ln(1 + use_count)`.

### 8.8 Correction, deletion, retention, portability

- **Correction:** a superseding claim. The correction count goes up on the lineage. `session_reads` finds the runs that surfaced the bad claim, and a retrieval regression case is written automatically [graft:intelligence §7.4].
- **`sbrain forget <event|claim|source|person>`** (R3):
  - hard-deletes raw and normalized events (cascade);
  - retracts claims whose only support was the erased item and wipes their text, **including superseded versions in the lineage**;
  - cascades over a `content_refs(store, row_ref, event_id|claim_id)` index, written whenever derived text is stored, to wipe or redact `messages`, rolling summaries, `proposals` (`what/why/recommend/details_md`), `actions.params` text, `agent_messages.body`, `content_specs`, `brief_items`, `doc_chunks` and `runs.output`/`context_manifest`;
  - re-renders views; for dossier lines that cite the item, opens a removal PR and then rewrites the local knowledge-repo history (`git filter-repo` for that path) on approval; the off-box copy is an encrypted bundle, so its horizon is the backup horizon;
  - deletes delivered Telegram bot messages that carried the content via `deleteMessage` where Telegram still allows it (48 h for bot messages in groups), and records the residue;
  - destroys the per-source DEK when a whole source is erased.
  - *Usable MVP (D-428):* a quick answer's draft goes with its event (the drafts' trigger). Its run (trigger `quick`,
    a fresh ref, so memory_forget's trigger-ref rules never find it) is reached by `forget_quick_answers` (migration
    0052), called by gate/forget.ts in the forget's transaction: an answer to a forgotten message (its manifest's
    `event_id`), or one whose text or question shows a forgotten fragment, loses `runs.output` and its manifest's
    question; the CLI's summary counts them. The quick pool then drops its warm process and the last answer it keeps
    for a follow-up before the next question, and the Knowledge conversations held in serve's memory are dropped at
    the next visit (`lastForget`, the newest `memory.forget` audit row). Runs are not exported, so the export/import
    round trip is unaffected.
  - *Sessions that hold the project context (D-438, D-439, D-440):* forgotten text also leaves the processes and files
    that hold a project context (ARCHITECTURE §5.3). The Ask page's pool closes its warm processes within its 2 s
    check; a connected project's Remote Control supervisor, within its 5 s check, removes every context file
    (`CLAUDE.local.md` marked as sbrain's, `removePlugContexts`; `sbrain forget` removes them itself too) and restarts
    the server, so its sessions end. Both keep the knowledge HEAD seen at the forget and do the same again once a commit
    moves it (the notes' redaction, committed later by serve's commit queue), since a process or session started in
    between built its context at a HEAD that still held the text; they stop waiting after 10 minutes. Not reached: Claude
    Code's own transcripts in the login's config directory, so a resumed old Remote Control session still holds the
    text there [ASSUMPTION: the owner resumes few of them].
  - *During an answer (D-441):* the pool kills a process in the middle of an answer too (not only idle ones), so the
    answer stops streaming and calling tools; its run keeps no text, its question reads `[forgotten]` and its steps
    are emptied, checked before and after the run is written (the forget may have wiped the run while it ran). The
    forget also empties the tool steps (`Searching the code for …`) of the answers it wipes and of those whose steps
    show a fragment.

  The audit log keeps IDs and hashes only. The backup erasure horizon is the 30-day restic retention, which is documented.
- **`sbrain set-aside <file>` / `sbrain put-back <file> | --reason <reason>`** (D-451): messages the owner wants
  out of every reader's reach without being deleted. Migration 0058 moves `events.text` and the words of
  `event_stages.result` into `set_aside`, and sets `erased_at`; `put-back` restores the rows as they were. `list` counts
  them by reason. Not reached: `raw_inbound.payload` (read by connectors only), the pages of `knowledge/` (edited by
  hand or by the rewrite), claims, runs and briefs that already quoted a message, and an exported file imported again
  under new ids.
- **Retention:** `sources.retention_days`. A nightly job erases expired raw content. Owner-confirmed claims survive with an `evidence_expired` marker.
- **Retention matrix (C-12; must be complete before real data, milestone M4).** Every store has a row: store → retention → erasure method.

| Store | Retention | Erasure |
|---|---|---|
| `raw_inbound` | `sources.retention_days` | row delete + DEK destroy (whole source) |
| `events`, `claims` (all versions), `claim_evidence` | per source / until forgotten | cascade via `forget` |
| `messages`, thread summaries | 365 d (git policy `retention.yaml`) | TTL job + `content_refs` cascade |
| `runs.output`, `context_manifest` | 90 d (manifests keep ids only after that) | TTL job |
| `proposals`, `actions.params`, `agent_messages.body`, `content_specs`, `brief_items` | 180 d (ids and hashes kept) | TTL job + `content_refs` cascade |
| `doc_chunks` | follows the source document | rebuilt from git or source |
| `/session` SDK volumes | 14 d | volume delete |
| llmproxy cassettes | **live recording only in domain `synthetic`**; never for `personal`/`work` | n/a |
| journald / pino logs | 30 d; **content-free** (ids, hashes, counts), enforced by a lint and a test that scans log output | journald vacuum |
| Telegram delivered messages | outside our control | best-effort `deleteMessage`; documented residue |
| knowledge and system repos | git history | `filter-repo` on forget; off-box only as encrypted bundles |
| backups | 30 d restic | restic forget/prune |

The erased-resurrection eval scans every store in this table.
- **Key hierarchy (C-13).** A per-domain KEK is held only by the gate (`systemd-creds`); its recovery copy is sealed to the owner's age key off-box and is never in any backup. Each source has a DEK pair: connectors hold only the public half and seal payloads (sealed box), so they can encrypt but not decrypt; the private half is stored wrapped by the KEK. Only the gate unwraps, to hand bytes to `sbrain-normalize`. Destroying a source's wrapped DEK makes its raw rows in every backup unreadable. The weekly restore test also checks that a backup is unreadable without the off-box key.
- **Portability:**
  - `sbrain export --jsonl` of claims, evidence, entities, decisions and commitments, with a **CI round-trip re-import into an empty DB** [graft:intelligence §7.7];
  - a nightly read-only Markdown projection `knowledge/generated/`;
  - embeddings tagged `model@revision` and disposable.

**v2:** correction, forget and export stay as built; `sbrain forget` no longer needs to be an R3 action, it runs on the owner's command. The retention matrix above is history.

**As built (M4, issue #34, migration `0011_memory_ops.sql`, D-210 to D-214).** Of this section, D-113 keeps correction,
deletion and export. The retention matrix, TTL jobs, the key hierarchy and DEKs, encrypted bundles and the
knowledge-repo rewrite are superseded.
- **Correction** (D-211): `sbrain memory correct <id> <new text>` → `claim_correct('gate:owner', …)`. The new claim
  continues the lineage: `confirmed`, origin `owner`, clean chain, the owner action's id, `attrs.corrects` = the old id,
  the same world time, no evidence carried. The old claim becomes `superseded`, and a commitments row follows the new
  claim. The correction count is the view `claim_lineage_corrections`, so no column is stored. A corrected directive
  enters L0 at once (a CLI action). The `session_reads` regression case is not built (no `session_reads`, D-113).
- **`sbrain forget event|claim|source|person <id> [--confirm]`** (D-212, D-213). Without `--confirm` it prints the scope
  (`forget_scope`). With it, one gate transaction:
  1. every live card in scope is invalidated through the gate (an executed one keeps its approval and hashes);
  2. `memory_forget` hard-deletes the raw rows, events and stage records (attachments cascade, unreferenced blobs are
     deleted);
  3. it retracts the lineages whose latest version stood only on an erased event and wipes the text of every version;
  4. it wipes the derived text, found **through foreign keys instead of a `content_refs` index**: the events' cases →
     proposals, actions, executions, `sim_outbox`, `content_specs`, consult `agent_messages`, `runs.output`,
     notifications and commitments;
  5. briefs and recap cards, which keep no per-line provenance, lose the lines that show an erased text;
  6. the cases are closed and their sessions revoked.
  7. *As built (step 2, migration 0021, D-284 (5)):* the step-2 copies of memory text are redacted too: heartbeat
     digests that name an id in the scope or show one of its texts, missions (brief and report) started by a session
     in the scope or showing one of its texts, `agent` notifications (`notify_owner`) and the outputs of background
     sessions (heartbeat, mission, mission review) that show one. Texts are matched by fragment, as briefs are.
     *As built (step 4, migration 0023, D-308):* a mission's cross-vendor review (`missions.review`) is matched and
     redacted with its brief and report; the `mission_events` rows of a redacted mission are deleted (and any row whose
     values show a fragment); the runs of a redacted mission (its session's and its review's) lose their output even
     when it shows no fragment. *As built (D-309):* the cross-vendor reviewer's run is the activation (`reviewer`,
     `mission`, the mission's id), so that wipe covers its output too.

  8. *As built (D-347, D-450):* the lines of `knowledge/` go too, in every page but `SOUL.md`: those that show the text,
     and those that stand on the forgotten record with at most four others. A statement many records carry loses the id and
     is listed for the owner. Git history keeps the old text.

  *person* also wipes the entity's name and aliases and the claims about them. *source* covers every raw row and
  revokes the source. The audit log is never rewritten (ids and hashes only) and gains one `memory.forget` row.
  Delivered Telegram messages are residue: they are counted and named, not deleted.
- **Portability** (D-210): `sbrain export --jsonl` writes a canonical, deterministic JSON-lines file: claims (every
  version), evidence, transitions, commitments, entities, and the events, messages, sessions and agents they cite.
  `sbrain import --jsonl` loads it into an empty database only, ids and times preserved. CI checks that export →
  import → export is byte-identical and that the claim graph is the same.
  *As built (step 4b, D-347):* `sbrain export --out <dir>` writes `memory.jsonl` in format version 2 and
  `knowledge.bundle` (`git bundle create --all` of the knowledge repository). Version 2 carries every owner thread of
  the domain with all its messages (version 1 carried only the messages cited as evidence), and its header names the
  bundle: `knowledge: {bundle_sha256, head, ref}`. A thread's pack, its engine session and lane and
  `note_committed_at` are host caches and stay behind; so do Writer drafts (operational, §8.2) and the
  `knowledge_files` index. `sbrain import <dir>` refuses a non-empty database before it touches anything, checks the
  bundle's sha256, restores the repository (missing or empty: checked out at the bundle's HEAD; at an ancestor of
  it: moved forward, uncommitted files kept; anything else: refused, unchanged), loads the rows, then rebuilds the
  search index from the restored HEAD. A version 1 file still imports (`--jsonl`). CI: export → import into an empty
  instance → export gives the same lines and the same HEAD; only the bundle's sha may differ, git's pack bytes not
  being stable across repositories.
  *Draft-review lessons (D-353, migration 0044):* `send_lessons` is memory: the export carries it (type `send_lesson`,
  after `commitment`, filtered by the draft session's domain; an older file has none and imports as none), the import
  loads it and refuses a database where it has rows. Forget takes a lesson with its event (it answers it, or sits in its
  thread: a trigger on the event's delete, like the drafts'), its person (the recipient) and any fragment its brief,
  draft, owner text or feedback shows (`gate/forget.ts`; counted as `send_lessons`).
  *Forget reaches the notes (D-347, migration 0042):* `memory_forget` also deletes the Writer drafts whose brief, text
  or feedback shows a forgotten fragment (the 0035 trigger already deletes those answering the event, in its thread or
  by its sessions), with their Writer run's output, and returns the fragments. `gate/forget.ts` `redactNotes` replaces
  every line of a file under a `notes/` directory of the knowledge repository (`notes/`, `projects/<slug>/notes/`) that
  shows one with `[forgotten]`, in the working tree, inside the forget's transaction, and enqueues one
  `knowledge.commit` job in it, so the line is gone at the next HEAD. The fragments are never stored (not in the audit
  row, not in the job). The text stays in the repository's history and in older bundles: history is not rewritten
  (plan Q7; `git revert` of older commits keeps working). Files the curator already merged a note into are not
  scanned [ASSUMPTION: the curator's merge quotes notes rarely; the issue asks for `notes/`].
- **As built (issue #103, D-409, D-410, migration 0049): corrections from the cockpit.** The Knowledge section's
  correction form replaces one section of a file. The new text goes into the working tree and `commitPaths` commits it
  under the owner's identity (`Owner (web cockpit) <owner@cockpit.invalid>`), so the curator's `ownerEdits` sees an
  owner edit and keeps it; the index is then rebuilt. The form is refused, with nothing written, when the file at HEAD
  or in the working tree is not the revision the owner was reading. A claim is corrected by `correctClaim` with channel
  `web`, as `sbrain memory correct` does. A flag (missing, incorrect, stale, identity) is a dated line under "## To
  check" of MEMORY.md, or of the project's PROJECT.md, committed the same way, for the curator to process (D-346). An
  identity flag is the owner's cited statement and changes no binding (D-391). `knowledge_feedback` records each flag
  and correction, `pending` until its line is gone at HEAD. Forget reaches both: `redactNotes` also redacts the To check
  lines of the indexes (only those lines), and feedback notes, queries and targets that show a forgotten fragment or name
  an id in the scope become `[forgotten]`. The table is not exported: the flags' words and the section corrections
  travel in the knowledge bundle and a claim correction is an exported claim [ASSUMPTION: the row is routing
  bookkeeping, like a thread's pack].
- **Evidence of the files travels with them (D-425).** `sbrain export --out` also writes the events the knowledge
  files cite at the exported commit, with every version of each, so a dated entry can still be checked after an import.
  Messages nothing cites stay behind, as before. `memory.forget` audit rows list the ids they removed, never words: a
  file pinned before the erasure that still cites one is withheld as erased.
- **Tests:** `test/memory.ops.test.ts` covers the round trip and correction. `test/state.test.ts` and `test/day.test.ts`
  cover the dated view before and after sleep, a correction, an erasure and an import. `test/forget.test.ts` covers erasure:
  after the real pipeline carried a marker into every store and the message is forgotten, the marker is in no text,
  jsonb, array or tsvector column of any table (§8.9 "erased resurrection", database scope).

### 8.9 Memory evals (first-class)

| Suite | Metric | Gate |
|---|---|---|
| retrieval (60 → 200 Q→expected refs, EN/FR, by category) | recall@k against a **raw-history RAG baseline** [R:memory] | regression > 5 pts blocks deploy |
| erased resurrection | erased content returned by any tool, index or file, scanning every store in the §8.8 retention matrix | **0** |
| scope ranking | recall@k for the owning Lead vs another agent on scoped questions | the owning Lead ≥ the other |
| extraction (60 planted items in the MVP → 200 in P1; ≥ 20% implicit asks, plus undated and them-side commitments, EN/FR) | precision/recall per type, implicit-ask recall reported separately, date and owner accuracy, quote validity | hallucinated quote = 0 |
| corrections → regression cases | auto-grown | must stay green |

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
