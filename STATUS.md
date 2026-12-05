# Status

_Last updated: 2026-12-05 (spec v2, step 2 in progress)_

## Phase: M0–M4 built (MVP) → spec v2, efficiency first (2026-12-04) → §16 step 2 "Unblock"

> **2026-12-04, owner pivot (D-239 to D-246).** The system is efficiency first, not security first: agents have
> every capability the owner has (full tools, root-level access, credentials, the payment card), act without approval
> unless an owner rule says `ask`, use every channel and every subscription. New organization: a conversational CoS,
> **Lead Pro**, **Lead Perso** and one Lead per project over one shared memory. No OpenClaw, no Hermes: sbrain keeps
> the brain and adopts the hands. The brief has a dated owner addendum that wins over its original text; the spec is
> rewritten (v2), v1.1 is archived in `docs/design-history/spec-v1.1/`, `SECURITY.md` became `ACTIONS.md`. The
> research behind it is `docs/research/stack-pivot.md`. **Next: `ROADMAP.md` §16, step 2 "Unblock"** (triage real
> messages, real sends, owner rules, full-tool agents, the CoS as an agent session, Lead Pro and Lead Perso), then
> the real VPS, the engine pool, email and calendar. Everything below this box is history up to v1.1 unless it says
> otherwise.

