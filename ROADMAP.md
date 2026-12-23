# Roadmap

> What is built (M0–M4), what comes next in order, and the risks we track.
>
> Spec status: **v2.0 (2026-12-04, D-239 to D-246)**. Section numbers are global (map at the bottom of
> [ARCHITECTURE.md](ARCHITECTURE.md)). The v1.1 roadmap (P1–P6 phases, milestone tables, effort estimates) is archived
> in `docs/design-history/spec-v1.1/ROADMAP.md`.

---

## 15. MVP as built (M0–M4)

Built between 2026-11-29 and 2026-12-04 (`STATUS.md` has the detail and the PRs):

| Milestone | What exists |
|---|---|
| **M0 walking skeleton** | one `sbrain serve` + Postgres; typed actions and the outbox; the metering proxy on the subscription; the Telegram cockpit and halt; the Lead as Claude Code with sbrain's MCP tools; the step runner (Q-reader, CoS, Writer); `sbrain sim`, `sbrain trace`; the main flow approved from the phone |
| **M1 correct under failure** | replay harness and scenarios; 29 crash points → exactly-once; `github.issue.create` with reconcile; read-only Slack (user token) and Telegram account connectors; attachments |
| **M2 memory and Lead partner** | claims with provenance, status and time; FTS retrieval; Writer containment; modes and recaps; `sbrain chat`, `attach`; Remote Control; the Lead on real repos |
| **M3 attention and mobile cockpit** | deterministic notifier (windows, focus, interrupt cap); daily brief with commitments both ways; PWA cockpit with push; `/pause` |
| **M4 ops** | provisioning and deploy scripts, systemd units, restic backups and the weekly restore test, alerts and heartbeat, export/import, correct, forget, the halt drill, evals; re-recorded on Opus (D-237, D-238) |

What the MVP does **not** do yet, and what v2 unblocks: triage real messages (they are stored and dropped by a
default), send anything real, give the Lead or the CoS tools, spend money, use any lane but Claude and a free Gemini
key, run on the real VPS.

---

## 16. Roadmap

