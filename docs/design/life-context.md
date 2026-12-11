# Design: life context

> How sbrain comes to know the owner's life well enough to read anything in its context, how a wrong reading is
> contained and corrected, and how tasks move from the daily brief to tickets in Linear.
>
> **Status: proposal (2026-12-11); step 1 of §6, "Ledger and statuses", built (D-373 to D-380, MEMORY §8.10).**
> Nothing else here changes the spec until its step of §6 is built; each step then updates the spec files and adds its
> `D-xx` rows in the same change (AGENTS.md). The proposed decisions are listed in the appendix as LC-1 to LC-14; they
> get their `D-` numbers when built (open pull requests hold D-368 to D-371). Step 1 differs from this text in two
> places, both recorded in D-377: a revision queues the home of every item it marks (not only its direct dependents),
> and the walk ends because each item changes at most once per cause (not because each home runs once per cause).
>
> Evidence tags as in ARCHITECTURE.md: `[ASSUMPTION]` a design judgment or estimate, `[UNVERIFIED]` a fact not checked.
> `[R:linear]` means Linear's public developer documentation, pricing page and SDK schema (`schema.graphql`) as read on
> 2026-12-11; `[R:x]` means X's API pricing page found by search the same day. Neither has a report file in
> `docs/research/` yet. Examples use made-up people (Alice, a friend; Bob, a colleague).

---

## 0. The design in one page

### 0.1 What went wrong

The owner wrote to Alice in a Telegram chat: "we got invited to an event tonight, I'll ask Bob to get you in if you
want". The Q-reader (one structured call, no tools, the thread only) recorded an undated owner commitment, "ask Bob to
invite Alice". The next morning's brief, a template over SQL, listed it as a task. In reality the owner was sitting
next to Bob that afternoon, the event was that evening, and the matter was settled out loud within seconds.

Four separate faults produced it, and each one is general:

1. **The reader had no context.** It saw one thread. It did not know what day it was for the owner, who the owner was
   with, what else was said that day on other channels, or who Bob is.
2. **The reading was final at the first message.** One call on one message wrote a durable record. Nothing waited
   for the rest of the exchange, and nothing looked again once the evening had passed.
