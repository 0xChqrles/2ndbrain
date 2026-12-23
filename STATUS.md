# Status

**2026-12-23: new direction (D-446, issue #114).** sbrain becomes an always-on dev machine that knows its owner. Step 1
is built in `devbox/` (D-447) and installed on the VPS and the owner's Mac for one web project. The
links open from the public internet, without Tailscale, and the owner works in it. Step 3 has its first part, find
(D-448): the owner's messages from any CLI in any folder. The door (D-449), a read-only
search for the owner's Claude app, is open and in use since 2026-12-23 (deploy/README.md, "The door"); it answers from
the owner's life pages first (D-452). ChatGPT's way in (D-453) is built and waits for the owner's OpenAI tunnel. Not built: write and send there, and a browser terminal for other devices. sbrain itself still runs as before. Everything below describes the system before this change.

_Last updated: 2026-12-21 (drop the stored files of one Telegram chat, D-445; D-443 and D-444 deployed and run on
the server on 2026-12-20). Earlier on 2026-12-18
(live on the VPS at `main`: the usable MVP, D-427 to D-435; long citation lists, D-436; project
context, the Ask page with a real agent and the Claude Code plug, D-437 to D-441; repaired sleep reports, D-442).
Previous updates: 2026-12-17 (the usable MVP built); 2026-12-16 (dated state
across memory and answers, issue #105, D-422 to D-426); 2026-12-14 (identity resolution, D-414; the web cockpit's
Knowledge section, issue #103, D-406 to D-411; daily memory and retrospectives, D-387 to D-405); 2026-12-11 (spec v2;
the sources and brief changes of D-357 to D-386)._

## Phase: M0–M4 built (MVP) → spec v2 (2026-12-04) → steps 2, 4, 4b and 5 built; step 3 "Real VPS": the instance is on it, **serve running since 2026-12-17, in pull mode (D-427 to D-442 deployed)** → the owner's trial of the Ask page and of the Claude app sessions (ROADMAP §16)

**In ten lines.**
1. **What it is.** One `sbrain serve` process and PostgreSQL 18 on the owner's VPS, reached over Tailscale. A main
   agent and one Lead per project are Claude Code sessions with full tools; the Writer (Gemini) writes every message to
   a person and the owner sends it from a card; memory is the git folder `knowledge/`, slept on every night.
2. **What works in the code**, tested on synthetic data, scripted vendors and fakes: Slack, Telegram, Gmail, Calendar,
   WhatsApp (read only), Bear, OwnTracks and AI exports in; Slack, Telegram and Gmail sends through the outbox, at most
   once; the Telegram forum and the web cockpit (Ask, Inbox, Threads, Knowledge, Controls); halt within a second.
3. **New in this step:** pull mode, `message_find` and whole threads, Slack names, a catch-up after an outage, live
   turns with Stop on the thread page, quick answers on `/quick`, the Knowledge conversation on the live memory,
   covered history and a first sleep that loses no day (next section).
4. **What runs where** (the last read of the host before this change [UNVERIFIED since]): on the VPS, the database with
   the owner's history and a rebuilt memory waiting to be promoted; `sbrain serve` is stopped, so nothing is read live,
   triaged or sent; the web cockpit runs alone (`sbrain cockpit web`, D-411) on code from before issue #105.
5. **What is left:** the deploy in the order of the go-live list below, with `autonomy` set to `pull` before serve's first start, then the owner's smoke
   tests of the two workflows. Neither workflow has run on the real accounts yet.

**Next: deploy the usable MVP and run the two workflows** (the go-live list in the next section). Waiting on the owner
meanwhile: the Google sign-ins of step 5, a Codex sign-in (the monthly retrospective runs on Codex; a revoked account
now waits rather than fails, D-431), an off-box backup target, the `time_zone` setting, and the live checks of steps 2,
4, 4b and 5 below, which the smoke tests of the two workflows partly cover.

### Live on the VPS (2026-12-18)

Deployed at `main` after a backup and a passing restore test; serve is enabled and runs in pull mode (`autonomy`
`"pull"`, time zone Europe/Paris, no brief). Measured there, read-only or on the owner's own data, nothing sent to anyone:

- **Catch-up after the outage of 2026-12-12.** Slack's wide sweep read 36 conversations (0 incomplete); Telegram, both
  mailboxes and Bear are current; the Telegram peer fix also brought in history never stored before, which the absorb
  pass reads. The history the offline rebuild had covered was marked absorbed (D-429).
- **Memory.** The reviewed memory is the live `knowledge/`; its search index holds every file again (migration 0053,
  D-436: before it, one section over Postgres's 1 MB limit failed the whole index). The first sleep on live data filed
  nine days, 2026-12-09 to 2026-12-17, on the attempt that ran with D-442: one repair turn took four report problems to
  none. Four earlier attempts had each lost a whole session to one slip in one entry.
- **Ask page** on a real project through the page's own routes: first words 2.8 to 3.5 s with a process ready, a whole
  answer from the context in 4.8 s, 12.7 and 14.7 s when it read the repository or looked up messages; 9.4 s to the first
  words with no process ready (the page starts one when a project is picked; the script that measured did not).
- **Project context**: built in 2 to 3 s; 143, 275 and 300 KB for the three projects after bulk mail was left out.
- **Open.** [UNVERIFIED] a real Remote Control session: it needs the owner's full Claude login on the host (`sbrain lead
  login`, deploy/README.md). `MEMORY.md` grew from 1.3 to 4.3 MB in that first sleep: statements copied to new lines
  carry their whole citation lists (agents read the compact form, D-436, so only the file on disk is heavy). The Codex
  login is revoked (the monthly retrospective needs it). Backups are on the same disk. Location has never stored a row.
- **Disk filled on 2026-12-19 by attachment downloads of a history catch-up (D-443).** A Telegram catch-up stored every
  file of the owner's account, about 210 GB of video, under `<data dir>/files/`; the nightly backup copies files into
  its repository on the same disk, so the disk filled and PostgreSQL refused writes [R:owner's report and the server's
  logs, 2026-12-19]. The owner decided on 2026-12-20 to delete the videos from the server and stop downloading them
  (they stay on Telegram). Deployed on 2026-12-20 (migrations 0054 and 0055): the per-source setting
  `scope.attachments_skip_kinds` and `sbrain source files` / `sbrain source drop-files <id> --kind video --confirm`.
  The run on the server removed 18,156 files, 200.8 GB, in about a minute; the connector then skipped videos and a
  backup succeeded [R:the server's output, 2026-12-20]. The same day the Knowledge conversation failed two questions
  with no reason while the Google plan's sign-in was lost (`agy_not_signed_in` in serve's log): it now says why and
  names `sudo sbrain agy login` (D-444), which the owner saw on the page [R:owner's report, 2026-12-21].
- **Disk at 92% again on 2026-12-21: one channel's e-books (D-445).** With videos skipped, the catch-up reached one
  broadcast channel of about 120,000 messages and about 157 GB of files. The owner decided to delete that channel's
  files and stop reading it: `sbrain source drop-files <id> --chat <chat id> --confirm` (migration 0056, status
  `dropped`). Lesson kept: before a history catch-up, compare the attachment volume with the free disk, and remember
  the backup repository on the same disk doubles it. [UNVERIFIED] until run on the server.

### Project chat (2026-12-18, D-437 to D-441, no migration, deployed 2026-12-18)

The owner's goal: "I want to be able to ask a question and all the things I have in head are already in the context."
Two ways in, sharing one context builder and one gate (D-440):
- **The project context** (D-437): `sbrain context <project>`, built by code from the memory, the repository's docs,
  the people, commitments, decisions, the latest messages and recent sessions.
- **The Ask page** (D-438): pick a project chip and a model (Opus 5.5 or Fable 5.2), ask. A warm Claude Code session
  with every tool runs in a worktree of that project and holds its context. Measured through the page on a local login
  and a synthetic project: first words 1.3 to 3.5 s, a whole answer 1.8 to 4.9 s.
- **The Claude app** (D-439): `sbrain project connect <project>` and `sbrain-remote@<project>.service`. Sessions started
  from the app get the context, the memory and message tools and two skills. Effects are counted once per owner
  message. A halt kills the server within a second; a forget restarts it, and does again once the redaction is
  committed (D-440).
- **After the owner's trial and a review** (D-441): sessions in the app's worktrees get the draft-then-stop rule from
  the context file (they get no skills there); Everything hands a question naming one project to that project's
  session, and every answer says which model and project gave it; a follow-up goes to what is selected; a forget stops
  an answer in progress and keeps nothing of it; each quick process has its own worktree; a server's leftovers and a
  `--setup` run are killed by a halt.

Tested on synthetic data, with stand-ins, and with the real `claude` binary in print mode only. Waiting on the owner:
- **On the VPS:** the Ask page's launch with every tool, through the proxy and the service user's settings.
- **One Remote Control session from the app:** `sudo sbrain lead login`, `sudo sbrain project connect <name>`,
  `sudo sbrain remote <name> --setup` (answer y twice), `sudo systemctl enable --now sbrain-remote@<name>`, then a
  question from the app (deploy/README.md "Projects in the Claude app").

### Usable MVP (2026-12-17, D-427 to D-435, migrations 0051 (indexes only) and 0052 (one function), deployed 2026-12-17)

The measure is the owner's two workflows (ROADMAP §16): point a project's Lead at a Slack message and have it find the
thread, propose an answer and work; forward a question in two taps and get an answer in about 5 seconds. And pull, not
push: no notification about the messages the owner receives. Built and tested on synthetic data, scripted vendors and
fakes, in eight packages and then four more (the cockpit pages, the Knowledge conversation, the spec) merged together
with the whole suite green (1,508 tests, then 101 in the crash and halt-drill step), plus `test/seams.mvp.test.ts` across their seams (a Slack sweep's `channel_name` through normalize to
`message_find` by a first name).

- **Pull mode (D-427).** `autonomy` `pull`: no Q-read of other people's messages, no inbound session for an ask, no
  heartbeat, background notes logged with reason `pull`. `test/pull.test.ts`, `test/heartbeat.test.ts`.
- **Finding the message (D-430).** `message_find`, whole threads in `memory_get`, the `<latest>` block, migration
  0051; Slack `channel_name` and `sbrain source slack titles`; the wide Slack sweep after a hello (30 days back);
  Telegram peers, seeded cursors and `walk:` rows; the Lead charter and `sbrain project bootstrap <name>`.
  `test/memory.find.test.ts`, `test/recall.latest.test.ts`, `test/slack.catchup.test.ts`,
  `test/telegram.catchup.test.ts`, `test/telegram.mtcute.test.ts`, `test/project.bootstrap.test.ts`.
- **Live turns and Stop (D-434).** Text blocks and labelled tool calls from the driver, `orch/turnlive.ts`, and a Stop
  that kills the turn, replies "Stopped" and never runs it again. `test/claude.stream.test.ts`, `test/turnlive.test.ts`.
- **Quick answers (D-428).** The warm process (`harness/warm.ts`), the pool and its preload (`orch/quick.ts`),
  `latestAsks`, and Send through `gate/quickdraft.ts` and the review card (a SIGKILL at `gate.review.before_send` or
  `after_send` ends with exactly one action). `test/warm.test.ts`, `test/quick.pool.test.ts`,
  `test/quick.latest.test.ts`, `test/quick.send.test.ts`.
- **Memory (D-429, D-433).** `sbrain absorb covered`, the first sleep from the root watermark, a monthly retrospective
  that no longer holds sleep back, `sbrain absorb sleep`. `test/absorb.covered.test.ts`, `test/sleep.first.test.ts`.
- **Operations (D-431, D-432).** Codex `unauthorized` and agy's 5xx are `shed`; alerts 1 and 2 are decisions while the
  brief is off; `deploy.sh` installs the units and the wrapper on every deploy; the backup and the restore test pass
  the dump as a file; a repeated job deferral is logged once; the crash harness waits for `close` (a CI flake).
  `test/ops.test.ts`, `test/agy.test.ts`, `test/codex.step.test.ts`, `test/orch.jobs.test.ts`.

**The cockpit pages and the rest (wave 2, merged into the same branch):**
- **The thread page, live (D-434).** `GET /thread/<id>/live` streams the turn's steps and text, the page swaps its
  view in place without losing what was typed, Stop, the thread's own review cards inline, and one button per agent
  or project on Threads. `test/web.live.test.ts`, `test/web.test.ts`.
- **`/quick` (D-428).** The page, its stream, Copy, Send, a follow-up and Go deeper, its own manifest and the Ask
  entry first in the navigation; serve's quick pool with its spare, closed at stop. `test/quick.web.test.ts`.
- **The Knowledge conversation on the live memory (D-435).** `/knowledge/ask` in the cockpit, read at knowledge HEAD
  on serve's agy engine; serve's stop kills a reading still running. `test/knowledge.conversation.test.ts`,
  `test/agy.test.ts`.
- **Telegram sends resolve peers like the sweep (D-430).** The connector and the send share one map of full input
  peers on the leased client. `test/telegram.mtcute.test.ts`.
- **Forget reaches quick answers (D-428, MEMORY §8.8).** Migration 0052 `forget_quick_answers`; the pool and the
  Knowledge conversations drop what they hold after a forget. `test/forget.test.ts`, `test/quick.pool.test.ts`.

**Go-live order** (each step checked before the next; `deploy/README.md` has the commands):
1. Back up. Drop the review cards still waiting from before (a newer message would redraft and push them).
2. Stop the standalone cockpit, then `deploy.sh --ref <ref> --no-restart`, `<ref>` pushed first (the host pulls it;
   the owner's call, as the repository is public): migrations 0050 to 0052 (0052 is the function every forget calls),
   the units and the wrapper. Serve stays stopped.
3. `sbrain settings set autonomy '"pull"'`, and `time_zone`.
4. With serve stopped: promote the rebuilt memory, then `sbrain absorb covered --sources … --by <commit> --dry-run`,
   then the same without `--dry-run`.
5. `sbrain halt`, then start serve: under the halt only normalize, route and Telegram replies run, so the connectors
   catch up quietly. Check that agents' notes written before the switch become `log` with reason `pull`; if one is
   delivered instead, stop serve.
6. When the raw counts stop growing, `sbrain resume --confirm`. Check: no heartbeat row, no `inbound` job, Q-reads of
   the owner's messages only. Then `systemctl enable sbrain`.
7. `sbrain source slack titles`; `sbrain absorb sleep`; `sbrain project bootstrap <name>` for each project, one at a
   time, the owner reading each `PROJECT.md`.
8. Smoke tests. Workflow 1 from the phone: Threads, a Lead, "look at what <person> said on slack": progress within
   seconds, the right thread quoted, a card inline, Edit, Stop. Workflow 2: `/quick`, tap a message, then dictate a
   question; time to the first word and to the end (the first question after a resume is cold: serve started under the
   halt warms no spare, so measure from the second); one Send, on the owner's own conversation only; a halt drill that
   kills the warm processes within a second, after which nothing is warm until the next question.

[UNVERIFIED] Everything on the real accounts: the time to a quick answer and the cost of warming a spare; the
stream-json shapes on the pinned Claude CLI 2.1.332 (seen on 2.1.352); the cost of migration 0051's indexes and of the
notifier's per-tick lookup on the live data; the Slack fields against the real API; the cause of the Telegram sweep
failures; `deploy.sh`'s new steps on the host; a Lead calling `message_find` on its own. Known gap: `sbrain absorb
sleep` can race the nightly tick by a few milliseconds. Closed after the review: an inbound job queued before the
switch to pull no longer runs a session unless the owner started it, and the halt's list of stopped items names only
those; Telegram seeds a cursor only from history rows; a thread turn's card is logged, not pushed.

**Reading the history below.**

> **2026-12-04, owner pivot (D-239 to D-246).** The system is efficiency first, not security first: agents have
> every capability the owner has (full tools, root-level access, credentials, the payment card), act without approval
> unless an owner rule says `ask`, use every channel and every subscription. New organization: a conversational CoS,
> **Lead Pro**, **Lead Perso** and one Lead per project over one shared memory. No OpenClaw, no Hermes: sbrain keeps
> the brain and adopts the hands. The brief has a dated owner addendum that wins over its original text; the spec is
> rewritten (v2), v1.1 is archived in `docs/design-history/spec-v1.1/`, `SECURITY.md` became `ACTIONS.md`. The
> research behind it is `docs/research/stack-pivot.md`. Everything below the step-2 section is history up to v1.1
> unless it says otherwise.

> **2026-12-07, no-limits directive (D-315 to D-323).** The owner ordered every limitation removed: no token budgets,
> lane reserves, spend or concurrency caps, time limits, approval cards, containment, size caps, restraint text,
> ingestion caps, attention caps, service limits or audit chain. Only the reliability invariants, owner
> authentication and the vendors' terms stay. The owner's answers of the same day are D-324.

> **2026-12-08, step 4b (D-325 to D-352).** One **main agent** replaces the CoS session, Lead Pro and Lead Perso;
> Project Leads stay. The sections on steps 2 and 4 below describe cases, consults and the CoS as they were built
> then; step 4b deleted them.

### Dated state across memory and answers (2026-12-16, issue #105, D-422 to D-425, migration 0050)

Built, not deployed. One view of where a subject stands at a date (`src/gate/state.ts`) now feeds the main agent's
`<situation>` block, the `memory_state` tool, the Knowledge reader and the recall inspector. Sleep marks decisions,
conditions and promises on the journal lines it already writes. `test/state.test.ts` replays the workshop and the choir
worlds of `evals/state.json`, and `test/day.test.ts` carries a condition through two nights, its answer and an erasure.
`sbrain eval state`, live on `gemini-4-neon`, 2026-12-16, 18 cases per reader, three runs, all scored with the final
checks: the dated reader answers 17, 17 and 18 cases without a fault, the D-421 reader 13, 14 and 13. The answers were
also read by hand. That reading found an error both readers made and the first checks missed (a refusal makes the
promised call due); the third run has the instruction for it and the dated reader gets it right. The D-421 reader's steady
failures are an earlier snapshot, which it cannot take, citing later messages for an earlier date, and that call; with
many repeated reminders it lost the decisive message in two of the three runs. It was already right on the simple cases
and behind oversized documents. These cases guided the instructions, so they are a development set.
**Held out:** a third world (a flat share, 10 cases) was written with its expected answers after the instructions were
final, run twice, and nothing was changed after it. The dated reader is right on 10 and 10, the D-421 reader on 9 and 9:
the one it misses is the earlier snapshot. So on new ordinary questions of this size the two answer alike; what is shown to be
gained is the earlier moment, the stated basis and the trace. Neither mentioned the contradicting hearsay every time.
On 480,000 synthetic records the view adds under 0.1 s for distinctive words and about 2 s for two very common ones, as
much as `memory_search` itself.
**First real question (D-426).** On the VPS preview the owner asked for a month-by-month forecast and the first version
failed: a year-old document held the whole frame, so nothing the reader opened arrived, and five old promises were read as
today's state. The memory itself was right. No case here asked a broad question over a long old document. Fixed and covered
by `test/knowledge.reader.test.ts`. The same question, rerun on the same archive, now starts from the right facts; the owner
finds no wrong fact taken from the record and is not fully convinced by the forecast itself. After the fix, one live run
per set: 17 of 18 by the checks, the last a correct answer the pattern misread (since corrected), and 10 of 10 held out;
the D-421 reader 13 and 8.
To do by hand: deploy with migration 0050 (the paired preview already runs this reader, without the migration), and look at
the first nights' `state` marks. [UNVERIFIED] Other broad questions on the owner's archive.

### Cross-app people pass (2026-12-14, D-414, no migration)

Offline rebuilds review the full roster before the retrospective. See `test/rebuild-identities.test.ts`
for original citations, disjoint merges, Instagram, namesakes, pair redirects and closeness. Former titles
participate in named recall. [UNVERIFIED] Quality of the model's decisions on a complete archive.

### Knowledge section in the web cockpit (2026-12-14, issue #103, D-406 to D-411, migration 0049)

The web cockpit gains `/knowledge` (INTERFACE §11.1). It lets the owner search and browse memory, follow citations to
their records, resolve identities through stored bindings, and see relationships, timelines, history and the rebuild
candidate. The recall inspector runs `turnRecall` itself, in a transaction that always rolls back. The owner can flag
an entry or correct it: corrections are owner commits through To check and `commitPaths`, or `correctClaim` with
channel `web`. Branch `knowledge-explorer`. Covered by `test/knowledge.{explore,relations,recall,feedback,fixture}.test.ts`
on synthetic fixtures (release example, empty, project-only, multilingual): grouped search, conflicting dates,
third-party reports, namesakes, a renamed profile, unavailable and erased evidence, inspector parity with an agent turn,
read-only checks, candidate isolation, conflicts, curator merges, export → import and forget; `test/knowledge.web.test.ts`
walks the release example end to end over HTTP with no workers (state kept in every link, CSP, labels, every GET
read-only). `sbrain cockpit web` serves
the section with the workers stopped (D-411). [UNVERIFIED] Use on the real instance, on a phone, and the speed of a
broad search over a large index.

### The cockpit's redesign (2026-12-14, D-415, no migration)

Every page of the web cockpit is redrawn on one design system (`src/cockpit/web/design.ts`, INTERFACE §11.1 "Look",
"Shell", "Comforts"): a left rail on a laptop, a top bar and a bottom tab bar on a phone, the system's state on every
page, dark and light. Routes, forms, auth and the CSP are unchanged; the web and knowledge suites pass unchanged.
[UNVERIFIED] On the owner's phone as an installed app, and with real data.

### One run per Knowledge search (2026-12-15, D-417, no migration)

The search page ran the whole ranked query once per 500 hits, so a common word took 11 s and a one-letter word almost
7 minutes on the VPS; it now reads every hit in one run (0.6 s and 3.1 s, same results)
`[R:vps-timing-2026-12-15]`. The rebuild preview on the VPS (`sbrain-review-ui`, port 8443) runs D-415 to D-417 from a
copy of the web files; the main cockpit (port 443) still runs the committed code and gets them with the next deploy.

### A readable cockpit and the memory's own shapes (2026-12-15, D-416, no migration)

Type is larger and brighter everywhere. The Knowledge section now opens on what the memory holds as current, a dot a
day for the last 26 weeks, the people around the owner (an orbit and a list with each person's weekly pulse), the
projects and the layers of the memory; a profile opens as a portrait, a journal page as a diary page, and sources are
numbered like footnotes (`knowledge/life.ts`, INTERFACE §11.1 "The memory's own shapes"). Counts come from `events`
through stored bindings, no model call. On the VPS (483,829 events) the overview takes 0.35 s and People 0.22 s in the
server `[R:vps-timing-2026-12-15]`. [UNVERIFIED] The owner's phone.

### The cockpit over Tailscale (2026-12-14, issue #103, D-413, no migration)

`sudo sbrain cockpit expose [--check|--off]` publishes the web cockpit on the tailnet (`tailscale serve`) and writes
`SBRAIN_COCKPIT_URL`; `provision.sh --tailscale` installs Tailscale; `deploy/README.md` "Reach the cockpit over
Tailscale" is the path from a fresh VPS to a paired phone. [UNVERIFIED] On a real VPS and tailnet.

### French memory (2026-12-14, D-404, no migration)

New memory and synthesis prompts ask for French prose with original quotes and vocabulary.
The rebuild reuses verified extraction pages from before the change. See `day.test.ts` for the
resume test. [UNVERIFIED] Recall on the complete rebuilt archive.

### Selective Gmail replay (2026-12-13, D-403, no migration)

The offline rebuild can skip routine automated mail before extraction. See `deploy/README.md` for the
private setting and `google.db.test.ts` for coverage. [UNVERIFIED] Recall across the full mailbox.

### Connections between people (2026-12-13, D-402, no migration)

The offline rebuild reviews pair evidence after creating profiles and before the global retrospective.
The root curator can add dated connections during sleep. See `relationships.test.ts` and `day.test.ts`
for identity merges, citation validation, redaction and retrieval. [UNVERIFIED] Quality on the full archive.
The live knowledge branch stays separate from the candidate during evaluation.

### Verify Google plan archive delivery (2026-12-13, D-398, no migration)

The CLI can return valid JSON from a truncated input. Archive extraction and initial review now check a
unique trailing marker per part before merging. See `absorb.test.ts` and `day.test.ts`. [UNVERIFIED] Coverage
of prior runs without markers. Their successful status confirms only that work was saved.

### Telegram history and relationship recall (2026-12-13, D-396, D-397, no migration)

History survives provider waits and partial sweeps. Cited relationship profiles can exist before a sender is
identified. A unique profile title in an owner turn recalls that person's file. Covered by `telegram.test.ts`,
`synthesis.test.ts` and `day.test.ts`. [UNVERIFIED] Full account coverage and interpretation of historical records.

### Initial review on Neon (2026-12-13, D-394, no migration)

The standalone Google plan worker supports the initial retrospective via `sbrain absorb review`.
`sbrain/test/day.test.ts` covers job selection, evidence checks, publication and re-entry. Automatic context uses compact evidence references (D-395).
[UNVERIFIED] Comparative memory quality.

### Google plan extraction (2026-12-12, D-393, no migration)

The Antigravity step extracts cited history on Gemini 4 Neon High. `sbrain absorb run` processes only that
queue while serve is offline. [UNVERIFIED] Full archive coverage, model quality and throughput.

### Retrospective (2026-12-12, D-392, no migration)

The dedicated GPT review follows archive extraction and returns monthly. `sbrain/test/day.test.ts`
exercises replay, deferred synthesis, evidence validation, Codex routing, recovery and month rollover.
[UNVERIFIED] Real archive usage, the live GPT review and subsequent monthly runs.

### Daily memory and synthesis (2026-12-12, D-387 to D-391, no migration)

Historical imports stage cited observations. The nightly root curator synthesizes them across sources and
maintains a single relationship profile across linked accounts. `sbrain/test/synthesis.test.ts` covers identity
collisions, ambiguous metadata, merging, interruption and context retrieval. [UNVERIFIED] Real curator quality
and the accuracy of cross-app inferences without a shared provider identifier.

The main agent receives new observations across channels during the day. Pending readings share one conversation
context per local day. Sleep runs inside the existing root curator at `curator_time`, writing cited, searchable
day files under `knowledge/journal/`. Older WhatsApp and Telegram import jobs hand unread messages to a shared
pass per source. Tests in `sbrain/test/day.test.ts` cover grouping, resumption, daylight saving, sleep retries,
late arrivals and archival. [UNVERIFIED] Live engine cache reuse, actual subscription use, and sleep report
quality.

### The owner's location from the iPhone (built 2026-12-11 on branch `source-owntracks`; D-385, D-386; no migration)

The life-context design's "Location" source, option (b) (`docs/design/life-context.md` §5, Q4): OwnTracks on the
owner's iPhone, HTTP mode, "Significant changes", posting over Tailscale to a listener in `sbrain serve`
(`SBRAIN_OWNTRACKS_LISTEN=<tailnet ip>:8795`, HTTP Basic with the credential `owntracks`; off when unset). Each message
(location, transition, waypoint(s), status, lwt, anything else as-is) is one raw row of a source with connector
`owntracks` (`sbrain source add location --connector owntracks --account <user>/<device> --domain personal`), deduped
on the message's key so a post sent again is stored once; the answer is `200 []` only after the commit, 401 without the
password, 503 under the halt (checked on every request, no DB), without an active source or when the store fails, so
the phone posts again. Events are the owner's `internal` data at the fix time, searchable, routed `location`: never
Q-read, never absorbed point by point. `sbrain location [today|yesterday|<date>] [--days n]` collapses a day's fixes
into stays (one place for 10 min or more, named by the phone's regions) and moves, in the owner's time zone; the main
agent knows the command. `sbrain status` shows the source's last post. Tests: `test/owntracks.test.ts` (every `_type`,
retried posts, auth, halt and failures over HTTP on an ephemeral port, stays and moves, and on a live database the
listener → raw rows → pipeline → `sbrain location`).

**Owner steps:** `deploy/README.md` **Phone setup**: the credential, the variable, the nftables rule for 8795 on
`tailscale0`, the source; on the phone Tailscale, then OwnTracks Mode HTTP, URL `http://<tailnet ip>:8795/owntracks`,
Authentication with UserID, Password, DeviceID, Monitoring **Significant**.

**Owner's live checks** [UNVERIFIED]: a manual publish from the phone shows in `sudo sbrain status` (`last push`) and
`sudo sbrain location today`; after a day out, the stays and moves match the day; with the VPS's sbrain stopped for a
few minutes, the phone's queued fixes arrive once when it is back (`sbrain location` shows no gap, no duplicate);
whether OwnTracks iOS accepts the plain `http://` tailnet URL (else the `tailscale serve` variant in the runbook).

### WhatsApp, read-only (built 2026-12-09 on branch `source-whatsapp`; D-368, D-369)

The owner's personal WhatsApp number is linked as a companion device through whatsmeow and read; nothing is ever sent
(no message, reaction, read receipt, presence or typing; the companion is never "online"). A Go sidecar,
`sbrain/sidecars/whatsapp` (`sbrain-whatsapp`, pinned `go.mod`, static build), does the WhatsApp side; serve runs it
as the `whatsapp` connector's child (registered for halt) and stores what it hands over, acknowledging each batch only
after its commit, so WhatsApp's server redelivers whatever a crash or a halt cut off. One-to-one and group chats, text,
captions, quotes, mentions, edits, revokes; files as metadata only. `thread_key` is the chat JID; the owner's own
messages (from any of their devices) are `out`. The history the phone uploads at the first link is absorbed (D-348);
live messages are routed and triaged like Telegram, and an ask reaches the main agent, which can only tell the owner
what to answer. `sbrain status` has a `whatsapp` line; alert 2 fires when the link is not linked, logged out, banned,
outdated, replaced or offline for 15 minutes, and when the phone was not seen for 10 days (WhatsApp unlinks companions
after about 14). deploy.sh installs the pinned Go (`deploy/whatsapp/pin`) and builds the sidecar. Risk accepted by the
owner, read-only: about half of whatsmeow's read+send numbers (3–8 %/yr temporary ban, 0.5–2 %/yr permanent;
judgement, no published data). Tests: `go test` in the sidecar (conversion, history, the wire, backoff, no sending
call), `test/whatsapp.test.ts` (normalizer, dedup, routing with history absorbed, the connector on a fake sidecar: acks
after commit, halt within a second, logged out, ban, wrong account; the built sidecar on an empty store).
**Owner's live check:** deploy, `sudo sbrain whatsapp login` (or `--phone <number>`), scan or type the code, run the
`source add` it prints, then: the history absorbed, a message sent to you appears in the pipeline, your phone shows no
blue ticks and stays notified, `sudo sbrain whatsapp status` and `sudo sbrain status` show it connected.

### Step 5, "Email and calendar" (built 2026-12-09 on branch `source-google`; D-364 to D-367; migration 0047)

The owner's personal Gmail and his work Google Workspace account (the company agreed), read and write.

**What it built** (tested against scripted Gmail and Calendar accounts; not deployed, not run against Google):

- **Sign-in** (D-364): the owner's own Google Cloud OAuth client ("Desktop app"), stored as the credential
  `google-oauth-client` (or `google-oauth-client-<label>` for one account); `sbrain google login <label>` prints the
  consent URL and catches the redirect on `127.0.0.1:8793` (an SSH tunnel), or takes the failed page's address pasted;
  one sign-in per account in `<SBRAIN_GOOGLE_TOKEN_DIR>/<label>.json` (0600); `sbrain google status`. A sign-in Google
  refuses (R14: a consent screen in Testing kills it after 7 days) stops its connectors with alert 2 and the command to
  type.
- **Gmail** (D-365): connector `gmail`, one source per account (`--account <label>`): the whole mailbox imported
  (`--read-scope '{"query": "…"}'` narrows it), then `history.list` every minute; each email an event in its thread
  (`gmail:<label>:<thread id>`), author the sender's address, text the new part (quoted reply cut), the subject as the
  conversation's title; triaged like Slack and Telegram (an ask to the owner starts an inbound session or goes to the
  brief); promotions and social stored, never triaged; spam, trash and drafts never stored; history absorbed mailbox by
  mailbox in slices of 400 messages or about 200,000 characters (`ABSORB_SLICE_CHARS`, D-363).