**Current plan since 2026-12-23 (D-446, issue #114).** It replaces the steps below, kept as history.

| # | Step | Done when |
|---|---|---|
| 1 | **The dev machine**, with one small web project: sessions on the VPS, pasted images and files, live links (`devbox/`, D-447) | after two or three days the owner still prefers it to working locally |
| 2 | **The other projects** | the owner's daily work runs there |
| 3 | **find, write, send** in Claude Code, Codex, agy and opencode | after a week the owner has almost stopped pasting people's messages into sessions |
| 4 | **The dashboard**, from zero: today, what the owner owes people, what is running | the owner picked its design before any code, and opens it by themself |

If step 1 or 3 fails, stop and rethink before building more.

### The plan before 2026-12-23

**What "usable" means (the owner, 2026-12-17).** The system is usable when two workflows work on the owner's own
instance, on the real accounts, from a phone or a laptop:

1. **Start an agent on a project and point it at a message.** The owner opens a conversation with a project's Lead on
   the VPS and says "look at what X said on Slack". The agent finds the message and its whole thread, proposes an
   answer if one is needed (written by the Writer in the owner's style, on a card the owner sends, edits or drops), then
   works, plans or discusses, as the owner asks. The owner sees the turn as it runs and can stop it.
2. **Forward a question and get an answer in about 5 seconds.** Two taps on a message the owner received, or a question
   typed or dictated, also one someone asked in person: the answer comes in the owner's voice, to copy or to send with
   one more tap.

**Pull, not push.** No notification about the messages the owner receives: agents act when the owner asks them
(`autonomy` `pull`, D-427). The system's own failures still reach the owner (D-432). Every step's done-when below
comes second to these two workflows until they pass the owner's smoke tests.

Ordered steps. Each one is usable on its own and ends with something the owner uses that day. Efforts are
[ASSUMPTION] with Claude Code implementing.

| # | Step | Builds | Done when |
|---|---|---|---|
| 1 | **Spec v2** (this change) | brief addendum, D-239 to D-246, spec rewritten, `AGENTS.md` ground rules, v1.1 archived | a coding agent reading the repo no longer re-introduces controls |
| 2 | **Unblock** (2–4 days) | triage every real source (remove the `pipelineDomains` default); policy reduced to halt → schema → execute (D-247: no `owner_rules` code yet; D-320: no ask before buying); remove the `money` ban; real send executors for Slack (user `chat:write`) and the Telegram account (GramJS → mtcute migration; the read-only guard goes); agent sessions with full tools on writable worktrees as a sudoer (D-242); **the CoS as an agent session** with tools, heartbeat and the right to start Leads and missions; **Lead Pro and Lead Perso** defined, with their topics and `knowledge/pro`, `knowledge/perso`; `scope` column and routing; delete the contract test, `boundaries.test.ts`, the policy property tests, the injection red-team scenarios, the Telegram lock and URL defanging; drop labels and RLS in one migration | a real Slack message is triaged and the CoS answers it from the owner's account; the owner talks to Lead Perso in its topic |
| 3 | **Real VPS** (1 day, owner; in progress) | provision the VPS (Q4, answered: D-324), Tailscale, deploy | sbrain runs with the laptop closed |
| 4 | **Engine pool** (3–5 days; built) | `plan_windows` with an account dimension; one Claude plan until Anthropic refuses it, then the other (D-247, D-316); one stdio `codex app-server` per session and an `account/rateLimits/read` poller, never the self-updating daemon (D-301, D-303); a paid Gemini key for the Writer (Gemini 4 Hydrogen, the tier below Neon, D-311); no lane below Opus 5.5 medium (D-247) except the Writer: the Q-reader stays on Opus, Sonnet 5.5 having failed the triage eval (D-314); the `codex` driver for missions and cross-vendor review; the `claude-api` lane on a Console key, the last rung of every Anthropic route | the daily brief shows each lane's headroom; a mission falls over to Codex when Anthropic refuses both plans (no reserve, D-316) |
| 4b | **Memory and sessions** (built; about 10 days planned [ASSUMPTION], 23 commits; GitHub issue #83) | one main agent instead of the CoS, Lead Pro and Lead Perso (D-325); inbound sessions instead of cases (D-327, D-329); every message to a person written by the Writer and bound to its draft (D-333, D-334); every conversation starts as a fresh session from a pack built out of the shared `knowledge/` folder (one thread is one engine session, for every agent); owner↔agent messages in `memory_search`; recall on every turn; notes at thread close and mission end, merged by a curator; rollover instead of compaction; pulls the memory part of step 7 forward | a thread opened on a later day continues from yesterday without the owner restating it; the issue's acceptance tests and recall/continuity eval pass |
| 5 | **Email and calendar, read and write** (3–5 days; built on branch `source-google`, D-364 to D-367) | Gmail API for several personal mailboxes and one work mailbox (Personal-mode OAuth client for personal accounts); `email.send/reply/archive/label` (replies through the Writer and `message_send`, D-334); Google Calendar read and write | the main agent replies to an email in the owner's name, once, even after a crash; it prepares tomorrow's meetings |
| 6 | **Spikes, one day each, in parallel** | (a) browser: Playwright MCP vs Browser Use Cloud, including persistent logged-in profiles; (b) **purchase pilot**: ten real small purchases on a capped Revolut virtual card with `bw` for logins and the 3-D Secure ping; (c) Gmail with several personal mailboxes and the work mailbox (Workspace admin policy on third-party OAuth apps) | each spike ends with an adopt/reject line in `DECISIONS.md` |
| 7 | **Initiative and retrieval** (1–2 weeks) | pgvector + pg_textsearch + RRF behind `memory_search`; auto-confirmation rules (D-245); agent-written skills; the full heartbeat digest; self-scheduled wake-ups; owner routines in plain language; the "possibly forgotten" brief section. Moved to step 4b and built there: the scope boost (D-336), the shared memory folder (`knowledge/`, auto-memory off, D-337) and the curator (D-346) | the main agent raises something the owner forgot, unprompted, and stays silent when the digest is empty |
| 8 | **More hands** | Enable Banking for bank accounts; an MCP aggregator (Composio or Pipedream) for the long tail of apps | the main agent triages every channel |
| 9 | **Missions at full power** | ultracode on; non-code missions for the main agent (compare, buy, book, cancel); cross-vendor review on every code mission | the main agent completes an errand end to end; a code mission lands a PR reviewed by the other vendor |
| 10 | **Later** | WhatsApp sending, and the agents' own number (the owner's existing Baileys number, one group per agent; the owner's account is read since D-368) and other networks through bridges; the Mac as a node (`imsg`, real Chrome) (D-248); voice (Twilio FR number + ElevenLabs or Vapi EU) and meetings (transcript import first); remote workers; spec and decision-log cleanup of v1.1 leftovers; **Linear tickets created by agents** in the owner's workspace for the work they find (an idea, not designed; the owner moved their tasks to Linear, D-371) | as the owner's use asks |

*Step 2 as built (2026-12-05, D-249 to D-284, `docs/plans/step2-unblock.md`; merged in PR #82 on 2026-12-07):*
everything in its row is in the code and tested against mocks and recorded fixtures; there were no RLS policies to
drop, and the labels went with migration 0014 (D-256). Its done-when (a real Slack message answered from the owner's
account, the owner talking to Lead Perso in its topic) needs the owner's live checks listed in `STATUS.md`
[UNVERIFIED].

*Step 3 (in progress, 2026-12-07):* the owner chose a VPS and started provisioning it (Q4, D-324); the host is not
named in this public repository.

*Step 4 as built (2026-12-07, D-285 to D-324, `docs/plans/step4-engine-pool.md`, branch `engine-pool`):* everything in
its row is in the code and tested against fakes (a fake `codex app-server` speaking the real framing) and recorded
fixtures; migrations 0022 and 0023. The owner's no-limits directive of 2026-12-07 (D-315 to D-323, migrations 0024 to
0028) landed on the same branch and supersedes the plan's reserves, spend caps, session caps, budgets and "waiting
beats paying": a lane is skipped only when its vendor refuses it, and the Console key ends every Anthropic ladder.
The Q-reader's move to Sonnet was measured live and rejected (D-314). Its done-when (the `Lanes:` line on live lanes, in
`sbrain status` and `/status` since the brief stopped printing it, D-358; a mission falling over to Codex when Anthropic refuses both plans) needs the owner's live checks listed in
`STATUS.md` [UNVERIFIED].

*Step 4b as built (2026-12-08, D-325 to D-352, `docs/plans/step4b-main-agent-memory.md`, branch
`main-agent-memory`, not deployed):* everything in its row is in the code and tested against fakes, scripted vendors
and recorded fixtures; migrations 0029 to 0043. One main agent talks to the owner on every surface and handles what
comes in, in one inbound session per item; cases and consults are gone. A thread is one engine session seeded with a
frozen pack out of `knowledge/` and recall on every turn; it leaves a note when it closes, and the nightly curator
merges the notes. History from before a source's activation is absorbed into memory, never triaged. Its done-when (a
thread on a later day continues from yesterday without the owner restating it) passes on the `s-continuity` cassettes,
recorded live on 2026-12-08 (D-351); on the owner's instance it needs the live checks listed in `STATUS.md`
[UNVERIFIED]. The issue's line criterion is missed: `sbrain/src` grew by about 2,060 lines net (D-352). It pulled
step 7's memory part forward (the scope boost, the shared memory folder, the curator); step 7 keeps hybrid retrieval
and initiative.

*A source outside the steps, the owner's Bear notes (built 2026-12-09 on branch `source-bear`, D-360, D-361; migration
0046):* a pusher on the Mac sends the notes that changed every minute over ssh, and every note is absorbed into
`knowledge/`. It needs the VPS (step 3) and the owner's install on the Mac (`deploy/mac/README.md`) [UNVERIFIED live].
*AI data exports (2026-12-09, D-362, D-363, branch `source-ai-exports`):* `sbrain import claude|chatgpt` reads the
owner's Claude.ai and ChatGPT data exports into a source each, absorbed into `knowledge/`, never triaged; a later export
adds only what is new. Built and tested on made-up exports; the owner's first real import is the live check listed in
`STATUS.md` [UNVERIFIED].
*Step 5 as built (2026-12-09, D-364 to D-367, branch `source-google`; migration 0047):* the owner's own Google OAuth
client and `sbrain google login <label>` (loopback or pasted redirect, one sign-in per account, a refused one is alert
2); the `gmail` connector (the whole mailbox imported, `history.list` every minute, each email an event in its thread,
triaged like Slack and Telegram, promotions and social stored only, history absorbed mailbox by mailbox); the
`google_calendar` connector (every calendar, instances by sync token, each version an event at its start, never
triaged); the agenda (`sbrain calendar`, the brief's "📅 Aujourd'hui"); `gmail.message.reply|send` through the Writer and
`message_send`, `gmail.thread.modify`, `calendar.event.create|update|respond`, each once through the outbox with its
reconcile. Tested against scripted accounts; its done-when (a reply to an email in the owner's name, once, even after a
crash; tomorrow's meetings prepared) needs the owner's Google Cloud project, two sign-ins and the live checks listed in
`STATUS.md` [UNVERIFIED]. Not built: attachments of emails (named, not downloaded), Gmail push (Pub/Sub), IMAP/JMAP.

*WhatsApp, read-only (2026-12-09, D-368, D-369, branch `source-whatsapp`, not deployed):* pulled forward from step 10
by the owner. The owner's personal number is linked as a companion device through whatsmeow (a Go sidecar,
`sbrain/sidecars/whatsapp`) and read: one-to-one and group chats, history at the first link (absorbed), live messages
triaged like Telegram; nothing is ever sent. Tested with `go test` and against a fake sidecar; linking and reading a
real account are the owner's live checks in `STATUS.md` [UNVERIFIED]. Sending stays step 10, behind a new decision.

*The usable MVP as built (2026-12-17, D-427 to D-435, branch `usable-mvp`, migrations 0051 and 0052, not deployed):* the parts of
the two workflows above. Pull mode (D-427). `message_find`, whole threads in `memory_get`, a `<latest>` block for a
person the owner names, Slack conversation names and a catch-up after an outage on Slack and Telegram (D-430), with a
Lead charter that uses them and `sbrain project bootstrap` for each project's `PROJECT.md`. Live turns and Stop
(D-434). Quick answers from a warm Claude session, sent only on the owner's tap (D-428). For the memory: history an
offline rebuild covered marked absorbed (D-429), and a first sleep that loses no day (D-433). For operations: refusals
classified (D-431), alerts that reach the owner with no brief (D-432), units installed on every deploy, and a restore
test that works on a large dump. In the cockpit: the thread page follows a turn live with Stop and its review cards
inline (D-434), `/quick` (D-428), and the Knowledge conversation on the live memory (D-435). Tested on synthetic data,
scripted vendors and fakes. Its done-when is the two workflows on the owner's instance, the smoke tests listed in
`STATUS.md` [UNVERIFIED].

**Stop condition (kept from v1.1, R18):** if two consecutive weeks of running or supervising the system cost more than
they return, stop and simplify.

---

## 17. Risks and unknowns register

**Likelihood (L) and impact (I):** H = high, M = medium, L = low. Security risks of v1.1 are withdrawn (D-239); the
ones below are about capability, capacity and reliability.

| ID | Risk / unknown | L | I | Mitigation | Spike or trigger |
|---|---|---|---|---|---|
| R1 | Claude Code / Codex churn breaks a session option, a flag or the stream format | H | M | pinned versions; replay suite on every bump; monthly upgrade window | every bump |
| R7 | Notification fatigue or bad triage destroys trust | M | H | deterministic tiers, the owner's modes, quiet hours and windows (no interrupt cap, D-322), one-tap labels, the `Not needed` rate | weekly |
| R8 | The Writer adds promises or sounds generic | M | M | style cards and exemplars (no containment check since D-318: the owner reads the `done` line); the Writer on Gemini below Neon, Opus 5.5 as fallback (D-247) | monthly A/B |
| R9 | Memory rot: agents write wrong claims now that they write directly | M | H | status always rendered; raw history always searchable; corrections become regression cases; the review queue | memory-health line |
| R13 | A vendor changes subscription terms or pricing again (Anthropic changed it twice in 2026) | H | M | stay inside each vendor's line (§12.1); the pool moves load to other lanes; `claude-api` as fallback | monthly |
| R14 | Gmail OAuth refresh tokens expire (7 days in Testing mode) | M | M | the owner's own client with its consent screen In production (personal account) or Internal (Workspace); a refused sign-in is alert 2 with the command to log in again (D-364) | step 5 |
| R18 | Running the system becomes a job | M | H | one service, four alerts, a five-line weekly report, supervision time measured; the stop condition | weekly |
| R21 | A runaway agent burns the plan windows or the API budgets | M | M | provider-side caps, the Lanes line of `sbrain status` and `/status`, the owner's pause and halt (no reserve or per-lane cap of sbrain's, D-316) | — |
| R32 | Anthropic restricts always-on use of a subscription ("ordinary, individual usage"), or treats two accounts in rotation as abuse | M | H | one plan at a time instead of rotation (D-247); `claude-api` and Codex absorb load; a lane Anthropic refuses is skipped (D-316) | D-243 |
| R33 | A lost account (WhatsApp, LinkedIn, Discord, Google) through automation detection | M | M | official APIs where they exist; bridges over unofficial clients (no send caps or recipient restrictions, D-318: the owner accepts the risk); WhatsApp read-only on whatsmeow, linked once, backoff on reconnect, a current whatsmeow, alerts on ban, outdated client and phone unseen (D-368: about 1.5–4 %/yr temporary ban, 0.25–1 %/yr permanent [ASSUMPTION]) | step 8; WhatsApp built |
| R34 | An agent acts wrongly in the owner's name (bad reply, wrong purchase, deleted data) | M | M | trace, the `done` line on every action, owner rules added after the first surprise, backups, halt (no approval cards or card caps, D-318) | first month |
| R35 | Bot protection blocks the agent on key sites (Amazon, banks, administrations) | H | M | Browser Use Cloud with residential proxies and persistent profiles; a Mac node later if that is not enough (D-248) | step 6(a) |
| R36 | 3-D Secure friction makes purchases slower than doing them by hand | M | L | small amounts pass often without a challenge; one-tap ping; measured in the purchase pilot | step 6(b) |
| R37 | The Mac is asleep or offline when its hands are needed (iMessage, Chrome) | H | L | retryable failure, the action waits; an always-on small box later if it matters | when the Mac node comes back (D-248) |
| R38 | Inbound volume from every channel multiplies triage cost (D-237) | H | M | deterministic prefilter first; triage stays on Opus 5.5 medium (Sonnet 5.5 failed the triage eval, D-314); codex runs triage when both plans are refused (D-316) | weekly |

---

## Spec section map

See the map at the bottom of [ARCHITECTURE.md](ARCHITECTURE.md).
