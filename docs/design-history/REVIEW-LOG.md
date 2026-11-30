# Review adjudication log: FINAL-SPEC v1.0 → v1.1

> FINAL-SPEC v1.1 now lives split across the topic documents at the repo root (D-84); the § numbers below are the global spec numbers, resolved through the section map at the bottom of any of them.

Five critics, 89 findings. Every finding was checked against the spec text (and, for brief-coverage claims, against `docs/founding-brief.md`) before a verdict. Feasibility claims about third-party behaviour (Node lacking `SO_PEERCRED`, graphile-worker `job_key` semantics, the SDK `env` option replacing the environment, API tool-name regexes, Telegram thread-id loss, chrono-node misreads) are consistent with known behaviour and the cited sources, and were accepted. Where a precise detail was not independently verifiable (exact AI SDK v7 export names, `CLAUDE_CODE_ATTRIBUTION_HEADER`), the fix was written so it does not depend on that detail.

Finding IDs are prefixed by critic, because the consistency, feasibility and overbuild critics reuse `F<n>`: `cov:` coverage, `con:` consistency, `fea:` feasibility, `red:` red team, `ovr:` overbuild.

**Totals:** accept 52 · accept-modified 37 · reject 0 (several findings had a sub-part rejected; listed under "Rejected parts" below). New decisions: D-51 to D-82.

