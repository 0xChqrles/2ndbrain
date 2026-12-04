# Brief gap audit: sbrain spec and code vs the founding brief and the 2026-12-04 efficiency-first pivot

Scope and method. I read in full `docs/founding-brief.md` (739 lines), `VISION.md`, `REQUIREMENTS.md`, `STATUS.md` and `ROADMAP.md`. I skimmed `ARCHITECTURE.md`, `SECURITY.md`, `ORGANIZATION.md`, `INTERFACE.md`, `MEMORY.md` and every row of `DECISIONS.md` (D-01 to D-237; D-215 and D-220 do not exist). I measured `sbrain/` with `wc`/`grep` at commit `09d2d3d` on branch `models-opus-fable`. The working tree also holds uncommitted edits to `orch/cases.ts`, `system/agents/cos.md` and some fixtures, which I did not audit. Repo citations are `path:line`. Web citations appear only in the last question.

Baseline sizes:
- **Code:** `sbrain/src` is **24,746 TS LOC**, about 2.2× the ROADMAP §15.3 estimate of 11,250 (`ROADMAP.md:108-127`). On top of that: `sbrain/test` 14,298 LOC, `sbrain/migrations` 1,716 SQL lines.
- **Docs (words):** the spec docs total about 107k words. DECISIONS.md 39,301; ARCHITECTURE.md 23,877; SECURITY.md 10,032; ROADMAP.md 8,264; MEMORY.md 4,443; ORGANIZATION.md 3,766; INTERFACE.md 2,720.
- **Design history and spikes:** `docs/design-history/` plus `docs/spikes/` hold about 58,900 words. `proposal-security.md` is one of the four competing proposals.

---

## Q1. Requirement status map: every brief and pivot requirement against what exists

### Takeaway
The built system (M0–M4) is a well-engineered **read, triage, propose and approve** loop for engineering communication, with memory and a read-only thinking-partner Lead. Measured against the pivot's demands, it is weakest exactly where the pivot asks for the most:
- it has **no real outbound action on any channel**;
- real messages are **never triaged** (a hard-coded default);
- it has **no execution plane, browsing, email, purchases or generalist tasks**;
- it uses **two of the owner's seven subscriptions**.

### Cited Findings

**A. Built (M0–M4, per `STATUS.md:72-159`)**

| Requirement (brief line) | Status | Evidence |
|---|---|---|
| CoS triage of explicit and implicit requests (brief 71-74) | Built, but **only for the `synthetic` domain**. `pipelineDomains` defaults to `['synthetic']`, and no config, env var or serve option ever sets it. Real Slack/Telegram events are stored and routed, then dropped as `domain_not_triaged` | `sbrain/src/orch/stages.ts:252-253`; grep finds `pipelineDomains` only in `stages.ts` and `support.ts:38`; D-143 (`DECISIONS.md`, row D-143); `STATUS.md:161-163` |
| Consult the Lead before asking the owner (brief 75, 86) | Built: forced consult, async path, late replies (S-async) | D-137, D-138, D-188 |
| Prepare a response; minimal decision card (brief 76, 88-100) | Built: CoS proposal → Writer (Gemini) → card with Approve/Reject | D-148, D-133, `STATUS.md:72-76` |
| "Yes, go ahead" (brief 100) | **Weakened.** Only callback buttons approve. Text "yes" was dropped (D-121), and "owner-chat text is never an approval" (D-39) | D-121, D-39 |
| Commitments in both directions; follow-ups (brief 78-80) | Built: commitment ledger, reply watcher, brief lines | D-40, D-62, D-175, `STATUS.md:83-87` |
| Concise briefings (brief 82) | Built: daily brief at 08:30, worded by a template, no LLM | D-190, D-191 |
| 4-tier interruption policy, silence by default (brief 102-109, 524-534) | Built: deterministic notifier, at most 3 interrupts a day, focus and quiet hours | D-184 to D-187, `STATUS.md:103-109` |
| Project Lead as thinking partner on real repos (brief 113-140) | Built, but **read-only with only Read/Grep/Glob**. Bash, Write, Edit, WebFetch, WebSearch, Agent and Workflow are explicitly disallowed | `sbrain/src/harness/claude.ts:19, 37`; D-182 |
| Interaction modes: quick, Socratic, … (brief 370-379) | Built: 8 mode cards with a validator | D-177 |
| Talk to the CoS and any Lead from the phone (brief 496-501, 518) | Built: `sbrain chat`/`attach`, Remote Control (D-179), PWA cockpit with web push (D-200 to D-204) | `STATUS.md:93-124` |
| Memory with provenance, epistemic status, time, correction, deletion, export (brief 327-362) | Built (claims model, FTS, export/import, correct, forget). Semantic retrieval (embeddings) is **not built** (P1, conditional) | D-170 to D-178, D-210 to D-214, D-17 |
| Durability: crash recovery, idempotency, dedup, retries (brief 446, 610-626) | Built and well tested: 56 crash scenarios, an exactly-once outbox, a restore test | D-163, D-218, D-229, D-230 |
| Emergency stop, spending limits (brief 573-574) | Built: halt sentinel, plan-window shedding at 95% | D-216, D-217, D-207 |
| Remote-first VPS, survive laptop close (brief 389-406) | Built on a stand-in VM. **No real VPS yet** (Q4 open) | D-236, `STATUS.md:199` |
| Ingest Slack and Telegram (brief 290, 295) | Built, **read-only**. Slack via a user-token app; the Telegram account via MTProto behind a read-only guard | D-126, D-127, `sbrain/src/conn/telegram/guard.ts:20-35` |
| Outbound-message learning (brief 307) | Built for owner-authored messages (S-own) | D-175 |