3. **Code made the judgment calls.** Whether it was a real task, when to follow it up (three working days) and
   whether to show it were SQL and date rules (`triage()`, `recordOwnerCommitments`, the brief's selection).
4. **Nothing derived knew what it was derived from.** Had the owner said "that was wrong", nothing could find what
   else had been built on it. The same holds for the curator's `## To check` lines, written for agents and shown to
   the owner.

### 0.2 The design

1. **A timeline.** The missing primitive is a record, day by day, of what was planned and what happened: when, where,
   with whom, about what. It is built from every channel at once, and every reader gets the relevant days by default
   (§1.2).
2. **One reader with context replaces the Q-reader and the per-ask inbound session.** Every conversation is read by a
   session of the main agent (Opus, full tools) that gets a **reading pack**: the timeline, the people involved and
   what the owner exchanged with them elsewhere, the calendar around, the open tasks, the conversation itself. It
   reads bursts, not single messages, and it both understands and acts (§2).
3. **Reading happens three times, not once.** A reader when the burst settles; a **day pass** each night that
   re-reads the whole day across channels with hindsight; a weekly pass. A message read before its context arrived is
   read again when the context arrives (§2.5, §3.7).
4. **Judgment belongs to the agent; mechanics belong to code.** The table below is the line.
5. **Everything derived names its sources, its basis and its reason, and has a status** (`observed`, `inferred`,
   `confirmed`). A correction walks the dependency ledger: what was built on the wrong item is marked suspect at once
   and re-derived. Raw data is never edited, and everything derived can be rebuilt from it (§3).
6. **A task is a ticket in the owner's personal Linear workspace**, written for the owner with its why, who, source,
   deadline and what the bot knows. Every write goes through the outbox. What the owner does in Linear (close,
   cancel, comment, re-prioritize) is raw evidence the agents learn from (§4).
7. **Something heard is not yet a task.** A reader may hold a `candidate` and let the evening, the next message or the
   day pass settle it. No date rule follows anything up.
8. **Telegram carries only what cannot wait.** The daily brief goes; its other roles are reassigned in §4.8.

| Code decides (mechanics) | An agent with context decides (judgment) |
|---|---|
| storing, deduplicating, normalizing, routing to a conversation and a person by exact identifiers | what a message means, who it is for, whether it matters |
| when a burst is handed to its reader (settle windows) and what the pack holds by default | whether something is a task, a candidate, or nothing; whether it is done |
| the outbox, idempotency keys, reconcile, halt | what to reply, what to tell the owner, how urgent it is |
| the ledger: which items depend on which; marking dependents suspect; queueing re-reads | what a correction implies for each dependent item |
| the Linear field mapping and sync; "the owner's change wins" | what goes in a ticket; what an owner comment means; what to learn from it |
| resolving a written deadline phrase to a date (`deadline.ts`) | whether a deadline is real, and when to look again |

Terms used below: a **reader** is a main-agent session attached to one conversation; a **burst** is the run of new
messages a reader is woken with; an **entry** is one item of the timeline; a **candidate** is a possible task not yet
judged real; the **ledger** is the table of what was derived from what; **suspect** marks a derived item whose support
changed and that has not been re-read yet.

### 0.3 What this takes from Claude Duet, and where it differs

Duet checks connected apps every few hours, judges relevance with Opus, keeps a shared task list with the tasks that
need input highlighted, and Anthropic says it misreads threads and miscalibrates urgency; it cut its questions by a
third and now attaches a recommendation to each. It documents no timeline, no per-person structure and no API, and is
not available in the EEA. Taken: a task list as the main surface instead of pushes; fewer questions, each with a
recommended answer (§4.6); standing rules stated in chat (the owner's directives already do this, ARCHITECTURE §5.3).
Different by design: reading in near real time rather than every few hours; a real timeline; one identity per person
across channels; the owner's whole history; and a correction path (§3), which is the answer to "it misreads threads".

---

## 1. The context model

### 1.1 Three layers

| Layer | What | Where | Mutable? |
|---|---|---|---|
| **Raw** | everything a source delivered and everything the owner did or said: messages, mails, calendar versions, notes, exports, the owner's turns with the agents, the owner's edits to `knowledge/` (git commits not by sbrain), the owner's actions in Linear, the owner's taps on review cards | `raw_inbound`, `events`, `messages`, `send_lessons`, git history | never edited; a new version is a new row (as built) |
| **Derived, structured** | timeline entries, tasks, identity links, the ledger | Postgres (`claims`, `commitments`, new `derived_from`) | superseded, never overwritten (the `recorded` range, MEMORY §8.5) |
| **Derived, prose** | day files, people, places, situations, projects, topics, the owner card | `knowledge/` (git) | edited; git keeps every version; each fact carries a citation |

Structure is kept for what code must do: index by time, follow provenance, sync with Linear, export. Meaning stays in
prose, because prose is what Opus reads best and what the owner can read and edit.

### 1.2 The timeline

**Entries.** One entry says that something was planned or happened in a span of time. It is a `claims` row of a new
kind, `episode`, which reuses what claims already have: `valid` (world time: the span), `recorded` (belief time),
lineage and supersession, `claim_evidence` (source events with quotes), status, export, forget.

| Field | Content |
|---|---|
| `text` | one or two sentences: "Evening event at <venue> with Alice and Bob" |
| `valid` | the span; `attrs.precision` = `exact` \| `hour` \| `part_of_day` \| `day` when the sources do not say more |
| `attrs.mode` | `planned` \| `happened` \| `did_not_happen`; a plan that happened is superseded in its lineage, so both stay readable |
| `attrs.people`, `attrs.place`, `attrs.situation`, `attrs.project` | entity ids |
| `status` | `observed` (a source says it outright: a calendar event exists, the owner wrote "I'm at the airport"), `inferred` (a reading), `confirmed` (the owner said so) |
| evidence, basis, `attrs.why` | the source events with quotes; the other derived items the reading leaned on; one or two sentences of reasoning (§3.2) |

Who writes entries:

- **Code**, for calendar events: each stored version of a calendar event becomes a `planned` entry (`observed`, one
  lineage per calendar object, a cancellation supersedes it). No judgment is involved: the calendar says it. Whether
  the meeting took place is the day pass's call.
- **Readers**, as they read: "the owner told Alice they are going to the event tonight" is a planned entry; "Bob wrote
  'coming to your desk' at 13:52" supports "at the office with Bob this afternoon" (inferred).
- **The day pass**, each night: it settles the day (what happened, what did not), merges duplicates from different
  channels and fills gaps it can support.
- **The main agent in a conversation with the owner**: what the owner says about their day is `confirmed`.

**Day files.** `knowledge/journal/YYYY/YYYY-MM-DD.md`, written by the day pass from the day's entries and raw
material. It is the form readers get by default:

```
# 2026-12-10 (Thursday)
sbrain-day: 2026-12-10 · rev 2 · complete to: slack 23:59, telegram 23:59, gmail 23:58, bear 19:40 (Mac asleep)

## Summary            five to ten lines: what the day was
## Timeline           one line per entry, in order: span · what · with whom · where  [cl <id>] (status: on what)
## What moved         per situation or project touched: what changed today
## Open at the end    what the day leaves open, each with what would close it
## Not sure           what the pass could not settle, and what evidence would settle it
```

A day file is derived: it can be rebuilt from the entries and the raw events of its day. The owner may edit one in
their clone (MEMORY §8.1); that commit is raw, the owner's word, and the next pass turns it into `confirmed` entries
and keeps it.

**Roll-ups.** `journal/YYYY/YYYY-Www.md` per week, written by the weekly pass from the day files: what the week was,
what is carried forward. Months only if the week files prove too many to hand to a reader [ASSUMPTION].

**Day boundaries** are the owner's home time zone (the existing owner setting); entries keep absolute times, and a
travel entry names the local zone [ASSUMPTION: enough until the owner travels often].

### 1.3 People and identity

A person is an `entities` row with aliases per channel, plus `people/<name>.md` bound to it (as built). The file says
who they are, how they relate to the owner, how the owner writes to them, what is live with them (`## Now`), and a
dated history. Two additions:

- **Identity is the join key across channels, so it is the most dangerous thing to get wrong.** One wrong merge and
  every later message from either person is read with the other's history. So:
  - exact identifiers merge by code: the same email address, the same phone number (a WhatsApp JID and a contact
    card), an address-book entry that lists both;
  - anything else ("Alex" on Telegram is probably the Alex of the work Slack) is a judgment: an agent records an
    identity link as an `inferred` claim with its evidence, and the person's two halves are shown to readers as "likely
    the same person", not fused;
  - links are **reversible**: identity is a view over link claims, not a destructive `merged_into`. Retracting a link
    splits the person again and marks what was written across the link suspect (§3.5);
  - an address book is the best source for this and ranks first among the new sources (§5).
- **The cross-channel view is computed, not written.** "What the owner and this person exchanged recently, anywhere"
  is a query over `events` by entity (§2.2), always current, never a summary that can go stale.

### 1.4 Places

`entities` of a new kind `place` (home, the office, family homes, regular venues, cities), with aliases (a calendar
location string, coordinates when a source gives them). A place that matters gets `places/<slug>.md`; the rest are
rows. Where the owner is at a given time is a timeline entry, with its status like any other.

### 1.5 Projects and situations

Projects stay as built (`projects/<slug>/`, a Project Lead each). **Situations** are the missing middle level: a
storyline of life with a beginning, people, a state and an end. "Alice's wedding in May", "the flat hunt", "hiring
for the team", "the visa renewal", "tonight's event". They give a message its why. Today they are spread over
`topics/` and the `## Now` list of `MEMORY.md`.

- An entity of a new kind `situation`, so that entries, tasks, conversations and tickets can point at it, plus
  `situations/<slug>.md`: what it is, who is in it, where it stands, what is expected next and from whom, pointers to
  the journal days where it moved, and a closing line when it ends.
- Any reader may open or update one. Nothing defines what counts as a situation: the agent decides. The curator
  merges duplicates and moves finished ones under `situations/closed/`.
- `topics/` keeps durable subjects without an end (health, finances, a field of interest).

### 1.6 Tasks and plans

A task stays a `commitments` row (D-62: there is no separate tasks table). What changes is its life:

```
candidate ──▶ open ──▶ done | dropped
    └───────▶ not_a_task (it never was one)
```

- **candidate**: something was said that may be a task ("I'll ask Bob"). It is in the readers' standing state,
  labelled as heard and not judged. It is not a ticket and never reaches the owner by itself.
- **open**: an agent with context judged it real. It has a ticket (§4).
- **done / dropped / not_a_task**: each with its evidence (the events that show it), who closed it (an agent's
  inference, or the owner: `confirmed`) and why.
- `side = 'them'` rows (what others owe the owner) stay tracked for the agents; an agent decides whether one deserves a
  `waiting` ticket.
- `overdue` stops being a stored status: it is a comparison with the due date.
- The undated-follow-up rule (three working days, `UNDATED_FOLLOWUP_WORKING_DAYS`) is deleted. A reader that wants to
  look again sets `look_again_at` on the row with its reason, and code wakes it then. A due date exists only when a
  source states one; `deadline.ts` still turns the phrase into a date.

A **plan** (an intention with a time: "dinner with Alice on Friday") is a `planned` timeline entry, not a task. A task
may point at one.

### 1.7 What matters to the owner

The owner's corrections are kept as **examples, not rules**: the situation, what the bot did, what the owner did or
said instead. They come from Linear (§4.6), from the review cards (`send_lessons`, as built), from what the owner
tells the main agent, and from the owner's edits to `knowledge/`. They are stored as raw events and indexed in the
existing `feedback` shape (MEMORY §8.3, never built: built here). A reader gets the examples nearest to what it is
reading (same person, same kind of item) in its pack. The curator distills the stable ones into `USER.md` under
`## What matters to me`, each line citing its examples, so a distilled preference can itself be traced and revised.

### 1.8 Who writes what

| Item | Written by | When | From |
|---|---|---|---|
| raw events | connectors and normalizers (code) | as they arrive | the sources |
| planned entries for calendar events | code | on each calendar version | the calendar |
| entries, tasks, candidates, identity links, situation updates | the conversation's reader (agent `main`) | on each burst | the burst and the reading pack |
| the day file; settling the day's entries, candidates and tasks | the day pass (new agent `journal`, Opus at high effort [ASSUMPTION]) | each night for the day, again the next night; within the hour when a recent day turns dirty (§3.7) | the day's raw material from every channel, the readers' notes, the previous day file |
| week roll-ups; the review of old open tasks and stale situations | the weekly pass (agent `journal`; Fable if the eval shows Opus misses long-range links [ASSUMPTION]) | Sunday night | the week's day files, open tasks, situations |
| `people/`, `situations/`, `topics/`, `MEMORY.md`, `USER.md`, `STYLE.md` | the curator, as built, with the day file added to its input; readers for small edits | each night after the day pass | readers' notes, the day file, the owner's inbox and edits |
| history (before a source's activation) | the absorb pass, as built, then the timeline backfill (§6 step 7) | once | stored events |
| tickets | code, from task rows (§4) | on each task change | the task row and the text the agent wrote for it |

### 1.9 Storage changes

```
knowledge/
  journal/YYYY/YYYY-MM-DD.md     # day files (derived, owner-editable)
  journal/YYYY/YYYY-Www.md       # week roll-ups
  situations/<slug>.md           # first line `sbrain-entity: <uuid>`, like people/
  situations/closed/<slug>.md
  places/<slug>.md               # only the places that matter
```

- `claims.kind` gains `episode` and `identity_link`; `entities.kind` gains `place` and `situation`.
- `commitments`: `status` gains `candidate` and `not_a_task` and loses `overdue`; new `look_again_at`, `why`,
  `ticket_title`, `ticket_body`, `rev`.
- New table `derived_from` (§3.2) and `feedback` (§1.7). No table for Linear links: a ticket's id is computed from its
  task's id (§4.4).
- Export version 3 carries the new columns, `derived_from` and `feedback`; the day files travel in the knowledge
  bundle. The CI round trip (export → import → export) covers them, and forget reaches them through the same foreign
  keys and fragment scan as today (MEMORY §8.8).

---

## 2. Reading: what a reader gets

### 2.1 One reader per conversation, woken on a schedule

Today a message gets a Q-read (one call, the thread only), then code decides, then, for an explicit ask to the owner
only, an inbound session acts. The design merges understanding and acting into one session with context, for every
conversation:

- **A reader is a session of the main agent attached to one conversation** (`runStep`: agent `main`, trigger
  `conversation`, route `lead`; full tools, cwd the knowledge root). It is the inbound session of D-327 generalized:
  one per conversation episode instead of one per ask, resumed across bursts like an owner thread (D-339), so it keeps
  its understanding of the exchange and its prompt cache.
- **It is woken with a burst**, the new messages since its last wake, when the burst settles. The schedule is
  mechanics, a batching for context and throughput, not a limit on what is read:

| Lane | Which conversations | Woken when [ASSUMPTION: defaults, owner settings] |
|---|---|---|
| direct | DMs and group DMs; an email thread with a person; any conversation for the burst in which the owner wrote, is mentioned or is replied to | 90 s without a new message, or 5 min after the first unread one |
| ambient | channels, large groups, mailing lists | 15 min without a new message, or 60 min after the first unread one |
| automated | machine mail (receipts, bookings, notifications: Gmail's category labels and bulk headers), bots | one reader per source and day, every 60 min |
| day pass only | Gmail promotions and social (as built, D-365), muted conversations | never live; listed in the day's material |

- **An episode ends** after 6 h without a message [ASSUMPTION] or when the night's day pass starts. The session then
  leaves its note (D-344, unchanged): what the exchange was, what it did, what it left open. The next episode of that
  conversation starts a fresh session from a fresh pack.
- **Per wake, the reader may** reply (through the Writer and `message_send`, unchanged, review cards included), record
  entries, candidates and tasks, update a situation or a person's file, start a mission, tell the owner, or do nothing.
  Most ambient wakes end with nothing to do.
- **Exactly-once is unchanged.** The wake is the activation: its job key is `conv:<conversation>:wake:<last event
  id>`, the sbrain tools are keyed on it (D-277), a wake is re-run once after a crash and never after a halt, and
  what a halt stopped is listed once for the owner (D-328). The messages of a wake a halt killed are still read by the
  day pass, which does not send.
- **The Q-reader, `triage()`, `addresseeOf()`, `suggestedTier()` and the urgency rule of ARCHITECTURE §7.6 go.** Who a
  message is for, whether it is urgent and whether to interrupt are the reader's calls, made with the pack. The
  owner's own standing rules (directives, `interrupt_rules`) stay: they are the owner's, and they ride the live tail as
  today. The notifier stays as delivery mechanics (quiet hours hold what an agent sends).

### 2.2 The reading pack

Built by code at the session's first wake (`orch/pack.ts`, extended), most stable first so that the common part is
byte-identical across every reader started on the same `knowledge/` commit and is read from the prompt cache
[UNVERIFIED: cache hits across sessions on the pinned CLI]. Sizes are estimates [ASSUMPTION], measured in step 2 of §6;
they are defaults chosen for reading quality, and every block has a tool that fetches more (§2.4).

| # | Block | Default content | Est. tokens |
|---|---|---|---|
| 1 | Who the owner is | charter, `SOUL.md`, `USER.md` (with `## What matters to me`), whole | 4–8k |
| 2 | The index | `MEMORY.md` whole; each project's `## Now`; the active situations, one line each | 3–7k |
| 3 | The timeline, past | yesterday's day file whole; the five days before: `Summary` and `Open at the end`; the last four week roll-ups | 4–8k |
| 4 | The timeline, ahead | planned entries for the next 14 days (calendar and stated plans) | 0.5–2k |
| 5 | Standing state | open tasks with their ticket ids; candidates; what others owe the owner; items a halt stopped | 1–3k |
|   | *(blocks 1–5 are common to all readers; below is per conversation)* | | |
| 6 | The people here | for each speaker of the burst, each person named in it and the DM's other party: their `people/` file whole, their identity links with status; other members of a group by name and one line | 1–3k each |
| 7 | The owner and these people, elsewhere | for each of them: the last 14 days of messages between the owner and them in other conversations, verbatim (the last 100 when more, with a pointer); the owner's recent mentions of them to third parties (a search on their names and aliases in the owner's own messages); meetings shared in the last and next 14 days; tasks and situations they are part of | 1–6k each |
| 8 | This conversation | the current episode whole; before it, the last 30 days or the last 200 messages, whichever is more; the notes of its earlier episodes (D-344) for what is older | 2–20k |
| 9 | Related | the files of the situations and project this conversation or these people are linked to | 1–5k |
| 10 | The owner's corrections | the feedback examples nearest to this conversation (same person, same kind), up to ten | 0–1.5k |

A typical DM pack is 25–45k tokens; a busy group 60–90k. The window is the model's (200K assumed in
`llmproxy/prices.ts`); rollover at `rollover_ratio` applies to readers as to owner threads (D-345).

### 2.3 The live tail of each wake

At the head of every wake's user turn, never in the cached prefix:

- now, in the owner's local time;
- **where the owner is and what they are doing now**, by code from the entries and calendar events whose span contains
  now, each with its status ("in a meeting until 15:00 (calendar)", "at the office with Bob (inferred from a Slack DM
  at 13:52)");
- **today so far**: on the first wake, today's entries from every conversation; on later wakes, the entries added or
  revised since this session's last wake. This is how what was said an hour ago on another channel reaches this reader;
- **source freshness**: per source, the time up to which it is complete ("whatsapp: reconnecting, complete to 13:10";
  "bear: Mac asleep since 09:30"), so the reader knows what it cannot see yet;
- **corrections**: the items of this session's pack or of its own earlier output that were revised or retracted since
  (§3.6);
- the directives and mode card (as built), the `<recalled>` block (D-341, run on the burst's text);
- the burst: each message with its event id, time, author, reply target and attachment text.

### 2.4 Tools to fetch more

The reader has every tool the main agent has (shell, files, web, `sbrain` CLI, the database). Three read tools are
added to the MCP server so that what a reader looked at is recorded in the run's `context_manifest` (pack item ids are
already there; this is the reading's provenance, §3.2):

| Tool | Returns |
|---|---|
| `timeline(from, to, person?, place?, situation?)` | the entries of the span with status and evidence ids, and the day files |
| `conversation(key, around \| before \| after, n)` | messages of any conversation, verbatim, any depth |
| `person(id)` | the file, identity links, every conversation with them, the cross-channel exchange at any depth |
| `memory_search` (as built), with filters added: person, time span, source, conversation | hits |

One write tool, `record`, replaces `memory_propose`. It takes entries, tasks (candidate, open, update, close),
identity links and **revisions** of earlier items (§3.4), each with its sources (event ids and quotes), its basis
(ids of the derived items it leaned on) and its why. The gate stores them in one transaction with their ledger rows,
keyed on the activation like every effecting tool; a task change queues its Linear action in the same transaction
(§4.4). Its whole effect is rows in our database (`transactional`, ACTIONS §9.1).

### 2.5 The day pass

Each owner-local night, before the curator, one session of agent `journal` per day that has new material, in its own
worktree like the curator (D-346: code commits, merges, moves a watermark). Its material is built by code into a work
directory:

- **the owner's own stream**: everything the owner wrote that day, on every channel, in order, verbatim. With the
  calendar this is the spine of the day;
- the calendar for the day; the entries recorded during the day; notes changed that day;
- every direct conversation of the day as a transcript; ambient conversations as files with an index (participants,
  counts, first lines), which the session opens as it sees fit; machine mail and promotions as a list of senders and
  subjects;
- the readers' notes of the day (their interpretations);
- yesterday's day file; the open tasks and candidates; the source freshness at the time of the pass.

Its charter: raw material outranks the readers' notes; write the day file; settle what the day settles (which plans
happened, which candidates were real, which tasks are now done, which entries were wrong); record what stays unsure
and what would settle it; never smooth over a gap. It sends nothing to anyone. What it concludes goes through
`record`, so every change is a revision with its evidence (§3).

It runs again the next night for the same day ("second look": what the following day revealed), and within the hour
for today or yesterday when late material marks the day dirty (§3.7). A re-run whose inputs are unchanged (the hash of
the day's event versions, the previous day file and the charter) is skipped.

### 2.6 Scale

Volumes are not known yet [ASSUMPTION: a few thousand stored messages a day once Gmail and WhatsApp are live, most of
them ambient or automated; 20–60 conversations a day in the direct lane]. Step 2 of §6 measures them on the instance
(counts only). What makes the design hold as volume grows:

- **Readers are per conversation and resumed**, so the cost of a wake is the burst plus the live tail, not the pack.
  An order of magnitude: 40 direct conversations at four wakes and 40 ambient ones at eight is about 500 agent turns a
  day [ASSUMPTION], next to today's one Q-read call per message.
- **Automated mail shares one reader per source and day**, whatever the number of threads.
- **History never goes through readers.** All of Gmail, years of chats and the exports are absorbed in slices behind
  live work, as built (D-348, D-363), then given a timeline by the backfill (§6 step 7).
- **A heavy day is split by the session itself.** The day pass gets files, not one prompt; it may use the engine's own
  subagents to read large channels (ORGANIZATION §4.2: engine-native subagents are not capped).
- **Throughput, not money, is the constraint** (D-315, D-316): when Anthropic refuses a plan the route falls to the
  next lane. If the lanes cannot carry the ambient lane at these windows, the lever is the ambient settle window (a
  throughput setting, never a refusal to read), and the fallback is in §2.7.

### 2.7 What stays cheap, and why

| Stays code or a single call | Why |
|---|---|
| normalize, route, own echo, mute, exact-identifier matching | deterministic; runs under a halt as today |
| calendar events → planned entries | the calendar states them; no judgment |
| `deadline.ts` on a written deadline phrase | arithmetic |
| promotions, social, muted conversations: stored, never read live | they reach the day pass as a list; a reader can open any of them |
| the absorb pass for history | throughput: years of history in slices behind live work |
| the Writer (Gemini, one call per draft) | unchanged (D-333): voice, not judgment about the owner's life |
| the recap step at thread close | unchanged; its output gains entries and tasks |

**Fallback, only if measured throughput requires it** [ASSUMPTION]: for the ambient lane alone, a one-shot "first
look" per burst (the Q-reader's runtime, given blocks 1–5 and the burst). It may do exactly one thing: wake the
conversation's reader now instead of at the settle window. It records nothing and dismisses nothing; whatever it lets
pass is still read by the reader later and by the day pass. That keeps a context-poor call out of every judgment.

### 2.8 The triggering failure, replayed

- 13:52, Slack: Bob writes "coming to your desk". The DM's reader records an entry: at the office with Bob this
  afternoon (inferred, source that message).
- 16:02, Telegram: the owner writes to Alice about tonight's event and "I'll ask Bob to get you in". The reader of
  that chat wakes 90 s later. Its live tail says: at the office with Bob (inferred); tonight's event is on the
  calendar. Its pack holds Alice's file and Bob's name resolves to the colleague. It records a planned entry (Alice may
  come tonight) and at most a **candidate** ("ask Bob about Alice, before tonight"), with its why. No ticket.
- If Alice answers "great, see you there", the same reader, resumed, closes the candidate as done with that message
  as evidence.
- If nothing more is written, the night's day pass sees that the event has passed. The candidate is settled `done` or
  `not_a_task`, inferred, with its reason. Nothing ever reached the owner.
- If there had been no digital trace of Bob at all, the first step is missing and the reader knows less, but the
  candidate state and the day pass still hold: a same-evening errand is never a next-morning task.

This exchange, with made-up content, becomes the replay scenario `s-oral` (§6).

---

## 3. Error containment and correction

The owner's concern: one misread item gives the next ones the wrong context, and the error spreads. Context (§2)
lowers the error rate; this section is about the errors that remain.

### 3.1 Invariants

1. **Raw data is ground truth and is never edited.** A correction never touches an event; it supersedes what was
   derived from it.
2. **Every derived item has a path to raw data**: at least one source event, or an act of the owner.
3. **Every derived item names what it was derived from and why** (§3.2), and carries a status (§3.3).
4. **Nothing derived is overwritten.** Claims are superseded in their lineage, task rows carry a revision, files have
   git history. "What did we believe on the 10th" stays answerable (`recorded @> T`).
5. **Everything derived can be re-derived** from raw data, the owner's acts, and the charters (§3.9).

### 3.2 The ledger

One table says what each derived item rests on:

```sql
CREATE TABLE derived_from (
  item_kind text NOT NULL,   -- 'claim' | 'task' | 'file' (path#section) | 'action'
  item_id   text NOT NULL,
  on_kind   text NOT NULL,   -- 'event' | 'claim' | 'task' | 'file' | 'owner_act'
  on_id     text NOT NULL,   -- an event id names one stored version of a message (an edit is a new event)
  role      text NOT NULL CHECK (role IN ('source', 'basis')),
  run_id    uuid NOT NULL,   -- the reading that asserted the dependency
  PRIMARY KEY (item_kind, item_id, on_kind, on_id, role));
```

- **source**: the raw items the conclusion is about (the message that says "I'll ask Bob"). `claim_evidence` already
  holds these for claims, with quotes; the ledger mirrors them and extends them to tasks, files and actions.
- **basis**: the other derived items the reader leaned on (the entry "at the office with Bob"; the identity link that
  says which Bob). The reader names them when it calls `record`. They are few and specific. The whole pack is not a
  basis: it is recorded on the run for inspection (`context_manifest`), and using it for propagation would make every
  edit of `MEMORY.md` invalidate everything.
- **why**: the reader's one or two sentences, stored on the item.
- **Actions** get rows too: a sent reply or a created ticket depends on the items its session recorded or cited, so
  the outside effects of a wrong reading can be found (§3.8).
- **Files**: every fact an agent writes into `knowledge/` ends with a citation, `[ev <id>]` or `[cl <id>]` (the
  convention `[bear <id>]` extended). The knowledge indexer, which already splits files at `##` on every commit
  (`orch/knowledge.ts`), extracts the citations of each section into ledger rows. A line added without a citation is
  not refused; the curator's input lists the day's uncited lines so that it cites or removes them.

`sbrain why <item>` prints an item's sources, basis, reasoning, status history and dependents.

### 3.3 Observed, inferred, confirmed

| Status | Means | Written by |
|---|---|---|
| `observed` | a raw item states it outright and its author is placed to know: a calendar event exists; the owner wrote "I'm in Lisbon"; a booking confirmation | code (calendar), or an agent with the verbatim quote (the quote must be in the event's text, as `claim_insert` checks today) |
| `inferred` | an agent's reading from sources and basis, with its why and a confidence the agent sets | any agent |
| `confirmed` | the owner said so: in a conversation with the main agent, by an edit to `knowledge/`, by an action or comment in Linear, on a review card | code, from the owner's act, which is itself raw |
| `suspect` (a flag, not a status) | its support changed and it has not been re-read | code (§3.5) |
| `superseded`, `retracted` | history | the revision that replaced it |

The status is rendered wherever an agent reads an item, in packs, tool results and day files (ARCHITECTURE §5.3 already
does this for claims), so a guess never reads like a fact and a suspect item never reads like a sound one. Confidence
orders what the passes re-examine first; no code threshold acts on it.

### 3.4 How a wrong reading is found

| Route | Mechanism |
|---|---|
| **Later evidence** | every reader has the open items that touch its people, conversation and day in its pack and live tail, and its charter asks one thing of every burst: does this confirm, close or contradict something already recorded? If so it calls `record` with a revision naming the item and the evidence |
| **Hindsight** | the day pass re-reads the whole day across channels; the second look the next night; the weekly pass over old open tasks, unsettled candidates and silent situations (§2.5) |
| **The owner** | cancels or closes a ticket, comments on one, re-prioritizes it (§4.6); tells the main agent; edits a file; rewrites or drops a draft. Each is a raw event of the owner's, attached to the item it is about |
| **Contradiction** | two current items disagree. The curator and the day pass meet these. Instead of a `## To check` line for the owner, the finding queues a re-read of both items' sources by an agent. Only what stays unresolved and matters becomes a question to the owner, written for the owner with a recommended answer (§4.6) |
| **Mechanical signals** | the source message was edited or deleted (as built: `stale_suspect`); late material arrived (§3.7); an identity link was retracted; a charter or model changed (§3.9) |

### 3.5 How a correction propagates

Deterministic code over the ledger; the judgment at each node is an agent's.

```
revise(X, cause):                       # X: any derived item; cause: the evidence or the owner's act
  write X's new version (superseding; X may become retracted)
  for each current item Y with a ledger row on X:
      mark Y suspect, with the cause    # at once: every reader sees the flag from now on
      enqueue recheck(home(Y), cause)   # coalesced per home; job key recheck:<home>:<cause>
recheck(home, cause):                   # the kind of agent that wrote Y re-reads Y's sources with the correction
  → keeps Y (new basis; suspect cleared; stop)
  → or revises or retracts Y            # which is revise(Y, cause): the walk continues
```

- **Homes**: an entry or a task recorded by a reader is rechecked by that conversation's reader (woken with a
  `recheck` block instead of a burst) or, if the episode is over, by the day pass of its day; a day file by the day
  pass of that day; a section of a `people/`, `situations/` or `topics/` file by a curator run aimed at that file and
  given the suspect citations; a ticket by code (its task changed, so its Linear action is queued).
- **It terminates.** A recheck that changes nothing clears the flag and stops the walk (early cutoff); each
  (home, cause) pair runs once, so a cycle of bases cannot loop. Both are property-tested (§6 step 1).
- **It is immediate where it matters.** Marking is one SQL statement in the transaction that stores the revision, so
  no reader started afterwards takes a suspect item for a sound one, even before any recheck has run.
- **The owner's word ends an argument.** A `confirmed` item is never revised by an inference; an agent that finds
  evidence against one says so to the owner.

### 3.6 Retroactive revision, and what later readers see

- A corrected day is **rebuilt, not patched**: the day pass runs again for that day and writes revision n+1 of its
  file; the commit message names the cause. Days that leaned on it (their `Open at the end` chain, entries with a
  basis in it) are suspect and follow.
- New sessions build their pack from current items at `knowledge/` HEAD, so they start corrected.
- A **resumed** session holds a frozen pack that may now be wrong. Code intersects each wake's corrections with the
  session's manifest and its own outputs and puts the result in the live tail (`<corrections>`, §2.3). The pack's
  bytes do not change, so the cache holds.
- The owner's conversations with the main agent get the same block, and `memory_search` returns current versions with
  their status and flag.

### 3.7 Ordering and timing

A message is often read before its context exists in the system: the explaining message is on a slower source, the Mac
was closed, WhatsApp was reconnecting, an export is imported weeks later.

- **Bursts, not messages.** The settle window removes the most common case: the next message, seconds later, that
  changes the meaning of the first.
- **Candidates.** An early reading does not have to commit; nothing owner-visible depends on a candidate.
- **Source freshness is data.** Each source keeps `complete_to`, the time up to which everything is stored (last good
  sweep for polled sources; last push for the Mac's; last acknowledged batch while connected for WhatsApp). Every
  reading stores the vector it ran with, and the reader sees it (§2.3), so "nothing from WhatsApp since 13:10" is
  known, not silent.
- **Late material re-opens what it touches.** When an event is stored whose `occurred_at` is earlier than a reading
  that covered its conversation or its day, code (a) hands it to the conversation's reader in its next wake, labelled
  late, and (b) marks its day dirty: the day pass runs again within the hour for today and yesterday, at night for
  older days. A dirty day is one job (`day:<date>`), however many late items arrive.
- **Hindsight is scheduled**, not only triggered: the second look and the weekly pass exist because the absence of a
  message is also evidence, and nothing triggers on an absence.
- **World time and belief time stay separate.** An entry's `valid` span is when it happened; `recorded` is when sbrain
  believed it. A late event never rewrites what was believed; it supersedes it.

### 3.8 When a wrong reading already had an effect outside

A sent reply or an accepted invitation cannot be un-sent by a ledger. When an item is retracted or revised, code lists
the actions that depended on it (the `action` rows of the ledger) and gives them to the main agent in a session whose
seed says what was believed, what is now known and what went out. The agent decides what to do (correct, apologize,
nothing) and tells the owner. Code never compensates by itself and never re-sends. Tickets are the exception: they
are sbrain's own surface, so a retracted task's ticket is cancelled by sync, with a comment saying why.

### 3.9 Rebuilding

- `sbrain rederive day <date>` and `sbrain rederive --from <date>` run the day pass again from raw data, in order.
  The owner's acts are raw, so `confirmed` items survive any rebuild.
- A changed charter or model is a reason to rebuild a span; the unchanged-input skip (§2.5) includes the charter's
  hash, so a rebuild after a charter change does run.
- A rebuild is reproducible as a process, not byte for byte: a model answers differently twice. In CI the replay
  harness's cassettes make it exact (ARCHITECTURE §13.2).

### 3.10 Measuring it

A **context eval** joins the triage, extraction and voice suites and, in the end, replaces the first two (their
subject, the Q-reader, goes): replay scenarios with planted cross-channel context, late arrivals and corrections
(§6), scored on what a reader should and should not conclude. On the live instance, four numbers in `sbrain status`,
information only: tickets the owner cancelled as not relevant over tickets created; tasks the owner created by hand
for which the sources held evidence (misses); the time from a wrong item to its correction; and the size of each
correction's walk.

---

## 4. Tasks in Linear

### 4.1 Mapping

| sbrain | Linear |
|---|---|
| a task (`commitments` row) in state `open` or later | one issue |
| a `candidate` | nothing; or, when the day pass cannot settle it and a deadline is at stake, an issue in **Triage** with a recommendation |
| task state `open` / `done` / `dropped`, `not_a_task` | `Todo` or `In Progress` / `Done` / `Canceled` |
| `side = 'them'`, when an agent judges it worth showing | state `Waiting` (a custom status of type started) |
| due date stated by a source | `dueDate`; none otherwise |
| the agent's judgment of importance | `priority` (1 urgent, 2 high, 3 medium, 4 low, 0 none [R:linear]); priority 1 is also what may go to Telegram |
| a situation or project with several tasks | a Linear project |
| who does it | assignee: the owner, or the bot when it works the ticket itself |
| the conversation about a task | the issue's comments |

Labels, kept few: `reply` (someone is waiting for an answer), `needs-input` (the bot needs a decision from the owner;
the description opens with the question and a recommended answer), `bot` (the bot can do it or is doing it), and
`work` / `perso` if the owner wants one team (§7 Q2).

### 4.2 The workspace and the bot's identity

- A personal workspace created by the owner. The Free plan allows 250 issues, two teams, the API and webhooks
  [R:linear]. Whether archived issues count toward the 250 is not stated [UNVERIFIED]; closed issues are auto-archived
  by Linear's own team setting, and the paid Basic plan lifts the limit if the count is reached [UNVERIFIED: its price].
- **The bot as its own actor (recommended).** An OAuth application the owner creates in the workspace and authorizes
  with `actor=app`: every mutation is then attributed to the application, not to the owner [R:linear], so "who changed
  this ticket" is a field (`IssueHistory.actor` / `botActor`), not a guess. Whether an app actor can be the assignee
  on the Free plan needs a check [UNVERIFIED]; if not, the `bot` label carries it. The alternative is the owner's
  personal API key: simpler, but the bot's writes look like the owner's and must be told apart by matching them to the
  outbox (the own-echo method of ARCHITECTURE §7.7). The token is Linear's, used directly against Linear's API by
  sbrain: no vendor-terms question (D-243 is about Claude and Google consumer tokens).
- Only the owner's Linear user is obeyed (comments, changes): the workspace has one member, and the connector checks
  the actor's id. This is the authentication of the owner, which stays (AGENTS.md).

### 4.3 What goes in a ticket

Written by the main agent (the reader or the day pass) in `record`, in the owner's language (a new owner setting,
French by default for this owner [ASSUMPTION]), addressed to the owner in the second person. It is a message to the
owner, so the Writer is not involved (D-333). The agent writes it freely; the charter asks that it cover:

- **the title**: the action, in a few words the owner would use;
- **what and why**: what is expected of the owner, who asked or what was said, the situation it belongs to, the
  constraints;
- **the source**: the quote and a link to the message (Slack, Telegram, Gmail permalinks; attached with
  `attachmentCreate`, which is idempotent per issue and URL [R:linear]);
- **the deadline** and where it comes from, or that there is none;
- **what the bot knows and did**: relevant history, what it already prepared (a draft reply, a document, a
  comparison), what it proposes to do next;
- **how sure it is**: observed or inferred, and on what.

A footer line carries the task id. Nothing internal is shown raw: no claim ids in the body, no third-person notes
about "the owner".

### 4.4 Writes: typed actions through the outbox

Agents do not call Linear's API for tickets. `record` writes the task row (revision n, with `ticket_title` and
`ticket_body`) and code derives the action in the same transaction. Registered `ActionSpec`s (ACTIONS §9.1, §9.6):

| Action | Idempotency key | Maps to | Reconcile after `unknown` |
|---|---|---|---|
| `linear.issue.create` | `linear:issue:<task id>` | `issueCreate` with a **client-supplied id**: `IssueCreateInput.id` accepts a UUID v4 [R:linear]; ours is computed from the key (sha256, version and variant bits set) | `issue(id)`: found → succeeded; not found → failed. A second create with the same id is refused by Linear [UNVERIFIED: the exact error], which reconcile reads the same way |
| `linear.issue.update` | `linear:issue:<task id>:rev:<n>` | `issueUpdate` setting the fields of revision n (state, title, description, priority, due date, labels, project, assignee) | read the issue: the fields equal revision n → succeeded; else failed |
| `linear.comment.create` | `linear:comment:<activation>:<idem>` | `commentCreate` with a client-supplied id (`CommentCreateInput.id` [R:linear]) | `comment(id)` |
| `linear.project.create` / `.update` | `linear:project:<entity id>[:rev:<n>]` | `projectCreate` / `projectUpdate` | read by id |

- **The ticket's id is a pure function of the task's id.** No link table is needed, a restored instance finds its
  tickets, and export/import need nothing new for it. If Linear turned out to reject client ids on some path, the
  fallback is the task id in the description's footer and a search on it [ASSUMPTION].
- **At most once, never blind.** A timeout after a possible write is `unknown` and is reconciled by reading, as for
  every executor. A failed update is not retried by the outbox. The sync job compares the task's current revision with
  what Linear holds and, if they still differ, submits a new action for the current revision: a new decision after a
  read, not a retry.
- **The owner's change wins.** Before `linear.issue.update` writes, the executor reads the issue; a field the owner
  changed since sbrain last saw it is left alone, the owner's value is ingested (§4.5), and the action ends
  `superseded_by_owner`. The bot never re-opens what the owner closed or cancelled; if it sees new evidence, it
  comments.
- **Halt.** Each executor checks the halt sentinel before the network call, like the others; queued Linear actions are
  cancelled by a halt and do not run after a resume (ACTIONS §9.8). New crash points: `gate.linear.before_create`,
  `gate.linear.after_create`, and the same pair for update.

### 4.5 Reads: Linear as a source

- A connector `linear`, one source: issues and comments become raw rows and events (object key `linear:<issue id>`,
  one version per `updatedAt`), like any source. Its events are never handed to a conversation reader as messages;
  they go to a deterministic **sync stage** (§4.6).
- **Polling, not webhooks, first.** Linear delivers webhooks only to a public HTTPS URL, retries a failed delivery
  three times (after a minute, an hour, six hours) and may then disable the webhook [R:linear]. The VPS is reachable
  through Tailscale only, so a webhook needs a public entry (Tailscale Funnel on one path, or a relay). A sweep is
  needed in any case (ARCHITECTURE §7.1: push is a latency optimization, every source has a cursor sweep). So: poll
  `issues` and `comments` filtered on `updatedAt` past the cursor every 30 s [ASSUMPTION]. That is about 240 requests
  an hour against a limit of 2,500 for an API key and 5,000 for an OAuth app [R:linear], with no inbound port. Once an
  hour, a full read of the linked open issues with `includeArchived` catches archives and trashes that an `updatedAt`
  filter can miss [UNVERIFIED]. A webhook through Funnel can be added later if 30 s proves slow; its signature
  (HMAC-SHA256 of the raw body) would be verified, since an unsigned public endpoint would let anyone speak as the
  owner.
- **Whose change it is.** With the app actor, the issue history names the actor of each change. With a personal key, a
  change that matches a succeeded execution (same issue, same fields) is sbrain's own echo; anything else is the
  owner's.
- Under a halt the connector keeps storing (raw rows only, as the others); the sync stage's database writes run;
  nothing that needs a model runs until the resume.

### 4.6 What the owner does in Linear, and what the agents learn

The sync stage applies the mechanical part; the main agent reads the meaning.

| The owner… | Code | Agent |
|---|---|---|
| moves an issue to Done | task `done`, `confirmed`, evidence: that event | — (if the bot believed it still open against evidence, a feedback example) |
| cancels an issue | task `dropped`, `confirmed` | a session of the main agent seeded with the task, its why, sources and the owner's comment if any, to tell "no longer needed" from "this was never a task". The second retracts the reading (`not_a_task`, §3.5) and stores a feedback example |
| comments | an owner turn (§4.7) | answers; revises the task or its reading; learns |
| changes priority, due date, title or description | the task takes the owner's values (`confirmed`) | a feedback example on calibration (what the bot thought urgent and the owner did not, or the reverse) |
| re-opens an issue the bot closed | task `open`, `confirmed` | a feedback example: the "done" evidence was wrong; the item that carried it is revised |
| creates an issue by hand | a new task, `confirmed`, source: that event | adds context and links as a comment; searches the sources for evidence it missed and, if there was some, stores a miss example |
| assigns an issue to the bot, or labels it `bot` | — | works it: a mission or a session; comments on progress; closes it with what it did |
| accepts or declines a Triage issue | `open` or `not_a_task`, `confirmed` | as above |

**Questions to the owner** are `needs-input` tickets. Following Duet's lesson, there are few, and each opens with the
question and the answer the bot would choose and why; the owner's reply can be one word in a comment or a state
change. A question never holds other work: the bot goes on with what it can do. The curator's contradictions go this
way only after an agent failed to resolve them from the sources (§3.4).

### 4.7 A ticket is also a place to talk

An owner comment on an issue is an owner message on a thread bound to that task: a turn of the main agent whose seed
is the task, its sources, its ledger and the comment thread. The reply is a comment (`linear.comment.create`).
"Not relevant, it was settled that evening" on a ticket is then the most precise correction the system can get: it
names the item, and the ledger knows what rests on it.

### 4.8 What replaces the brief

| The brief's role | Where it goes |
|---|---|
| the owner's to-dos, due and overdue | Linear: `Todo`, ordered by priority and due date |
| new commitments to validate (`✓`, `✗`) | gone: a real task is a ticket; cancelling it is the "fix" |
| asks that may be for the owner | the reader decides with context: it answers, opens a `reply` ticket (with its draft, sent through the review card as today), holds a candidate, or files a Triage issue with a recommendation |
| asks found in history by the absorb pass | the one-time task triage of §6 step 3 |
| claims to confirm in bulk | gone as a daily ritual: confirmation comes from the owner's acts; what truly needs the owner's word is a `needs-input` ticket |
| `À vérifier` | never shown raw; §3.4 |
| today's meetings | the calendar is the surface. The bot adds preparation where the owner will look: a note linked from the event's description (`calendar.event.update`, as built) for meetings that need it; Telegram only when something needs the owner before a meeting (a conflict, a missing answer, a document owed) |
| the health line, visible silence | `sbrain status`, `/status`, the alerts in the System topic (unchanged) |
| urgent items | Telegram, by `notify_owner`, on the reader's judgment and the owner's standing rules; calibration is learned from §4.6 and from the owner's reactions |

Once step 3 of §6 is live, `orch/brief.ts` and the brief's cards and settings are deleted.

---

## 5. Sources

Ranked by what each adds to the context model, with the realistic path and the risk under the vendor's terms. "Mac
pusher" means the launchd job that already pushes Bear notes over ssh (D-360) reading one more local store; several
of those stores need macOS **Full Disk Access** granted once to the pusher's `node` binary [UNVERIFIED per store].

**Already built or in review:** Slack, Telegram, Bear, the Claude.ai and ChatGPT exports; Gmail and Google Calendar
(waiting for the owner's sign-ins); WhatsApp read-only through whatsmeow (PR #95; an unofficial client, the ban risk
accepted in D-368).

| # | Source | What it adds | Path | Terms risk | Worth it? |
|---|---|---|---|---|---|
| 1 | **Address book** (Google Contacts; macOS Contacts) | exact identity links across channels: name ↔ phone numbers ↔ emails. The foundation against the worst cascade (§1.3) | People API on the existing OAuth client (one more read scope, one more consent); or the Mac pusher | none (official API) | yes, first |
| 2 | **The owner's coding-agent sessions** (Claude Code and Codex transcripts on the Mac) | what the owner worked on, asked and decided, hour by hour; most of a working day | Mac pusher reading the local transcript files | none: the owner's own local files; no token leaves its vendor's tool (D-243) | yes |
| 3 | **Meetings** (Google Meet transcripts and Gemini notes) | the nearest thing to what is said out loud at work | the notes already arrive by mail in Gmail; transcripts through the Drive API on the same client (a read scope) [UNVERIFIED: what the work Workspace allows] | none | yes |
| 4 | **Linear** | the owner's own view of their tasks; every correction | §4.5 | none | yes (part of this design) |
| 5 | **Voice notes to the bot** | lifts "what I say out loud" when the owner chooses: a spoken note in the Telegram bot chat is the owner's word | transcription of Telegram voice messages (the `transcribe` route planned in `models.yaml`; Gemini on the paid key or a local Whisper sidecar) | none | yes, cheap |
| 6 | **iMessage and SMS** | family and close friends if they use it; codes, deliveries, appointments | Mac pusher reading `chat.db` read-only (Messages in iCloud on the Mac); works while the Mac is awake; late pushes are handled by §3.7 | none (local data); Full Disk Access | yes if the owner uses iMessage with people who matter |
| 7 | **GitHub** | work timeline: commits, PRs, reviews, issues, review requests | `gh api` with the existing token: notifications and the owner's events (the events feed covers about 90 days [UNVERIFIED]) | none | yes, small |
| 8 | **X** | what the owner says in public and reads closely (posts, replies, likes, bookmarks, DMs) | first the account's archive export, a one-shot importer like the AI exports (free; years of history). Then, if wanted live, the official API: reads of one's own data are about $0.001 per item on pay-per-use [R:x] [UNVERIFIED], a few dollars a month at most for one account; DM reads cost more | none through the archive and the API; scraping or a bridge would risk the account: not proposed | archive: yes. API: yes if the first month's bill is as small as estimated |
| 9 | **Location** | where, continuously | Google Maps Timeline now lives on the phone: there is no API and Takeout no longer serves it; the only export is a manual one from the phone, reported incomplete at times [UNVERIFIED]. Realistic: (a) derived location, free, from what is already ingested (calendar places, bookings, "I'm at…", photos, the Mac's network); (b) an app that posts to sbrain: OwnTracks or Overland on the phone, with the phone on the tailnet, to a new ingest endpoint; (c) a one-shot importer for a manual Timeline export, for history | none | (a) yes, it comes with the timeline; (b) built with OwnTracks (D-385, D-386: a listener in serve on the tailnet, `sbrain location` for stays and moves); (c) once |
| 10 | **Photos metadata** | when, where and with whom for the moments no message describes: time, GPS, place names, named faces | Mac pusher through `osxphotos` (a CLI sidecar reading the Photos library's metadata; no image leaves unless asked) | none; Photos permission | yes, after the Mac items above |
| 11 | **Phone and FaceTime call log** | that a call happened, with whom, how long: the trace of things settled out loud | Mac pusher reading the call history store that iCloud syncs to the Mac [UNVERIFIED: readable on current macOS]; WhatsApp and Telegram calls already appear in those sources | none | a one-day spike; yes if readable |
| 12 | **Browser history** | what the owner was looking at and when; anchors times; research and purchases in progress | Mac pusher copying and reading Chrome's and Safari's history stores; page titles, URLs and times only | none | medium: useful to the day pass as ambient material, noisy; never read live |
| 13 | **Bank and card** | purchases as time and place anchors; subscriptions; invoices to pay | Enable Banking (ROADMAP step 8; consent renewed every 90 to 180 days) or CSV exports; receipts already arrive by mail | none (regulated API) | medium; later |
| 14 | **Other exports** (LinkedIn, Instagram, Facebook data downloads) | history of contacts and messages | one-shot importers, like the AI exports | none for exports; live bridges risk the account: not proposed | low to medium; on demand |
| 15 | **Health** (sleep, workouts) | a few anchors ("at the gym 18:00–19:00") | Apple Health has no API off the phone; a paid iOS app can post exports to an endpoint | none | low; later, if asked |
| 16 | **Music, podcasts** | almost nothing for context | Spotify's recently-played endpoint; nothing for Apple Music | none | no |

Not proposed: Discord through a user token (against Discord's terms), LinkedIn or Instagram scraping, and anything
that would put a Claude or Google consumer token in a third-party harness (D-243).

Every new source lands as the others do (a connector or a push, raw rows, events, the absorb pass for its history) and
gets one more thing from this design: its history marks old days dirty, so the timeline backfill re-reads them.

---

## 6. Migration and build plan

PR-sized steps, in order. Each ends green on its own; each updates the spec and adds its decisions in the same change.
The order puts the ledger first (everything later writes through it), then the cheapest fix to the triggering
failure, then Linear (the brief is already off, so tasks have no surface), then the timeline and the readers.

| # | Step | Builds | Unblocks | Tests |
|---|---|---|---|---|
| 1 | **Ledger and statuses** | `derived_from`; `record` (replacing `memory_propose`) with sources, basis, why; claim kinds `episode`, `identity_link`; entity kinds `place`, `situation`; task states `candidate`, `not_a_task`, `rev`, `look_again_at`; `revise` and the suspect flag with the recheck queue (handlers come later); `sbrain why`; export version 3; forget reaches the new rows | everything below writes provenance from its first day | property tests: the items marked suspect are exactly the ledger's reachable set; the walk terminates on cyclic bases; an unchanged recheck stops it; `record` is idempotent per activation. Export → import → export byte-identical with the new tables. `forget.test.ts` scans them |
| 2 | **Pack v1; nothing heard is a task yet** | the reading pack's blocks 5 to 7 and 10, and block 4 from the calendar alone, built by code and given to today's inbound sessions and owner threads (open tasks, people, the cross-channel exchange, the calendar ahead; block 3 waits for step 4). The Q-reader's owner commitments are stored as `candidate`; the three-working-day rule is deleted; the main agent's nightly session settles the day's candidates with the pack. The volume measurement of §2.6. The context eval's first scenarios | the triggering failure stops; inbound sessions already read with cross-channel context | pack builder unit tests (pure, snapshot); replay `s-oral` (the §2.8 exchange, made up): no open task at the end; `s-own` re-cut: a real dated promise is still opened; crash points unchanged |
| 3 | **Linear** | the `linear` connector (polling, cursor, own echo or app actor); the four actions with reconcile and crash points; the sync stage; owner comments as owner turns; `feedback` rows from owner actions; the one-time **task triage**: a main-agent session reads the open commitments carried over from the Q-reader and the absorb pass and opens tickets only for those it judges still real. Then `orch/brief.ts` and its cards are deleted | the owner's task surface; the main correction channel | executor tests against a scripted Linear (as for Gmail); crash tests on the new points: one issue per task after a crash at each; `unknown` reconciled by id, never re-sent; the echo-contract test gains the Linear writes; halt: a queued Linear action is cancelled and not run after resume; replay `s-linear`: cancel with a comment → `not_a_task` and a feedback example |
| 4 | **Timeline** | calendar events → planned entries (code); agent `journal` and the day pass (material builder, worktree, merge, watermark, input-hash skip); day files; the second look; week roll-ups; `timeline` tool; pack blocks 3–4 and the live tail's "now" and "today so far"; candidates settled by the day pass instead of step 2's interim session; the curator reads the day file | when, where, with whom for every reader | material builder unit tests; replay `s-journal` (a made-up day on three channels: the day file names the cross-channel facts and settles a candidate); crash points `orch.journal.after_merge` (a restart merges once, as the curator); halt kills the session within a second (own suite, as the curator's); idempotent re-run: unchanged inputs, no new commit |
| 5 | **Readers** | conversation episodes and the wake scheduler; readers replace Q-read and per-ask inbound sessions; lanes; `conversation` and `person` tools; the live tail's freshness and corrections; `look_again_at` wakes; deletion of the Q-reader, `triage()`, `addresseeOf()`, `suggestedTier()`, the heartbeat's event digest and the triage and extraction evals (superseded by the context eval) | judgment with context on everything; the largest deletion | scheduler property tests: every stored message is in exactly one wake; wakes of one conversation run in order, one at a time; a wake's tools dedupe on re-run. Crash: a wake re-run once finds its first effects; never after a halt; the halt list groups by conversation. Every existing replay scenario re-cut on readers and re-recorded live; `s-halt`, the crash suite and the halt drill stay zero-tolerance |
| 6 | **Correction end to end** | recheck handlers for each home (reader, day pass, curator fix-up, ticket); `<corrections>` in live tails; `complete_to` per source, late material → dirty days; the effects session of §3.8; contradictions to an agent, then `needs-input`; the weekly pass; `sbrain rederive`; the four numbers in `sbrain status` | the owner's top concern, closed: a correction reaches everything built on the error | replay `s-retract` (an entry is retracted: the task, the ticket, the day file and a line of a person's file follow; a reply already sent is handed to the main agent, not re-sent), `s-late` (a message stored after its day's pass re-opens the day), `s-split` (an identity link retracted: both people's files rechecked). Property: recheck jobs are idempotent |
| 7 | **Timeline backfill** | `journal.backfill`: the day pass in history mode (entries and day files only; no sends; live tasks only as candidates for a triage like step 3's) over stored history, the last 90 days first, oldest day first so each day has its predecessor, then earlier months block by block, behind live work like the `import` job; days in different blocks in parallel worktrees (they write different files); one curator fix-up per block | context for everything that refers to the past; correct people files | replay `s-backfill` (three made-up days of history); idempotent restart mid-block; a quiet day writes no file; `sbrain absorb status` gains the backfill's progress |
| 8 | **Identity** | the address-book source; `identity_link` claims from exact identifiers (code) and from agents; identity as a view; retraction splits | cross-channel context that can be trusted | unit tests on the view; `s-split` extended; export round trip |
| 9+ | **Sources, in the order of §5** | one PR each: coding-agent transcripts, meeting transcripts, voice notes, iMessage, GitHub, the X archive, location, photos metadata, call log, browser history | breadth | each as Bear's and the exports': a fake store or CLI, idempotent ingest, absorb, late arrival marks days dirty |

What the plan deletes, net: the brief (`orch/brief.ts`, 630 lines, its cards and callbacks), the Q-reader step with
its triage and addressee rules, the undated-follow-up rule, the heartbeat's event digest, and the `## To check`
plumbing. What it adds: the ledger, the pack blocks, the scheduler, the day pass, the Linear connector and actions.

Invariants, restated for the new parts: every Linear write is a typed outbox action with an idempotency key and a
reconcile; `unknown` is reconciled by reading, never retried; readers', day passes' and rechecks' sessions are
registered children that a halt kills within a second, and nothing a halt stopped restarts by itself; the export and
import round trip covers every new row and file.

---

## 7. Open questions for the owner

1. **The bot's identity in Linear.** May the bot be its own actor in your workspace (an OAuth application you create
   and authorize once, so every change is attributed to you or to it), or do you prefer one personal API key (simpler
   to set up; the bot's changes appear as yours and are told apart by matching)? Recommended: its own actor.
2. **Shape and language of the workspace.** One team for everything with `work` / `perso` labels, or two teams? And
   are tickets written in French? Recommended: one team, French.
3. **When the bot is unsure whether something is a task.** Hold it silently as a candidate until evidence settles it
   and file a Triage issue with a recommendation only when a deadline is at stake (recommended: fewer tickets, some
   late), or file a ticket whenever in doubt and learn from your cancellations (more noise at first, faster learning)?
4. **Location.** Will you install a small app on your phone (OwnTracks or Overland, with Tailscale) that sends your
   position to sbrain, or should location stay derived from calendar, messages, bookings and photos?
5. **The Mac.** Will you grant Full Disk Access to the pusher once? That one grant opens iMessage, the call log,
   Safari history, Photos metadata and your coding-agent transcripts; without it only Bear and Chrome history are
   reachable.
6. **How far back the timeline goes.** The last 90 days first, then everything, day by day (recommended: several days
   of background work on the lanes), or only the last 90 days?

**The owner's answers (2026-12-11).** 1: the bot is its own actor (an OAuth application). 2: one team, `work` /
`perso` labels, tickets in French. 3: hold doubtful tasks as candidates; a Triage issue with a recommendation only when
a deadline is at stake. 4: open: the owner asked whether the iPhone's Find My can send the position instead (it has no
API; the options are OwnTracks in its significant-changes mode, which uses the same low-power iOS service, or Shortcuts
automations on arrival and departure, with no new app). 5: yes, Full Disk Access granted once; the pusher then reads
continuously. 6: the last 90 days first, then everything.

---

## Appendix: decisions this design would record

Indicative; each gets its `D-` number in the step that builds it.

| # | Decision | Section |
|---|---|---|
| LC-1 | A timeline: entries are claims of kind `episode`; day files and week roll-ups in `knowledge/journal/`, derived | §1.2 |
| LC-2 | Identity links are claims, reversible; exact identifiers merge by code, the rest is an agent's inference | §1.3 |
| LC-3 | Situations and places: entity kinds and files | §1.4, §1.5 |
| LC-4 | Task states `candidate` and `not_a_task`; `overdue` computed; the undated-follow-up rule deleted | §1.6 |
| LC-5 | The owner's corrections are stored as examples and given to readers; none becomes a rule in code | §1.7 |
| LC-6 | A reader per conversation episode, woken per burst, replaces the Q-reader and per-ask inbound sessions; triage and addressee rules deleted (supersedes D-327 in part, D-150, D-222, D-224, D-359's triage rule) | §2.1 |
| LC-7 | The reading pack and the live tail (extends D-338) | §2.2, §2.3 |
| LC-8 | `record` replaces `memory_propose`; `timeline`, `conversation`, `person` read tools | §2.4 |
| LC-9 | The day pass, its second look and the weekly pass; agent `journal` | §2.5 |
| LC-10 | The ledger `derived_from`; sources, basis and why on every derived item; citations in files indexed | §3.2 |
| LC-11 | Correction by propagation: suspect at once, recheck by home, early cutoff; effects outside are surfaced, never compensated by code | §3.5, §3.8 |
| LC-12 | Source freshness (`complete_to`), late material marks days dirty | §3.7 |
| LC-13 | Tasks are Linear issues: four outbox actions, ids computed from task ids, polling, the owner's change wins, owner actions as feedback, comments as owner turns | §4 |
| LC-14 | The daily brief and its code are removed; its roles reassigned (completes D-371) | §4.8 |
