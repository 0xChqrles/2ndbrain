# Status

_Last updated: 2026-12-02_

## Phase: M0, M1, M2 and M3 built → next: M4 ops (MVP done)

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
- **Revocation and `/pause`** (#31): `sbrain revoke approval|session|tree|source`, `agent pause|resume`, and `telegram lock|unlock`. Also:
  - the soft pause: pending cards stay approvable; autonomous activations wait;
  - halt parks cases before their card, resume brings them back paused, and the owner restarts or closes each from one card or `sbrain case`;
  - a property test checks that nothing revoked executes.
- **PWA cockpit** (#44) in serve on 127.0.0.1:8792:
  - an inbox with Approve/Reject bound to the full rendered hash, held and waiting items;
  - readable Lead conversations with reply (`lead.turn` jobs), focus and halt controls;
  - paired devices (`sbrain cockpit pair`), CSRF tokens, CSP `default-src 'self'`, no dependency;
  - web push (RFC 8291, checked against its test vector);
  - Telegram "Open" buttons when `SBRAIN_COCKPIT_URL` is set;
  - `needs_step_up` stays CLI-only for every other channel.
- **S-async:** past orch's wait the Lead keeps working in the background. A late answer withdraws the no-answer card and rechecks the case with it, and the owner is told. **R9:** a per-sender Q-read quota, and owner tasks are claimed first.
- **Scenarios:** S-focus, S-async, S-halt, R8 and R9 run as replay scenarios, recorded live; with the M0–M2 scenarios that makes 13/13 green. The crash suite passes 41/41.
- **Decided 2026-12-02 (Q3 → D-207):** two subscriptions, so system work may use a plan window up to 95%, like owner work. The 80% limit for event-driven work is gone.
- **Fixed along the way:** three clock bugs made tests fail once the real date passed the fixtures' dates. Claim session expiry, boot reconcile and the proxy's session check now use the gate's clock. Separately, the commitment lexicon now accepts the CoS's no-answer reply (D-208).
- **Needs the owner (no code):** publish the cockpit on the tailnet (`tailscale serve --bg 8792`), pair the phone, add it to the home screen and allow notifications (README "Web cockpit").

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
Defaults apply until answered.

| # | Question | Default |
|---|---|---|
| ~~Q1~~ | ~~Company policy~~ | **Answered → D-106** (supportive; mostly open source) |
| ~~Q2~~ | ~~Telegram for personal content~~ | **Moot after D-113**: Telegram may carry everything; PWA cockpit from M3 |
| ~~Q3~~ | ~~Plan-limit share for system-initiated work~~ | **Answered → D-207**: two subscriptions; system work may use a window up to 95%, like owner work |
| Q4 | VPS provider/region | EU, Hetzner-class, 8 vCPU / 16 GB for MVP–P1, resized to 32 GB for P2 |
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
| Q15 | Build `lead_deep` (owner-triggered read-only research workflows for Leads, own $20/day and $100/month scope) in P2? It goes beyond your stated model | Yes, behind a flag |

## Environment notes

- Dev machine: macOS, Node 22 (spec targets Node 24 LTS), pnpm, Docker, Postgres client, gh (authenticated).
  No Tailscale installed yet.
- No VPS provisioned. No API keys configured in this repo, and none should be.