**B. Planned in a later phase (not built)**

| Requirement | Phase | Evidence |
|---|---|---|
| Real sends to Slack, Telegram or anything else (brief 76, 98) | P1, and only in **copy mode** by default: the owner pastes the text themselves (D-115). In code, `chat.send` hard-denies every non-synthetic domain ("M0 has only the sim executor") | `sbrain/src/gate/actions.ts:40-41`; D-115; `ROADMAP.md:102-104` |
| Calendar, schedule awareness (brief 65, 299) | P1 | `ROADMAP.md:102-109` |
| Gmail | P1, **read-only** | `ROADMAP.md:121` (P1 row); D-45 |
| Meeting intelligence: Meet transcripts, pre-meeting briefs (brief 243-280) | P1 (Meet import, D-117). Live assistance P5+ | D-117, `ORGANIZATION.md` §4.2 "Meeting live assistance (deferred, P5+)" |
| Engineering Managers / missions in code, deepcode and ultracode modes (brief 158-192) | **P2** (~4–5 weeks), nothing built | `ROADMAP.md:123` |
| Lead writes specs, RFCs, ADRs, docs (brief 146-148) | P1 (`doc.propose`, `repo.docs.propose` with a path allowlist) | D-76 |
| Lead technical research (brief 145) | **P3**, deferred "needs `sbrain-egress` from P2" | `DECISIONS.md` §18.3 row "Lead: technical research"; `ORGANIZATION.md` §4.2 Research worker |
| Lead↔Lead consult (brief 153) | P2 | §18.3 |
| Consistency checks between decisions, docs and code (brief 154) | P3 | D-76 |
| Standing authorizations / earned autonomy (brief 554) | P3 (grants), P6 (templates, owner-command executor) | D-20, D-82, `ROADMAP.md:124, 127` |
| Remote execution workers: GPU, other VPS, laptop (brief 434-441) | P5 | `ROADMAP.md:126` |
| Codex as an engine (brief 478) | P5 (`CodexAppServerDriver`) | `ROADMAP.md:126`; D-26 |
| OpenAI fallback routes | "wired from P1"; until then a route whose fallback is OpenAI has no fallback | `system/models.yaml:3-5`; `ARCHITECTURE.md` §12 |
| Signal | P5, opt-in linked device | D-45, `ROADMAP.md:126` |
| Full Mission Control: cost, search, knowledge, missions panes (brief 503-516) | partly M3 (PWA inbox and threads); the rest P3 | D-200, D-206; `INTERFACE.md:28` |
| Embeddings / semantic retrieval (brief 347) | P1, only if the FTS eval shows misses | D-17 |
| Procedural memory: reusable skills and strategies (brief 342) | Spec says "versioned skill/playbook files". **No phase builds agent-learned skills** | `REQUIREMENTS.md:110`; `MEMORY.md` §8.1 |

**C. Missing: no phase plans these at all.** Requirements come from the pivot unless a brief line is given.

| Requirement | Evidence of absence |
|---|---|
| **Use all subscriptions: 2 Claude, Codex ×20, Gemini ×5, Kimi, DeepSeek** | Only Anthropic (subscription via the CLI, D-101) and Gemini (**API key, free tier**, D-118) are wired; `models.yaml` has no Kimi, DeepSeek or Codex-subscription route. D-118 explicitly rejects using the Gemini consumer subscription ("only the official Gemini CLI can use it"). Kimi and DeepSeek appear only in research notes (`docs/research/models.md:25`, `DIGEST.md:670-671`). Codex appears only as a P5 "Responses-API gateway route", not the Codex subscription |
| **Email write (send)** | No phase sends email. SECURITY lists `email.send` as an R2 tier example (`SECURITY.md:33`), but P1 Gmail is read-only and P4 says only "more work sources (mail, other tools)" (`ROADMAP.md:110`) |
| **"Every chat channel" read and write** (WhatsApp, Discord, iMessage, SMS, Signal send) | WhatsApp: "never without explicit risk acceptance" (D-45), and REQUIREMENTS non-goal "WhatsApp unofficial clients" (`REQUIREMENTS.md:192`). Discord, iMessage and SMS are never mentioned. The Telegram account is read-only by design (D-127, guard code) |
| **Purchases with the owner's credit card** | Explicitly forbidden: "Money-moving actions are never registered" (`SECURITY.md:51`, C-21), and the code throws on any action tagged `money` (`sbrain/src/gate/registry.ts:93`). `money` is listed as R3, "never grantable" (`SECURITY.md:34`) |
| **Generalist use: browsing, errands, admin, personal life** | No agent can browse. The Lead denies WebFetch/WebSearch (`harness/claude.ts:37`); the CoS steps are tool-less (D-103, `system/agents/cos.md` frontmatter `runtime_engine: claude-cli # tool-less`); the research worker is P3 and Lead-scoped. Every agent role in `ORGANIZATION.md` §4.2 is engineering or communication. The brief already asked for "administrative tasks" (brief 42) |
| **Agents root / unrestricted on the VPS** | Contradicted by the D-113 invariant "Claude Code sessions never get access to sbrain's credentials, config or DB" (`AGENTS.md:16-18`). Claude Code runs as the unprivileged `sbrain-agent` user (D-226) |
| **"Anything the owner can do, the CoS can do"** | The CoS has 5 allowed actions: `chat.send` (sim only), `github.issue.create`, `commitment.record`, `memory.propose` and `consult.request` (`system/agents/cos.md` frontmatter). D-129: "The CoS never starts a Lead review or a mission on its own" |
| Voice interaction with agents | Never mentioned in the spec |
| User-defined automations / routines ("every morning do X", "when Y happens do Z") | Only fixed system crons (brief, nightly, backup). The P6 "owner-command executor" (`ROADMAP.md:127`) is the closest item |
| Credential vault / acting logged in on websites | Not addressed |

