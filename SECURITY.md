# Security, permissions and approvals

> Action Gateway, permission and approval model, standing grants, kill switch, budgets, audit; threat model and controls.
>
> Spec status: **FINAL v1.1 (post-review)**. Section numbers (§) are global across the spec documents; a reference like "§9.4" lives in the file listed in the map at the bottom of this page. `docs/founding-brief.md` wins on any conflict. Evidence tags (`[R:<report>]`, `[ASSUMPTION]`, `[UNVERIFIED]`, `[graft:<proposal> §n]`) are defined at the top of [ARCHITECTURE.md](ARCHITECTURE.md).

---

## 9. Action Gateway, permissions and approvals

> **Amended 2026-11-30 (D-113, threat-model reset):** everything here that protects *actions* stays: the typed registry, deny-by-default, exact single-use expiring approvals, the outbox, at-most-once, budgets, the kill switch, audit, and agents unable to self-escalate. Confidentiality machinery is dropped: labels, compartments, `recipients_cleared`, the exfil and provenance floors, FIDO2 step-up (high-risk actions are confirmed in the app or the CLI instead), per-domain provider allowlists, and pointer-only Telegram.

### 9.1 Action registry and risk tiers (code, reviewed like code) — D-18

```ts
interface ActionSpec<P> {
  type: ActionType;                 // 'chat.send' | 'github.issue.create' | 'commitment.record' | ...
  version: number; tier: 'R0' | 'R1' | 'R2' | 'R3';
  schema: z.ZodType<P>;
  determining: Partial<Record<keyof P, 'determined' | 'free_text' | 'template'>>;  // for grants under taint
  derive(p: P, ctx: DeriveCtx): Derived;       // recipients, urls, mentions, commitments, new_recipient, destination domain
  render(p: P, d: Derived): string[];          // exact lines shown to the owner (from canonical params, never agent prose)
  execute(p: P, idemKey: string): Promise<{ externalRef: string; result: unknown }>;
  reconcile?(p: P, ctx: { idemKey; startedAt; … }):                     // at-most-once support (D-124)
    Promise<{ status: 'sent'; externalRef: string } | { status: 'not_sent' } | { status: 'unknown' }>;
}
```

| Tier | Meaning | Examples | Approval surface | Grantable? |
|---|---|---|---|---|
| **R0** internal, reversible | writes only inside the instance | `memory.propose`, `commitment.record`, `brief.add`, `draft.save`, `consult`, `consult.reply`, `doc.propose` (proposal branch, P1), `followup.schedule`, `research.request` (P3) | none: allowed and audited; **inside a proposal, executes only with the bundle's approval** (§9.5) | built-in |
| **R1** external, low impact, reversible | | `git.push_branch` (`agent/<mission>` only), `calendar.respond` to a known organizer, a comment on our own draft PR, `owner_settings.tighten`, `mission.amend` without budget or egress growth and with no mode change other than a downgrade (P2) | any owner channel | from P3, yes, including under taint **if every param is determining** |
| **R2** external communication or publication | | `chat.send`/`slack.post_message`/`email.send` to known recipients, `github.issue.create`, `github.pr.create`, `repo.docs.propose` (P1), `doc.merge` (knowledge repo, owner/system-labelled edits only), `mission.start` and `mission.amend` with budget or egress growth or a mode upgrade (Telegram only under the mission rule below; otherwise CLI), `owner_settings.loosen` (attention-key allowlist only, confirm card) | Telegram (home instance only, domains in `floors.yaml: telegram_allowed_domains`), CLI, web cockpit | from P3, only via **template** text under taint; untainted free text only if the session label is not untrusted |
| **R3** consequential, irreversible or trust-changing | | merge to a protected branch, deploy, destructive operations, `source.authorize`, ~~any declassification~~, a **first message to a new recipient** or to a `pending` member, ~~any publication to audience `world` of non-public content~~ (both dropped by D-130), `grant.create`, `forget`, `resume`, money, infrastructure changes | **step-up only**: CLI with a FIDO2 signature over the challenge (§9.3) in MVP–P2; web-cockpit passkey over `bundle_hash` from P3, with the CLI as permanent fallback | **never** |

**Telegram rule for missions (P2, D-95).** This replaces the earlier "egress `none` and ≤ $30" rule. That rule never bounded what a Telegram takeover could spend: the attacker could approve $30 missions until `missions/month` ran out. It also let a `mission.amend` grow the budget from Telegram with no cap.

Telegram may approve `mission.start` only when all of these hold:
- the mission is in a home domain;
- `budget_usd ≤ caps[mode].default` (code $10, deepcode $30, ultracode $80);
- egress is `none` or `registries` (registry path shapes give no channel an attacker can read);
- the approval fits inside a rolling **Telegram-approved mission allowance**, `telegram_mission_allowance_usd: {window: 7d, limit: 200}` in `floors.yaml` [ASSUMPTION]. Telegram can tighten the allowance; only the CLI can loosen it.

The same rule applies to `mission.amend`, evaluated on the **post-amend** budget and mode. These go to the CLI:
- anything above the mode's default cap or outside the allowance;
- `registries+docs` egress;
- the `work` domain.

`/cancel` stays one tap. The worst case under a takeover is the allowance, and nothing merges without R3.

**Money-moving actions are never registered** until a specific capped design exists; the registry rejects any action type tagged `money` (C-21).

**Hard floor** (in `system/policy/floors.yaml`, never overridable by grants):
- R3;
- any declassification;
- a first-ever recipient, or a `pending` compartment member;
- **any URL, email address or @mention that does not appear byte-for-byte** (scheme, host, path, query and fragment) **in an owner-authored item or in the gate's canonical params, or on the git-policy allowlist**. URLs that appear only in untrusted thread text or only in the CoS's ContentSpec always trigger the floor, with a `URL from external content` or `URL introduced by agent` badge and the full (defanged) URL on the card (SEC-09);
- any named person absent from `content_spec ∪ thread ∪ derived recipients` [graft:security §8.1];
- any change to policy, grants, sources, agents or credentials.

Containment checks the Writer against the spec; the floor checks the spec against owner and gate provenance.

### 9.2 Data model