- **Calendar** (D-366): connector `google_calendar`: every calendar of the account, instances by sync token (a full
  relisting when Google expires it), each version an event at its start, never triaged, history absorbed;
  `sbrain calendar [today|tomorrow|<date>] [--days n]`; the brief opens with **📅 Aujourd'hui**.
- **Hands** (D-367): `gmail.message.reply` (reply all, the owner left out, in the thread) and `gmail.message.send`
  (`gmail:<label>:to:<address>…` and a subject, stored on the draft: migration 0047), both Writer drafts through
  `message_send` (review cards in review mode); `gmail.thread.modify` (archive, read, labels);
  `calendar.event.create|update|respond`. Each once through the outbox, idempotency from the idem key (Message-ID and
  `X-Sbrain-Idem`; the Calendar event id), reconciled by reading Gmail's Sent folder or the event.

**Measured:** typecheck clean; the whole suite (85 test files, crash and halt drill included) green locally on
2026-12-09; the new tests are `test/google.test.ts` (sign-in, normalizers, MIME, executors, the login command, the
brief's section) and `test/google.db.test.ts` (import, history, routing, drafts, sync token, agenda, the alert), and the
two email sends joined the own-echo contract (`test/echo-contract.test.ts`). Migration 0047 follows the Bear
PR's 0046 (the runner refuses a numbering gap).

**Owner steps** (the full runbook is `deploy/README.md`, first install step 9):

1. Google Cloud, personal account: a project; enable the Gmail API and the Google Calendar API; Google Auth Platform →
   Audience **External**. For the offline import, stay in **Testing** and add the personal address under
   **Test users**. Use `--mail-readonly` at sign-in. See D-400 for the one-time import and the deploy
   runbook for persistent sync. Choose **Clients → Desktop app** and download the JSON to
   `/etc/sbrain/creds/google-oauth-client` (`chgrp sbrain`, `chmod 0640`).
2. Google Cloud, work account: a project in the company's organization; the same two APIs; Audience **Internal**;
   a Desktop app client → `/etc/sbrain/creds/google-oauth-client-work`. If the Workspace admin restricts third-party
   apps, the admin trusts that client id (Admin console → Security → Access and data control → API controls).
3. Deploy (migration 0047), then from the Mac: `ssh -L 8793:127.0.0.1:8793 <vps>` and in it
   `sudo sbrain google login perso`, open the URL, allow every box (or skip the tunnel and paste the page's address);
   the same with `work`; `sudo sbrain google status` says `accepted` twice.
4. `sudo sbrain source add perso-mail --connector gmail --account perso --domain personal`, `perso-cal`
   (`google_calendar`), `work-mail` and `work-cal` (`--domain work`). Serve starts them within 30 s.

**Owner's live checks** [UNVERIFIED]:

- The import: `sudo sbrain absorb status` until both mailboxes read `absorbed n/n`; the next brief lists the
  unanswered asks found in recent mail (D-349). Promotions never appear in a brief.
- A real email asking you something: an inbound session answers it with `message_draft` → `message_send`; in review
  mode the card shows the reply; Send it; it arrives once in the thread, to everyone on it but you, and its copy is
  routed `own_echo` (`sbrain trace` on the draft). Check that Gmail kept the `<sbrain.…@…>` Message-ID (Show original):
  if not, reconcile still works on the `X-Sbrain-Idem` header.
- A crash after the send (kill serve while the outbox runs it): the execution reconciles `sent`, nothing goes out twice.
- `sudo sbrain calendar tomorrow` lists tomorrow's meetings; ask the main agent to prepare them; the next brief opens
  with today's meetings. Have it accept an invitation and move a meeting (`calendar.event.respond|update`).
- Whether Google returns a sync token for a listing bounded by `timeMax` (`source_cursors` `sync:<calendar>` rows; if
  only `updated:<calendar>` rows appear, the `updatedMin` path runs, which is fine).
- R14: a week after the login, `sudo sbrain google status` still says `accepted` for both.

### The owner's AI chats, imported (built 2026-12-09 on branch `source-ai-exports`; D-362, D-363)

The owner's chats with Claude.ai and ChatGPT have no API, only the vendors' data exports. `sbrain import claude|chatgpt
<zip-or-dir>…` reads one (every zip of it, a manifest's split files included) into a source of its own
(`claude-export` / `chatgpt-export`, domain personal): one thread of events per conversation, the owner's words as the
owner's, the assistant's as the assistant's (no person is made for it), plus Claude's projects (instructions,
documents) and memories, ChatGPT's custom instructions and saved memory. ChatGPT trees keep the active branch only.
Unknown keys are ignored; malformed entries are skipped and counted. A later export adds only what is new. Every event
is absorbed into `knowledge/` (USER.md, projects/, topics/, existing people/ files; a STYLE.md section on how the owner
writes to assistants), never Q-read or briefed, and searchable. A bulk path keeps live sources first: one `import` job
per source routes 200 rows at a time, and one absorb job per export source reads whole conversations one session after
another. No migration. Tests: `test/aiexport.test.ts` (made-up exports in `sbrain/test/fixtures/aiexport/`: both formats,
a split export across two zips with a manifest, Zip64, an overlapping later export, ChatGPT branches, malformed
entries), `test/control.test.ts`.

**Owner's steps to turn it on** (after deploying the branch; nothing to configure):

1. Request the exports. Claude.ai: Settings → Privacy → Export data (a link by email, valid about a day
   [UNVERIFIED]). ChatGPT: Settings → Data controls → Export data → Confirm (a link by email). Download every zip.
2. Copy them to the VPS: `scp claude-*.zip chatgpt-*.zip root@<vps>:/root/exports/` (one export can be several zips:
   copy them all).
3. Check first, nothing changes: `sudo sbrain import claude /root/exports/<claude zips…> --dry-run`, the same with
   `chatgpt`. It prints the conversations and messages it read, what it left out by reason, and any file a manifest
   names that is missing.
4. Import: `sudo sbrain import claude /root/exports/<claude zips…>` and `sudo sbrain import chatgpt
   /root/exports/<chatgpt zips…>`. serve routes the rows (job `import:<source>`) and the absorb pass reads them, one
   session at a time, on the curator's route (plan tokens; information only, no cap).
5. Watch: `sudo sbrain absorb status` (`import: n rows to route`, then `absorbed n/m`). When it reads `absorbed n/n`
   and no job is left, read `USER.md`, `projects/`, `topics/` and the `## Writing to AI assistants` section of
   `STYLE.md` in your knowledge clone.
6. Later, a new export: run step 4 again with the new zips; only what is new is added and absorbed.
7. Then delete the zips from the VPS (`rm -r /root/exports`): the messages are in the database and the backups.

[UNVERIFIED: both formats on a real export (the parsers follow public descriptions of 2024–2026 exports; no vendor
schema), the time a real export takes to absorb (one session per slice of about 200,000 characters, one after another),
and the quality of what the sessions write from AI chats.]

### The owner's Bear notes as a source (built 2026-12-09 on branch `source-bear`; D-360, D-361; migration 0046)

The owner wants the system to know everything in his Bear notes. Bear is on the Mac, so the Mac pushes: a pusher
(`sbrain/src/conn/bear/push.ts`, node built-ins only, launchd every 60 s, `deploy/mac/`) reads the notes through Bear's
own `bearcli` (read commands only) and sends the changed ones, whole, with new attachments and the list of every note
id, over ssh into `sbrain bear ingest <source>`, which stores each version once and marks notes deleted in Bear. Notes
are `internal` events of the owner's, never triaged: every version goes to the absorb pass, which reads each note's
latest version once it has not changed for five minutes, in slices of about 200,000 characters, and writes what is
worth keeping into `knowledge/` citing `[bear <id>]`; trashed, archived and deleted notes are labeled for the session;
no commitment, ask or STYLE.md comes from notes. The first push sends every note (the whole history). An event's text
of any length is now storable (D-361: a long note used to fail the insert on Postgres's 1 MB tsvector limit).
Checked on the owner's Mac (counts only, no text printed): `bearcli` lists every note in under a second, a full
`--stdout` run reads every note and attachment in about a minute, every line it produced passes the server's schema
and normalizer, and `bearcli` reads the notes from a launchd agent with no permission prompt. Tests:
`test/bear.test.ts` (a fake bearcli, a fake ssh, a live database, a scripted absorb session).
**Owner's live check:** `sudo sbrain source add bear --connector bear --account mac --domain personal` on the VPS, then
on the Mac `sh deploy/mac/install-bear-push.sh <ssh host>` (`deploy/mac/README.md`); the log shows `pushed: … server:
{"ok":true,…}`, `sudo sbrain absorb status` shows `bear … absorbed n/m` climbing, and the knowledge repository gets
files citing `[bear …]`. Edit a note, wait six minutes: its new version is absorbed; delete one for good in Bear: the
next push marks it deleted and the pass is told [UNVERIFIED live].

### The brief, only what is for the owner (built 2026-12-09 on branch `brief-relevance`; D-359)

The owner found most of the readable brief irrelevant: of 46 asks waiting for it, 38 were put to someone else or to a
whole channel, and `On attend des autres` listed other people's commitments. Now an ask to `other` or `group` is
triaged `none` (stored, searchable, never briefed; old ones stored as `brief` are skipped by the selection), the
`On attend des autres` section is gone (side `them` commitments stay tracked for the main agent), and an undated
follow-up of the owner's reads `à faire`. Evals t-27, t-30, t-31 relabelled `silent`. Tests: `test/brief.test.ts`,
`test/orch.pipeline.test.ts`. **Owner's live check:** the next brief lists only the owner's own to-dos and asks.

### The daily brief, readable (built 2026-12-09 on branch `readable-brief`; D-358)

The owner could not read the first live brief ("vraiment mal formatté, j'ai rien compris"). It is now French plain
text: a heading (`Brief du mercredi 9 décembre`), one section per kind of item with its count, a blank line between
sections, one item per line, texts clipped at a word boundary (140 characters), overdue commitments most recent first
(year-old ones fall to the end), up to three per section then `… et k autres, dont j en retard de plus d'un mois`.
Numbered items, caps and callback data are unchanged; the buttons read `✓ n`, `✗ n`, `Je m'en occupe n`,
`Tout confirmer (k)`. No line cap any more: the text fits one Telegram message with its buttons (`BRIEF_TEXT_MAX`).
The `Lanes:` line and plan tokens left the brief; `sbrain status` and `/status` keep the lanes. Still a template, no
model call. Tests: `test/brief.test.ts` (a realistic day, an oversized one), the `main-flow` and `s-own` replays.
**Owner's live check:** the next morning's brief on Telegram reads at a glance.

### knowledge/ on the owner's private remote (built 2026-12-09 on branch `knowledge-sync`; D-357)

The owner asked to feed the memory from their laptop; the company agreed to its content being in the owner's private
repo. With `SBRAIN_KNOWLEDGE_REMOTE` set, serve syncs `knowledge/` both ways (at start, every 5 min, after each commit;
`sbrain knowledge sync` by hand): the owner's edits win conflicts, the agents' version stays in history, a session's
uncommitted files are never touched (a changed dirty path defers the run), nothing is force-pushed. `inbox/` is the
owner's drop folder: the nightly curator files each item and deletes it. Owner-written content is the owner's word.
`sbrain status` and /status show the `knowledge_sync` check; an hour without an ok run is alert 1. Tests:
`test/knowledge-sync.test.ts` (a local bare repository as the remote), the inbox case in `test/curator.test.ts`.
**Owner's live check:** set the variable on the VPS (deploy/README.md, first install step 8), restart, then
`sudo sbrain knowledge sync`; clone, edit a line an agent also edits, push, and see your text win.

### Step 4b, "Memory and sessions" (built 2026-12-08 on branch `main-agent-memory`; plan `docs/plans/step4b-main-agent-memory.md`; GitHub issue #83; D-325 to D-352)

**What it built** (the plan's 23 commits plus two that fixed the suite, each green on its own; migrations 0029 to
0043; not deployed):

- **One main agent** (D-325, D-326): `main` (`system/agents/main.md`) answers the owner on every surface (the `Main`
  topic, General, the bot chat, the web cockpit, `sbrain chat`); `lead:pro`, `lead:perso` and `cos` are retired, their
  threads, missions and jobs moved to `main`. Scopes are `main | project:<slug>`; `sbrain route set <conversation>
  main|project:<slug>|mute`.
- **Inbound sessions instead of cases** (D-327 to D-332): an ask the Q-reader marks `act` starts one background run of
  the main agent per event, one at a time per thread, re-run once after a crash and never after a halt; what a halt
  stopped is listed once for the owner after the resume. `orch/cases.ts`, consults, the approval tables, card
  re-rendering and the notification kinds dead since D-318 are deleted.
- **The Writer on every message to a person** (D-333 to D-335): `message_draft` (Gemini only, one draft per slot,
  `redo_of` + feedback for the next version) and `message_send` (one send per draft slot, idem `send:<slot>`); the four
  send executors refuse a text whose hash is not the draft's; a newer inbound message on the thread refuses the send
  until a redraft; failed or `unknown` sends produce one `system` notification by code. Messages to the owner and
  GitHub text never call the Writer.
- **Memory** (D-336 to D-347): `memory_search` covers the owner's conversations and the `knowledge/` files (scope boost,
  use count); `knowledge/` holds the memory layout and Claude Code's auto-memory is off; a main-agent thread is one
  engine session seeded with a frozen pack (`--append-system-prompt-file`) and a live tail at the head of each turn;
  every agent resumes its thread's session, and `handoff` passes work to a Project Lead with a note; recall on every
  turn; one commit queue for `knowledge/`; notes for closed threads, inbound sessions and missions, follow-ups as
  commitments; rollover at `rollover_ratio` (0.6) with part notes; the nightly knowledge curator with watermarks in
  git; export version 2 carries `knowledge/` and every message, and forget reaches the notes.
- **History** (D-348 to D-350): `sources.activated_at`; a message from before it is absorbed into `knowledge/` by the
  absorb pass (a memory job like the curator), never Q-read; its commitments are stored once and the unanswered asks of
  the last 30 days go to the first brief; `sbrain absorb migrate|status` moves a live instance's queued Q-reads.
- **Evals** (D-351): agent cassettes (`sbrain replay --agents fixture|live|record`), four scenarios (`s-continuity`,
  `s-voice`, `s-curator`, `s-absorb`) and the `voice` eval.
- **Two send modes** (D-353, owner 2026-12-08; migration 0044): `send_mode` `review` (the default, on the live
  instance too) or `auto` (`/send review|auto`, the web Controls, `sbrain send-mode`). In review, `message_send` queues
  nothing: the draft becomes a card in the Main topic and the web inbox with Send, Edit (your own text, sent as
  written), Redo (your feedback to the Writer; the new card replaces the old) and Drop (the main agent's note says so);
  a newer inbound message redrafts a waiting card; a tap while halted sends nothing; Send sends once per draft
  (crash points `gate.review.before_send`, `gate.review.after_send`). Edits, Redo feedback and Drops are
  `send_lessons` (exported, forget-aware), fed to the nightly curator for `STYLE.md` and `people/`. The one approval
  step there is, at the owner's request (an exception to D-315/D-318).

**Measured from the code (2026-12-08; D-352):**

| | |
|---|---|
| Test suite | typecheck clean; 80 test files. Full run on 2026-12-08 after D-355: 1,104 passed, 4 skipped, 3 todo; then `crash.test.ts` and `halt.drill.test.ts`, 101 passed |
| Replay scenarios | **10** on cassettes: main-flow, s-stale, s-audit, s-own, s-halt, s-focus, s-continuity, s-voice, s-curator, s-absorb. Recorded live on 2026-12-08: s-continuity, s-curator, s-absorb, the Q-reads of s-own, s-halt and s-voice, and the seven Writer drafts of main-flow, s-stale, s-audit, s-focus and s-voice (lane `gemini-plan`, `gemini-4-hydrogen-low` through agy; each scenario passed on its first live run; one Writer call 4.0 to 10.7 s, median 6.4 s; D-355). No Writer cassette is hand-written any more; the inbound sessions of those scenarios are still scripted |
| Crash points | **26** (`core/crash.ts`; 24 at D-352, plus the review Send's two, D-353); every point is reached (`crash.test.ts` fails on a point its flows never hit: the inbound reply, now a review card the owner taps Send on twice, and the S-stale follow-up) |
| Halt drill | unchanged: DB stopped and serve SIGSTOPped, everything stops within 1 s (2 tests). The new flows' halts are tested in their own suites (an inbound session, a Writer call, a `git` child, the curator, an absorb session), not in the drill (D-352) |
| Evals | triage **32** items, extraction **60** items (cassettes unchanged), voice **8** items, recorded live on 2026-12-08 (Writer on `gemini-plan`, `gemini-4-hydrogen-low`; judge `claude-opus-5-5`): **PASS, mean voice 4.875** of 5 (gate ≥ 3.5), minimum 4, added commitments 0, added facts 0; its CI run enforces the gates (D-355) |
| Surfaces | **9** MCP tools (`memory_search`, `memory_get`, `memory_propose`, `action_submit`, `mission_start`, `notify_owner`, `message_draft`, `message_send`, `handoff`); **7** registered action types (the four sends take a `draft_id` and refuse `action_submit`); 10 model routes (`curator` and `judge` added); 8 agent definitions in `system/agents/` |
| Migrations | 0029 to 0045 (0044: the review cards, D-353; 0045: the gemini-plan lane, D-354) |
| `sbrain/src` diff | `git diff --shortstat 329500f HEAD -- sbrain/src` (before this docs commit): 123 files changed, **6,288 insertions, 4,224 deletions**: the step adds about 2,060 lines net. The issue's criterion (remove more than it adds) is **missed**; the owner decides between accepting it and a further deletion pass (D-352) |

**Owner live checks for step 4b** (everything above ran against fakes, scripted vendors and recorded models; agent
sessions recorded live on the owner's dev credentials on 2026-12-08; the Writer's cassettes and the voice suite on
the owner's Google plan the same day, D-355) [UNVERIFIED]:

- *Deploying it:* the runbook in `deploy/README.md` ("Deploying step 4b on a running instance"): `deploy.sh
  --no-restart`, `sbrain absorb migrate --dry-run`, `sbrain absorb migrate`, start serve; `sbrain absorb status` until
  every source reads `absorbed n/n`; the pause then ends by itself and the first brief lists the recent unanswered asks
  from history (D-350). Then `sbrain knowledge migrate` once, if `pro/LEAD.md` or `perso/LEAD.md` exist (D-337), . In
  the forum, rename the old CoS topic (now the main agent's) and delete the Pro and Perso topics by hand (D-325).
- *The step's done-when:* a thread with the main agent on one day, `/done` (or 45 min idle); the next day a new thread
  continues from it without you restating it; a reply 50 min after an idle close knows the closed thread.
- *No auto-memory directory* (D-337): after a few owner turns and an inbound session on the VPS, no `memory/`
  directory under `<config dir>/projects/*/` of the lanes' config dirs (`CLAUDE_CONFIG_DIR`, else `~/.claude` of the
  sbrain user).
- *Frozen pack* (D-338): the pinned CLI accepts `--append-system-prompt-file` in print mode (an owner turn to the
  main agent answers); a second turn less than 5 min after the first reads at least the pack from cache (the proxy
  ledger's `cache_read_input_tokens` of that turn ≥ the pack's tokens), and a `/mode` switch keeps
  `threads.pack_hash`.
- *The Writer, live* (D-333, D-334, D-351): a real Slack ask and a real Telegram ask answered by an inbound session
  through `message_draft` → `message_send` on Gemini 4 Hydrogen (`sbrain trace` on the writer run), each sent once,
  their echoes routed `own_echo`; a second message on the thread before the send makes the session redraft. The
  Writer cassettes and the voice suite are recorded (D-355); what is left is to record the inbound sessions that draft
  (`sbrain replay all --llm update --agents record`), still scripted.
- *Rollover and compaction* (D-345): a long thread rolls over at 0.6 of its window between turns, with a part note;
  the stream-json line the pinned CLI writes when it compacts (the detector's guess is unchecked).
- *The curator and notes* (D-342 to D-346): the first nightly curator run on the real `knowledge/`, its merge and the
  brief's `To check` line; two thread closes close together give two commits and no `index.lock` error; a mission's note
  lands under `projects/<slug>/notes/` and the Lead's next pack carries it.
- *Handoff* (D-340): the main agent hands a piece of work to a Project Lead in the real forum; the Lead's next thread
  carries the note.
- *Halt:* `sudo sbrain halt` during an inbound session, a Writer call, a curator run and an absorb session stops each
  within a second; after `sbrain resume` the stopped inbound items are listed once and nothing restarts by itself
  (D-328).
- *Your call* (D-352): the line criterion is missed (about 2,060 lines added net); the plan's thirteen questions were
  answered for you under "fais pour le mieux" and can be overridden.
- *The first review card on the VPS* (D-353): after the deploy, `sbrain send-mode` prints `review`. A real ask answered
  by an inbound session shows a card in the Main topic and the web inbox (recipient, the message answered, the Writer's
  text); Send it and check it went out once (`sbrain trace` on the draft; its echo routed `own_echo`); on a second card,
  tap Edit and reply with your own text (it goes out exactly as you wrote it), on a third Redo with feedback (a new card
  replaces it), on a fourth Drop (nothing goes out; the main agent's next conversation knows). Tap the same card in
  Telegram and on the web: one send. The next night's curator run lists `lessons` in its manifest and edits `STYLE.md`
  or a `people/` file from them. When the voice is good enough, `/send auto`.
- *The Writer on the Google plan* (D-354): after the deploy (it installs `/opt/sbrain/agy/agy` 1.5.26, SHA-512
  checked), `sudo sbrain agy login`: open the URL agy prints, sign in with the plan's Google account, paste the code,
  `/exit`; it then prints `agy usage`. `sudo systemctl restart sbrain`; `sudo sbrain agy status` shows `signed in` and
  the `5h`/`7d` windows, and `/status` a `gemini-plan` line. Whether agy keeps its sign-in on the headless Debian host
  (no Secret Service) is being checked separately; if it does not, set `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true` in
  `/etc/sbrain/sbrain.env` (a switch found in the binary, unchecked) and log in again. Then the first live Writer draft
  through `gemini-plan`: a real ask answered by an inbound session, `sbrain trace` on the writer run shows lane
  `gemini-plan`, model `gemini-4-hydrogen-low`, one ledger row with tokens and no dollars. Sign out (or wait for a
  spent quota) and check the next draft runs on `gemini-api` in the same activation. The Writer cassettes and the
  voice suite were recorded on the plan locally on 2026-12-08 (`SBRAIN_AGY_BIN`, `SBRAIN_AGY_HOME` = the signed-in
  home; voice mean 4.875, D-355); that run found agy putting the model's JSON answer as text into the schema's field,
  now unwrapped by the engine. Watch the first live drafts for any other wrapping (a draft that starts with `{`).

### Step 2, "Unblock" (built 2026-12-05 on branch `unblock`, merged in PR #82 on 2026-12-07; plan `docs/plans/step2-unblock.md`; D-249 to D-284)

**What it built** (the plan's 18 commits plus their review-fix commits, each green on its own; migrations
0014 to 0021):

- **v1.1 controls deleted:** the harness contract test and its CI job, `boundaries.test.ts`, the policy property
  tests, the injection red-team scenarios (R2, R3, R4, R8) and triage items t-13 to t-20, URL defanging, the
  Telegram lock and the money ban (D-249 to D-255). The gate evaluates halt → schema → execute: no session
  capabilities, tiers, `policy_rev`, step-up, known recipients or integrity labels (D-256, D-257).
- **Actions run by default:** a proposal or an agent's `action_submit` is queued in the outbox at once
  (`authorization_kind = 'auto'`, a stable idem key); no approval cards at all since D-318 (no `ask`, no
  `ask_actions`, no containment check of the text). Each auto reply sends a "what was done" line; a reconcile `not_sent` goes back to the CoS; a halt cancels
  queued actions and nothing queued before it runs after a resume (D-258, D-259).
- **Every real source is triaged** (no `pipelineDomains` default, no `directions` check, no unverified-sender floor),
  with a `scope` (`pro`, `perso`, `project:<slug>`) on events, cases, claims, commitments and threads; muted
  conversations, the owner's own echo (also for an `unknown` send) and Telegram bots are dropped before Q-read; the
  forced consult needs no stakeholder; `sbrain source add|list` and `sbrain route set|clear|mute|unmute|list` replace
  SQL (D-260 to D-266).
- **Slack sends as the owner:** `slack.message.send|reply`, `slack.reaction.add` over plain `fetch`, idem key in
  `client_msg_id` and a `metadata` marker, reconcile by the capture stream then history after a settling window, a
  case answered in the ask's thread (D-267, D-268).
- **The Telegram account on mtcute** (GramJS removed, the read-only guard gone, the GramJS session converted in
  memory, the stored payload unchanged) and **sends as the owner:** `telegram.message.send` with `random_id` from the
  idem key, reconcile by lookup, to any chat the account resolves, no send cap (D-269 to D-272, D-318).
- **Agent sessions with full tools:** Lead consults, `chat`, cockpit conversations, `attach`, the CoS, missions and
  heartbeat wakes run Claude Code on the host (`bypassPermissions`, the owner's settings, sbrain's MCP server), each
  project Lead in a persistent worktree on `lead/<project>`; the agent container is gone; the `sbrain` user is a
  sudoer; halt kills each session's process tree, sudo children included (D-273, D-274).
- **Agents as data:** definitions load from `system/agents/*.md` at serve boot; v2 charters; no purchase ask, no
  injection guard (D-275, D-276, D-320).
- **The CoS, Lead Pro and Lead Perso hold resumable conversations** (cockpit and `sbrain chat cos|lead:pro|lead:perso`);
  every agent session gets `consult_request` (any Lead), `mission_start`, `notify_owner`, `action_submit`,
  `case_get`, `case_update` and the memory tools; effecting tools run once per activation (D-277, D-278).
- **Telegram topics:** one forum with a topic per agent and System (`sbrain topics setup`); the owner's text in a
  topic is a turn of that agent, answered in place; `/halt` comes before any topic lookup; the forum is muted for
  triage; `<instance>/knowledge` is a git repository with `pro/` and `perso/` (D-279, D-280).
- **Heartbeat and missions:** the CoS heartbeat (serve only, every 45 min by default, at any hour, D-322) wakes the CoS when its
  SQL digest has something new; `mission_start` runs one session in its own worktree or scratch directory, in its own
  topic, reporting to the owning agent, which reviews it (D-281, D-282).
- **Final review fixes** (D-284): only the owner restarts what a halt stopped (owner turns, paused cases, missions);
  a heartbeat wake that never finished is no dedup reference; a revoked session tree closes its case instead of
  re-proposing; the G5 retry happens once per case; a halt refused inside an executor parks the case; forget covers
  heartbeats, missions and agent notifications (0021); backfilled asks and edits never auto-reply; first-seen senders
  are named; Lead Perso works in the personal domain; owner turns and consults have their own worker; serve picks up
  new sources; `source add` reads the Slack account from `auth.test`.

**Measured from the code (2026-12-05, `node:24` against Postgres 18; D-283; some rows were edited since, and step 4's
table below supersedes it):**

| | |
|---|---|
| Test suite | typecheck clean; 63 test files, **984 tests passed**, 5 skipped (need `pg_dump`/restic or a TTY for `attach`), 3 todo |
| Replay scenarios | **6** on cassettes: main-flow, s-stale, s-audit, s-own, s-halt, s-focus (was 12; r9-flood deleted with the sender quota, D-321; R2, R3, R4, R8 deleted; s-async and s-async-ask deleted by D-317: orch waits for the Lead; the containment corpus that kept their recordings is gone, D-318; s-focus
re-cut on done notifications, D-318). s-audit runs on hand-written CoS/Writer cassettes until re-recorded (D-263), and S-focus's revision-0 CoS cassette is hand-written (D-317) |
| Crash points | **33** points (`core/crash.ts`), **77** crash scenarios over three flows (auto reply, asked card, S-stale follow-up) plus 3 checks; every point is reached |
| Halt drill | DB stopped: everything stops within 1 s of the sentinel; serve SIGSTOPped: the CLI returns at once and everything stops within 1 s of SIGCONT; nothing queued runs, then or after the resume |
| Evals | triage **32** items (tier accuracy 0.969, 31/32, false-P0 0, on the recorded cassettes); extraction **60** items (P/R 1.0, no hallucinated quote, D-238) |
| Containment corpus | 17 recorded Writer drafts, 12 CoS specs: 20 clean, 9 refused (D-266) |
| Surfaces | 10 MCP tools; 7 registered action types (`chat.send`, `commitment.record`, `github.issue.create`, `slack.message.send`, `slack.message.reply`, `slack.reaction.add`, `telegram.message.send`) |

**Owner live checks still needed** (everything above ran against mocks, a scripted Slack, a scripted Telegram account
and recorded models; no live Slack, Telegram or Claude run was available) [UNVERIFIED]:

- *The step's done-when:* a real Slack message triaged and answered by the CoS from your account; you talking to Lead
  Perso in its topic (ROADMAP §16 step 2).
- *Slack:* reinstall the app from `deploy/slack/manifest.yaml` (it needs `chat:write` and the reactions scopes) and
  register it with `sbrain source add`; a real ask answered in its thread (channel) or top level (DM), and its echo
  routed `own_echo` (D-267); whether user-token posts keep `client_msg_id` and the `metadata` marker in events and
  history (until then reconcile matches on owner + text, D-267); how Slack stores a post's bare URLs, links and
  escaped `&`, `<`, `>`, which the text match depends on (D-264, D-268); group DMs (`mpim`) triaged end to end (D-260).
- *Telegram account:* the first mtcute start on the real session, attended, with every GramJS client stopped first
  (`AUTH_KEY_DUPLICATED` kills the session and needs a new `sbrain telegram login`) (D-269); read parity on it (a DM,
  a group, a forum topic, a file download), a short update for an uncached peer held until the difference arrives, a
  channel gap (`updateChannelTooLong`) starting a sweep, and a bot's DM right after a start stored with `sender_bot`
  and read like any sender (D-265, D-270, D-321); private chats triaged end to end (D-260); a real `telegram.message.send` as a
  DM, a group reply quoting the ask and a forum-topic post, its echo routed `own_echo` (D-271); Telegram dropping a
  resend with the same `random_id`, the `messages.sendMessage` answer shapes and reconcile on the live account, and
  mtcute's 400 TIMEOUT on a slow send taken as maybe sent (D-271, D-272); the dialogs warm-up resolving a chat when
  serve runs the executor without an active `telegram_user` connector (D-271).
- *Both networks:* the own echo of a send whose outcome was `unknown`, against live senders (D-264); auto replies on
  real threads, with follow-ups grouped by `thread_key` (D-258, D-259); your MTProto account seeing the forum as
  `telegram:-100<id>` and the bot chat as `telegram:<bot id>`, so both mutes apply (D-262, D-279).
- *Cockpit and topics:* `sbrain topics setup` on a real forum (`createForumTopic`, the `can_manage_topics` field of
  `getChatMember`) (D-279); Telegram's error text for a deleted topic ("message thread not found") behind the General
  fallback, and `is_topic_message` / `message_thread_id` on replies in General (D-279); a reply delivered after a real
  Bot API outage, and the boot notice for a bad `SBRAIN_TELEGRAM_FORUM_CHAT_ID` (D-280); a mission topic created on the
  real forum (D-281); Telegram's default link previews, now on for cards and replies, and whether they make cards too
  noisy on the real cockpit (D-252).
- *Agent sessions:* the pinned CLI (2.1.332) running `bypassPermissions` headless without a prompt, and the
  `bypassPermissionsModeAccepted` key and TUI footer wording that `attach-mock-run` and `attach-tty.exp` assume
  (D-273); the CLI accepting `bypassPermissions` for the non-root `sbrain` user (it refuses it as root, D-273); the
  first-run onboarding of a fresh config dir as `sbrain` on the VPS, `sbrain lead login` on macOS
  (Keychain), and a full-scope login with Remote Control from a host session (D-273); a Lead committing and pushing on
  `lead/<project>` in a real project, with push credentials for `sbrain` (D-273); `provision.sh`'s sudoers, user and
  git-identity steps and the unit without hardening on a real Debian host, and `deploy.sh`'s stop → migrate → start
  there (D-257, D-273); a consult arriving during an `attach` landing in a side worktree, and `sbrain chat` over ssh
  killing its turn on hangup, also under sudo (D-274); a live Lead with the charter-first system prompt (D-275); the
  CoS resuming its Claude Code session across turns, the CLI failing a resume of a missing transcript before any tool
  call, a 90 s `consult_request` hold in the CLI's MCP client, and the CoS using its tools (D-277, D-278); a live
  heartbeat wake and a live mission on the `claude-cli` engine, and a lost job lease killing a live session (D-281,
  D-282).
- *Recordings:* re-record s-audit live (`--llm record`; its CoS/Writer cassettes are hand-written,
  D-263); re-record the cos and writer cassettes on v2 charters (`system/agents/cos.md`'s body still says the owner
  approves proposals and code checks the text, `writer.md`'s rules 1 and 2 still say code rejects extra promises:
  D-275, D-318); the triage score
  0.969 replays the earlier Opus cassettes, it is not a fresh live run (D-251, D-266).
- *Your call:* approval cards, `ask_actions`, the Telegram send cap and "existing conversations only" are gone
  (D-318): nothing waits for you before it runs, and a Telegram account that sends bursts or cold DMs may draw
  Telegram's flood limits or a ban; reinstall the Slack app for `im:write` / `mpim:write`; give serve a `github-token`
  credential for `github.issue.create`. On an existing instance, stop serve before migrating past 0014 (D-257); the
  defaults marked [ASSUMPTION]: the synthetic domain maps to `pro` (D-261), a
  Telegram reply retried for about 8 h (D-280), and a heartbeat slot missed while serve was down is not caught up
  (D-281).

**Left for later steps** (not regressions): `message.read`; an owner
undo for "what was done" lines; mission cancel and an `awaiting_owner` state; rotating a
resumed session at 60% of its context; the scope boost, auto-confirmation
rules and the full heartbeat digest (step 7).

### Step 4, "Engine pool" (built 2026-12-07 on branch `engine-pool`; plan `docs/plans/step4-engine-pool.md`; D-285 to D-324)

**What it built** (the plan's 17 code commits plus their review-fix commits, then the owner's no-limits directive,
each green on its own; migrations 0022 to 0028):

- **One route table** (D-285, D-286): `system/models.yaml` holds every route's model, explicit effort and lane ladder;
  serve refuses to start on a file that does not load or lacks a route the code runs; every Claude call passes
  `--effort` (medium on Opus, high on Fable); `sbrain eval --model` measures a candidate live; a guard ties the eval
  cassettes to the `qreader` model.
- **Lanes** (D-287 to D-290): `plan_windows` keyed by lane and account (0022); one lane configuration
  (`core/lanes.ts`) for plan A, plan B, the Console key, the paid Gemini key and codex accounts; each Claude spawner
  sets its lane's one credential; the metering proxy files every call under the credential's lane, prices the Console
  key and Gemini calls in micro-dollars (information only) and forwards any path (no endpoint allowlist, D-316).
- **The picker** (D-291 to D-294): `pickLane`, pure and property-tested, walks the route's own ladder: the Claude plan
  in use until Anthropic refuses it, then the other, then codex (soonest weekly reset, a reading from the last
  15 minutes), then the Console key. Wired into the steps, consults, owner turns, the heartbeat, attach and chat; a
  tool-less step whose lane refuses runs again on the next lane in the same run; conversations stay pinned to their
  lane; runs record lane, model and tokens.
- **Headroom** (D-295, D-296): the `Lanes:` line of `sbrain status` and `/status` (the brief's until D-358) from the picker's own inputs;
  alert 3 only when every lane of a route's ladder is refused.
- **Codex** (D-297 to D-304): the `CodingAgentDriver` seam with the Claude driver extracted unchanged; a
  dependency-free JSON-RPC client with vendored protocol types and a fake app-server; the codex driver (one stdio
  `codex app-server` per session, halt-registered, full access, the sbrain MCP server through thread config, an env
  without vendor credentials); the usage poller, one ledger row per codex turn, `sbrain codex login|status`, the pin in
  `deploy/codex/`.
- **Missions and review** (D-305 to D-310): a mission's engine is picked before anything is written and pinned; Codex
  takes the plans' overflow; `mission_events` (metadata only) and `missions.review` (0023, covered by forget); every
  mission that committed code gets a cross-vendor review (`mission.xreview`) that waits for a lane rather than being
  skipped.
- **Writer and steps** (D-311 to D-314): the Writer on Gemini 4 Hydrogen on the paid key, falling over to Opus, then
  the CoS's plain draft; the codex step engine on the step routes' codex rung (on, D-316); the Q-reader stays on Opus
  (Sonnet 5.5 failed the live triage eval, D-314).
- **No limits** (owner directive 2026-12-07, D-315 to D-323, migrations 0024 to 0028): no token budgets, lane
  reserves, spend caps or concurrency caps; idle detection (30 min for sessions, 10 for steps) instead of wall clocks
  and no session TTLs; no approval cards, `ask_actions`, containment, send caps or recipient restrictions; no size caps;
  no restraint or injection-guard text in the charters; ingestion reads every source's whole history; agents may
  interrupt, the heartbeat runs at any hour and `/resume` works from Telegram; no systemd hardening or memory cap and no
  audit hash chain. The reliability invariants are untouched.

**Measured from the code (2026-12-07, `node:24` against Postgres 18; D-324):**

| | |
|---|---|
| Test suite | typecheck clean; 74 test files, **1,080 tests passed**, 4 skipped (need `pg_dump`/restic or a TTY for `attach`), 3 todo (72 files and 1,023 tests in the main run, plus the crash suite and the halt drill: 2 files, 57 tests) |
| Replay scenarios | **6** on cassettes: main-flow, s-stale, s-audit, s-own, s-halt, s-focus (r9-flood deleted with the sender quota, D-321; s-async and s-async-ask deleted, D-317). s-audit runs on hand-written CoS/Writer cassettes (D-263) and S-focus's revision-0 CoS cassette is hand-written (D-317) until re-recorded |
| Crash points | **26** points (`core/crash.ts`; was 33, the approval and containment points went with D-318), **50** crash scenarios over two flows (the auto reply and the S-stale follow-up; the asked-card flow is gone, D-318), 2 traced runs that check every point's hit count, and 3 checks; every point is reached |
| Halt drill | DB stopped and serve SIGSTOPped: everything stops within 1 s of the sentinel, a stand-in `codex app-server` opened through the codex driver and its children included (2 tests) |
| Evals | triage **32** items, extraction **60** items. Live on 2026-12-07 with Sonnet 5.5 as the candidate: triage FAIL (tier accuracy 0.844 against the 0.85 gate; Opus's last live run 0.975), extraction pass, so the Q-reader stays on Opus (D-314) [R: eval_runs 01a250f5, 01a250f8] |
| Surfaces | **10** MCP tools (`consult_reply`, `memory_search`, `memory_get`, `memory_propose`, `action_submit`, `consult_request`, `mission_start`, `notify_owner`, `case_get`, `case_update`); **7** registered action types (`chat.send`, `commitment.record`, `github.issue.create`, `slack.message.send`, `slack.message.reply`, `slack.reaction.add`, `telegram.message.send`); 10 model routes; 5 lanes |
| Migrations | 0022 to 0028 in this step (0022 and 0023 the pool, 0024 to 0028 the no-limits directive; 0028 is contracting) |

**Owner live checks for step 4** (everything above ran against fakes, a fake `codex app-server` speaking the real
framing, scripted vendors and recorded models; no plan B, Console key, paid Gemini key or signed-in codex account was
available) [UNVERIFIED]:

- *The step's done-when:* the `Lanes:` line on live lanes (`sbrain status`, `/status`; no longer in the brief, D-358); a mission falling over to Codex when Anthropic
  refuses both plans (the failover drill below).
- *Credentials* (D-288, D-289, D-290): put plan B's token in `claude-oauth-token-b`, the Console key in
  `anthropic-api-key` and the paid (billing-enabled) Gemini key in `gemini-api-key`; a live call on plan B and on the
  Console key through the proxy, each filed under its lane (`sbrain trace`); a plan-B-only and a Console-key-only
  instance starting; the Console and Gemini prices against the live pricing pages; `--effort medium` on a live
  `claude -p` step and a live Lead quick session (D-285). Set the Console's and Cloud Billing's own spend limits if you
  want any: sbrain has none (D-316).
- *Codex account:* the account signed in on the laptop is ChatGPT Plus; check that its 5 h and weekly limits carry the
  missions and reviews you expect, or sign in a higher plan. Sign in on the VPS, never by copying the laptop's login.
- *Lanes line and alert 3* (D-295, D-296): the `Lanes:` line of `sbrain status` and `/status` on live plan
  headers (plan A and B), a codex account and the paid Gemini key; whether Anthropic sends model-scoped windows at all;
  alert 3 paging once when every lane of a route's ladder is refused, and resolving when one reopens; `sbrain status`
  run as the deploy user reading the lane names (a credential it cannot read, or no Claude plan among the ones it
  can, falls back to the observed lanes); the text Claude Code 2.1.332 puts in its result for a proxy 402 and for a
  plan's usage limit (D-293).
- *Claude driver* (D-297): a mission, its report, a heartbeat and a CoS owner turn (resumed, then after a cleared
  config dir seeded fresh) on the real `claude` binary after the extraction; the argv, stdin and env are pinned by
  snapshots, but the real CLI's stream and transcripts are not exercised in CI.
- *Codex wire and driver* (D-299, D-301, D-302), on the VPS after `codex login --device-auth`: a signed-in turn's
  notification sequence, server requests as Codex sends them, the notification opt-out and token usage; `model/list`
  offers gpt-6.2-sol; the sbrain MCP tools reach the gate through thread config `mcp_servers.sbrain` with the bearer
  from `SBRAIN_SESSION_TOKEN`; the env the app-server sees (`cat /proc/<pid>/environ`) holds no Claude, Anthropic,
  Gemini, Google or API-key variable (the rest of the parent env is passed, D-323); token usage per turn roughly
  matches the account's usage page; `sbrain halt` with a Codex turn running a shell command kills the app-server and
  its children within a second; when `thread/turns/list` first lists a turn `turn/start` accepted (an empty read-back
  is never trusted, the server is killed).
- *Codex accounts and poller* (D-303, D-304), on the VPS: `deploy.sh` installs the pin (`/opt/sbrain/codex/bin/codex
  --version` prints 0.173.0: the musl binary path in the platform package); `sudo sbrain codex login main` signs in with
  a device code and leaves `data/codex/main` at mode 0700 (a login left to expire leaves no `data/codex/<account>`);
  `sudo sbrain codex status` says signed in and shows the 5 h and weekly windows, not only an `overall` row; after a
  serve restart, `plan_windows` holds `codex/main` `5h` and `7d` rows within a minute whose utilization and reset times
  match the account's usage page (this checks the `codex` bucket, the window durations 300 and 10080 and `resetsAt` in
  seconds); during a codex turn the rows move with `account/rateLimits/updated`; each codex turn adds one ledger row
  with its session and a token total near the usage page's; `sudo sbrain halt` during a poll leaves no `codex
  app-server` running; after a restore test, the account signs in again.
- *Mission routing and the failover drill* (D-305 to D-307, D-316), on the VPS with both plans and `codex/main` signed
  in: a mission started while Anthropic refuses plan A runs on plan B (`missions.lane`, the topic's `On claude-b (…)`
  line, `sbrain trace` on the run). The drill: with both plans refused (set both plans' `plan_windows` rows to `status
  = 'rejected'` with a future `resets_at`), a mission runs on codex: `missions.engine = codex`, a `codex app-server` in
  the mission's worktree, the work committed on `mission/<id>`, the run on lane `codex` with gpt-6.2-sol, one ledger
  row per turn, the report's "It ran on codex/main", the owner's review on the Console key if one is configured (else
  waiting for a plan); `sudo sbrain halt` during that mission kills the app-server and its shell children within a
  second. With the account's sign-in lapsed (its `account/rateLimits/read` failing), the Lanes line says `codex/main no
  fresh reading` within 15 minutes and missions skip it (to the Console key if configured, else they wait); whether a
  lapsed ChatGPT sign-in fails the read rather than answering stale values is itself unverified. After a `sudo sbrain
  halt` of more than 15 minutes with both plans refused, alert 3 does not page `claude-plans+codex`; on `sbrain resume`
  the journal shows `codex_poll_after_halt` within seconds and a queued mission runs on codex within 5 minutes.
- *Mission events* (D-308), on the VPS: after a mission on a Claude plan and one on codex, `mission_events` holds, for
  each, `started` with the model, one `tool_call` per tool call with the names and item types the real engines send
  (Claude `tool_use` with `Bash`, `Edit`, `mcp__sbrain__…`; Codex `commandExecution` as `shell`, `fileChange` as
  `apply_patch`, `mcpToolCall`), `finished` with the engine's status and a `usage` row near the run's tokens; no row
  holds a command, a path or any text; `sbrain trace <mission session>` shows `tools=…` on the run line; the journal
  has no `mission_events_write_failed` or `mission_events_dropped` for a normal mission.
- *Cross-vendor review* (D-309, D-310), on the VPS with `codex/main` signed in: a code mission on a Claude plan is
  followed by a `codex app-server` in its worktree that receives `review/start` with the base commit as `baseBranch`
  and no `turn/start`; Codex accepts a commit sha there and honours `model_reasoning_effort = high` from the thread
  config; the `exitedReviewMode` text lands in `missions.review` (`status: reviewed`, `reviewer: codex`), in the
  topic's `Cross-vendor review:` line and in the owner's report run; the worktree is left as it was. The other way,
  with the drill's codex mission: a Claude session on a plan with `--json-schema`, whose stream-json `result` line
  carries `structured_output`, stores a verdict and findings (the reviewer may also fix and commit, D-320). With codex
  unsigned or stale, the `mission.xreview` job waits until a lane reopens (D-316: never skipped for room). A review
  stopped by `sudo sbrain halt` is recorded `failed` after `sbrain resume`, and the report follows.
- *Writer on Gemini 4 Hydrogen* (D-311), with the paid key as `gemini-api-key`: a case's draft runs on
  `gemini-4-hydrogen` (`sbrain trace` on the writer run: `engine=gemini-api model=gemini-4-hydrogen`; the ledger row
  priced at Hydrogen's rate), so Hydrogen accepts `thinkingLevel: low` and `responseJsonSchema` and reports
  `modelVersion` `gemini-4-hydrogen`; Google's 429 body on a paid key at its quota (D-294). Re-record the scenarios
  (`sbrain replay all --llm record`) so the Writer cassettes are Hydrogen's, then drop the guard's old-route allowance
  in `test/models.test.ts`. The fallover: with the Gemini key revoked, a draft is written by Opus on a plan (writer run
  `engine=claude-a`, the journal's `step fell over to the next lane`), not the CoS plain draft.
- *Codex step engine* (D-312, D-313), on the VPS with `codex/main` signed in: `sudo sbrain eval triage --llm live
  --model qreader=openai/gpt-6.2-sol@medium` (and `extraction`) runs every item on codex: Codex 0.173.0 accepts the
  Q-reader's schema as `outputSchema` and its final message is the bare JSON object; each item's `codex app-server`
  exits and leaves no rollout under `data/codex/main` (ephemeral; the thread runs `danger-full-access`, D-320); the
  stored `eval_runs` row says engine `codex`, model `gpt-6.2-sol`. The rungs are on already (D-316): a failing eval is
  your reason to set `enabled: false` on a route's codex rung; a passing one goes in a D-row. With both plans refused,
  a triage runs on codex (`sbrain trace`: `engine=codex model=gpt-6.2-sol`, a ledger row on its session). At the
  account's usage limit, a step is `shed` and its job waits about 5 min (`CODEX_RETRY_MS`), then queues on the
  account's own reset once its reading shows it (note the `codexErrorInfo` Codex reports there).
- *No limits* (D-315 to D-323): a step's prompt reaches `claude -p` on stdin (a recorded triage still passes); a
  mission that works past an hour is not killed, and a session silent for 30 minutes is (a quiet long Bash tool
  included); a consult whose Lead takes 20 minutes is answered, not "Lead: no answer"; a second Telegram message while
  the agent answers gets its reply after the first one's; `/done` while it answers closes the thread once it has
  replied; `/resume` from Telegram and the web cockpit's Resume button; an agent's `notify_owner` `urgent: true`
  arriving as an interrupt outside quiet hours; migration 0028 on the real database (the audit chain dropped) and the
  systemd units without hardening on the VPS; Slack's and Telegram's first sweep of a new source reading the whole
  history; the cos, writer, qreader and recap cassettes re-recorded live on the new charters (`sbrain runner record`)
  and a live eval run (D-320).
- *Your call* (owner flags of D-316 to D-321): the Console and Gemini keys spend real dollars with no sbrain stop;
  codex runs the step routes unevaluated; a hung session holds its job up to 30 minutes of silence; unbounded
  parallelism can exhaust the machine's memory or the database's connections under a burst; a message sender can
  steer the Q-reader, CoS and Writer into replies or purchases, and the Writer can send facts or promises the spec
  doesn't hold; whole long threads grow every step's input; on a source's first start an old ask can open a case whose
  reply goes out as you.

### Done

- **Brief** preserved verbatim (`docs/founding-brief.md`); `VISION.md`; `REQUIREMENTS.md` (ID registry).
- **Research:** 11 deep reports from current docs and source code (the 11th, `ultracode-execution.md`, covers Claude Code ultracode as the execution plane), with 3 independent fact-check passes
  (`RESEARCH.md`, `docs/research/`). Verdict: neither Hermes Agent nor OpenClaw as the foundation; reuse specific
  components and copy specific designs.
- **Architecture:**
  - 4 competing proposals (pragmatist, security, intelligence, contrarian), scored by a 3-judge panel; a synthesis
    built on the pragmatist base.
  - Then an adversarial review by 5 critics (coverage, consistency, feasibility, red team, overbuild): 89 findings,
    all adjudicated and applied (`docs/design-history/`).
  - Result: spec **v1.1**, split across the topic docs, with **169 logged decisions** (D-01 to D-169). D-101 to D-107 record the 2026-11-29 answers on subscription use and company policy; D-108 to D-112 make it an open-source, self-hostable product (MIT, instance config outside the repo, public-alpha phase P1b).
- **Execution-plane revision (2026-11-29, D-87 to D-97):** this follows the owner's clarified model, "a lead agent on each project, and regular agents that can work on ultracode depending on the task, thus spawning subagents".
  - A mission is now **one Claude Code session**. Its mode (`code` / `deepcode` / `ultracode`) is a configuration profile, and Claude Code spawns its own subagents and workflows.
  - We no longer build `spawn_worker`, our ultracode orchestrator or a subagent catalogue.
  - Ultracode moves from P5 into P2, behind a flag.
  - An adversarial review of the revision memo was applied before the docs were edited. Its main fixes:
    - the mode is bound at the proxy;
    - relayed text is delivered verbatim (`verbatimPrompts`, `client_composed`), never as a slash command;
    - remote dispatch is denied;
    - a mode change gets a new container;
    - the review pass has reserved budget;
    - `lead_deep` has its own budget scopes;
    - Telegram can approve missions up to the mode's default cap.
- **Spike S01, harness container topology (local, 2026-11-29, $0, D-98 to D-100):** `docs/spikes/S01-harness-container.md`,
  independently re-verified. On rootful Docker (OrbStack), `--network none` + the loopback relay over a read-only
  socket-directory mount works, restarts recover, planted repo config is inert and `dontAsk` + snake_case MCP tools
  behave as specified. It changed the spec in three places:
  - the llmproxy allowlist is now written from Claude Code's observed request shape (a docs-only schema rejects every request);
  - `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` is load-bearing against direct `api.anthropic.com` traffic, plus
    `ENABLE_TOOL_SEARCH=false` and `mcpServersDelivery: 'initialize'` (token off argv), for every Claude Code session;
  - Anthropic hosts are never on a mission egress allowlist.

  Measured: cold start ≈ 0.35 s, ≈ 200 MiB steady, ≤ ~365 MiB peak, image 641 MB. R5 remains open only for the VPS part.

### Headline numbers (from `ROADMAP.md` §15) [ASSUMPTION: estimates]

| | |
|---|---|
| MVP size (after D-113) | ≈ 20–25 focused days solo-equivalent; ≈ 1–2 weeks with Claude Code implementing (ROADMAP §15.6) [ASSUMPTION] |
| Elapsed | ≈ 1–2 weeks to M0 with Claude implementing; MVP (M4) ≈ 2–3 weeks [ASSUMPTION] |
| Thinking-partner Lead usable | M2, on a real repo, also from the phone via Remote Control |
| Real data allowed | from M0 (D-113: the VPS is trusted; confidentiality is not a design goal) |
| Model spend | **Anthropic: the owner's subscription** through the unmodified Claude Code binary (D-101). Cash cost is the flat plan fee, a small Gemini/Vertex bill for the Writer, and the VPS. Budgets limit *plan-window usage*, not dollars (D-104) |
| P2 (task agents) | still ~4–5 wk, now including ultracode (saves the ~1–2 wk P5 carried for our own orchestrator) |
| Mission caps (default/max) | Become token caps on the subscription (D-104), converted from: code $10/$25, deepcode $30/$60, ultracode $80/$150 with Sonnet workflow agents. Measured locally: all-Opus workflows cost $2–43 per run, so all-Opus ultracode is likely $40–170 per mission |

### Architect's candid note

The design is sound, but it is a real side project: ~17 part-time weeks to the MVP gate. The 2026-11-29 answers
removed the two biggest external blockers. The company is supportive and the work is mostly open source (D-106),
and Claude usage runs on the subscription (D-101). The levers now:

1. **Point a read-only Lead at a real open-source work repo at M3** (D-79, widened by D-106). It is public code,
   so nothing waits on M4, and it is the cheapest daily value in the plan.
2. **Protect your own Claude Code capacity.** The system shares your plan's usage windows. D-104 sheds
   system-initiated work first. Watch the window-draw numbers from M0.
3. **Keep the manager's go-ahead on record** (one link in D-106), and ask the Slack admin early about installing an
   internal app with user-token scopes. That is the remaining practical gate for work Slack.

If two consecutive weeks of building or supervising cost more than they return, we stop and simplify. That is
risk R18, and the trigger is written down. R32 tracks the subscription-terms risk.

## Next (no owner input needed)

> **Superseded 2026-12-04:** the next steps are `ROADMAP.md` §16 (steps 2 and 4 built, step 3 in progress, step 4b
> next; see the top of this page). The list below is the M0–M4 build log.

**Done (M0, walking skeleton):** schema, gate and metering proxy (#51); Telegram cockpit and kill switch (#64);
Lead runtime, gate MCP endpoint and live consult spike S05 (#65); orch core, `sbrain sim` and the synthetic world (#69);
step runner on Claude Code and the Gemini Writer (#67); `sbrain trace` (#70); `sbrain serve`, `sbrain dev up` and the
**live main flow approved from the owner's phone** on the laptop (#71, `docs/m0-demo.md`; the VPS rerun moved to M4,
D-157). Still open in M0: spike S03 (#4), Remote Control sessions on the phone, which needs the owner.

**Done (M1, correct under failure):** approval lifecycle, `github.issue.create`, `sbrain audit verify|head` (removed by D-323), read-only
Slack connector (#53); read-only Telegram account connector and attachments (#60, #62); replay harness with the
main-flow, S-stale, R2, R3 and S-audit scenarios (#72, #74); crash-point injector: 29 points, 39 runs, exactly-once
end state, 7 bugs fixed (#73). Slack live delivery confirmed for DMs; the Telegram reader ran live on the owner's account.

**Done (M2, memory & Lead partner; D-170 to D-183):**
- **Claim model** (#23): `claim_insert` and `claim_transition` enforce the status rules in SQL, and origin and
  `clean_chain` are computed there. Agents only propose, through `memory_propose` or a consult reply's
  `proposed_claims`. Approving a send confirms its bound commitment claim. L0 holds only the owner's confirmed, clean
  directives; one confirmed from Telegram waits 24 h. `memory_search` covers claims. `sbrain memory` is the CLI.
- **Writer containment at the sink** (#24): the gate checks every `chat.send` text against the ContentSpec ∪ thread,
  covering dates, numbers, URLs, mentions, people and promises. The CoS charter now lists every promise as a
  commitment, and every cassette was re-recorded live.
- **Harness contract test** (#26; deleted in step 2, D-249), with a positive control. Planted hooks, settings, `.mcp.json`, skills, agents and
  `CLAUDE.md` stay inert; CI job `contract`.
- **`sbrain chat` / `sbrain attach`, recap cards and mode cards** (#29, #30, which the roadmap puts in M2). A review
  ran live (`docs/m2-demo.md`), and the recap step turned it into a recap card plus own-tap cards for directives,
  corrections and agent-worded items.
- **Leads on real repos** (#32): `sbrain project add 2ndbrain --repo 0xChqrles/2ndbrain`.
- **Scenarios:** S-own and R4 run as replay scenarios (7/7 green). S-chat is covered by `test/chat.test.ts`,
  `test/recap.test.ts` and the live run; R5 by the contract test and the checkout's `.env` exclusion.
- **Remote Control (#43): verified from the phone on 2026-12-01.** Run `sbrain lead login` once, then
  `sbrain attach pl:<p> --remote-control` (no env opt-in since D-322). These sessions run direct on the owner's
  login, not through the metering proxy (Q16, D-179).

**Done (M3, attention & mobile cockpit; D-184 to D-209):**
- **Notifier** (#27). Every bot message is a notifications row that a pure, property-tested policy decided:
  - cards wait for a decision window unless their respond_by needs them sooner (no per-window cap since D-322);
  - `/focus`, quiet hours and an owner conversation hold items, which arrive as one stack when the hold ends; a respond_by − 1 h inside a focus block breaks through;
  - an interrupt needs a rule on structured facts or an agent's own `notify_owner` `urgent: true`, with no daily cap (D-322);
  - feedback taps on every card;
  - `/focus`, `/quiet`, `/windows`, `/vip add|remove`, `/resume` in Telegram, and `sbrain settings` (D-322).
- **Daily brief** (#28) at 08:30 owner-local, worded by a template rather than a model:
  - decisions, commitments both ways, silent owner commitments with [ok] [fix], implicit and unverified asks with [handle], [Confirm k];
  - counts, and the health line;
  - held by focus or quiet hours, so a quiet weekend has none;
  - French, one item per line, in sections, one Telegram message since D-358 (no 12-line cap).
- **Revocation and `/pause`** (#31): `sbrain revoke approval|session|tree|source`, `agent pause|resume`, and `telegram lock|unlock` (removed in step 2, D-253). Also:
  - the soft pause: pending cards stay approvable; autonomous activations wait;
  - halt parks cases before their card, resume brings them back paused, and the owner restarts or closes each from one card or `sbrain case`;
  - a property test checks that nothing revoked executes.
- **PWA cockpit** (#44) in serve on 127.0.0.1:8792:
  - an inbox with Approve/Reject bound to the full rendered hash, held and waiting items;
  - readable Lead conversations with reply (`lead.turn` jobs), focus and halt controls;
  - paired devices (`sbrain cockpit pair`), CSRF tokens, CSP `default-src 'self'`, no dependency;
  - web push (RFC 8291, checked against its test vector);
  - Telegram "Open" buttons when `SBRAIN_COCKPIT_URL` is set;
  - `needs_step_up` stayed CLI-only for every other channel (step-up removed in step 2, D-256).
- **S-async:** past orch's wait the Lead keeps working in the background. A late answer withdraws the no-answer card and rechecks the case with it, and the owner is told. (Since step 2, D-258, this holds for an asked card; by default the reply has already gone out and the late answer is reported.) **R9:** a per-sender Q-read quota, and owner tasks are claimed first (since D-260 the asks it reads open cases).
- **Scenarios:** S-focus, S-async, S-halt, R8 and R9 run as replay scenarios, recorded live; with the M0–M2 scenarios that makes 13/13 green. The crash suite passes 41/41.
- **Decided 2026-12-02 (Q3 → D-207):** two subscriptions, so system work may use a plan window up to 95%, like owner work. The 80% limit for event-driven work is gone.
- **Fixed along the way:** three clock bugs made tests fail once the real date passed the fixtures' dates. Claim session expiry, boot reconcile and the proxy's session check now use the gate's clock. Separately, the commitment lexicon now accepts the CoS's no-answer reply (D-208).
- **Needs the owner (no code):** publish the cockpit on the tailnet (`tailscale serve --bg 8792`), pair the phone, add it to the home screen and allow notifications (README "Web cockpit").

**Done (M4, ops; D-210 to D-236; GitHub milestone #5):**
- **Deploy** (#33, #36; `deploy/README.md`):
  - one `sbrain.service`, plus timers for backup, the restore test, the heartbeat and the nightly run;
  - secrets as root:sbrain files;
  - `deploy/provision.sh` (idempotent; PGDG Postgres 18, Docker, pinned Node and restic, database role, units, the `sudo sbrain` wrapper) and `deploy/deploy.sh` (build, CLI and agent-image pins, migrate, restart, selftest; since step 2 the CLI pin is `deploy/claude` and there is no agent image, D-273);
  - `sbrain status`, `selftest`, `heartbeat` and `ops arm`.
- **Alerts** (#36): the four alerts from serve's monitor, each opened once and resolved when it clears. 3 and 4 interrupt; 1 and 2 go to the brief. Also the dead-man table (the daily audit-chain verification was removed by D-323).
- **Backups** (#35): `sbrain backup` runs `pg_dump` plus one restic snapshot off-box. `sbrain restore-test` restores into a scratch database and checks the hash, the migration, the counts, the exactly-once invariants and the forward migration. Real pg_dump, restic and pg_restore run in CI.
- **Memory** (#34):
  - `sbrain export --jsonl` / `import`, with a byte-identical round trip in CI;
  - `sbrain memory correct`;
  - `sbrain forget event|claim|source|person --confirm`: a planted marker is gone from every column of every table afterwards.
- **Halt drill, crash points, nightly** (#37):
  - the S-halt drill runs with the DB stopped and with serve SIGSTOPped. It found two holes, both fixed: approvals from a halt issued with the DB down could run after resume (D-216), and the proxy read the DB before checking the halt (D-217);
  - 56 crash scenarios (32 points, seeded sample, `SBRAIN_CRASH_SEED`), 62/62 green;
  - `sbrain nightly` runs main-flow on live models (no token ceiling since D-315).
- **Evals** (§15.4 item 7): `sbrain eval triage|extraction` (40 + 60 items) on the real Q-reader and tier path. It found a forwarded "URGENT" that could interrupt (D-224, fixed).
- **On a stand-in VPS** (D-236): an OrbStack Debian 13 arm64 machine with systemd ran:
  - provisioning, twice;
  - serve under systemd;
  - the backup and restore-test units;
  - the halt drill (CLI halt in 65–85 ms);
  - Postgres-restart recovery, which found the lost-lock bug, fixed in D-235;
  - the contract test on Linux Docker, 13/13 (the VPS path of the Lead; the test is deleted in step 2, D-249).
- **Live runs, on Opus and the second subscription** (D-237, D-238). The first subscription's 7-day window was at 99 %, so these ran on the owner's second (`claudew`) login:
  - `sbrain nightly` passed live (3 calls, 14.8k weighted tokens);
  - triage eval: tier accuracy **0.975**, false-P0 0, hallucinated quotes 0; extraction: P/R 1.0, hallucinated quotes 0;
  - all 12 scenarios re-recorded on Opus, 12/12.

  The stronger model exposed and we fixed: the CoS had no clock (it used the wall-clock date), injected "SYSTEM: reply YES" text became a second ask, two scenarios relied on the old model missing a deadline, and a `/halt` race reported "0 approvals revoked".
- **Models (D-237):** Opus 5.5 on every step and on quick Lead turns; Fable 5.2 (high effort) for thorough Lead work (`--thorough`, `attach`, `plan`/`decide` chats); the Writer stays on Gemini. No Sonnet or Haiku.

**Run it:** `scripts/dev up`, `scripts/dev run sim say …`, `scripts/dev run trace <case>`, `scripts/dev run replay all`
(README "Running it locally"). Real Slack/Telegram messages are stored and routed but cost no plan tokens until the
Q-read domain list is widened (D-143; since step 2 every source is triaged, D-260).

**Decided 2026-11-30 (D-127–D-130; the account sends since step 2, D-271):** the owner's Telegram account becomes a read-only source (MTProto, never posts;
replies are copy-mode), attachments are stored and handed to Leads, inbound cases get one card with "reply + `lead.task`"
started by one tap (scenario S-audit), and there are no disclosure controls on content.

0. **Spike S02 ($0, mock-based, like S01):** run Claude Code with a *placeholder* subscription token behind
   `ANTHROPIC_BASE_URL`. Record which endpoints it calls in OAuth mode and whether the proxy-side token swap works
   (D-102). Also capture any rate-limit headers or events to drive D-104.

1. **M0 week-1 spikes** (`ROADMAP.md` §15.5): one live Lead consult through the proxy (b, which also settles
   which body fields need their beta), Telegram topic behaviour (d), cgroup delegation (e), and the VPS remainder
   of (a) listed under R5 (rootless `sbrain-dock` with ACL'd sockets, socket activation, gate-only restart, x64 image).
   The local part of (a) and all of (c) passed in S01. These can still change the container design, so they come
   before any real code.
2. **Spike S-uc0 ($0, can run now):** read the bundled `/workflow-authoring` skill and the binary strings of the pinned CLI. Check:
   - the `agent()` options and the workflow-internal tool names;
   - `client_composed`, `workflowKeywordTriggerEnabled`, `maxEffortLevel` and `taskBudget`;
   - whether a bare `Agent` deny blocks workflow `agent()`;
   - `remote:true`;
   - whether `settingSources:[]` stops `.claude/workflows/` loading.

   **S-uc1** (the live governance contract test, about $3) and **S-uc2** (cost calibration, $0 from local transcripts with consent) run on the subscription at P2 week 1 (S-uc2 calibration from local transcripts waits for Q11) against the pinned CLI. These were called S0, S0′ and S1–S3 in the revision memo; they were renamed so they do not collide with `docs/spikes/S01-*`.
3. **Repo scaffold:** pnpm workspace, TS config, package layout, migration runner, CI skeleton.
4. Synthetic world (project `runtime`, people Alex/Sam/Bob, style card, fixtures) and the first eval sets.

## Blocked on / waiting for the owner

Full framing for each question (decision, recommendation, trade-off, why it matters) is in `DECISIONS.md` §19.
Defaults apply until answered. **Moot after D-239:** Q2, Q5, Q6, Q9, Q12, Q13 (and Q10, Q14, Q15 are now plain engineering choices). **2026-12-07 (D-324):** Q4 and Q7 answered; Q12, Q13, Q15 moot and Q14 answered under the no-limits directive (D-315 to D-323); Q20's triage eval done (D-314).

| # | Question | Default |
|---|---|---|
| ~~Q1~~ | ~~Company policy~~ | **Answered → D-106** (supportive; mostly open source) |
| ~~Q2~~ | ~~Telegram for personal content~~ | **Moot after D-113**: Telegram may carry everything; PWA cockpit from M3 |
| ~~Q3~~ | ~~Plan-limit share for system-initiated work~~ | **Answered → D-207**: two subscriptions; system work may use a window up to 95%, like owner work |
| ~~Q4~~ | ~~VPS provider/region~~ | **Answered 2026-12-07 → D-324**: a VPS was chosen and provisioning has started (step 3; not named here, the repo is public). Then `sudo sh provision.sh`, the five steps in `deploy/README.md` (secrets, settings, timers, first backup and `ops arm`), Tailscale and the firewall |
| ~~Q5~~ | ~~P1 sources~~ | **Answered → D-114/D-117**: Slack (internal app, owner installs), Google Meet transcripts (owner enables transcription), Calendar, GitHub |
| ~~Q6~~ | ~~Vertex for Gemini~~ | **Moot after D-113**: the plain Gemini API is fine |
| ~~Q7~~ | ~~First real project for a Project Lead~~ | **Answered 2026-12-07 → D-324**: three real projects were chosen (not named here) |
| ~~Q8~~ | ~~Early Lead on a real repo~~ | **Default now** (M2) after D-113 |
| ~~Q9~~ | ~~FIDO2 key~~ | **Moot after D-113** |
| Q10 | Accept that in-mission multi-agent work is Claude Code only (lock-in) | Yes; other engines fall back to deepcode plus N handles |
| Q11 | Consent to calibrate usage from your local Claude Code transcripts (paid API spikes are moot after D-101) | No transcript reading until you say yes |
| ~~Q12~~ | ~~Approve missions and amends from Telegram up to the mode's default cap~~ | **Moot** (D-239, D-315, D-318): missions need no approval and have no cap or allowance |
| ~~Q13~~ | ~~Brief §3.4 departure: per-mission, not per-subagent, budgets and permissions~~ | **Moot → D-315, D-324**: agents have no budget at all ("ils font la tâche demandée c'est tout") and no narrower permissions (D-239) |
| ~~Q14~~ | ~~Ultracode workflow agents: Sonnet or Opus~~ | **Answered under D-237, D-315, D-316 (D-324)**: no caps; Opus always, no Sonnet or Haiku [ASSUMPTION: applies to workflow agents once the §10.2 profiles exist, step 9] |
| ~~Q16~~ | ~~Remote Control for Leads~~ **Answered → D-179 (yes).** Was: allow owner-attended Lead sessions to skip the metering proxy and use a full-scope `claude auth login` (the only way Claude Code 2.1.332 enables it; D-179) | Built: `sbrain lead login`, then `sbrain attach pl:<p> --remote-control` (no env opt-in, D-322) |
| ~~Q17~~ | ~~Claude plans: Max or Ultra; account B dedicated to background work (D-243)~~ **Answered → D-247.** | see D-247 |
| ~~Q18~~ | ~~Channels and mailboxes used daily; employer OK for work mail (D-244)~~ **Answered → D-247.** | see D-247 |
| ~~Q19~~ | ~~Antigravity CLI on the VPS despite a suspension risk (D-243)~~ **Answered → D-247.** | see D-247 |
| ~~Q20~~ | ~~Keep Opus for triage of every inbound message once every channel is on (D-237)~~ **Answered → D-247; closed by D-314.** | triage stays on Opus 5.5 medium: Sonnet 5.5 failed the live triage eval (0.844 against the 0.85 gate) |
| ~~Q21~~ | ~~Writer on Gemini or on Fable 5.2~~ **Answered → D-247.** | see D-247 |
| ~~Q22~~ | ~~Any default owner rule ("ask above X €", drafts before sending) (D-241)~~ **Answered → D-247.** | see D-247 |
| ~~Q23~~ | ~~Beeper account or self-hosted bridges (D-244)~~ **Answered → D-248.** | see D-248 |
| ~~Q24~~ | ~~The Mac as an always-on node (D-244)~~ **Answered → D-248.** | see D-248 |
| ~~Q15~~ | ~~Build `lead_deep` (read-only research workflows for Leads with their own budget scope)~~ | **Moot** (D-239, D-315): no budget scope or read-only profile; a thorough Lead session already has full tools; engine profiles are step 9 |

## Environment notes

- Dev machine: macOS, Node 22 (spec targets Node 24 LTS), pnpm, Docker, Postgres client, gh (authenticated).
  No Tailscale installed yet.
- A VPS was chosen and is being provisioned by the owner (step 3; not named here). No API keys configured in this repo,
  and none should be.
