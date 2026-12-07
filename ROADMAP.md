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

Ordered steps. Each one is usable on its own and ends with something the owner uses that day. Efforts are
[ASSUMPTION] with Claude Code implementing.

| # | Step | Builds | Done when |
|---|---|---|---|
| 1 | **Spec v2** (this change) | brief addendum, D-239 to D-246, spec rewritten, `AGENTS.md` ground rules, v1.1 archived | a coding agent reading the repo no longer re-introduces controls |
| 2 | **Unblock** (2–4 days) | triage every real source (remove the `pipelineDomains` default); policy reduced to halt → schema → execute (D-247: no `owner_rules` code yet; charters tell agents to ask before buying); remove the `money` ban; real send executors for Slack (user `chat:write`) and the Telegram account (GramJS → mtcute migration; the read-only guard goes); agent sessions with full tools on writable worktrees as a sudoer (D-242); **the CoS as an agent session** with tools, heartbeat and the right to start Leads and missions; **Lead Pro and Lead Perso** defined, with their topics and `knowledge/pro`, `knowledge/perso`; `scope` column and routing; delete the contract test, `boundaries.test.ts`, the policy property tests, the injection red-team scenarios, the Telegram lock and URL defanging; drop labels and RLS in one migration | a real Slack message is triaged and the CoS answers it from the owner's account; the owner talks to Lead Perso in its topic |
| 3 | **Real VPS** (1 day, owner) | provision the VPS (Q4), Tailscale, deploy | sbrain runs with the laptop closed |
| 4 | **Engine pool** (3–5 days) | `plan_windows` with an account dimension; one Claude plan until it is empty, then the other (D-247); `codex app-server daemon` and its `account/rateLimits/read` poller; a paid Gemini key for the Writer (tier below Neon); no lane below Opus 5.5 medium (D-247) except the Q-reader, moved to Sonnet 5.5 medium once the triage eval passes (D-248); the `codex` driver for missions and cross-vendor review; `claude-api` lane on the plans' API credits | the daily brief shows each lane's headroom; a mission falls over to Codex when Anthropic refuses both plans (no reserve, D-316) |
| 5 | **Email and calendar, read and write** (3–5 days) | Gmail API for several personal mailboxes and one work mailbox (Personal-mode OAuth client for personal accounts); `email.send/reply/archive/label`; Google Calendar read and write; `message.send` as one typed action across channels | the CoS replies to an email in the owner's name, once, even after a crash; Lead Pro prepares tomorrow's meetings |
| 6 | **Spikes, one day each, in parallel** | (a) browser: Playwright MCP vs Browser Use Cloud, including persistent logged-in profiles; (b) **purchase pilot**: ten real small purchases on a capped Revolut virtual card with `bw` for logins and the 3-D Secure ping; (c) Gmail with several personal mailboxes and the work mailbox (Workspace admin policy on third-party OAuth apps) | each spike ends with an adopt/reject line in `DECISIONS.md` |
| 7 | **Memory and initiative** (1–2 weeks) | pgvector + pg_textsearch + RRF behind `memory_search`; scope boost; auto-confirmation rules (D-245); shared auto-memory directory; agent-written skills and the curator; heartbeat with the SQL digest; self-scheduled wake-ups; owner routines in plain language; the "possibly forgotten" brief section | the CoS raises something the owner forgot, unprompted, and stays silent when the digest is empty |
| 8 | **More hands** | Enable Banking for bank accounts; an MCP aggregator (Composio or Pipedream) for the long tail of apps | the CoS triages every channel |
| 9 | **Missions at full power** | ultracode on; non-code missions for Lead Perso (compare, buy, book, cancel); cross-vendor review on every code mission | Lead Perso completes an errand end to end; a code mission lands a PR reviewed by the other vendor |
| 10 | **Later** | WhatsApp (owner's existing Baileys number, one group per agent) and other networks through bridges; the Mac as a node (`imsg`, real Chrome) (D-248); voice (Twilio FR number + ElevenLabs or Vapi EU) and meetings (transcript import first); remote workers; spec and decision-log cleanup of v1.1 leftovers | as the owner's use asks |

*Step 2 as built (2026-12-05, D-249 to D-284, `docs/plans/step2-unblock.md`):* everything in its row is in the code and
tested against mocks and recorded fixtures; there were no RLS policies to drop, and the labels went with migration 0014
(D-256). Its done-when (a real Slack message answered from the owner's account, the owner talking to Lead Perso in
its topic) needs the owner's live checks listed in `STATUS.md` [UNVERIFIED].

**Stop condition (kept from v1.1, R18):** if two consecutive weeks of running or supervising the system cost more than
they return, stop and simplify.

---

## 17. Risks and unknowns register

**Likelihood (L) and impact (I):** H = high, M = medium, L = low. Security risks of v1.1 are withdrawn (D-239); the
ones below are about capability, capacity and reliability.

| ID | Risk / unknown | L | I | Mitigation | Spike or trigger |
|---|---|---|---|---|---|
| R1 | Claude Code / Codex churn breaks a session option, a flag or the stream format | H | M | pinned versions; replay suite on every bump; monthly upgrade window | every bump |
| R7 | Notification fatigue or bad triage destroys trust | M | H | deterministic tiers, interrupt cap, windows, one-tap labels, the `Not needed` rate | weekly |
| R8 | The Writer adds promises or sounds generic | M | M | style cards and exemplars (no containment check since D-318: the owner reads the `done` line); the Writer on Gemini below Neon, Opus 5.5 as fallback (D-247) | monthly A/B |
| R9 | Memory rot: agents write wrong claims now that they write directly | M | H | status always rendered; raw history always searchable; corrections become regression cases; the review queue | memory-health line |
| R13 | A vendor changes subscription terms or pricing again (Anthropic changed it twice in 2026) | H | M | stay inside each vendor's line (§12.1); the pool moves load to other lanes; `claude-api` as fallback | monthly |
| R14 | Gmail OAuth refresh tokens expire (7 days in Testing mode) | M | M | Personal-mode client; the connector-stale alert | step 5 |
| R18 | Running the system becomes a job | M | H | one service, four alerts, a five-line weekly report, supervision time measured; the stop condition | weekly |
| R21 | A runaway agent burns the plan windows or the API budgets | M | M | provider-side caps, the brief's Lanes line, the owner's pause and halt (no reserve or per-lane cap of sbrain's, D-316) | — |
| R32 | Anthropic restricts always-on use of a subscription ("ordinary, individual usage"), or treats two accounts in rotation as abuse | M | H | one role per account instead of rotation; `claude-api` and Codex absorb load; plan-window shedding | D-243 |
| R33 | A lost account (WhatsApp, LinkedIn, Discord, Google) through automation detection | M | M | official APIs where they exist; bridges over unofficial clients (no send caps or recipient restrictions, D-318: the owner accepts the risk) | step 8 |
| R34 | An agent acts wrongly in the owner's name (bad reply, wrong purchase, deleted data) | M | M | trace, owner rules added after the first surprise, capped card, backups, halt | first month |
| R35 | Bot protection blocks the agent on key sites (Amazon, banks, administrations) | H | M | Browser Use Cloud with residential proxies and persistent profiles; a Mac node later if that is not enough (D-248) | step 6(a) |
| R36 | 3-D Secure friction makes purchases slower than doing them by hand | M | L | small amounts pass often without a challenge; one-tap ping; measured in the purchase pilot | step 6(b) |
| R37 | The Mac is asleep or offline when its hands are needed (iMessage, Chrome) | H | L | retryable failure, the action waits; an always-on small box later if it matters | when the Mac node comes back (D-248) |
| R38 | Inbound volume from every channel multiplies triage cost (D-237) | H | M | deterministic prefilter first; triage on Sonnet 5.5 medium (D-248), checked by the triage eval | weekly |

---

## Spec section map

See the map at the bottom of [ARCHITECTURE.md](ARCHITECTURE.md).