```sql
CREATE TABLE sessions (                       -- one per activation; minted by the gate only
  id uuid PRIMARY KEY DEFAULT uuidv7(), tree_id uuid NOT NULL, parent_id uuid, run_id uuid NOT NULL,
  agent_id text NOT NULL REFERENCES agents, domain text NOT NULL, mode text, depth smallint NOT NULL,
  thread_id uuid, origin_channel text,       -- 'telegram'|'cli'|'web'|'event'|'consult' (SEC-11)
  allowed_actions text[] NOT NULL,           -- computed by the gate (§6.3 session capabilities)
  memory_scope jsonb NOT NULL, mounts jsonb NOT NULL DEFAULT '[]',
  label_integrity text NOT NULL, label_compartments text[] NOT NULL, label_sensitivity smallint NOT NULL,
  token_hash bytea NOT NULL UNIQUE,          -- sha256(token); token never stored
  vkey_id text NOT NULL, budget_usd numeric(8,4) NOT NULL,
  expires_at timestamptz NOT NULL, closed_at timestamptz);

CREATE TABLE proposals (
  id uuid PRIMARY KEY DEFAULT uuidv7(), case_id uuid, session_id uuid NOT NULL, agent text NOT NULL,
  what text NOT NULL, why text NOT NULL, recommend text NOT NULL,            -- the 3 lines (length-checked)
  suggested_tier text NOT NULL,              -- agent suggestion only; the tier is decided in `notifications` (orch)
  semantics text NOT NULL CHECK (semantics IN ('all_or_nothing','independent')),   -- MVP: all_or_nothing only
  bundle_hash bytea NOT NULL,                -- sha256(id || ordered(action_hash) || semantics)
  bound_claims uuid[] NOT NULL DEFAULT '{}', -- gate-computed (§8.4), each rendered on the card
  content_spec_id uuid REFERENCES content_specs, respond_by timestamptz,       -- copied from cases by the gate
  thread_key text,
  status text NOT NULL CHECK (status IN ('pending','approved','partially_approved','rejected','expired',
                                         'superseded','invalidated')),
  supersedes uuid REFERENCES proposals, dedup_key bytea NOT NULL,
  expires_at timestamptz NOT NULL,           -- pending TTL (§9.5): R2 reply until respond_by, else 48 h; R1 72 h; R3 24 h
  created_at timestamptz NOT NULL DEFAULT now());
CREATE UNIQUE INDEX one_pending_per_case_rev ON proposals (dedup_key) WHERE status = 'pending';
-- dedup_key = sha256(case_id || case.revision || agent): a crash re-run cannot create a duplicate card

CREATE TABLE actions (
  id uuid PRIMARY KEY DEFAULT uuidv7(), proposal_id uuid REFERENCES proposals,
  type text NOT NULL, type_version int NOT NULL, tier text NOT NULL,
  params jsonb NOT NULL,                     -- canonical (RFC 8785)
  derived jsonb NOT NULL,                    -- recipients, urls, mentions, commitments, label snapshot, flow result
  domain text NOT NULL, policy_rev text NOT NULL, seq smallint NOT NULL,   -- execution order inside the bundle
  action_hash bytea NOT NULL,                -- sha256(JCS({type,type_version,params,derived.recipients,domain}))
                                             -- policy_rev is NOT hashed: execution re-evaluates under the current
                                             -- policy, and a changed decision routes to recheck (D-80)
  decision text NOT NULL CHECK (decision IN ('allow','needs_approval','needs_step_up','deny')),
  decision_trace jsonb NOT NULL,             -- every evaluation step + result (explainability)
  status text NOT NULL CHECK (status IN ('proposed','denied','awaiting_approval','approved','executing',
                                         'succeeded','failed','unknown','cancelled','expired','invalidated')),
  created_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE approvals (
  id uuid PRIMARY KEY DEFAULT uuidv7(), proposal_id uuid NOT NULL, bundle_hash bytea NOT NULL,
  approved_action_ids uuid[] NOT NULL,       -- partial approval only if semantics='independent'
  rendered_hash bytea NOT NULL,              -- sha256 of the exact card text shown
  channel text NOT NULL CHECK (channel IN ('telegram','cli','web')),
  channel_ref text,                          -- telegram message id / ssh session id
  step_up jsonb,                             -- R3: {kind:'ssh_sk_sig'|'webauthn', challenge:{bundle_hash,nonce,exp},
                                             --      signature, key_id}  (signature REQUIRED; verified at execution)
  declassified text[] NOT NULL DEFAULT '{}',
  decided_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL, revoked_at timestamptz);
CREATE TABLE approval_uses (approval_id uuid, action_id uuid UNIQUE, consumed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (approval_id, action_id));     -- single use PER ACTION (fixes bundle-level consumed_at ambiguity)

CREATE TABLE standing_grants (            -- P3 (exists empty before; the evaluator has no grant path until P3)
  id uuid PRIMARY KEY DEFAULT uuidv7(), action_type text NOT NULL, roles text[] NOT NULL, domain text NOT NULL,
  constraints jsonb NOT NULL,                -- per-param predicates from a closed vocabulary (§9.7)
  allow_tainted boolean NOT NULL,            -- legal only if every free-text param is 'template'
  mode text NOT NULL CHECK (mode IN ('shadow','notify_after','silent')),
  max_per_day int NOT NULL, max_total int, uses int NOT NULL DEFAULT 0, budget_usd numeric,
  evidence jsonb NOT NULL,                   -- stats snapshot that justified it
  grant_hash bytea NOT NULL,                 -- sha256(JCS({action_type,roles,domain,constraints,allow_tainted,mode,
                                             --   max_per_day,max_total,budget_usd,expires_at})): immutable fields only
  step_up jsonb NOT NULL,                    -- owner FIDO2 SSH signature / passkey over grant_hash; re-verified per use
  expires_at timestamptz NOT NULL,           -- ≤ 30 d in v1, renewable from the weekly report via CLI
  suspended_at timestamptz, suspended_reason text, revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE executions (                    -- outbox + idempotency anchor
  action_id uuid PRIMARY KEY REFERENCES actions, authorization_kind text NOT NULL CHECK
    (authorization_kind IN ('approval','grant','builtin')), authorization_id uuid,
  idem_key bytea NOT NULL UNIQUE,            -- sha256(action_hash || authorization_id)
  status text NOT NULL CHECK (status IN ('queued','executing','succeeded','failed','unknown')),
  external_ref text, result jsonb, error text, started_at timestamptz, finished_at timestamptz);

CREATE TABLE audit_log (seq bigserial PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(), actor text NOT NULL,
  session_id uuid, event text NOT NULL, ref uuid, payload_hash bytea, payload jsonb,   -- ids/hashes, no content
  prev_hash bytea NOT NULL, hash bytea NOT NULL);
-- trigger takes pg_advisory_xact_lock(<audit_key>) first, so head-read, insert and commit are serialized and the
-- chain cannot fork under concurrent writers (tested with 20 parallel writers before auto-freeze is wired);
-- UPDATE/DELETE raise; daily head hash anchored off-box (backup target + System topic) from M4

CREATE TABLE system_flags (key text PRIMARY KEY, value jsonb NOT NULL, updated_by text, updated_at timestamptz);
-- 'halt' → {level:'none'|'soft'|'hard', reason, at, event_id}; 'event_pool_paused' → {until, reason};
-- 'telegram_lock' → {at}
CREATE TABLE owner_settings (key text PRIMARY KEY, value jsonb NOT NULL, updated_by_action uuid, updated_at timestamptz);
-- ATTENTION KEYS ONLY (allowlist in code): interrupt_senders, after_hours_ok, focus_schedule, decision_windows,
-- muted, undated_followup, forgotten_after. Security keys (telegram_allowed_domains, telegram content ceiling)
-- live in system/policy/floors.yaml (D-60).

CREATE TABLE notifications (id uuid PRIMARY KEY DEFAULT uuidv7(), proposal_id uuid, kind text NOT NULL,
  tier text NOT NULL CHECK (tier IN ('interrupt','decide','brief','silent')),   -- DECIDED BY THE NOTIFIER (orch)
  delivery text NOT NULL, deliver_at timestamptz, delivered_at timestamptz, telegram_msg_id bigint, topic text,
  domain text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE event_stages (event_id uuid, stage text, result jsonb, at timestamptz DEFAULT now(),
  PRIMARY KEY (event_id, stage));            -- domain-state idempotency for pipeline stages (D-72)
```

**Table → writer matrix (F05).** Every table has exactly one writer role, except where noted; every other service role has at most SELECT.

