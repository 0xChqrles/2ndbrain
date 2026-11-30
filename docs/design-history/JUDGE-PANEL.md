# Architecture judge panel (2026-11-29)

Four independent proposals (`proposal-*.md` in this folder) were scored 0-10 by three judges with distinct criteria. Score tally (sum): {"pragmatist": 22, "security": 17.5, "intelligence": 18, "contrarian": 18}

> § references in each judge section point into the proposal being discussed (its own numbering), not into the spec.


## Judge: owner-value (recommended base: pragmatist)

| Proposal | Score | Fatal flaws |
|---|---|---|
| pragmatist | 7.5 | — |
| security | 4.5 | Owner value is subordinated to security machinery. The MVP takes 6 to 9 weeks to produce a synthetic demo, and its notifications for pro content cannot carry the 3-line what/why/recommend in the owner's primary channel. The design fails 'avoid becoming another job' and 'extremely low-friction interface' before it delivers anything. |
| intelligence | 7 | — |
| contrarian | 6.5 | The roadmap never puts the owner's real personal communications behind the CoS before company policy clears (Phase 1 uses test accounts, Phase 4 is policy-gated). If policy is slow, the Chief of Staff stays a demo indefinitely. The fix is a roadmap reorder, but as written this means no real attention protection. |

I judged on owner value. The deciding question is which design gets a busy new MTS to something genuinely useful soonest without becoming a second job, while leaving room for proposal and conversation quality to compound.

**Pragmatist, the recommended base.** It wins on time-to-value and maintenance burden: about 20 days, 2 services, 4 alerts and a 5-line weekly report (§11.1, §12.2). It also has the cheapest high-quality thinking-partner surface: a read-only Claude Code Lead plus `sbrain attach` for deep sessions (§4.2, §4.5). Its approval card UX is the most complete (§8.4). Its gaps are a missing learning loop and approval pings that are too eager (§9). Both can be fixed with grafts.

**Intelligence, the main source of grafts.** It is the clear quality leader:
- precedents and learned notify_rules (§4.8);
- decision windows that deliver early only when `respond_by` requires it (§9);
- 'handled silently' with spot-check sampling (§8.5);
- recap cards and corrections that become tests (§4.6, §7.4);
- directive re-injection (§4.4);
- mode cards and the decision journal (§4.7).

As a base it is too slow (7–8 weeks part-time). Its MVP Lead also reads code worse than Claude Code, and the fix (probes) waits until P2. Graft its mechanisms onto the pragmatist's base instead.

**Contrarian.** It contributes:
- session continuity per thread;
- the git dossier;
- approval that also confirms the bound claims;
- diff re-approval cards;
- the async consult path;
- an observable-silence health line.

Its roadmap keeps the CoS on test accounts until company policy clears (§12.3), and its 4-pushes-per-hour cap is too loose (§9).

**Security.** It has the best attention-safety rules: untrusted urgency cannot interrupt (§6.1), badge-rich gate-rendered previews and invalidation when the thread moves on (§8.6), and deterministic Writer checks (§8.7). It fails on the owner-value criterion, though:
- 6–9 weeks to produce a synthetic demo;
- Telegram pointer pings that drop the what/why/recommend lines;
- notification tuning that requires signed git commits;
- two cells that fragment the single Chief of Staff into two inboxes.

**Merged design.** Pragmatist skeleton, plus:
- intelligence's attention and learning loop;
- contrarian's Lead continuity and confirm-on-approve;
- security's interrupt guard and preview badges;
- a roadmap that brings real personal Tier-A sources in before Engineering Managers.


## Judge: security-correctness (recommended base: security)

| Proposal | Score | Fatal flaws |
|---|---|---|
| security | 9 | — |
| pragmatist | 7 | — |
| intelligence | 6 | The standing-grant taint_policy 'allow_if_same_thread_reply' (§8.4) lets an LLM-authored reply derived from untrusted input auto-send to the original sender, with project-scoped claims allowed. In an injection scenario the original sender is the attacker, so this is exfiltration of project-private data to the attacker. The proposal presents it as the routine path.; Captures carry an LLM-asserted 'who asserted it (owner or agent)' (§4.6). Owner-origin 'correction' captures 'supersede the wrong claim immediately with origin owner; that one needs no recap'. A Lead tainted by repo content can therefore overwrite confirmed decisions without owner confirmation, bypassing ME-4. Origin must be derived by code from turn authorship, and corrections must still be confirmed. |
| contrarian | 5.5 | Standing grants check constraints on params only and are presented as 'taint-safe' (§8.3, §8.5). The example grant (§8.5: post_message to a channel with text length ≤ 400 and mentions_commitment=false) lets an always-tainted CoS auto-post LLM-written free text to a channel. That is the full lethal trifecta: untrusted input, private memory and an autonomous external effect. Nothing checks whether channel members are cleared for the content's sources. 'Constraints on params only' is not taint-safe when a param is model-authored text. |

I judged only security and correctness, and on that criterion the security proposal is the only one where enforcement is fully below the LLM and where the label and taint facts the gate acts on are observed by the gate itself, not reported by the reasoning process.