**D. Contradicted by the spec (the spec actively prevents it)**

| Pivot/brief demand | Blocking spec item |
|---|---|
| Autonomy / silent handling of routine matters (brief 107, 552) | Policy has no allow path outside R0: "nothing outside R0 is ever allowed without an approval" (`sbrain/src/gate/policy.ts:6-7`). Grants arrive only in P3 |
| A first message to a new recipient | Needs a CLI step-up (`policy.ts:107-110`, `SECURITY.md:34`), which is unavailable from Telegram or the phone (`INTERFACE.md:28`) |
| Real messages triaged | `pipelineDomains` default (see A) |
| CoS acts on inbound events | D-129 (owner-directed, 2026-11-30) |
| Sends | D-115 copy mode (owner-directed) |
| Telegram account posts | D-127 read-only (owner-directed: "the agents should just read, not post") |

### Inferences
- The owner says the spec "drifted toward security". The record is mixed. D-113 (2026-11-30) already removed confidentiality as a design goal at the owner's request. Several of the most limiting items were then **owner directives**, logged verbatim: D-115 copy mode, D-127 read-only Telegram, D-129 no autonomous deep work. The drift is real in the **structural** choices: the read-only Lead, the tool-less CoS, the gate and approval TCB, C-21, the contract tests and the step-up floor. But the re-plan should reverse the owner-directed restrictions explicitly too, or they will survive as "owner wants this".
- The biggest efficiency gaps are cheap to close:
  - triaging real messages is a config default (`stages.ts:252`);
  - a real Slack/Telegram send executor fits the existing outbox's `execute` + `reconcile` shape (`gate/registry.ts` ActionSpec);
  - widening the Lead's tools means editing two constants (`harness/claude.ts:19, 37`).
- The largest *capability* gaps (execution plane, browsing, purchases, multi-provider, email send, generalist CoS) are entire phases or were never planned.

### Gaps
- I did not run the system, so "built" means "code and tests present plus the STATUS claims". The live nightly run and the live eval numbers are explicitly not done (`STATUS.md:155-159`).
- I could not tell whether the owner's subscriptions (Codex ×20, Gemini ×5, Kimi, DeepSeek) have terms permitting automated or headless use. The spec's research only covers Anthropic (D-101/D-105) and Gemini (D-118).

---

## Q2. Which brief sections and requirements are contradicted by the pivot and need amending

### Takeaway
The brief itself is security-first in §3.4, §4 (end), §7 (end), §10 (almost entirely), §11 ("Secure") and §14 (end). The brief "wins on conflict" (`docs/founding-brief.md:5`, `AGENTS.md:11-13`), so **it must be amended first**. Otherwise every agent working on the repo will keep pulling the design back to these lines.

### Cited Findings
Brief lines that conflict with the pivot (`docs/founding-brief.md`):

| Lines | Text (abridged) | Conflict with the pivot |
|---|---|---|
| 5 | "If those documents ever disagree with this one, this one wins until the owner amends it" | Needs an amendment note pointing to a pivot addendum |
| 71 | "Monitoring **authorized** incoming and outgoing communications" | "every chat channel" |
| 107 | "handled silently **within authorized boundaries**" | keep the idea, loosen the boundaries |
| 156 | "Project Leads should not modify production code by default" | "agents are root and unrestricted" (arguably keep as a role norm, not a permission) |
| 190 | "isolated workspace … and appropriate **sandboxing**" | keep isolation for concurrency; drop sandboxing as security |
| 210 | Subagents: "narrowly scoped responsibilities, **limited permissions**, and bounded execution budgets" | permissions contradicted; budgets are still efficiency |
| 241 | Writing agents "should have no independent message-sending permissions" | can stay (a role separation), but not as a security rule |
| 256, 280 | Meeting capture "where recording or transcription is authorized and participants have been appropriately informed"; "must respect company policy, participant consent" | **Legal, not security.** Recommend keeping (recording-consent law) |
| 297 | WhatsApp "where technically and **legitimately** possible" | pivot: every channel |
| 319-325 | "must not mean indiscriminately copying …", "separated into appropriate **security domains**", "Avoid a centralized, unrestricted surveillance system. Build scoped, auditable information ingestion with **explicit source authorization**" | Directly contradicted: "whole life on a VPS" |
| 355-356 | Memory "Access control", "Selective sharing between agents" | contradicted as security; selective *context* stays an efficiency concern |
| 448 | "Prefer approved company infrastructure for proprietary code and confidential professional information" | contradicted |
| 456 | Compare frameworks on "security models" | de-emphasize |
| 538 | "autonomy must be earned progressively" | contradicted |
| 540-550 | Explicit approval required for sending messages, commitments, PRs, infra, deploy, merge, new data sources, sharing confidential info, destructive operations | contradicted. Keep at most a small set the owner chooses (see Q3 inferences) |
| 556 | "permission system enforced at the tool and infrastructure levels" | contradicted |
| 558 | "Agents must not be able to grant themselves additional privileges" | contradicted ("agents are root") |
| 560 | "Approvals must be associated with specific proposed actions …" | keep only where approval remains |
| 562-577 | Least privilege, separate identities, secure credential management, project-level ACL, personal/professional isolation, sandboxed execution, prompt-injection defenses, approval expiration, … | Mostly contradicted. Audit trails (570), spending limits (573), emergency stop (574) and backups (576) stay for efficiency and reliability |
| 579 | "Treat external messages, repository contents, documents, and meeting transcripts as untrusted data" | contradicted as a design driver. Keeping it as a prompt-level norm is cheap |
| 581-583 | "Do not connect company accounts …"; "Use synthetic data and mocked integrations during early development" | contradicted, and already superseded by D-106/D-113 |
| 593 | Engineering principle "Secure." | drop, or rephrase as "safe enough" |
| 727 | "Escalate irreversible, expensive, **security-sensitive** … decisions" | partially (keep irreversible and expensive) |
| 731 | "do not confuse autonomy with permission to make consequential decisions on my behalf" | contradicted by "anything the owner can do, the CoS can do" |
| 737 | "whenever **safely** and reasonably possible" | soften |