| Writer | Tables |
|---|---|
| `sbrain_gate` | `sessions`, `memory_grants`, `session_reads`, `agent_messages`, `proposals`, `actions`, `content_specs`, `approvals`, `approval_uses`, `standing_grants`, `executions`, `audit_log` (also appended by triggers on other writers' tables), `system_flags`, `owner_settings`, `interrupt_rules`, `notify_rules`, `agent_overrides`, `sources`, `compartment_members` status changes, `context_packs`, claim confirmations (via `claim_transition`), `threads.awaiting_consult` |
| `sbrain_orch` | `events`, `event_stages`, `cases`, `case_transitions`, `runs`, `threads`, `messages`, `brief_items`, `commitments`, `notifications`, claim inserts (via `claim_insert`, status limits of §8.4), `doc_chunks`, graphile jobs (via `sbrain.enqueue`) |
| `sbrain_llm` | `ledger`, budget reservations |
| `sbrain_conn` | `raw_inbound` (INSERT only), `attachments` (INSERT only, D-128), its own `source_cursors` |
| `sbrain_cockpit` | none (SELECT on `owner_*` views: pending proposals with rendered text, notifications to deliver, thread heads) |
| `sbrain_backup` | none (read) |
| `sbrain_deploy` | `agents`, `routing_rules`, `model_prices`, `budgets` |

The runner, `sbrain-normalize` and containers have no role at all (D-08). `sbrain.enqueue(task, key, payload)` is the only way any role adds a graphile job: a `SECURITY DEFINER` function with an allowlist of task identifiers, so no role needs raw INSERT on graphile-worker's private tables.

### 9.3 Owner authentication per channel

| Channel | Authentication | Allowed |
|---|---|---|
| CLI `sbrain` | Tailscale SSH (check mode, re-auth) → owner unix user → `gate-owner.sock` (filesystem permissions: owner uid only) | everything except R3 on the socket alone. **R3 and grant creation need a cryptographic step-up (D-57):** the gate issues a challenge `{bundle_hash or grant_hash, nonce, exp ≤ 5 min}`; the laptop-side `sbrain` wrapper signs it with the owner's FIDO2 SSH key (`sk-ssh-ed25519`, touch required) via `ssh-keygen -Y sign -n sbrain-approve`; the gate verifies the signature against `allowed_signers` in git policy and stores it in `step_up`, so "re-verified per use" checks a real signature. No owner private key is ever on the box. Typing the 4-char hash prefix stays as a UX check. A leftover owner-uid process on the VPS therefore cannot approve R3 or create grants |
| Telegram | cockpit checks `from.id` = owner ID, chat = the owner's forum, and `getChatMemberCount == 2` before posting content. Gate receives `{tg_user_id, message_id, rendered_hash}` on `gate-cockpit.sock` | R1/R2 in domains listed in `floors.yaml: telegram_allowed_domains` (`synthetic`, `personal`; `work` is forbidden in code); `/halt`, `/pause`; owner-settings **tightening** (R1) and **attention-only loosening** through a confirm card (R2, `owner_settings.loosen`, D-60); memory confirmations (L0 writes delayed 24 h, §5.7). **Never** R3, grants, security settings, or professional content. `sbrain telegram lock` (CLI) instantly makes the cockpit pointer-only and approve-nothing; unlocking needs the CLI step-up |
| Web cockpit (P3) | Tailscale identity + WebAuthn passkey | everything; R3 via passkey over `bundle_hash` [UNVERIFIED iOS PWA over a Tailscale hostname → the CLI remains the defined fallback] |

**As built (D-121, D-135):** there is no forum. The cockpit acts only in the owner's private chat with the bot: at start, `getChat` must return a private chat whose id is the owner's id, and every update must have `from.id` = the owner and that chat. Only callback buttons decide; message text never does. The member-count check is moot in a private chat.

The runbook requires Telegram two-step verification on the owner's account.

### 9.4 Policy evaluation order (deny by default; any exception → deny + audit)

```ts
function evaluate(s: Session, a: ProposedAction, ctx: Ctx): Decision {
  const t = trace();
  if (!s.valid(ctx.now) || ctx.treeCancelled(s.tree_id)) return t.deny('session_invalid');           // 0
  if (halted() && !HALT_CONTROL.has(a.type)) return t.deny('halted');                                // 1 sentinel file OR DB flag;
                                                                                                     //   resume/halt/pause exempt
  const spec = REGISTRY.get(a.type); if (!spec) return t.deny('unknown_action');                     // 2 deny by default
  const p = spec.schema.safeParse(a.params); if (!p.success) return t.deny('schema');                //   canonicalize
  if (!s.allowed_actions.includes(a.type)) return t.deny('not_in_role_profile');                     // 3 capability (Rule of Two)
  const d = spec.derive(p.data, ctx);                                                                // recipients, audience etc. by CODE
  if (d.destination_domain !== s.domain) return t.deny('cross_domain');                              // 4 domain binding
  if (!processorAllowed(spec, d, s.domain)) return t.deny('processor_not_allowed');                  //   e.g. pro→Telegram
  const flow = recipientsCleared(s.label, d.recipients, d.audience);                                 // 5 confidentiality (below)
  const contain = containAll(spec, p.data, ctx.contentSpec, ctx.thread);                             // 6 sink containment: EVERY
  if (contain.hardFail) return t.deny('containment:' + contain.reason);                              //   'free_text' param
  if (secretScan(p.data).hit) return t.deny('secret_in_params');                                     //   + secret scanner
  if (hardDeny(spec, p.data, d)) return t.deny('hard_deny');                                         // 7 policy denies
  if (!rateAndBudgetOk(spec, s)) return t.deny('rate_or_budget');                                    // 8 limits
  if (spec.tier === 'R0' && flow.ok && !ctx.inProposal) return t.allow('internal');                  // 9 safe internal work
  if (spec.tier === 'R3' || !flow.ok || hardFloor(spec, d, contain))                                 // 10 floors
    return t.needsStepUp({ declassify: flow.wouldDisclose, badges: badges(d, s, flow) });
  // 11 grants: absent until P3 (the MVP evaluator never returns allow('grant:…'); a test asserts it)
  return t.needsApproval({ badges: badges(d, s, flow) });                                            // 12 default
}
// P3 step 11: matchGrant under s.label.integrity==='untrusted': every param with determining[k]==='free_text' → no match.
```

**`recipientsCleared` (F04).** `flow.ok ⇔ ∀ recipient r, ∀ compartment c ∈ label.compartments: r is a confirmed member of c` (§7.4), where compartments with `member_src='none'` (e.g. `secret:*`) clear nobody. For a sink whose audience is `world` (a public repo), `flow.ok ⇔ label.compartments = ∅ and sensitivity = 0`. `wouldDisclose` = the compartments that fail, which become the `discloses:` badges and the declassification list.

**Containment, two call sites (F09).** (a) `draft_message` output check: the gate checks the Writer's draft against the ContentSpec (dates, numbers, URLs, mentions, people, EN/FR commitment lexicon ⊆ spec ∪ thread); a failure drives the single Writer retry, then the CoS plain draft. (b) The sink check in `evaluate()` (step 6), applied to **every** param whose `determining` value is `free_text` (message text, issue and PR titles and bodies, comments), whoever authored it. If the CoS fallback draft also fails (a), the proposal is denied and the case goes to the brief with `draft failed containment`.

Both call sites run one pure function, `checkContainment` in `sbrain/src/core/containment.ts` (alias `checkSinkText` for (b); no DB, no model, no clock, importable by the runner and the gate). Today (M1) it runs in the runner, where it steers the Writer's one retry (`checkDraft`, §15.1 step 7); the gate-side call at (b) is not wired yet [ASSUMPTION: lands with the `content_specs` table, #24]. Its purpose is D-38 as narrowed by D-113: **drafts add no new facts or commitments**, not exfiltration. The allowance is the spec's `facts`, its commitments' `what` and `due_text`, and the thread's texts; the spec's `plain_draft` is **not** in it (it is CoS prose, checked as a draft itself on the fallback). Orch also passes, for the check only and never in the Writer's step input: the names of known people (entity directory, without the owner), the recipient's name, and the case's resolved dates (ask deadline, commitment due dates) as owner-local `YYYY-MM-DDTHH:MM`. Eight kinds of token are checked:
- `commitment`: the EN/FR lexicon (`core/lexicon.ts`, D-148/D-156 hedges): a promise whose content words are in neither the spec's commitments nor the thread;
- `weekday`: a weekday name that is neither the weekday of a resolved date nor named in spec ∪ thread;
- `date`: an explicit date (`4 Dec`, `December 4`, `04/12`, `2026-12-04`, `le 4 décembre`) whose month+day matches no date of spec ∪ thread ∪ resolved dates (year ignored; a slash date matches either reading) [ASSUMPTION: relative dates such as "tomorrow" or "end of next week" are not checked];
- `number`: a numeral, percentage, amount, version or clock time (`3 days`, `20%`, `v2.3`, `18:00`, `6pm`, `18h`) unless each of its numbers appears in spec ∪ thread ∪ resolved dates (a time also matches a resolved date's time); the EN/FR number words two to twelve count as numerals; a bare `0` or `1`, and a count of what the message goes on to list ("two things to know"), are never flagged;
- `url`, `email`, `mention`: byte-exact presence in spec ∪ thread (trailing sentence punctuation is not part of a URL); the extractors are the ones the registry's `derive()` uses;
- `person`: a name from the directory found in the draft (whole word, case- and accent-insensitive) that spec ∪ thread does not contain and that is neither a thread author nor the recipient [ASSUMPTION: a person named like a common word, e.g. "Will", will cost false positives; the cost is one retry or the CoS draft].

The check errs on flagging; every recorded draft in `fixtures/` gets no flag of the six new kinds and exactly its old lexicon flags (`sbrain/test/containment.test.ts`). Logs and audit rows carry `formatFlags` / `flagSummary` (kinds and counts only, §13.1), never the flagged text; the flagged text goes only into the Writer's retry feedback.

**At execution time** (outbox worker, one DB transaction), the evaluation repeats steps 0, 1, 2 (the hash is **recomputed from what will actually be sent** and must equal `action_hash`), 3–10 **under the current policy_rev** (a changed decision invalidates the bundle and routes the case to `recheck`, D-80), with 5 recomputed from *current* confirmed membership and compared with the hashed recipient snapshot first: a mismatch yields `recipients changed` and a re-approval card, and a newly added member always means deny and re-propose. The binding check follows:

```ts
const ap = await sql`SELECT * FROM approvals WHERE id=${authId} FOR UPDATE`;
assert(ap.bundle_hash.equals(proposal.bundle_hash) && ap.approved_action_ids.includes(action.id));
assert(now < ap.expires_at && !ap.revoked_at && proposal.status !== 'invalidated');
if (action.tier === 'R3') assert(verifySshSig(ap.step_up, ap.bundle_hash, ALLOWED_SIGNERS));  // real signature
await sql`INSERT INTO approval_uses (approval_id, action_id) VALUES (${ap.id}, ${action.id})`;  // unique → single use
```

### 9.5 Approval UX binding — D-19

- **One card per proposal.** Each action (including R0 members such as `commitment.record`) and each bound claim is rendered on its own numbered line by `spec.render()`, from canonical params. **Every free-text param is rendered in full**; if any is longer than ~600 chars, the card shows only `[Details]`, and the Approve buttons appear only on the Details message, whose full text is what `rendered_hash` covers (SEC-10). The card text is hashed into `rendered_hash`.
- **Badges** are derived by code [graft:security §8.6]: `external content`, `forwarded/attachment`, `new recipient`, `recipient added by <sender>`, `discloses: DM with Bob`, `publishes to: world`, `deadline today`, `deadline: unparsed "…"`, `contains commitment: support X by Fri 4 Dec` (from the commitment lexicon), `URL from external content` / `URL introduced by agent`, and highlighted (defanged) URL domains.
- **Buttons:** `Approve all (N)` (N counts every rendered action) · `Details` · `Reject` · `Not needed` [graft:pragmatist §8.4]; from P1 also `Edit` (direct text edit with a diff re-approval card) and `Approve k only` for `independent` bundles. After `Reject` or `Not needed`, a one-tap label appears: `should have been: [later] [not at all] [sooner]` [graft:intelligence §9]. Buttons are callback buttons only, never URL buttons.
- **Callback data:** `a:<proposal_short>:<rendered_hash_8>`. On a tap, the gate re-renders from the current rows and compares hashes. On a mismatch (superseded, edited, invalidated) it refuses and posts the current card. **As built (D-133):** `v1:<a|r|n>:<proposal uuid, 32 hex>:<rendered_hash_8>` (46 bytes; Telegram's limit is 64). A tap counts only on the message recorded as that proposal's card (`notifications.telegram_msg_id`), from the owner, in the owner's private chat. A refused tap is answered and changes nothing; the current card of a superseding proposal arrives as its own notification, not as a reply to the tap. Card text is defanged for display (URLs, domains, e-mail addresses, @mentions); `rendered_hash` binds the gate's text. A card longer than one Telegram message is split into numbered parts with the buttons on the last (D-134).
- **Text "yes".** **[Dropped by D-121: Telegram approvals are callback buttons only, and no message text is ever an approval. Kept for history; not built (D-123).]** A typed "yes / go ahead" approves only:
  - (a) when it is a Telegram *reply* whose `reply_to_message.message_id` equals the card's `message_id` (and differs from `message_thread_id`); or
  - (b) when the message carries a `message_thread_id` equal to the card's topic (never General, never a message with no thread id), that card is the **last bot message** in the topic, **the only pending proposal** in the topic, and **< 30 min old**.

  The cockpit then forwards that card's `rendered_hash`. Matching is deterministic and no LLM ever interprets an approval. Otherwise the bot answers "Which? [1] [2]" [graft:intelligence §8.3, security §8.6].
- **Edit (P1):**
  - a direct text edit (the owner replies with replacement text) creates a new action version with a new hash, and a **one-tap re-approval card showing the diff** follows;
  - a free-form instruction ("say Monday, not Friday") goes to the CoS, which issues a superseding proposal. The old approvals can no longer match [graft:contrarian §8.4].

  In the MVP, `Reject` followed by a free-form instruction covers editing.

  **As built (D-123):** supersession is explicit. The CoS passes `supersedes: <proposal id>` (a pending card of the same case); the old card becomes `superseded`, and a tap on it is refused and answered with the new card. A second proposal for the same case revision *without* `supersedes` is treated as a crash re-run and returns the existing card (`dedup_key`).
- **Bundle execution (F06, D-81).** An action inside a proposal never executes on its own evaluation, R0 included: it executes only with the bundle's approval, consumed per action through `approval_uses`. An `all_or_nothing` bundle executes **in `seq` order, precondition actions first** (e.g. `mission.start` before the `chat.send` that announces it, P2). If any member fails before its external effect, the remaining members are not executed and the case goes to `recheck`. Invalidating or expiring any member invalidates the whole bundle. As built (D-123): at execution, a dead member anywhere in the bundle (any `seq`, any cause) keeps every other unstarted member from running; members already started are left as they are.
- **Pending-proposal TTL** (a card not yet tapped): an R2 reply lives until `respond_by` (48 h if there is none); R1 72 h; R3 24 h. A held stack delivered after a focus period is re-checked first, and expired members are dropped from it.
- **Approval expiry:** R1 72 h · R2 24 h · R3 1 h · `respond_by`-bound replies `expires_at = min(decided_at + 24 h, respond_by − 1 h)`, clamped to at least 10 min. If less than 10 min would remain, the card does not show Approve; it offers a holding reply instead.
- **Invalidation and expiry:**
  - an approved-but-unexecuted **reply is invalidated when its thread receives a newer inbound message**. As built (D-123): orch calls the gate's `invalidateByInbound(thread_key, occurred_at)` for every new inbound event; pending cards and approved bundles with an unstarted member on that thread are invalidated when the message is newer than the one the case answers (its `source_event`, else the proposal's creation time);
  - approvals that run out before every member started are swept by `expireApprovals` (the outbox refuses them at execution regardless);
  - an expired or invalidated proposal goes back to the CoS (`case:<id>:recheck`), which decides whether to re-propose. A reply drafted at 10:00 does not go out unchanged at 18:00 [graft:security §8.6, intelligence §8.3].
- **Revocation (C-14, D-71).** The executor re-checks every revocation at execution time. Property test: after any revoke, no action authorized through the revoked object executes.
  - `sbrain revoke approval|grant <id>`;
  - `sbrain revoke source <id>` (§7.2);
  - `sbrain agent pause|resume <id>` (DB override, no deploy, §4.1);
  - `sbrain revoke session|tree <id>`: proxy 503 for those keys and `docker kill` for that tree only;
  - `sbrain telegram lock` / `sbrain channel disable telegram`: pointer-only, approve-nothing, pending Telegram-bound approvals revoked; re-enabling needs the CLI step-up;
  - `sbrain revoke worker <id>` (P5).
  - **As built (M3, D-195, D-197):** `sbrain revoke approval|session|tree|source <id>`, `sbrain agent pause|resume <id>` and `sbrain telegram lock|unlock`.
    - A revoked session's token is refused at once by the metering proxy and the gate, and nothing it proposed executes.
    - A revoked source's connector stops within 15 s, and its stored credential is deleted where the CLI knows it; revoking at the provider is manual.
    - A revoke from the CLI does not signal another process's children; their next model or gate call fails.
    - The Telegram lock is approve-nothing and pointer-only, and only the CLI unlocks it.
  - **Step-up:** `needs_step_up` is refused for every channel except the CLI, at approval and at execution (D-201), until a passkey exists (P3).

### 9.6 Executors, idempotency and at-most-once — D-23

- Executors are idempotent through `idem_key`, which is mapped to provider fields where they exist (Slack `client_msg_id`, email `Message-ID` header, the GitHub issue body marker `<!-- sbrain:idem:… -->`).
- **At-most-once on ambiguous failure.** If a call times out or errors after a possible send, the status becomes `unknown`. Then `spec.reconcile(idemKey)` checks the provider or the outbound-capture stream. If the send is found, the action becomes `succeeded`. If it is not found, the action becomes `failed`: **external effects are never retried blindly**, and the CoS is told and must make a fresh proposal [graft:intelligence §8.2]. In the MVP only `github.issue.create` implements `reconcile` (the `sim` executor is a local insert and cannot fail ambiguously). As built (#17, D-166/-5): the sim `chat.send` keeps the two-phase path and has a `reconcile` (a lookup of its row by `idem_key`), standing in for real channel sends; an action whose whole effect is rows in this database (`commitment.record`) is `transactional` and runs inside the claim transaction, so a crash leaves it queued and it runs exactly once. A bundle a crash stopped before any effect (every started member reconciled `not_sent`, none succeeded) sends its case back to the CoS for a fresh card; the consumed approval is never reused. As built (D-124): a 4xx or a refused connection is `failed` at once; a 5xx, a timeout or an unreadable reply is `unknown`; `reconcileStuck` retries an `unknown` execution's provider lookup for 24 h (listing the repo's issues updated since the attempt) and also covers executions a crash left `executing`. `github.issue.create` is denied in every domain its executor config does not cover, and the `synthetic` domain may only target repos listed there.
- Proposal dedup (`dedup_key`) means a crash re-run of a CoS step cannot produce a duplicate send card [fixes the contrarian §4.2 gap].

### 9.7 Standing grants and earned autonomy — D-20 (P3; D-82)

- **Phase.** Grants arrive in P3 together with shadow mode. Before P3, `standing_grants` exists empty, the evaluator has no grant path, `sbrain grant` does not exist, and invariant 3 and its property test are inactive.
- **Creation:** only `sbrain grant create` with the CLI FIDO2 signature (§9.3), or the passkey web cockpit. **Never a Telegram button.** The gate verifies the signature over `grant_hash` (immutable fields only) at creation and again on **every use** [graft:security §8.5, intelligence §3.2].
- **Constraint vocabulary** (closed): `eq`, `in`, `prefix`, `max_len`, `equals_computed` (a value computed by the gate, e.g. `agent/{mission_id}`, `mission.head_sha`), `source_item_kind`, `owner_free`, `no_urls`, `no_mentions`, `no_commitment` (lexicon), `template{id, slots}`.
- **Parameter-determined rule:** a free-text param counts as determining only through `template` (template text in git policy, slots determining). Under a tainted session, a grant matches only if *every* param is determining. **Rejected explicitly:**
  - the contrarian's params-only free-text grants (fatal flaw);
  - the intelligence proposal's `allow_if_same_thread_reply` (fatal flaw).

  Under taint, "send whatever the CoS drafted" is never grantable.
- **Ladder** [graft:intelligence §8.5]: `L0 propose-only → L1 shadow → L2 notify_after → L3 silent`.
  - **Shadow** logs "would have auto-executed" while the owner still decides, which measures counterfactual accuracy at zero risk.
  - **Promotion suggestions come from SQL only.** They need n ≥ 20 shadow decisions, a Wilson 95% lower bound on agreement ≥ 0.90, and no regret in the last 30 days. They appear once in the weekly report: "Eligible: thread acks in #runtime (31/32) → `sbrain grant promote g_12`".
  - **Automatic demotion** happens on any regret, revert or thumbs-down on a granted execution, or when agreement drops below 0.85 over 10 shadow comparisons. The system may always *reduce* privilege on its own.
- **Never grantable:** R3, declassification, new recipients, anything on the hard floor.

### 9.8 Kill switch — D-24

- **Halt is easy and does not depend on the gate or the DB (D-59).** `/halt` in any Telegram topic (owner ID, no confirmation) goes from the cockpit to `halt.sock`, served by the ~20-line root helper `sbrain-halt.service`, not by the gate; `sbrain halt` and `systemctl start sbrain-halt` write directly. The order is explicit:
  1. **write the sentinel** `/run/sbrain/halt/HALT` first (root-owned directory, readable by every unit, created by `tmpfiles.d`); no DB is needed [graft:security §8.9];
  2. best effort: set `system_flags.halt=hard` and `NOTIFY sbrain_halt` in a DB transaction;
  3. every unit watches the sentinel with inotify and LISTENs on `sbrain_halt` (no polling): the gate denies every action and revokes unexecuted approvals; the **llmproxy refuses all traffic while the sentinel exists and aborts every in-flight upstream stream** (it keeps a registry of live upstream requests and calls their AbortControllers), so model calls stop within 1 s, not after a long thinking stream; orch stops claiming jobs and `docker kill`s every `label=sbrain.run`; workers interrupt missions, keeping their worktrees for inspection. Engine-native subagents and workflow agents run in-process in their session's container and share its proxy key, so the proxy abort and `docker kill` stop all of them; no subagent registry exists or is needed. This depends on remote dispatch being denied (§10.7, T27).
- **`/pause`** (soft) starts no new activations; in-flight ones finish but their proposals are held. During a pause the owner can still approve and execute **already-pending** proposals from the CLI or Telegram; no new proposals are created. **As built (D-196, D-209):**
  - flag level `soft`, which the gate and the metering proxy treat as running;
  - orch's worker claims only `normalize`, `route`, `notify` and the owner's own conversation work (`thread.close`, `lead.turn`), so activations wait queued;
  - `/unpause` works from Telegram, except while it is locked.
- **Halt-control actions** (`halt`, `pause`, `resume`) are exempt from evaluation step 1, otherwise `resume` could never pass.
- **Resume is hard.** It needs `sbrain resume --confirm --reason` with the CLI signature (or a passkey from P3). Halted runs and cases come back in state **`paused`**, and the owner restarts or closes each one from the paused-cases card or `sbrain case restart|close <id>` (D-198). A restart re-enters at the Lead consult if it never answered, else at the CoS, at a new revision.
- **Automatic freeze:**
  - **global** only for system-integrity signals: an audit-chain verification failure;
  - **event pool only** for a spend burn above 3× the trailing hourly p95 of the event-triggered pool: event-triggered activations pause and auto-resume after a 1 h cooldown, while owner-initiated chat, attach and briefs keep their reserved pool (§9.10). An external sender can therefore never trigger a global outage (SEC-08);
  - **tree-scoped** for more than 5 policy denials in 10 min within one tree, which cancels that tree only. This fixes the attacker-triggerable cell-wide DoS the security judge flagged.
- **S-halt drill** covers "DB stopped" and "gate SIGSTOPped": the sentinel still stops the proxy, orch and containers. **As built (M4, D-219):** since D-113 the gate is a module of `sbrain serve`, so the drill SIGSTOPs serve itself; the DB is stopped by stalling a TCP link in front of it. Measured: in-flight stream, upstream call and registered child gone 13 to 65 ms after the sentinel (DB stopped), 1 to 5 ms after SIGCONT (serve stopped); `sbrain halt` returns in under 0.4 s while serve is stopped (ARCHITECTURE.md §13.2 "S-halt drill, as built").
- **A halt that never reached the DB (D-216):** when the flag step fails, serve writes the halt to the DB itself as soon as the DB answers while the sentinel is present (flag `hard`, approvals with unstarted members revoked, audited as `system:halt-sentinel`), and `sbrain resume --confirm` revokes them if no serve did. So an approval given before the halt never executes after the resume, even when the DB was down at halt time (R6). The resume stores the hash of the sentinel it clears with the flag, so the reconciler never re-halts between the resume's two steps. The proxy reads the sentinel before any DB read, so a stopped DB never holds a request (D-217).
- **As built for M0 (D-136):** no root helper and no `halt.sock` yet. `sbrain halt` and `/halt` write the sentinel (`SBRAIN_HALT_SENTINEL`, default `/run/sbrain/halt/HALT`) first, then set the flag through the gate (`setHalt`, which also revokes every approval with a member not yet started), then kill their own registered children. Every long-lived process runs a sentinel watcher (fs.watch plus a 250 ms poll) that SIGKILLs its registered children within 1 s. The proxy refuses new requests with 403 (D-148; 503 until then) and aborts in-flight upstream calls on the same sentinel. `sbrain resume --confirm` (CLI only) clears the flag, then the sentinel. Nothing LISTENs on `sbrain_halt` yet.
- **Runbook last resort:** revoke provider keys in the vendor consoles. Provider-side monthly caps are always set as a backstop.

### 9.9 Agents cannot self-escalate (four independent mechanisms)

1. **Process and role separation:** no reasoning process has a DB role. Orch's role has no write path to policy, grant, approval, flag or source tables.
2. **Policy is git, deployed by the owner:** files are deploy-owned and read-only to services, and the gate loads `policy_rev` (a commit SHA) at boot. P3 hardening: `deploy.sh` refuses commits that fail `git verify-commit` against an off-box allowed-signers file [graft:security §8.8, made optional for ops weight].
3. **Step-up-attested grants and R3 approvals**: a FIDO2 signature from the owner's laptop key, verified against git-policy `allowed_signers` at creation and on every use.
4. **Agent definitions and charters** are git files. Agents may open `doc.propose` drafts against `knowledge/`, but never against `system/`.

### 9.10 Budgets — D-25

> **Amended 2026-11-29 (D-104): for Anthropic routes on the subscription, every scope below is enforced as a **token budget weighted by model**, with priority classes and rate-limit-aware shedding, instead of USD. USD limits remain for API-key routes (non-Anthropic, or the Anthropic fallback switch). The USD defaults below convert to token caps at calibration.)**

- `budgets(scope, scope_id, period, limit_usd)` covers the scopes `global/day` and `global/month` (**control plane only**: mission-tagged ledger rows are excluded), `pool:owner/day` and `pool:event/day` (event-triggered activations draw from the event pool, default 60% of the global cap; owner-initiated chat, attach and briefs keep the rest, so they survive an event-pool exhaustion), `sender/day` and `source/day` (event-triggered spend per external sender and per source), `agent/day`, `tree`, `session`, `mission` and `missions/month` (from P2), plus `mission:review` and the `lead_deep` scopes (from P2, below). MVP defaults: $15/day and $250/month global, CoS $5/day, each Lead $8/day, sender $1/day, case tree $1.50, missions $300/month from P2. Mission budgets per brief, default/max [ASSUMPTION; D-42 and D-92 need owner input]:
- code $10/$25;
- deepcode $30/$60;
- ultracode $80/$150, with Sonnet workflow agents.

The case-tree, child and acceptance budgets are **recomputed in M0 from one measured live Lead consult** (its token profile is recorded in the ledger). Done in spike S05 (`docs/spikes/S05-live-lead-consult.md`, D-140): a consult on a toy repo measured 16k–29k weighted tokens [R:S05], and the case tree on the subscription is **400k weighted tokens**, so a consult child gets ≤ ≈ 200k [ASSUMPTION: real repos read 5–8× more].
- **Mission ledger coverage (D-90).** The mission ledger includes every subagent, workflow-agent, classifier and compaction call, because they all share the session's virtual key. The contract test S-uc1(a) checks that no request bypasses the proxy.
- **Mission sub-keys and routes (D-96, D-97).**
  - At `mission.start` the proxy splits the budget into a session key and a review key. The review key (`mission:review`) holds max(10% of the budget, $3) and the task session cannot spend it.
  - Each key is bound to its mode route: the allowed model set, and the effort and thinking clamps (§10.2).
  - `mission.amend{mode}` switches the route atomically with the brief revision.
  - A per-key **in-flight request cap** (code 2, deepcode 4, ultracode 6) **queues** extra requests rather than rejecting them. The proxy sends headers early and relays pings while a request waits.
- **`lead_deep` scopes (D-91).** `lead_deep` rows are treated like mission-tagged rows. They are **excluded** from `global/*`, the pools and `agent/day`, and charged to their own scopes [ASSUMPTION]:
  - `lead_deep/run` $10;
  - `lead_deep/day` per Lead $10;
  - global `lead_deep/day` $20 for all Leads together;
  - `lead_deep/month` $100.

  A Telegram takeover using `/deep`, which needs no card, is therefore bounded at $20 a day and $100 a month.
- **Per-session gate rate limits** (D-90, the boundary against T24):
  - mission sessions: `mission_ask_owner` ≤ 2 open and ≤ 8 per mission; `propose` ≤ 3 per hour; `mission_report(progress)` ≤ 1 per 5 min, with the excess dropped and counted;
  - `lead_deep` sessions: `consult` ≤ 3 and proposals ≤ 3 per run.
- **Driver thresholds** for missions: 50%, 85% and 95%, read from the ledger through the worker heartbeat (§10.7).
- **Reserve before every call, settle after (D-54).** The proxy reserves `input_est × in_price + p95_out(route) × out_price`, where `p95_out` is the per-route p95 output from the ledger (a configured default until 20 samples exist), against every applicable scope in one transaction. It counts concurrent in-flight reservations per session. Settle may overdraw a scope by at most one request; the hard cap is "no new request once the scope is spent", answered with `402 sbrain_budget_exceeded`. Every image sets `CLAUDE_CODE_MAX_OUTPUT_TOKENS` per route (8k–16k), and the proxy clamps `max_tokens` and thinking budgets to the route config.
- **Metering.** Anthropic: merge `message_start.usage` with the last `message_delta.usage`, taking the max per field (counts in `message_delta` are cumulative), and read `cache_creation.ephemeral_5m_input_tokens` and `ephemeral_1h_input_tokens` separately. Gemini: `usageMetadata` including thoughts and cached tokens. OpenAI (P1): Responses usage including reasoning tokens. A stream that ends without final usage (aborted, halted) settles at the reservation and flags the ledger row. The proxy relays SSE bytes as they arrive (teeing to the parser), including `ping` events, or Claude Code's stream-idle watchdog aborts. A contract test compares ledger cost with the provider's own usage on a recorded call within ±2%.
- Prices live in `model_prices(model, effective_from, in, out, cache_read, cache_write_5m, cache_write_1h, prompt_tier_threshold, in_above_tier, out_above_tier, reasoning_out)`.
- **The proxy carries totals across SDK resume** (`maxBudgetUsd` resets on resume [R:coding-agents]).
  - For missions, the engine cap is re-set at every (re)start to about 0.97 × the remaining session budget. The engine then stops its background agents cleanly (`error_max_budget_usd`) before the proxy's hard 402 (D-94).
  - For every other harness activation, the engine cap stays at 110% of ours as a backstop.
  - The engine shows `maxBudgetUsd` to the model as text in a `role:"system"` message (for example "USD budget: $0.02/$1; $0.98 remaining", S01). This is harmless at 110% or 97% of our cap, but it is model-visible: prompts must not treat it as the real limit, and the value must never encode anything sensitive.
- **Request allowlisting (D-54, SEC-01).** The llmproxy is a **rewriting allowlist, not a pass-through**, because provider-side tools would otherwise fetch on behalf of a "no network" process, bypass budgets and halt, and break ZDR:
  1. endpoints per provider: Anthropic `POST /v1/messages` (Claude Code adds the `?beta=true` query string, which is accepted; nothing else in the query is) and `/v1/messages/count_tokens` (allowed, never observed in S01); Gemini `generateContent`/`streamGenerateContent` only; OpenAI (P1) `/v1/responses` with `store:false`, no `background`, no `previous_response_id`. No Files, Batches or Assistants endpoints. Anything else (for example the `HEAD /api/hello` probe that Claude Code sends when non-essential traffic is not disabled) gets a 404 and a counted contract warning;
  2. each body is validated against a strict per-provider zod schema. The Anthropic schema is written against what the pinned Claude Code actually sends, as inventoried in spike S01 for CLI 2.1.332 (D-98), and re-checked on every CLI bump:
     - **accepted:** `model`, `messages`, `system`, `tools`, `max_tokens`, `stream`; `thinking` of type `adaptive` (with `display`), `disabled` or `enabled` with a budget; top-level `output_config` with `effort` only (clamped to the route); `context_management.edits` of type `clear_thinking_20251015`; **`role:"system"` entries inside `messages[]`** (environment, budget and status notices), including a per-message `output_config`; `cache_control` on system and message blocks; `citations` on assistant text blocks (Claude Code sends `[]`); `tool_result.content` as a string or an array of text blocks, with optional `is_error`; `temperature` within the route clamp;
     - **content blocks** are limited to text, base64 image/document, `tool_use`/`tool_result` and thinking;
     - **rejected:** URL sources, `mcp_servers`, `container`, server tools (`web_search`, `web_fetch`, code execution, `url_context`, `google_search`, OpenAI `mcp`), `output_config.format` on harness routes (the only observed use is the session-title request that `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` suppresses), any `tools[]` entry that is not a client-defined function whose name is in the session's allowed tool set, and **any tool with `defer_loading`** (Claude Code's `DeferredToolPlaceholder`; every image sets `ENABLE_TOOL_SEARCH=false`, which removes it, so a CLI change that brings deferral back fails loudly instead of hiding tools);
     - for mission and `lead_deep` sessions, the allowed tool set comes from the mode profile and includes `Workflow` and the workflow-internal tool names found in spike S-uc0. Claude Code workflow traffic must pass this schema (contract test S-uc1(b)). `web_search` stays rejected for every route; the optional P3 exception (the `research` route only, whose sessions hold no B) is a D-31 follow-up;
  3. headers are rewritten, not passed through (D-98):
     - **forwarded:** `anthropic-version`, `content-type`, `accept`, and an `anthropic-beta` allowlist that starts as the 8 main-loop values S01 observed (`claude-code-20250219`, `interleaved-thinking-2025-05-14`, `context-management-2025-06-27`, `per-turn-control-2026-07-01`, `mid-conversation-tool-changes-2026-07-01`, `thinking-token-count-2026-05-13`, `effort-2025-11-24`, `thinking-display-updates-2026-08-18`); unknown betas are stripped and counted;
     - **replaced:** `x-api-key` (the virtual key becomes the provider key) and `user-agent` (a fixed value);
     - **dropped:** the body's `metadata` (it carries a device id and session id), `x-claude-code-session-id`, every `x-stainless-*` header and `anthropic-dangerous-direct-browser-access`. Any other header that is neither forwarded nor replaced (for example `x-app`) is dropped too; hop-by-hop and framing headers (`host`, `connection`, `content-length`, `accept-encoding`) are regenerated by the proxy;
     - **betas and body fields are one table.** A field is accepted only together with the beta it needs (for example `context_management` with `context-management-2025-06-27`, `output_config.effort` with `effort-2025-11-24`, and probably `role:"system"` messages with `per-turn-control-2026-07-01`). Whether the real API rejects a field once its beta is stripped is [UNVERIFIED, M0 spike (b)], so neither half is narrowed until the live consult says so;
     - new betas (e.g. `task-budgets-2026-03-13` for the SDK's alpha `taskBudget`, or anything workflow traffic adds) are admitted only after S-uc0/S-uc1 [R:ultracode-execution §14];
     - the proxy logs at the **connection** level (every accepted connection and request line, including upgrades, `CONNECT`, client errors and requests aborted before the body ends), not only per handled request, so an unexpected request shape is visible even when no handler matches (S01 independent verification);
  4. `max_tokens` and thinking budgets are clamped;
  5. security invariant 11: a planted request of each forbidden shape through `llm.sock` is rejected (contract test and nightly). The positive control matters as much: the recorded Claude Code requests of the pinned CLI (main loop, every mode profile) must pass the schema unchanged apart from the documented header and `metadata` rewrites, because S01 showed that a schema written from the API docs alone rejects every Claude Code request.
- **Other metered spend (C-21).** Every metered external API (e.g. Deepgram in P5) goes through the llmproxy as a metered route with ledger rows, or is not used. Mission CI minutes and worker hours appear as estimates in the weekly cost line from P2.
- **Per-domain provider allowlist** (`system/models.yaml: domain_providers`). The proxy rejects a session key for domain X calling a provider outside X's list. `work` lists no providers until the policy names them. Covered Models (Fable, Mythos) are excluded for any domain that may hold company data [R:security, R:models].
- **Action rate limits** per type per day, e.g. `chat.send` 20/day.

### 9.11 Rule of Two summary (enforced, per role)

See the §4.2 table. The dynamic part: when the session label's integrity is `untrusted`, every `autonomous` external effect is demoted to `approval_mediated`, except grants whose params are all determining [graft:security §8.4]. A CI lint checks the static role profiles.

**Task agents and engine-native subagents (D-90).**
- **A:** an ultracode session reads the same sources as before (repo, dependencies, test output, allowlisted docs), but **many more agents** read them. The bounds are cost (the proxy) and blast radius (the container).
- **B:** unchanged and minimized. Subagents get ⊆ the session's tools, and a mission session never has `memory_search`.
- **C:** unchanged and sandboxed, provided that all three of these hold:
  - **WebSearch stays blocked.** It is a server tool. The proxy rejects it, and it is in `disallowedTools`. Its *query*, which would carry repo-derived content, would reach a third-party search backend through the provider, and that is a trifecta.
  - **WebFetch** runs only through `sbrain-egress`, with the query and path rules of §10.5.
  - **Push and PR** go through the gate with trusted reruns.

`lead_deep` keeps the Lead profile: A + B, no C.

### 9.12 Audit

- Hash-chained `audit_log`, written in the MVP (~30-line trigger) [graft:contrarian §1a]. It records ids and hashes only.
- `sbrain audit verify` checks the chain. The daily head hash is anchored off-box and posted to the System topic (from M4). A verification failure triggers a global auto-freeze, wired only after the 20-writer concurrency test is green (§9.2).
- As built (D-125): `sbrain audit verify [--anchor <seq>:<hash>]` exits 1 on the first broken link or hash, and with an anchor also catches a rewritten or dropped tail; `sbrain audit head [--as-of <time>]` prints the `{seq, hash, at}` to anchor. The concurrency test runs 50 writers. The auto-freeze and the off-box posting are not wired yet.

---

## 14. Security threat model summary and controls

> **Amended 2026-11-30 (D-113, threat-model reset):** the VPS is trusted and data confidentiality is out of scope. The live threats are agents taking unapproved or wrong actions (error, overeagerness, prompt injection), cost and plan-limit exhaustion, and failures. Threats that are only about data leaving (exfiltration, provider retention, Telegram as a processor, root compromise) are accepted.

### 14.1 Assets, adversaries, trust boundaries

- **Assets:**
  - the owner's private and professional data;
  - send/write credentials;
  - model keys and budget;
  - the owner's reputation (outbound messages, PRs);
  - memory integrity;
  - the owner's attention.
- **Adversaries:**
  1. **untrusted content authors** (anyone who can message the owner, a repo or dependency author, a meeting participant) using prompt injection;
  2. **supply chain** (npm packages, agent SDK, Claude Code releases, Docker images);
  3. **owner-channel compromise** (Telegram account or phone);
  4. **VPS compromise**;
  5. **provider processing** (retention and logging);
  6. **our own bugs**, including runaway cost.
- **Trust boundaries:**
  - deterministic TCB (gate, llmproxy, egress) | trusted, no-secret (orch) | untrusted (runner, containers);
  - owner channels by strength (CLI/passkey > Telegram);
  - instance per domain.

### 14.2 Threats → controls

| # | Threat | Primary controls | MVP? |
|---|---|---|---|
| T1 | Injection makes an agent send or exfiltrate | Agents only propose; the gate evaluates; approval binds the exact hash; gate-rendered previews with every free-text param in full and badges; recipients_cleared over confirmed members; hard floor on new or pending recipients and on URLs, emails and mentions without owner or gate provenance; audience derivation for publishing sinks; labels persisted on every write; no free-text grants under taint | **MVP** |
| T2 | Injection launders an approval ("reply YES") | Deterministic approval binding (reply-to or last-card rules + rendered_hash); no LLM interprets approvals; owner chat text is never an approval | **MVP** |
| T3 | Spoofed urgency pages the owner | P0 needs a rule (interrupt_senders + chrono deadline, or system-critical); 3/day cap | **MVP** |
| T4 | Memory poisoning becomes "truth" or policy | Only the gate confirms; bound claims gate-computed; untrusted-origin claims are superseded, never confirmed in place, and rendered fenced; L0 purity; corrections, directives, procedures, learnings and untrusted claims confirmed individually; L0 writes from Telegram delayed 24 h; untrusted dossier edits never batchable; memory never feeds policy; precedents store structured digests only | **MVP** (precedents P1) |
| T5 | Self-escalation (grants, policy, agent definitions) | No DB role in reasoning processes; policy in owner-deployed git; R3 and grants only with a FIDO2 signature from the owner's laptop, re-verified on use | **MVP** (grants P3) |
| T6 | Supply-chain compromise of the AI SDK or provider SDKs | Runner: `PrivateNetwork=yes`, AF_UNIX only, no DB, no creds, no Docker socket (separate uid); the llmproxy rejects provider-side fetch, MCP, server tools, URL sources, Files/Batch endpoints; pinned lockfile, `--ignore-scripts`; no LiteLLM | **MVP** |
| T7 | Harness compromise via repo content (hooks, `.mcp.json`, git config, planted `.claude/agents/` and `.claude/workflows/`) | `--network none` container, read-only rootfs and mounts, `settingSources: []`, strict MCP, no Bash for Leads, hardened git; contract test with a planted hook, planted agent and workflow files (S-uc1(f)) | **MVP** (Lead); P2 (EM) |
| T8 | Mission code escapes or exfiltrates | Container (runsc where viable), fresh clone from a bundle, egress allowlist with refusal of opaque tunnels, credential placeholders, host-side push after head_sha verification, trusted check reruns. Subagents run in-process in the same container; `cp` into the main checkout is not an escape because the clone is disposable (T26) | P2 |
| T9 | Telegram account takeover (full owner voice: approvals, a read channel, directive planting, spend) | Owner-ID, chat and member-count checks; Telegram can approve only R1/R2 in home domains and attention-only loosening; R3, grants and security settings need the CLI signature or a passkey; L0 writes from Telegram delayed 24 h and listed in the CLI; `mission.start` and `mission.amend` from Telegram only up to the mode's default cap, with egress `none` or `registries`, inside the rolling Telegram-approved mission allowance (CLI-only loosening; D-95); `lead_deep` bounded by its own day and month scopes; git-policy content ceiling; `sbrain telegram lock`; Telegram 2FA in the runbook; `/halt` is harmless | **MVP** |
| T10 | Cross-domain leak (work data to personal processors) | Instance per domain; pointer-only Telegram for work (tested); per-domain provider allowlist; Covered Models excluded; synthetic data until policy | MVP (allowlist); P4 (instance) |
| T11 | Cost runaway (idle loops, recursion) or budget exhaustion by external senders | No idle wake-ups (event or cron only, crons off by default per agent); proxy reserve/settle over the scopes of §9.10 with p95 reservations; owner and event pools, sender and source quotas; unknown senders get no CoS or consult; depth, fan-out and budget halving; engine fan-out bounded at the session key (T23); provider caps; tree-scoped auto-cancel; burn freeze on the event pool only | **MVP** |
| T12 | Duplicate or ghost external effects after a crash | `idem_key`, proposal `dedup_key`, idempotency from domain state (not job keys), at-most-once with reconcile, kill -9 replay tests | **MVP** |
| T13 | Kill switch ineffective ("STOP from phone didn't work" [R:landscape]) | Halt never depends on an agent, the gate or the DB: root helper writes the sentinel first; inotify in every unit; proxy refuses traffic and aborts in-flight streams; docker kill; worker-local proxies fail closed (P5); resume is hard | **MVP** |
| T14 | VPS root compromise | No owner private keys on the box (FIDO2 signing on the laptop); short-lived tokens (GitHub App 1 h from P1); append-only, encrypted off-box backups with the KEK recovery copy off-box; audit anchor off-box; the work instance on its own VM (P4); revoke runbook | partial MVP |
| T15 | Parser bug in untrusted payloads (connectors, normalize, git) | Separate `sbrain-conn@` units with INSERT-only roles and one read credential each; normalize in the `sbrain-normalize` sandbox (P1); git fetch and bundle handling in `sbrain-git`/`sbrain-push`, never in the gate (P1/P2) | **MVP** (sim) / P1 |
| T16 | Provider retention or logging | Vertex for Gemini on real data; ZDR-eligible models only for work; Anthropic via the subscription on the unmodified binary, never a hand-rolled client (D-101) | MVP config |
| T17 | Meeting capture without consent (legal) | Capture only after policy; consent record enforced in code; no bots joining deceptively; no emotion analytics, no voiceprints [R:meetings] | P5 |
| T18 | Exfiltration through the model provider (provider-side fetch, MCP connector, server tools) by a compromised runner or image | llmproxy request allowlist (§9.10); invariant 11 | **MVP** |
| T19 | Exfiltration by rendering (link previews, hidden links) before any tap | cockpit rendering hygiene (§11.2); red-team R7 | **MVP** |
| T20 | `integrity=owner` laundering (forwards, header spoofing, quote tricks, forged attach turns) | provider-authenticated author fields only; Telegram forwards untrusted; fail-closed quote splitter (P1); host-side owner-turn recording for attach | **MVP** (Telegram, attach) / P1 |
| T21 | Mission evidence forgery (EM edits tests so checks pass) | test harness pinned to `base_sha`; protected-path badge; command, digest and SHAs recorded | P2 |
| T22 | Secrets in repos reach models or sinks | secret scan at mirror sync and on every agent-written sink; invariant 13 | **MVP** |
| T23 | Injected fan-out (cost denial of service): repo or dependency text pushes a task session into maximal workflows; the engine's own reminder says "token cost is not a constraint" | the session budget at the proxy (the boundary) with the separate review reserve; the per-key in-flight cap; workflow concurrency 4; the `PreToolUse` Agent counter; Sonnet workflow agents by default; the 85%/95%/~97% thresholds; `missions/month`; ≤ 1 ultracode per host. The size guideline is hygiene only ("a guideline, not an enforced limit") | P2 |
| T24 | Subagents abuse gate tools through the shared session token (owner-question spam, proposal floods) | **per-session gate rate limits (the boundary, §9.10)**; the hook that denies `mcp__sbrain__*` to calls carrying `agent_id` (hygiene) | P2 |
| T25 | Mode or effort escalation by text (the `ultracode` keyword, relayed `/effort max`, `/model …`, `/config`) | the mode route bound to the mission key at the proxy: allowed models and effort and thinking clamps (the boundary, D-96); `verbatimPrompts`/`client_composed` on every relayed or machine message; `workflowKeywordTriggerEnabled:false`; `maxEffortLevel` per profile and a pinned `CLAUDE_CODE_EFFORT_LEVEL`; `Workflow` disabled and denied below ultracode; read-only settings; never `origin:human`; `mission.amend{mode}` is the only path; contract test (relayed `/effort max` changes nothing the proxy sees) | P2 |
| T26 | Worktree escape: `cp` or redirects into the main checkout are not blocked by engine isolation [R:ultracode-execution §5]; GHSA-7835-87q9-rgvv | the container is the boundary (the whole clone is mission-scoped and disposable); trusted reruns pinned to `base_sha`; the protected-path badge | P2 |
| T27 | Remote dispatch escapes the container, the proxy budget and halt (`Workflow` with `remote:true`, `Agent` with `isolation:'remote'` → `remote_launched` / `remote_agent` on CCR) [R:ultracode-execution §14] | `PreToolUse` denies both inputs; `--network none` and API-key auth (expected to fail closed, [UNVERIFIED]); any `remote_launched`/`remote_agent` event is an alert-class contract failure that cancels the mission; planted remote workflow in S-uc1 and the S-halt drill | P2 |

### 14.3 MVP-must vs later

- **MVP-must** (each assigned to a milestone in §15.5):
  - process/role split with an untrusted runner on its own uid, separate from the Docker owner, and socket-per-class authentication;
  - gate-computed labels persisted on every write, recipients_cleared over confirmed members;
  - action registry, policy evaluation, hash-bound approvals with tier expiry and invalidation, bundle execution rules;
  - CLI step-up for R3 with a FIDO2 signature;
  - writer containment at both call sites, the provenance-anchored exfil floor;
  - llmproxy request allowlist, budgets with pools, and halt with stream abort;
  - Telegram rendering hygiene;
  - kill switch with a gate-independent sentinel;
  - hash-chained audit with serialized appends;
  - harness flags, explicit env and contract test;
  - RLS matrix;
  - secret scanning of the repo snapshot and of sinks;
  - red-team twins;
  - backups and a restore test;
  - no public ports;
  - sops + systemd-creds.
- **M4 (the gate into real data, P1):** retention matrix and `forget`; KEK/DEK hierarchy and raw-payload sealing; encrypted off-box repos; export round-trip; audit anchor; ≥ 50 crash points. As built for issue #34: `forget`, `export`/`import` and `memory correct` (D-210 to D-214). `forget` is a CLI-only owner command behind `--confirm`, like `resume`, because the FIDO2 challenge isn't built for any command (D-213). It invalidates live cards through the gate before it erases anything. The retention matrix and the key hierarchy are superseded by D-113.
- **P1:** `sbrain-normalize` sandbox and `sbrain-git` before the first real source or third-party repo; provider-authenticated origin fields; per-UID nftables egress; fail-closed quoted-content splitting; WAL archiving (encrypted); GitHub App short-lived tokens; anchors.
- **P2:** the mission sandbox stack (runsc, egress proxy with exact hosts and path shapes, credential substitution, host-side push through `sbrain-push`, pinned check harness); mode profiles bound at the proxy, per-session gate rate limits, the Telegram mission allowance, and the governance contract test (S-uc1) before `modes.ultracode.enabled` or `modes.lead_deep.enabled` is switched on.
- **P3:** passkey web cockpit; optional signed-commit verification for the system repo.
- **P4:** work instance, pointer-only Telegram, company policy file.
- **P6:** plan-then-execute owner-command executor; Cedar if rules exceed ~50.

---

## Spec section map

| § | Section | File |
|---|---|---|
| 1 | Thesis and key principles | [ARCHITECTURE.md](ARCHITECTURE.md) |
| 2 | Stack and languages (decided) | [ARCHITECTURE.md](ARCHITECTURE.md) |
| 3 | System overview and deployment model | [ARCHITECTURE.md](ARCHITECTURE.md) |
| 4 | Agents catalogue | [ORGANIZATION.md](ORGANIZATION.md) |
| 5 | Agent runtime and context assembly; how the owner talks to any agent | [ARCHITECTURE.md](ARCHITECTURE.md) |
| 6 | Inter-agent protocol | [ORGANIZATION.md](ORGANIZATION.md) |
| 7 | Ingestion and routing pipeline | [ARCHITECTURE.md](ARCHITECTURE.md) |
| 8 | Memory architecture | [MEMORY.md](MEMORY.md) |
| 9 | Action Gateway, permissions and approvals | [SECURITY.md](SECURITY.md) |
| 10 | Execution plane (Phase 2+) | [ARCHITECTURE.md](ARCHITECTURE.md) |
| 11 | Cockpit, UX and notification policy | [INTERFACE.md](INTERFACE.md) |
| 12 | Model routing per role | [ARCHITECTURE.md](ARCHITECTURE.md) |
| 13 | Observability, testing (replay and evals), operations | [ARCHITECTURE.md](ARCHITECTURE.md) |
| 14 | Security threat model summary and controls | [SECURITY.md](SECURITY.md) |
| 15 | MVP definition | [ROADMAP.md](ROADMAP.md) |
| 16 | Roadmap after the MVP (each phase useful on its own) | [ROADMAP.md](ROADMAP.md) |
| 17 | Risks and unknowns register | [ROADMAP.md](ROADMAP.md) |
| 18 | Decision log | [DECISIONS.md](DECISIONS.md) |
| 19 | Questions for the owner | [DECISIONS.md](DECISIONS.md) |