**security (9/10).** The untrusted runner has no network, DB or credentials (§3.2, §3.3), and the gate computes session labels from what it served (§4.2, §7.4). That makes three later checks trustworthy: compartment recipient clearance (§7.4), parameter-determined grants under taint (§8.5), and core-memory purity (§7.3). Approvals are action-bound through a gate-rendered bundle_hash, consumed once under lock, and expire by tier and on a newer thread message. They are re-evaluated at execution, and R3 needs a passkey over the hash (§8.3, §8.6). Signed policy, passkey grants and DB roles each independently block self-escalation (§8.8). Its weaknesses are operational: a large TCB, coarse session taint that raises approval burden, an unverified WebAuthn path with no CLI fallback, an auto-freeze that attackers can trigger, and a cockpit that bridges both cells. None is fatal.

**pragmatist (7/10).** Structurally sound: secrets and reasoning are split by process and DB role (§3.3), the action hash includes policy_rev, a rendered_hash binds the card, high-risk approvals are CLI-only (§8.4), and the replay/kill -9 and contract tests are the best of the four (§11.2). It loses points on four gaps:
- The disclosure check relies on context_refs whose provenance is unspecified.
- A text 'yes' is accepted with no recency or rendered-hash binding.
- Grants can be created from a Telegram button, and allow_tainted free-text grants are possible.
- Connectors parse untrusted payloads inside the all-secrets process.

**intelligence (6/10).** It has the best autonomy ladder (shadow mode, Wilson bound, auto-demotion, grants created only over SSH) and per-domain instances, but it has two hidden flaws:
- allow_if_same_thread_reply (§8.4) sends untrusted-derived project data straight back to a possibly malicious sender.
- LLM-asserted owner-origin correction captures supersede confirmed claims without any confirmation (§4.6).
Its cockpit is also the approval authority, with no step-up for destructive actions.

**contrarian (5.5/10).** It contributes the strongest container and egress-chokepoint and capability-token ideas, but:
- Its grants check params only, which lets an always-tainted CoS auto-post LLM free text. That is the lethal trifecta.
- The 'owner key' lives in the Telegram cockpit, and grants can be accepted with a Telegram button.
- The token-signing key sits in pa-orch next to the podman socket and the LLM triage functions.
- The gateway that holds send credentials also runs LLM writer calls and applies agent patches.

**Recommendation.** Use the security proposal as the base. Graft in:
- the pragmatist's rendered_hash, policy_rev in the hash, chrono plus quote-span checks, CLI fallback, and kill -9 replay tests;
- the intelligence proposal's shadow, promotion and demotion ladder and its at-most-once execution;
- the contrarian's network-chokepoint proxy, capability tokens (with the signing key moved to a deterministic process), and async consult resume.
Explicitly reject every free-text grant under taint.


## Judge: simplicity-evolvability (recommended base: pragmatist)

| Proposal | Score | Fatal flaws |
|---|---|---|
| pragmatist | 7.5 | — |
| contrarian | 6 | Model and vendor lock-in for the whole agent organization (§1, §4.3, §13 R2). Until Phase 5, no persistent agent (CoS or Lead) has a non-Claude path. A change to Anthropic's terms or pricing, or a breaking CLI release, takes down the whole agent layer at once. This contradicts the brief's §8 'model-agnostic wherever practical' and §5's portability requirement for the system's most important assets. |
| intelligence | 5 | — |
| security | 4 | The MVP's critical path depends on several unverified infrastructure assumptions that the proposal itself flags (§3.2, §13 #14): per-UID nftables egress stability, WebAuthn passkeys inside an installed iOS PWA over a Tailscale hostname, and runsc toolchain compatibility. These sit in the R3 approval path and the egress boundary, not on an optional edge. Combined with two physical cells, about 10 unit types each, and two languages, it fails the brief's §11 'simplest architecture that satisfies the requirements' and NF-9/NF-11, before a single real integration exists. |

Judged only on simplicity, operability and evolvability, the pragmatist proposal is the clear base. It has one language, 11 runtime dependencies, Postgres plus two services, about 7.25k LOC and about 20 days. It names a tripwire for when to adopt a workflow engine, and it has the most concrete ops story (4 alerts, a weekly restore test, a 5-line weekly report, a monthly upgrade window). Its container interface is network-shaped from day one: containers reach only llm-proxy and MCP. That means remote workers, Engineering Managers and missions extend the launcher rather than forcing a rewrite. It also keeps the canonical transcript and memory in our tables, so the vendor harness is a cache.

It has two real defects to fix:
- It puts connectors and the Telegram bot inside the trusted gate. Replace this with the ingest@ template units from the contrarian and security proposals.
- It runs two agent runtimes. Fix this by grafting the contrarian's MCP-gateway as the single tool contract and the intelligence proposal's TurnEngine flip criterion.

The contrarian proposal is the most elegant reuse play, and its gateway-as-MCP, egress-chokepoint, capability-token and no-harness-approvals ideas are must-haves. But putting every agent, the CoS included, on a daily-churning, closed-source, Claude-only CLI is a fatal concentration of upgrade and vendor risk. It also stores thread continuity in SDK format.

The intelligence proposal has the best portability and replay discipline: the export round-trip test, context manifests and non-compacted directives. But it ships a 17k-line MVP on Python with DBOS and Pydantic AI, then adds TypeScript later.

The security proposal has the best long-term relocation story (cells, relay). But it is the most expensive to build and run: two physical cells in the MVP, around 10 unit types each, two languages, mitmproxy, gVisor, passkeys and signed policy. It also rests on several self-flagged unverified infrastructure assumptions in the MVP critical path. The merged design should use the pragmatist structure, harden the trust edges with the contrarian ideas, and carry the intelligence proposal's portability tests. The security proposal's cell concept should be adopted as a Phase 4 deployment pattern, not as MVP machinery.