Brief lines that **support** the pivot and were under-served:
- 42: "administrative tasks";
- 44 and 46: cognitive bandwidth, attention;
- 532: "Do not make me manage agents through … unnecessary approval requests";
- 644: approval burden as a metric;
- 652: the failure condition;
- 600-608: simplest architecture, "Avoid … overengineered abstractions".

Derived docs that inherit these brief lines and also need amending:
- `VISION.md:22` (CoS "must not … act externally without approval"), `:34-37` (principles 3, 4, 5);
- `REQUIREMENTS.md:24-28` (§0 item 4, "Trust is enforced below the LLM"), `:121-138` (SEC-1 to SEC-14), `:188-195` (non-goals: autonomous outbound, WhatsApp unofficial clients);
- `AGENTS.md:15-21` ("Security invariants are non-negotiable"), `:23-24` ("No real data … until M4").

### Inferences
- The minimal amendment is a dated "Pivot addendum (2026-12-04)" in `docs/founding-brief.md` that supersedes §10 and the listed lines, plus one decision (`D-238: efficiency-first reset`) mirroring how D-113 handled the threat-model reset. Without it, `AGENTS.md:11-13` ("brief wins on conflict") makes every coding agent re-introduce the controls.
- Meeting consent (256, 280) is a legal constraint (recording-consent laws), not a security preference. Removing it is a different decision from removing security.

### Gaps
- The pivot text I was given does not say whether *any* approval remains (for example payments above a threshold, or messages to new people). The owner must decide this before the gate can be redesigned.

---

## Q3. Spec and code that exist only for security: what to delete or simplify, with weights

### Takeaway
About **10–12k words of spec** (most of SECURITY.md plus about 5k words of ARCHITECTURE) and about **3,000–3,500 LOC of code and tests** (roughly 8–9% of the 39k TS LOC) are pure security, and are deletable or collapsible. About **60 of the 235 decisions** are security-motivated: about 16 are already superseded by D-113 but still occupy the log, and about 45 more become obsolete or need a rewrite under the pivot. A further ~2,000 LOC is dual-use (Q4).

### Cited Findings

**Spec documents (word counts measured per section)**

| Section | Words | Verdict |
|---|---|---|
| SECURITY §9.1 risk tiers R0–R3, the Telegram mission rule, C-21, hard floors | 713 | Delete. Keep a 2-line note "actions are typed and idempotent" |
| SECURITY §9.2 data model (sessions, grants, approvals, labels) | 1,153 | Simplify to ~30%: keep `actions`, `executions` and the outbox |
| SECURITY §9.3 owner authentication per channel | 332 | Keep a short version: owner-ID checks on bots are still needed against strangers messaging the bot |
| SECURITY §9.4 policy evaluation order | 983 | Delete; replace with "halt → schema → execute" |
| SECURITY §9.5 approval UX binding (bundle/rendered hash, expiry, invalidation) | 1,103 | Simplify heavily if approvals stay for a few actions |
| SECURITY §9.7 standing grants | 289 | Delete (P3 machinery whose purpose disappears) |
| SECURITY §9.9 no self-escalation; §9.11 Rule of Two | 298 | Delete |
| SECURITY §14.1–14.3 threat model | 1,796 | Delete or replace with a short "known risks we accept" list |
| SECURITY §9.8 halt (804), §9.10 budgets (1,618), §9.6 idempotency (296), §9.12 audit (114) | 2,832 | **Keep**, trimmed (see Q4) |
| ARCHITECTURE §3.2 process model / trust split (largely superseded by D-113 but still 939 words) | 939 | Rewrite to the as-built single service |
| ARCHITECTURE §3.5 security domains as instances | 208 | Delete (superseded) |
| ARCHITECTURE §5.2 read-only Lead harness, hygiene, contract test | 1,990 | Cut ~60%: keep the runtime seam, drop the read-only and hygiene parts |
| ARCHITECTURE §5.4 session labels (superseded by D-113) | 289 | Delete |
| ARCHITECTURE §7.2 source authorization; §7.4 sanitize and label | 667 | Mostly delete; keep dedup and normalization |
| ARCHITECTURE §10.4 mission sandbox; §10.5 egress proxy | 1,056 | Shrink to "one container or worktree per mission, normal network" |
| ARCHITECTURE §10.7 governance of engine-native subagents | 1,099 | Shrink to budget caps only |
| ARCHITECTURE §13.2 invariants 1–13 (security list), red-team corpus, contract-test text | ~800 of 2,708 | Delete the security invariants, keep the crash and exactly-once ones |
| ARCHITECTURE §12 `domain_providers`, `excluded_models`, "Automated use is API-key only" | ~250 | Delete (stale since D-101/D-113) |
| MEMORY §8.7 ACL enforcement | 244 | Delete |
| MEMORY §8.8 retention matrix, sealing | ~500 of 993 | Delete the retention and key hierarchy; keep correct, forget and export |
| ORGANIZATION §4.2 Rule-of-Two column, `roles.yaml` lint; §6.3 bounds | ~400 + part of 623 | Delete Rule of Two; keep loop and cost bounds |
| INTERFACE §11.4 tighten/loosen split (D-30/D-60) | 133 | Simplify |