| ID | Critic | Severity | Verdict | Reason (one line) | Fixed in |
|---|---|---|---|---|---|
| cov:C-01 | coverage | major | accept-modified | Confirmed: only dated owner commitments became rows; nothing wrote `side='them'`. All owner commitments plus them-side rows with a reply watcher in the MVP; the `open_threads` / possibly-forgotten view in P1 | §7.6 dispatch, §8.3 commitments, §5.7, §11.5, §13.5, S-own, S-them, D-62 |
| cov:C-02 | coverage | major | accept-modified | Confirmed: "implicit" appeared nowhere. Model gives `explicitness` + `addressee_hint`; code computes `owner_likely`; supporting-span quote rule; implicit asks go to the brief; ≥ 20% implicit items in evals | §7.6 QReading, §8.9, §13.3, D-63 |
| cov:C-03 | coverage | major | accept-modified | Valid gap; `interrupt_rules` on structured, authenticated attributes only, in P1 (the MVP has no structured sources); loosening via confirm card; red-team R3b | §7.6, §11.3, §11.4, §16 P1, D-64 |
| cov:C-04 | coverage | major | accept-modified | Confirmed: `task.create` had no table. Dropped the action; tasks = commitments ∪ cases ∪ missions; "delegate" defined; `sbrain tasks` | §8.1, §9.1, §11.1, §15.3, D-62 |
| cov:C-05 | coverage | major | accept-modified | Valid (PL-4 silently dropped). `repo.docs.propose` (R2, path allowlist) in P1, executed via `sbrain-git`/`sbrain-push` rather than the gate | §4.2, §9.1, §16 P1, §18.3, D-76 |
| cov:C-06 | coverage | major | accept-modified | Valid (PL-7 had no mechanism). Consistency job in P3, repo-doc indexing in P1, planted-drift eval | §4.2, §8.1, §13.3, §16 P3, D-76 |
| cov:C-07 | coverage | major | accept-modified | Valid. `research.request` in P3 (needs `sbrain-egress` from P2), with bounds in §6.3 and an exit criterion | §4.2, §6.3, §9.1, §16 P3, D-76 |
| cov:C-08 | coverage | major | accept-modified | Valid: harness-to-harness block-waiting could deadlock the pool of 3. Thread resume, no in-container waiting, reserved owner slot, compartment inheritance; scenario S-lead2 at P2 (one Lead until then) | §3.4, §6.3, §6.4, §16 P2, D-76 |
| cov:C-09 | coverage | major | accept | Valid; Lead digest, all-branch/PR-head mirroring, gate-filled `related_work`, active implementations in L1 (P1) | §4.2, §5.3, §6.2, §16 P1, D-76 |
| cov:C-10 | coverage | major | accept | Valid: the brief's canonical card was inexpressible. `want: 'mission_brief'`, ordered all_or_nothing bundle with `mission.start` first, S-alex at P2 | §6.2, §9.5, §10.1, §16 P2, D-77, D-81 |
| cov:C-11 | coverage | major | accept | Valid; `mission.amend` with `brief_rev`, checks against the latest rev | §6.2, §9.1, §10.1, D-77 |
| cov:C-12 | coverage | major | accept-modified | Valid: many derived stores escaped `forget`. Retention matrix, `content_refs` cascade, synthetic-only cassettes, content-free logs, best-effort Telegram delete; knowledge repo handled by `filter-repo` + encrypted-only off-box copies instead of crypto-shredding; due at M4 | §8.8, §8.9, §13.1, §15.4 #9, §15.5 M4, D-70 |
| cov:C-13 | coverage | major | accept-modified | Valid: plaintext git remote, unspecified KEK. Per-domain KEK in the gate, connectors seal to a public key, encrypted repo/WAL backups, restore test checks unreadability; due at M4 | §7.3, §8.8, §13.4, D-70 |
| cov:C-14 | coverage | major | accept | Valid; revoke source/session/tree/worker, DB agent pause, Telegram lock, property test | §4.1, §7.2, §9.3, §9.5, §11.1, D-71 |
| cov:C-15 | coverage | major | accept-modified | Valid: half the brief metrics uninstrumented. §13.5 table covering all 14 metrics, baseline week, Telegram time (capped dwell) in supervision, weekly self-report, monthly report | §11.5, §13.1, §13.5, §16 P1, D-78 |
| cov:C-16 | coverage | major | accept-modified | Valid but kept light: learner profile and dependency proxy as P3 measurement only, no nudging | §5.7, §13.5, §16 P3, D-78 |
| cov:C-17 | coverage | major | accept-modified | Valid (WR-1 dropped silently). Style cards keyed by (lang, register, relationship class), deterministic exemplars, weekly `style.refresh`, edit-distance metric (P1) | §4.2 Writer, §8.2, §13.3, D-78 |
| cov:C-18 | coverage | major | accept | Confirmed: mission/alert/recap messages bypassed `deliver()`. Invariant + 10-min reply exemption, implicit `deep` during attach/chat, read-only `owner_state.mode`, S-focus | §10.1, §10.3, §11.2, §11.3, S-focus, D-61 |
| cov:C-19 | coverage | minor | accept | Explicit P5+ deferral of live meeting assistance with a minimal design | §4.2, §16 P5, §18.3 |
| cov:C-20 | coverage | minor | accept-modified | Manual `sbrain ingest doc` in P1; document connector deferred to P4 (company docs need the policy gate) | §8.1, §11.1, §16 P4 |
| cov:C-21 | coverage | minor | accept-modified | Metered non-LLM APIs through the proxy or forbidden; money actions never registered; CI minutes as estimates only (no new budget scope) | §9.1, §9.10, §11.5 |
| cov:C-22 | coverage | minor | accept | Confirmed: no pending TTL; expiry formula could be ≤ 0. Pending TTL per tier, ≥ 10-min clamp, holding reply when too late | §9.2 proposals, §9.5 |
| cov:C-23 | coverage | minor | accept-modified | Valid: the "§18 records every departure" claim was false. Added §18.3 traceability matrix (inside §18, to keep numbering), CLI views, cockpit panes, doc-set mapping | header, §11.1, §18.3 |
| con:F01 | consistency | blocker | accept | Confirmed contradiction with §8.4 and a real laundering path. Bound claims gate-computed (commitment kind only), rendered on card, superseded as `owner_confirmed`; bulk-confirm exclusions | §6.2, §8.4, §5.7, §11.5, §15.1 steps 8 and 12, D-58 |
| con:F02 | consistency | blocker | accept-modified | Confirmed: callee could not hold `consult.reply`. Delegation = def ∩ parent; callee = (def ∩ R0) ∪ {consult.reply}; one consult tool surface; max_depth semantics | §4.1 YAML, §6.3, §9.2 sessions |
| con:F03 | consistency | blocker | accept | Confirmed: RLS referenced missing columns and an undefined table. Columns added, `memory_grants` DDL, grant derivation rule and MVP grant sets | §5.5, §8.3, §8.7, D-56 |
| con:F04 | consistency | blocker | accept | Confirmed: `recipients_cleared` undefined; step 5 dropped `chan:runtime`. Defined over confirmed members; child label = join(parent, mounts); owner card carries no compartment | §5.4, §9.4, §15.1 step 5, D-56 |
| con:F05 | consistency | major | accept | Confirmed writer-role collision. Tier lives in an orch-owned `notifications` table; full table → writer matrix | §9.2, §11.3, D-61 |
| con:F06 | consistency | major | accept | Confirmed: R0 in a bundle would execute pre-approval; card buttons contradicted semantics. Bundle execution rule; card example fixed | §9.1, §9.4 step 9, §9.5, §11.2, D-81 |
| con:F07 | consistency | major | accept-modified | Confirmed: example arithmetic wrong; agent could set respond_by. One formula with snap-to-window (Thu 02:00 → Wed 17:30); gate copies it; expiry written correctly; timed_out also refuses commitments | §6.2, §6.4, §7.6, §9.5, §15.1 steps 3 and 10, D-61 |
| con:F08 | consistency | major | accept | Confirmed: hash over mutable fields; nothing to re-verify. Immutable-field hash; FIDO2 SSH signature | §9.2, §9.3, §9.4, §9.7, D-57 |
| con:F09 | consistency | major | accept | Confirmed two call sites conflated and `text`-only trigger. Two named sites, every free-text param, `content_specs` table, fallback-fails rule | §8.3, §9.4, §15.1 step 7 |
| con:F10 | consistency | major | accept | Confirmed three incompatible citation rules and uuid-only `session_reads`. One rule, `item_ref text`, manifest logged as reads, SHA-verified code citations, example fixed | §5.3, §6.2, §8.3, §15.1 step 5 |
| con:F11 | consistency | major | accept | Confirmed (resume could never pass step 1). Explicit halt order, halt-control exemption, pause semantics, `/pause`, `sbrain-halt`, `paused` state | §3.2, §4.3, §7.8, §9.4, §9.8, D-59 |
| con:F12 | consistency | major | accept | Confirmed: §9.3 vs §11.4/D-30, and a security key in a Telegram-tunable table. Tighten R1 / loosen R2 (attention allowlist); security keys in git floors; §3.2 claim 3 restated | §3.2, §8.2, §9.1, §9.2, §9.3, §11.4, D-60 |
| con:F13 | consistency | major | accept | Confirmed missing field and circular order. `project_confidence`, `topic`, route-rules vs route-residual | §7.1, §7.5, §7.6, §7.8, D-63 |
| con:F14 | consistency | major | accept | Confirmed in/out contradictions. Static `off` in MVP, anchors out of step 5, `doc.propose` to P1, `mission.propose` removed from MVP | §4.1 YAML, §11.3, §15.1, §15.2, §16 P1 |
| con:F15 | consistency | major | accept | Confirmed missing `attempt`, `sessions.domain` and ~10 tables. Added; `tasks` resolved by D-62 | §8.3, §9.2, §13.1, §15.3 item 1 |
| con:F16 | consistency | major | accept | Confirmed vocabulary mismatch and agents writing `observed`. Ordering + mapping; `observed` only from orch; ME-4 departure recorded | §8.4, §18.3, D-67 |
| con:F17 | consistency | minor | accept | Confirmed same-vendor case under Q6 default. Checker vendor rule from the ledger; `writer_high_stakes` route | §4.2, §12 |
| con:F18 | consistency | minor | accept | Confirmed. `missions/month` scope; global = control plane only | §9.10, D-25, D-68 |
| con:F19 | consistency | minor | accept | Confirmed. Capped interrupts → decide queue with badge; respond_by breaks deep/meeting, never off; one field name | §11.3, D-61 |
| con:F20 | consistency | minor | accept-modified | Confirmed. Chose to drop `policy_rev` from the hash and re-evaluate at execution; recipient changes → re-approval | §9.2 actions, §9.4, §13.4, D-80 |
| con:F21 | consistency | minor | accept | Confirmed gap. Sensitivity-3 deterministic pointer-only branch | §7.4, §7.6 |
| fea:F1 | feasibility | blocker | accept | Correct: runner shared the Docker owner's uid, and `ProtectHome` hid the default socket. `sbrain-dock` uid, socket outside `/run/user`, `InaccessiblePaths` for the runner, ACL-based container access, invariant 9 extended (merged with ovr:F7) | §3.1, §3.2, §10.4, §13.2, D-53 |
| fea:F2 | feasibility | blocker | accept | Correct: reserving at Claude Code's max_tokens exceeds the child budget. Explicit max output, p95 reservation with one-request overdraw, budgets recomputed from a measured consult, acceptance aligned | §5.2, §6.3, §9.10, §15.4 #1, §15.5 M0, D-54 |
| fea:F3 | feasibility | major | accept | Correct (bind mounts pin inodes; RuntimeDirectory deletes siblings). Socket activation, directory mounts, tmpfiles, restart-mid-run contract test | §3.2, §13.2, §13.4, D-53 |
| fea:F4 | feasibility | major | accept | Correct: Node has no peercred API. One socket per caller class (merged with ovr:F5) | §3.1, §3.2, §9.3, D-53 |
| fea:F5 | feasibility | major | accept | Correct per graphile-worker semantics. Domain-state idempotency, named queues, `sbrain.enqueue`, replay test re-enqueuing completed keys | §2.2, §6.1, §7.1, §7.8, §9.2, §13.2, D-72 |
| fea:F6 | feasibility | major | accept | Correct: dotted names violate the API regex. snake_case tools generated from the registry; init and dontAsk checks in the contract test | §4.2, §5.1, §5.2, §13.2, D-73 |
| fea:F7 | feasibility | major | accept | Correct: SDK `env` replaces the environment. Explicit base env plus the missing variables; tmpfs /tmp; init assertions | §5.2, §10.4, D-73 |
| fea:F8 | feasibility | major | accept-modified | Correct. MVP uses a fresh session per activation (also an overbuild deferral); P1 resume with auto-compact off and proxy-measured rotation; no `getContextUsage` | §1.2 P8, §5.5, §17 R6, D-12, D-73 |
| fea:F9 | feasibility | major | accept | Correct. Usage merge, cache-write and tier prices, unsettled-stream handling, unbuffered relay, ±2% contract check | §9.10, §13.2, D-54 |
| fea:F10 | feasibility | major | accept | Correct (and the 18:00 expectation did not follow from bare chrono). `deadline.ts` with refiners, coverage check, "unparsed" output, 100-phrase fixture | §2.2, §7.6, §13.2, §15.1 step 3, §17 R24, D-75 |
| fea:F11 | feasibility | major | accept-modified | Correct. Went further than "ask": the CoS gets its own topic so General is never an approval context; rule (b) needs a matching thread id; bot admin; private-chat topics evaluated in M0 | §5.6, §9.5, §11.1, §17 R23, D-55 |
| fea:F12 | feasibility | major | accept-modified | Correct. Attach argv generated from the same options, `--settings` with apiKeyHelper, orch pty relay, its own contract test; `sbrain chat pl:<p>` as the fallback (attach kept, per ovr:F2) | §5.6, §13.2 |
| fea:F13 | feasibility | major | accept-modified | Correct; merged with ovr:F6. Fixture engine in CI, cassettes for step traffic only, fail-closed misses, M1 spike for harness cassettes | §13.2, §17 R22, D-74 |
| fea:F14 | feasibility | major | accept | Correct (concurrent head reads fork the chain). Advisory lock in the trigger, 20-writer test before auto-freeze | §9.2, §9.12, §13.2 |
| fea:F15 | feasibility | minor | accept | Correct. `btree_gist`, `clock_timestamp()` bounds plus empty-range refusal, schema-qualified `unaccent_imm`, restore test in CI from week 1 | §2.2, §8.3, §13.2 |
| fea:F16 | feasibility | minor | accept | Correct. Stream abort registry, inotify + LISTEN, sentinel directory readable by all units (merged with red:SEC-13) | §9.8, §13.2 inv. 7, D-59 |
| fea:F17 | feasibility | minor | accept-modified | Correct diagnosis; fixed with FIDO2 signatures (con:F08, red:SEC-06) instead of a dedicated `sbrain-stepup` user with a forced command | §9.3, D-57 |
| fea:F18 | feasibility | minor | accept-modified | Unix-socket `fetch` dispatcher accepted as written. Exact AI SDK v7 export names not independently verified, so the spec says "pin the current major and use its current names" rather than naming them | §2.2, §5.1 |
| red:SEC-01 | red team | blocker | accept | Correct and serious: a pass-through proxy gives a "no network" process provider-side fetch, MCP and server tools. Rewriting allowlist, invariant 11, T18 | §2.3, §3.2, §9.10, §13.2, §14.2, D-54 |
| red:SEC-02 | red team | blocker | accept | Correct: link previews exfiltrate before any tap. Cockpit rendering hygiene, R7, T19 | §5.6, §11.2, §13.2, §14.2, D-55 |
| red:SEC-03 | red team | blocker | accept-modified | Correct. Labels persisted on every write (git sidecars), sticky thread labels, child-label rule, consults in their own never-resumed threads, untrusted dossier edits never batchable and fenced in L1, declassifying merges R3 | §5.3, §5.4, §5.5, §8.2, §8.4, §11.5, D-56 |
| red:SEC-04 | red team | major | accept-modified | Correct for real payloads; the MVP `sim` payload is our own JSON, so `sbrain-normalize` lands in P1 before the first real source; trust fields never come from parser output (now) | §3.2, §7.1, §13.2 inv. 12, D-65 |
| red:SEC-05 | red team | major | accept-modified | Correct (contradicted R20). The MVP mirror is our synthetic repo; `sbrain-git` from P1 (first third-party repo), `sbrain-push` in P2; the gate never parses bundles | §3.2, §10.4, §13.4, §17 R20, D-65 |
| red:SEC-06 | red team | major | accept | Correct; merged with con:F08. FIDO2 SSH signatures verified against git `allowed_signers`; Q9 asks the owner to enrol a key | §9.2, §9.3, §9.4, §9.9, §19 Q9, D-57 |
| red:SEC-07 | red team | major | accept-modified | Correct. Telegram forwards and attach host-side recording in the MVP; provider-authenticated fields and the fail-closed splitter in P1 (no email/calendar before then); R8, T20 | §5.6, §5.7, §7.4, §8.4, §14.2, D-66 |
| red:SEC-08 | red team | major | accept-modified | Correct; contradicted D-24. Pools, quotas, event-pool-only burn freeze with auto-resume, card cap; unknown senders become `[handle]` brief items rather than being dropped (a real new contact must still reach the owner) | §7.6, §7.8, §9.8, §9.10, §11.3, R9, D-68 |
| red:SEC-09 | red team | major | accept-modified | Correct. URLs, emails and mentions need byte-exact owner or gate provenance; the named-person rule keeps `spec ∪ thread ∪ recipients` (requiring owner provenance for names would block ordinary replies) | §9.1 floor, §13.2, D-69 |
| red:SEC-10 | red team | major | accept | Correct. Full free-text rendering or approve-on-Details, containment on every publishing param, audience from provider visibility; MVP repo set to private | §7.4, §8.3, §9.4, §9.5, §15.1 step 8, D-69 |
| red:SEC-11 | red team | major | accept-modified | Correct threat model. L0 writes from Telegram delayed 24 h (rather than CLI-only), small no-egress missions only from Telegram, security keys in git, `sbrain telegram lock`, 2FA. The content ceiling is a git knob whose default keeps personal content in Telegram (per Q2); see rejected parts | §5.7, §8.2, §9.1, §9.3, §14.2 T9, D-58, D-60 |
| red:SEC-12 | red team | major | accept-modified | Correct. Confirmed/pending members; owner outbound in a compartment confirms all members present at that moment (simpler than per-recipient addressing); new member at execution → deny and re-propose; R10 | §7.4, §8.3, §9.4, D-56 |
| red:SEC-13 | red team | major | accept | Correct (halt depended on the gate and the DB). Root helper, sentinel first, halt-only socket; P5 worker-local proxy fails closed | §3.2, §3.6, §9.8, §14.2 T13, D-59 |
| red:SEC-14 | red team | major | accept | Correct forged-evidence path. Test harness pinned to `base_sha`, protected-path badge, recorded evidence; T21 | §6.2, §10.4, D-77 |
| red:SEC-15 | red team | major | accept | Correct. Snapshot scan at sync, mount sensitivity, scanner on every sink, invariant 13, planted secret in R5; T22 | §5.4, §7.4, §9.4, §13.2, §13.4, D-65 |
| red:SEC-16 | red team | minor | accept | Correct. Bulk-confirm exclusions; owner_confirmed + unclean claims rendered fenced | §5.7, §8.4, §11.5, D-58 |
| red:SEC-17 | red team | minor | accept | Correct. Exact hosts, no user-content wildcards, registry path shapes, caps, egress logged and counted | §10.4, D-77 |
| ovr:F1 | overbuild | blocker | accept-modified | Correct: no intermediate demo, all-or-nothing security. §15.5 adopts M0–M4, re-scoped for the review's additions (43 days total; M0 ≈ 9 d including provisioning and spikes) | §15.3, §15.5, §17 R19, D-51 |
| ovr:F2 | overbuild | major | accept-modified | Accepted: defer SDK resume/rotation, direct Edit, `independent` bundles, OpenAI, sim reconcile, audit anchor to M4, 20 → 50 crash points; keep attach/recap/chat. Rejected deferring the async consult: with the CoS as a step (ovr:F3) it costs almost nothing, so S-async stays | §6.4, §9.5, §9.6, §12, §15.2, §15.3, D-51 |
| ovr:F3 | overbuild | major | accept | Correct: no MVP scenario needs the CoS to choose tools. Two steps in the MVP, loop in P1 | §4.2, §5.1, §6.4, §15.1, D-52 |
| ovr:F4 | overbuild | major | accept-modified | Correct about hidden cost. Added world/eval and provisioning lines, smaller eval sets, tier-accuracy criterion; encryption, `forget` and export placed at M4 (still inside the MVP, before real data) rather than in P1; honest total 43 days (higher than the critic's 38–42, because of the other critics' additions) | §8.9, §13.3, §15.3, §15.4 #7, §15.5 |
| ovr:F5 | overbuild | major | accept | Correct; merged with fea:F4. Socket-per-class makes `sbrain dev up` a configuration, not a bypass; Linux-only invariants in CI and a VM | §3.2, §15.5 M0, D-53 |
| ovr:F6 | overbuild | major | accept | Correct; merged with fea:F13 | §13.2, §17 R22, D-74 |
| ovr:F7 | overbuild | major | accept | Correct; merged with fea:F1. Table now says orch can effectively create networked containers; fixed launcher template; invariant 9 covers Docker sockets | §3.2, §13.2, D-53 |
| ovr:F8 | overbuild | major | accept-modified | Good value case, but it puts real code on the VPS and at Anthropic before M4, so it is an explicit owner opt-in (Q8) with stated preconditions | §15.3, §15.5 M3, §19 Q8, D-79 |
| ovr:F9 | overbuild | minor | accept | Correct. `sim` inserts directly via `sbrain_conn`; seeded sources row; `source.authorize` before non-sim connectors (M2); `sbrain-conn@` from P1 | §3.2, §7.2, §15.1 setup, §15.3 item 9 |
| ovr:F10 | overbuild | minor | accept | Correct. Grant machinery to P3; the MVP evaluator never returns a grant allow (tested); §15.4 #2 lists the applicable invariants | §9.2, §9.4, §9.7, §13.2, §15.4 #2, D-82 |