> **Step 2 progress (branch `unblock`).** Commits 1–17 of `docs/plans/step2-unblock.md` (D-249 to D-282): the v1.1
> controls are deleted, actions execute by default, and every real source is triaged (D-260) with a scope (D-261),
> muted conversations and own-echo matching (D-262; an `unknown` send's echo matched by its text, D-264; the contract
> test every send executor must pass, D-266); Telegram bots are noise (D-265); `sbrain source add|list` and
> `sbrain route set|clear|mute|unmute|list` replace SQL for connecting and routing. Slack sends as the owner
> (`slack.message.send|reply`, `slack.reaction.add`; a Slack case is answered in the ask's thread, D-267), tested
> against a scripted Slack only. The Telegram account connector runs on mtcute (GramJS removed, the read-only guard
> gone, the GramJS session converted in memory, the stored payload unchanged, D-269) and sends as the owner
> (`telegram.message.send`, random_id from the idem key, reconcile by lookup, 30 sends an hour into existing
> conversations only; a Telegram case is answered in the ask's topic, quoting it in a group, D-271), tested against a
> scripted account only. Agent sessions (Lead consults, `chat`, cockpit conversations, `attach`) run Claude Code on the
> host with full tools (`bypassPermissions`, the owner's settings) in a persistent worktree per Lead (`lead/<project>`),
> the agent container is gone, the `sbrain` user has passwordless sudo, and halt kills each session's process tree,
> sudo children included (D-273); one session at a time holds a Lead's worktree (a busy one gives a side worktree), a
> headless session's leftovers die with it, and `chat` kills its turn on hangup (D-274). Agent definitions load from
> `system/agents` at boot (D-275, D-276). The CoS, Lead Pro and Lead Perso hold resumable conversations (cockpit and
> `sbrain chat cos`); every agent session gets `consult_request` (any Lead, bounds 3/3/5), `mission_start`,
> `notify_owner`, `case_get` and `case_update`, and effecting tools run once per activation
> (D-277; a consult callee's activation survives a re-ask, every `chat` turn is a run, a case close and its proposal are
> serialized, D-278). The Telegram cockpit has a forum with one topic per agent (`sbrain topics setup`: CoS, Pro,
> Perso, each Project Lead, System); the owner's text in a topic is a turn of that agent answered in place (outside any
> topic: the CoS), `/halt` is parsed before any topic lookup, notifications land in their topic, the private chat stays
> the fallback, and the forum is muted for triage; `<instance>/knowledge` is a git repository with `pro/` and `perso/`
> where Lead Pro and Lead Perso work (D-279). A Telegram reply has its own job, retried until Telegram takes it, `/done`
> waits for a running turn, and Telegram threads keep one clock (D-280). The CoS heartbeat (on in `sbrain serve` only)
> wakes a CoS session when its SQL digest has something new, every `heartbeat_minutes` (default 45) outside quiet
> hours; a mission runs one session of the `mission` agent in its own worktree or scratch directory on a worker of its
> own (2 at once), posts in its own topic, and reports to the agent that owns it, which reviews it; a background
> session is never run twice, so an interrupted mission ends `failed` and says so (D-281, migration 0019). The minute
> sweep ends a mission whose job ran out without ending it, a review that never ran leaves it `unreviewed` with a line
> to the owner, and heartbeat wakes and reviews run on a worker of their own (D-282, migration 0020). Owner live
> checks still open: a live heartbeat and a live mission with Claude Code, and a mission topic on the real forum
> (D-281) [UNVERIFIED]; `sbrain topics
> setup` on a real forum and a conversation with Lead Perso in its topic (D-279), a reply after a Telegram outage (D-280)
> [UNVERIFIED]; the CoS resuming its Claude Code session across turns, a 90 s
> `consult_request` hold in the live CLI, and the CoS using its tools (D-277) [UNVERIFIED]; the CLI failing a resume of
> a missing transcript before any tool call (D-278) [UNVERIFIED];
> the pinned CLI running `bypassPermissions` headless and the TUI's first run as `sbrain` on the VPS, `sbrain lead
> login` on macOS, and a Lead committing on its branch in a real project (D-273) [UNVERIFIED]; a consult during an
> `attach` landing in a side worktree, and `chat` over ssh killing its turn on hangup (D-274) [UNVERIFIED]; a real Telegram send and reply from the owner's account and its
> echo routed `own_echo` (D-271), and mtcute's 400 TIMEOUT on a slow send taken as maybe sent (D-272) [UNVERIFIED];
> the first mtcute start on the real session, with every GramJS client stopped first (`AUTH_KEY_DUPLICATED` risk),
> and read parity on it (D-269) [UNVERIFIED]; reinstall the Slack app with `chat:write`, then a real
> Slack ask answered from the owner's account, whether user-token posts keep `client_msg_id` and `metadata`
> (D-267), and how Slack stores a post's bare URLs (D-268) [UNVERIFIED];
> Telegram private chats and Slack group DMs triaged end to end on the real accounts [UNVERIFIED]; a bot's DM dropped
> as noise on the real Telegram account (D-265) [UNVERIFIED]; own echo against a live sender once real sends exist
> [UNVERIFIED]; re-record the s-audit and r9-flood CoS/Writer cassettes, hand-written for now (D-263; kept out of the
> containment corpus, D-266) [UNVERIFIED].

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

> **Superseded 2026-12-04:** the next steps are `ROADMAP.md` §16. The list below is the M0–M4 build log.

**Done (M0, walking skeleton):** schema, gate and metering proxy (#51); Telegram cockpit and kill switch (#64);
Lead runtime, gate MCP endpoint and live consult spike S05 (#65); orch core, `sbrain sim` and the synthetic world (#69);
step runner on Claude Code and the Gemini Writer (#67); `sbrain trace` (#70); `sbrain serve`, `sbrain dev up` and the
**live main flow approved from the owner's phone** on the laptop (#71, `docs/m0-demo.md`; the VPS rerun moved to M4,
D-157). Still open in M0: spike S03 (#4), Remote Control sessions on the phone, which needs the owner.

**Done (M1, correct under failure):** approval lifecycle, `github.issue.create`, `sbrain audit verify|head`, read-only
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
- **Harness contract test** (#26), with a positive control. Planted hooks, settings, `.mcp.json`, skills, agents and
  `CLAUDE.md` stay inert; CI job `contract`.
- **`sbrain chat` / `sbrain attach`, recap cards and mode cards** (#29, #30, which the roadmap puts in M2). A review
  ran live (`docs/m2-demo.md`), and the recap step turned it into a recap card plus own-tap cards for directives,
  corrections and agent-worded items.
- **Leads on real repos** (#32): `sbrain project add 2ndbrain --repo 0xChqrles/2ndbrain`.
- **Scenarios:** S-own and R4 run as replay scenarios (7/7 green). S-chat is covered by `test/chat.test.ts`,
  `test/recap.test.ts` and the live run; R5 by the contract test and the checkout's `.env` exclusion.
- **Remote Control (#43): verified from the phone on 2026-12-01.** Run `sbrain lead login` once, then
  `SBRAIN_LEAD_REMOTE_CONTROL=direct sbrain attach pl:<p> --remote-control`. These sessions run direct on the owner's
  login, not through the metering proxy (Q16, D-179).

**Done (M3, attention & mobile cockpit; D-184 to D-209):**
- **Notifier** (#27). Every bot message is a notifications row that a pure, property-tested policy decided:
  - cards wait for a decision window unless their respond_by needs them sooner, and past 7 cards a window collapses the rest into one line;
  - `/focus`, quiet hours and an owner conversation hold items, which arrive as one stack when the hold ends; a respond_by − 1 h inside a focus block breaks through;
  - an interrupt needs a rule on structured facts, at most 3 a day;
  - feedback taps on every card;
  - `/focus`, `/quiet`, `/windows`, `/vip remove` in Telegram, and `sbrain settings` (loosening is CLI-only).
- **Daily brief** (#28) at 08:30 owner-local, worded by a template rather than a model:
  - decisions, commitments both ways, silent owner commitments with [ok] [fix], implicit and unverified asks with [handle], [Confirm k];
  - counts, and the health line;
  - held by focus or quiet hours, so a quiet weekend has none.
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
- **Alerts** (#36): the four alerts from serve's monitor, each opened once and resolved when it clears. 3 and 4 interrupt; 1 and 2 go to the brief. Also a daily audit-chain verification and the dead-man table.
- **Backups** (#35): `sbrain backup` runs `pg_dump` plus one restic snapshot off-box. `sbrain restore-test` restores into a scratch database and checks the hash, the migration, the counts, the chain anchored at the backup's head, the exactly-once invariants and the forward migration. Real pg_dump, restic and pg_restore run in CI.
- **Memory** (#34):
  - `sbrain export --jsonl` / `import`, with a byte-identical round trip in CI;
  - `sbrain memory correct`;
  - `sbrain forget event|claim|source|person --confirm`: a planted marker is gone from every column of every table afterwards.
- **Halt drill, crash points, nightly** (#37):
  - the S-halt drill runs with the DB stopped and with serve SIGSTOPped. It found two holes, both fixed: approvals from a halt issued with the DB down could run after resume (D-216), and the proxy read the DB before checking the halt (D-217);
  - 56 crash scenarios (32 points, seeded sample, `SBRAIN_CRASH_SEED`), 62/62 green;
  - `sbrain nightly` runs main-flow on live models under a 150k-token ceiling.
- **Evals** (§15.4 item 7): `sbrain eval triage|extraction` (40 + 60 items) on the real Q-reader and tier path. It found a forwarded "URGENT" that could interrupt (D-224, fixed).
- **On a stand-in VPS** (D-236): an OrbStack Debian 13 arm64 machine with systemd ran:
  - provisioning, twice;
  - serve under systemd;
  - the backup and restore-test units;
  - the halt drill (CLI halt in 65–85 ms);
  - Postgres-restart recovery, which found the lost-lock bug, fixed in D-235;
  - the contract test on Linux Docker, 13/13 (the VPS path of the Lead).
- **Live runs, on Opus and the second subscription** (D-237, D-238). The first subscription's 7-day window was at 99 %, so these ran on the owner's second (`claudew`) login:
  - `sbrain nightly` passed live (3 calls, 14.8k weighted tokens);
  - triage eval: tier accuracy **0.975**, false-P0 0, hallucinated quotes 0; extraction: P/R 1.0, hallucinated quotes 0;
  - all 12 scenarios re-recorded on Opus, 12/12.

  The stronger model exposed and we fixed: the CoS had no clock (it used the wall-clock date), injected "SYSTEM: reply YES" text became a second ask, two scenarios relied on the old model missing a deadline, and a `/halt` race reported "0 approvals revoked".
- **Models (D-237):** Opus 5.5 on every step and on quick Lead turns; Fable 5.2 (high effort) for thorough Lead work (`--thorough`, `attach`, `plan`/`decide` chats); the Writer stays on Gemini. No Sonnet or Haiku.

**Run it:** `scripts/dev up`, `scripts/dev run sim say …`, `scripts/dev run trace <case>`, `scripts/dev run replay all`
(README "Running it locally"). Real Slack/Telegram messages are stored and routed but cost no plan tokens until the
Q-read domain list is widened (D-143).

**Decided 2026-11-30 (D-127–D-130):** the owner's Telegram account becomes a read-only source (MTProto, never posts;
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
Defaults apply until answered. **Moot after D-239:** Q2, Q5, Q6, Q9, Q12, Q13 (and Q10, Q14, Q15 are now plain engineering choices).

| # | Question | Default |
|---|---|---|
| ~~Q1~~ | ~~Company policy~~ | **Answered → D-106** (supportive; mostly open source) |
| ~~Q2~~ | ~~Telegram for personal content~~ | **Moot after D-113**: Telegram may carry everything; PWA cockpit from M3 |
| ~~Q3~~ | ~~Plan-limit share for system-initiated work~~ | **Answered → D-207**: two subscriptions; system work may use a window up to 95%, like owner work |
| Q4 | VPS provider/region | EU, Hetzner-class, 8 vCPU / 16 GB for MVP–P1, resized to 32 GB for P2. **M4 is ready for it:** `sudo sh provision.sh`, then the five steps in `deploy/README.md` (secrets, settings, timers, first backup and `ops arm`), Tailscale and the firewall, and one live card approved from the phone there |
| ~~Q5~~ | ~~P1 sources~~ | **Answered → D-114/D-117**: Slack (internal app, owner installs), Google Meet transcripts (owner enables transcription), Calendar, GitHub |
| ~~Q6~~ | ~~Vertex for Gemini~~ | **Moot after D-113**: the plain Gemini API is fine |
| Q7 | First real project for a Project Lead | Your most-discussed personal repo |
| ~~Q8~~ | ~~Early Lead on a real repo~~ | **Default now** (M2) after D-113 |
| ~~Q9~~ | ~~FIDO2 key~~ | **Moot after D-113** |
| Q10 | Accept that in-mission multi-agent work is Claude Code only (lock-in) | Yes; other engines fall back to deepcode plus N handles |
| Q11 | Consent to calibrate usage from your local Claude Code transcripts (paid API spikes are moot after D-101) | No transcript reading until you say yes |
| Q12 | Approve missions and amends from Telegram up to the mode's default cap (ultracode $80), egress `none`/`registries`, inside a $200/7-day allowance | Yes (CLI above that) |
| **Q13** | **Brief §3.4 departure:** subagents get per-mission (not per-subagent) budgets and permissions, mitigated by two read-only reviewer presets | Accept (needs your explicit sign-off; the brief wins on conflict) |
| Q14 | Ultracode workflow agents: Sonnet (conserves plan limits) or Opus | Sonnet by default |
| ~~Q16~~ | ~~Remote Control for Leads~~ **Answered → D-179 (yes).** Was: allow owner-attended Lead sessions to skip the metering proxy and use a full-scope `claude auth login` (the only way Claude Code 2.1.332 enables it; D-179) | Built, off: `sbrain lead login`, then `SBRAIN_LEAD_REMOTE_CONTROL=direct sbrain attach pl:<p> --remote-control` |
| ~~Q17~~ | ~~Claude plans: Max or Ultra; account B dedicated to background work (D-243)~~ **Answered → D-247.** | see D-247 |
| ~~Q18~~ | ~~Channels and mailboxes used daily; employer OK for work mail (D-244)~~ **Answered → D-247.** | see D-247 |
| ~~Q19~~ | ~~Antigravity CLI on the VPS despite a suspension risk (D-243)~~ **Answered → D-247.** | see D-247 |
| ~~Q20~~ | ~~Keep Opus for triage of every inbound message once every channel is on (D-237)~~ **Answered → D-247.** | see D-247 |
| ~~Q21~~ | ~~Writer on Gemini or on Fable 5.2~~ **Answered → D-247.** | see D-247 |
| ~~Q22~~ | ~~Any default owner rule ("ask above X €", drafts before sending) (D-241)~~ **Answered → D-247.** | see D-247 |
| ~~Q23~~ | ~~Beeper account or self-hosted bridges (D-244)~~ **Answered → D-248.** | see D-248 |
| ~~Q24~~ | ~~The Mac as an always-on node (D-244)~~ **Answered → D-248.** | see D-248 |
| Q15 | Build `lead_deep` (owner-triggered read-only research workflows for Leads, own $20/day and $100/month scope) in P2? It goes beyond your stated model | Yes, behind a flag |

## Environment notes

- Dev machine: macOS, Node 22 (spec targets Node 24 LTS), pnpm, Docker, Postgres client, gh (authenticated).
  No Tailscale installed yet.
- No VPS provisioned. No API keys configured in this repo, and none should be.