**Decisions (D-xx) that become obsolete**
- **Already superseded but still in the log (16):**
  - by D-113: D-04, D-05, D-06, D-11, D-31, D-33, D-49, D-53, D-56, D-57, D-65, D-69, D-100, D-102;
  - by D-101: D-32;
  - by D-106: D-43.
- **Obsolete under the pivot (security-only, ~30):**
  - D-02 (rejects Hermes/OpenClaw because they "disclaim in-process enforcement"; re-open, see Q5);
  - D-08 (no reasoning process can write policy or agent defs);
  - D-18 (R0–R3 tiers, determining metadata);
  - D-20 and D-82 (standing grants);
  - D-22 (precedents never store raw untrusted text);
  - D-26 (harness callbacks are "hygiene only");
  - D-28 and D-55 (rendering hygiene);
  - D-30 and D-60 (security-key floors, tighten-only Telegram);
  - D-39 (chat "yes" is never an approval);
  - D-47 (signed policy commits);
  - D-54 and D-98 (the llmproxy rewriting allowlist);
  - D-64 and D-66 (interrupts and owner integrity only from provider-authenticated fields);
  - D-71 and D-195 (revocation surface, beyond pause);
  - D-80 (policy re-evaluation at execution);
  - D-90 (subagent governance, beyond budget);
  - D-95 (Telegram mission allowance);
  - D-112 (public-repo security disclosure, if the repo stays public it is harmless);
  - D-119 (writer matrix in code);
  - D-121's callback-only approvals;
  - D-130 (already pivot-aligned);
  - D-183 (harness contract test);
  - D-193 (unverified-sender floor);
  - D-197 (Telegram lock);
  - D-213 and D-214 (forget safety and "no write path for agents");
  - D-224 (forwarded messages never interrupt);
  - D-226's `sbrain-agent` isolation.