## Rejected parts (sub-findings not adopted)

| Finding | Part rejected | Why |
|---|---|---|
| red:SEC-11 (3) | Pointer-only Telegram for all items of sensitivity ≥ 2 or compartment `dm:*` by default | It would remove most personal content from the primary surface, reversing the Q2 recommendation without the owner. Kept as a git-policy knob (`floors.yaml`) whose default only excludes sensitivity 3; the trade-off is noted in Q2/T9 |
| red:SEC-11 (1) | Directive confirmation CLI- or passkey-only | Replaced with a 24 h delay plus a CLI-visible pending list and `[cancel]`: same protection against a takeover, without forcing SSH for every directive |
| red:SEC-08 (2) | Unknown senders get Q-read only and nothing else | A legitimate first contact must still be visible: they become brief items with `[handle]` |
| red:SEC-09 | Owner provenance for named persons | Would block ordinary replies that mention thread participants; the strict rule applies to URLs, emails and @mentions |
| ovr:F2 | Defer the async consult path to P1 | Cheap once the CoS is a step; S-async and the "no commitment without an answer" rule stay in the MVP |
| ovr:F4 | Move DEK encryption, `forget` and export to P1 | Placed at M4 instead: still before any real data, but inside the MVP definition so P1 starts clean |
| cov:C-12 | Crypto-shred or generate all knowledge files | `filter-repo` on forget plus encrypted-only off-box copies; crypto-shredding git content is disproportionate for one owner |
| cov:C-21 | A `spend` budget scope for CI minutes and worker hours | Estimates in the weekly cost line are enough until those costs are material |
| fea:F17 | Dedicated `sbrain-stepup` uid with a forced command | Superseded by real signatures (D-57), which also make "re-verified per use" meaningful |

## Open after review

- The M0 spikes (socket directories under `sbrain-dock` with ACLs and a restart mid-run; a measured live consult to set budgets; `dontAsk` + MCP tools in `system/init`; Telegram thread-id behaviour and private-chat topics; cgroup delegation) can still change D-05, D-53 and the budget defaults.
- Whether Claude Code traffic can ever be cassette-stable (M1 spike, R22).
- Owner inputs added: Q8 (early personal-repo Lead, D-79) and Q9 (FIDO2 key, D-57), on top of Q1–Q7.