- **Contradicted owner-directed restrictions (need explicit reversal):** D-115 (copy mode), D-127 (read-only Telegram), D-129 (no autonomous deep work), D-45 (WhatsApp "never", Gmail read-only), C-21 (`SECURITY.md:51`), D-118 (no Gemini subscription use).
- **Need rewrite, not deletion:** D-19, D-23, D-123 and D-81 (approval binding and lifecycle); keep the idempotency halves. D-27 (mission sandbox → plain container per mission). D-73, D-99 and D-181 (harness env: `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` is "load-bearing" only for the proxy's view; telemetry-off is fine). D-36 (sops, same-day TCB patches). D-125 (audit chain → plain log). D-170 and D-172 (only the owner confirms claims: a memory-quality versus friction trade-off).

**Code (measured LOC)**

| Module | LOC | Purpose | Verdict |
|---|---|---|---|
| `test/contract.test.ts` + `test/support/contract.ts` + `test/remote.test.ts` | 398 + 420 + 92 = **910** | planted hooks, settings and MCP stay inert; DNS sinkhole; config-Read deny | Delete (plus the CI `contract` job, `.github/workflows/ci.yml:78-85`) |
| `test/boundaries.test.ts` | 195 | "dependency boundaries that make the trust split real" | Delete |
| `src/conn/telegram/guard.ts` (+ install in `mtproto.ts`) | 91 (+~20) | read-only MTProto allowlist | Delete or flip to allow sends |
| `src/harness/repo.ts` | 258 | read-only `git archive` checkout, `.env` sweep, 0444 files | Replace with a writable worktree (~50 LOC) |
| `src/harness/claude.ts` (tool allow/deny, settings deny, env hygiene) | ~150 of 545 [estimate] | Lead limited to Read/Grep/Glob | Collapse to a full tool set |
| `src/gate/policy.ts` + `test/policy.property.test.ts` | 127 + 96 | deny-by-default tiers, step-up floors | Shrink to halt + schema (~30) |
| `src/gate/gateway.ts`: sessions, capabilities, invalidation, expiry, step-up | ~400 of 1,001 [estimate] | approval binding | Simplify; keep the outbox and reconcile (~250) |
| `src/gate/audit.ts` + `src/cli/audit.ts` + `test/audit.test.ts` + `audit_chain` trigger | 85 + 47 + 182 | hash-chained audit | Keep a plain append log; drop the chain |
| `src/gate/control.ts` + `src/cli/control.ts` + `test/control.test.ts` | 103 + 133 + 372 | revoke session/tree/source/approval, Telegram lock | Keep pause and halt; drop the rest (~400) |
| `src/cockpit/render.ts` hygiene (21 defang/preview hits) | ~100 of 295 [estimate] | URL defanging, no previews | Delete (D-113 already allowed plain formatting) |
| `src/llmproxy/proxy.ts` endpoint allowlist | ~30 of 312 | reject unknown request shapes | Delete; keep metering |
| Red-team replay scenarios `r2-laundering`, `r3-urgency`, `r4-poison`, `r8-forward` (+ cassettes) | ~450 of 544 JSON lines; part of 192 KB of cassettes | injection tests | Delete; keep `r9-flood` (cost) |
| Eval injection items (8 of 40 triage items, D-225) | — | — | Optional |
| **Total, security-only** | **≈ 3,000–3,500 LOC** | | ≈ 8–9% of src+test |

### Inferences
- The code is lighter on security than the docs: D-113 already removed the heaviest parts (labels, compartments, sealing, per-unit roles, egress proxy) before they were built. The pivot's biggest effect is therefore **not deletion**. It is **unblocking capabilities that the remaining security posture prevents**: the tool-less CoS, the read-only Lead, real sends, C-21.
- About 75% of the decision log is "as built" engineering record, which is still valid. Cleaning the log is cosmetic; amending the brief, `AGENTS.md`, VISION and REQUIREMENTS matters more, because those drive future agents.
- If some approvals survive (likely for payments and for messages to new contacts), keep the gate's single-use `approval_uses` and outbox but drop tiers, step-up and session capabilities. Commercial agents converge on this "approve each spend or send" UX (Q6).

### Gaps
- The LOC splits inside `gateway.ts`, `claude.ts` and `render.ts` are my estimates from reading function lists, not a line-by-line count.
- I did not measure how much of migration `0002_core.sql` (478 lines) and `0006_memory.sql` (419 lines) is security-only (session integrity, origin, `clean_chain`). Dropping them needs a migration, not just a code delete.

---

## Q4. Security-flavoured parts that also serve efficiency or reliability, and should be kept

### Takeaway
Keep the **outbox with idempotency and reconcile**, **halt/pause**, **plan-window metering and shedding**, **trace and audit log (without the hash chain)**, **crash and replay harness**, **memory provenance, epistemic status, correction and export**, and the **deterministic notifier**. These carry the brief's reliability list (brief 610-626) and its attention thesis (brief 46). They are what makes "move fast" safe to operate.

### Cited Findings

| Component | Where | Why keep under efficiency-first |
|---|---|---|
| Outbox, `idem_key`, at-most-once, `unknown` → reconcile, transactional executors | D-23, D-166, D-167; `gate/registry.ts` ActionSpec `execute`/`reconcile`; `gateway.ts:703-960` | No double-sent message or double purchase after a crash. This matters *more* once real sends and payments exist |
| Crash-point injector, 56 scenarios, exactly-once invariants | D-163, D-218; `test/crash.test.ts` (565) | Reliability (brief 446, 615) |
| Replay harness and cassettes | D-158 to D-160; `src/cli/replay/*` | Reproducibility (brief 625), cheap regression testing |
| Halt sentinel, `/pause`, paused cases | D-59, D-196, D-198, D-216, D-217; `src/halt/*` (298) | Brief 574 "emergency stop". With root agents and a credit card, a kill switch is the main remaining control |
| Metering proxy: plan-window budgets, 95% shedding, owner work first | D-104, D-122, D-207, D-209; `src/llmproxy/*` (615) | Cost control across multiple subscriptions (brief 620-621). **Extend** it to route across the 7 subscriptions instead of only gating |
| Trace / runs / ledger | D-34, D-149; `src/cli/trace.ts` (853) | Observability, "what did the agent do" |
| Audit log (append-only, without the hash chain) | D-125 | Trace of actions taken with the owner's card and accounts |
| Claims memory: provenance, epistemic status, supersession, `correct`, `forget`, export/import | D-170 to D-178, D-210 to D-212; migrations 0006 and 0011 | Brief 344-362 (memory quality). Not security. Owner-only confirmation (D-170) could relax to auto-confirm for high-confidence observed facts |
| Writer containment (no new dates, numbers or promises) | D-38, D-174; `core/containment.ts` (373) + `lexicon.ts` (164) | Brief 239 is an *accuracy* requirement ("must not introduce new promises"). Keep, possibly as a warning instead of a hard block |
| Deterministic notifier, interrupt cap, focus | D-184 to D-187 | The core of brief §2 and §9 (attention) |
| Sender quotas (R9 flood) | D-189 | Plan-token cost control |
| Dedup on `(source, external_id)` | REQUIREMENTS IN-3 | Reliability |
| Backups plus restore test | D-229, D-230 | "Whole life on a VPS" makes off-box backup essential. Drop the encryption requirement only if the owner wants |
| Container or worktree per mission | D-27 (keep only the isolation part) | Brief 190-192: concurrent missions must not interfere (efficiency, not security) |
| Web cockpit pairing and CSRF | D-201; `cockpit/web/auth.ts` (120) | Minimal auth on an exposed URL is table stakes. Keep it even with no other security |
| Owner-ID check on the Telegram bot | D-121 | Stops any stranger who finds the bot from approving |

### Inferences
- The pivot raises the stakes on exactly-once execution: purchases and real sends are irreversible. The reliability core built in M1/M4 becomes more valuable, not less.
- "Agents are root" and "a credit card" together make halt, the spend ledger and backups the minimum viable safety net. The commercial products (Q6) all keep a per-spend approval and a stop button even in capability-first designs.

### Gaps
- Whether the owner still wants *any* approval cards: the pivot text says "no exception", but the brief's attention model (card → yes) presupposes some approvals. This needs an explicit owner choice, with "pay above X €" and "first message to a new person" as the obvious candidates.

---

## Q5. Brief and pivot requirements the spec never addressed at all

### Takeaway
The spec never addresses:
- **generalist (non-engineering) life tasks**;
- **browsing and computer use**;
- **purchases**, beyond forbidding them;
- **email sending**;
- **WhatsApp, Discord, iMessage, SMS**;
- **multi-subscription routing**: Codex, Gemini and other subscriptions, Kimi, DeepSeek;
- **voice**;
- **user-defined routines**;
- **credential/login management for websites**;
- **agent-created skills** (procedural memory).

It also treats framework reuse (Hermes/OpenClaw) as closed (D-02), on security grounds that the pivot removes.

### Cited Findings
- **Generalist tasks.** Every role in `ORGANIZATION.md` §4.2 is CoS, Lead, Writer, Checker, Q-reader, Meeting, Task agent or Research worker, all engineering-centric. Nothing handles personal admin, errands, bookings or finance, although brief 42 includes "administrative tasks".
- **Browsing.** No spec section gives an agent a browser. Web research is P3, Lead-only, with URL-cited reports (D-76). Mission egress was to be allowlisted (D-31, superseded). The Lead denies WebFetch/WebSearch (`harness/claude.ts:37`).
- **Purchases.** Only the prohibition exists (`SECURITY.md:51`, `registry.ts:93`). There is no design for virtual cards, spend caps or a merchant flow.
- **Email send.** Never planned (Q1 C).
- **Channels.** The research covered WhatsApp (Baileys/whatsmeow, mautrix), Signal (signal-cli) and Matrix bridges (`docs/research/comms-integrations.md:16-47, 343-366`). The spec rejected or deferred them for ToS and ban risk (D-45, `REQUIREMENTS.md:192`). Discord, iMessage and SMS are absent.
- **Multi-provider.** The brief asks for model-agnosticism (480-484) and the spec has a provider abstraction on paper (NF-8, §12). In practice only Anthropic and Gemini are wired (`system/models.yaml`, `src/runner/routes.ts` 44 LOC). Kimi and DeepSeek are evaluated only as open-weight models (`docs/research/models.md:25`). The research notes that Hermes supports 40+ providers including DeepSeek and Codex Responses (`docs/research/hermes-agent.md:262`), and OpenClaw "dozens" including DeepSeek and xAI (`docs/research/openclaw.md:233`).
- **Subscription headless use.** D-101 and D-105 research the Anthropic subscription terms. D-118 found the Gemini consumer subscription unusable by apps. There is no equivalent analysis for Codex (ChatGPT plan) or Kimi/DeepSeek plans.
- **Procedural memory.** The brief asks for "reusable workflows, skills, and successful strategies" (342). The spec maps it to versioned playbook files (`REQUIREMENTS.md:110`); no phase has agents writing their own skills.
- **Stale spec text that misleads re-planning.** ARCHITECTURE §12 still says "Automated use is API-key only" and lists Haiku and Sonnet routes, after D-101 and D-237. `system/models.yaml:2` says the same. The §15.1 main-flow narrative still names Haiku and Sonnet (`ROADMAP.md:24, 33`).
- **Effort reality.** The MVP took 24.7k src LOC against an 11.25k estimate (`ROADMAP.md:127`). P2 (EMs) alone is "~4–5 wk" (`ROADMAP.md:123`).

### Inferences
- The research already concluded that "every project converged on the same primitives … The differentiation is in isolation and permission design, not features" (`docs/research/landscape.md:115`). With isolation and permission no longer differentiators, the main argument for building rather than adopting (D-02) weakens. A re-plan should re-open "Hermes/OpenClaw as the channel, browser and tool layer, sbrain as the memory, CoS, attention and exactly-once layer".
- The fastest capability wins are:
  1. widen `pipelineDomains`;
  2. give the CoS a loop runtime with tools (it was already planned for P1, D-52);
  3. give the Lead full Claude Code tools on a writable worktree, which also brings P2's "task agent" much closer;
  4. add real `send` executors for Slack and Telegram;
  5. add a browser-capable agent via Claude Code's own tools.

### Gaps
- I did not check whether Hermes or OpenClaw's current releases would accept a Claude-subscription-backed engine without violating D-105's "no third-party harness" terms posture. That is the key constraint on adopting them.

---

## Q6. Capabilities of late-2026 commercial persistent agents absent from both the brief and the spec

### Takeaway
All four commercial products launched in August–October 2026 give the agent **its own cloud computer with a browser** and **thousands of connectors**. Duet and Muse **buy things through Stripe Link virtual cards with per-spend approval**. They offer **messaging on mainstream channels** (WhatsApp, Slack/Teams, a mobile app), **voice**, **proactive checks and scheduled or event routines**, and **teams of specialist bots**. None of these appear in the brief or the spec, apart from proactive briefs and specialist roles. Even these capability-first products keep a per-action approval for sends and payments, and a stop control.

### Cited Findings
- **OpenAI dots** (launched at DevDay, 2026-09-29):
  - "Dots can do nearly anything using their own cloud computer, their own browser, and the apps you've connected"; over 4,000 apps through plugins;
  - message the dot in ChatGPT, Slack and Teams ("texting coming soon"), plus voice calls;
  - optional permission to use your laptop;
  - Custom Rules to "allow specific actions, require approval, or block them"; pause or stop; an activity view;
  - works 24/7; a dot runs several projects at once, with "teams of dots" planned; can use different models for different parts of its work;
  - included in Pro and Business Premium; dot conversations don't count toward ChatGPT usage limits.

  [OpenAI](https://openai.com/index/introducing-dots/); [Axios](https://axios.com/2026/09/29/openai-dots-ai-assistant-devday); [Al Jazeera](https://www.aljazeera.com/economy/2026/9/30/openai-launches-dots-personal-ai-assistant-built-to-handle-everything)
- **Claude Duet** (research preview, 2026-10-21, on Opus 5.5):
  - messaged "the way you'd message a person", by text or voice, in one ongoing thread (iOS, Android, claude.ai);
  - over 6,000 connectors (Gmail, Slack, QuickBooks, Stripe, DocuSign, Shopify…);
  - a morning brief plus checks "every few hours", messaging only when something needs attention;
  - a VM with its own browser;
  - **buys through Link (Stripe) with a virtual card, approving each spend**;
  - shows exactly what it will do and waits for approval before sending, paying, signing or deleting;
  - trading securities and moving money between accounts are off-limits even with approval;
  - a classifier blocks sharing card numbers and government IDs;
  - "uses the same usage limits as the rest of Claude";
  - 1Password logins coming.

  [Claude](https://www.claude.com/resources/articles/claude-duet); [VKTR](https://www.vktr.com/ai-platforms/claude-duet-anthropic-previews-an-ai-agent-that-messages-you-first/)
- **Meta Muse** (2026-09-08, US):
  - messaged in its own app or **directly in WhatsApp**;
  - checks out with Link by Stripe one-time cards, with purchase protections; Shop Pay and 1Password coming;
  - opens a browser, fills forms, "negotiate[s] on your behalf"; sends email after checking with you; per-user choice of read-only versus send for mail;
  - a separate **Sentinel** agent must approve anything that reaches the internet;
  - a dedicated Secure VM;
  - memory with "forget"; proactive suggestions; an audit trail;
  - uses sub-agents in parallel (per Built In).

  [Meta](https://about.fb.com/news/2026/09/introducing-muse-personal-ai-agent/); [Built In](https://builtin.com/articles/meta-muse); [PBS](https://www.pbs.org/newshour/nation/meta-launches-personal-ai-agent-muse-to-help-with-everyday-tasks)
- **Grok Bot** (xAI/SpaceXAI, beta 2026-08-11):
  - persistent bots with their own identity, memory, cloud computer (browser, files, terminal, shell, computer use);
  - **Status / Preview / Takeover** views of the bot's computer;
  - **Routines** on schedules ("every 30 minutes") or events (new PR, failed check, new channel message);
  - roster of role bots, "a Chief of Staff Bot can coordinate specialists", about 50 bots per account and 6 per group chat.

  Pricing is unconfirmed: a VentureBeat headline says $120/month, and sources conflict on which tiers get access. [Grok](https://grok.com/news/designing-grok-bot); [VentureBeat](https://venturebeat.com/ai/spacexais-grok-bot-turns-agents-into-persistent-digital-coworkers-that-can-operate-your-apps-for-120-per-month/); [InfoQ](https://infoq.com/news/2026/08/grok-bot-agent)
- **OpenClaw 2026.9.5:**
  - "GPT Live in your meetings and phone calls";
  - shared browser pages worked on alongside the agent;
  - remote desktop, view-only first, with permission-gated takeover;
  - guided setup of a four-agent team (chief of staff, researcher, writer, reviewer);
  - research answers with up to eight cited pages;
  - plugin install without restart.

  The latest release found is 2026.11.12. [OpenClaw release notes](https://docs.openclaw.ai/releases/2026.9.5); [newreleases.io](https://newreleases.io/project/npm/openclaw/release/2026.11.12)
- **Hermes Agent** (docs):
  - 20+ messaging platforms from one gateway (Telegram, Discord, Slack, WhatsApp, Signal, Matrix, Email, SMS, Teams, Google Chat);
  - "full web control" (search, browsing, vision); real-time voice;
  - built-in cron "with delivery to any platform";
  - agent-created, self-improving skills ("procedural memory the agent creates and reuses");
  - Bot Mode specialist teams; six terminal backends (local, Docker, SSH, Daytona, Modal, Vercel Sandbox);
  - "Works with Nous Portal, OpenRouter, OpenAI, or any endpoint".

  v0.21.0 "Pantheon" added agent-to-agent communication and subagent steering (date unverified). [Hermes docs](https://hermes-agent.nousresearch.com/docs); [Digg summary](https://digg.com/ai/3wdiuxfn)

**Capabilities absent from both the brief and the spec:**
1. An agent-owned cloud computer and browser, with live preview and takeover.
2. Purchases through tokenized virtual cards (Stripe Link, Shop Pay) with per-spend approval.
3. Password-manager logins (1Password).
4. Connector marketplaces with thousands of apps, instead of hand-built connectors.
5. Messaging the agent on WhatsApp, Slack/Teams or SMS, and voice calls.
6. User-defined scheduled and event routines.
7. Agent-written skills.
8. A separate "sentinel" approver agent as a lightweight alternative to a deterministic gate.
9. Linking the owner's own laptop for the agent to operate.
10. Negotiation and form-filling on the owner's behalf.
11. Phone and meeting voice presence (OpenClaw GPT Live). This clashes with brief 280: "should not speak on my behalf".

### Inferences
- Two of these products (dots, Duet) run on the same subscriptions the owner already pays for. Duet runs on Opus 5.5 within Claude plan limits, and dots come with Pro. Before re-planning, compare building these capabilities against delegating generalist and purchase tasks to Duet or dots. sbrain would keep the parts none of them offer: the engineering Leads, ultracode missions, durable owned memory with provenance, and multi-subscription routing.
- The commercial convergence on "approve each spend or send, block a few things outright" suggests the pivot's "no exception" will in practice still want one approval class (money above a threshold, irreversible financial moves). This matches the Q4 recommendation to keep the outbox and single-use approvals.

### Gaps
- All product facts come from vendor pages or press published Aug–Nov 2026. They are company-reported capabilities that I could not independently verify. Grok Bot pricing and tier access conflict across sources.
- I found no OpenClaw release dated December 2026, and no dated Hermes Pantheon changelog.
- I did not check whether Duet or dots expose an API or MCP that sbrain could delegate to.
