// The Action Gateway's database operations (SECURITY.md §9.2–9.6; issue #6). This module is the only code path that
// writes proposals, actions, approvals, approval_uses, executions, sessions and the audit log (test/writers.test.ts),
// and the only one that runs executors. Nothing here calls a model.
//
//   openSession ─▶ propose ─▶ (card shown) ─▶ approve | reject ─▶ runOutbox ─▶ executor
//
// Invariants (zero-tolerance tests in test/gate.test.ts):
//   • an action executes only with an approval bound to its proposal's bundle_hash and to the exact card text
//     (rendered_hash), at most once (approval_uses), before the approval expires and while it is not revoked;
//   • at execution the params are re-parsed, the recipients re-derived and the action_hash recomputed: any change
//     invalidates the bundle;
//   • the policy is re-evaluated at execution; a stricter decision than the approval covers invalidates the bundle;
//   • an all_or_nothing bundle runs in seq order and stops at the first failure;
//   • halt stops execution and approval; an ambiguous executor failure is `unknown`, never retried blindly: only
//     `reconcile` (a provider lookup by idem_key) may turn it into `succeeded` or `failed`;
//   • a newer inbound message on the thread, a superseding proposal, a revocation or an expiry kills every member
//     of the bundle that has not started; a dead member keeps every other unstarted member from running (D-81).

import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { crashPoint } from '../core/crash.js';
import type { Db, Sql, TxSql } from '../core/db.js';
import { actionHash, bundleHash, canonicalJson, idemKey, renderedHash, sha256, type JsonObject, type JsonValue } from '../core/hash.js';
import { checkSinkText, formatFlags } from '../core/containment.js';
import type { ContentSpec } from '../core/protocol.js';
import { bindCommitments } from './claims.js';
import { bundleDecision, evaluate, type DecisionKind, type EvalSession, type Evaluated } from './policy.js';
import { NotSentError, TIER_RANK, type ActionSpec, type Derived, type ExecuteResult, type ReconcileVerdict, type Registry,
  type Tier } from './registry.js';

type Tx = Db;
const H = 3_600_000;
const MIN = 60_000;

export interface GateDeps {
  registry: Registry;
  timeZone: string;
  /**
   * Writer containment at the sink (D-38 call site b, issue #24): `require` (serve) refuses a bundle with a
   * `chat.send` unless it comes with the ContentSpec it was written from; `check` (default) checks when one is
   * given. Either way a given spec is enforced: no new facts or commitments in the text.
   */
  containment?: 'require' | 'check';
  /** Root-owned sentinel file: its presence halts everything even if the DB flag can't be read (§9.8). */
  haltSentinel?: string;
  now?: () => Date;
  /** Role → allowed action types; defaults to ROLE_ACTIONS (tests register extra actions). */
  roleActions?: Readonly<Record<string, readonly string[]>>;
}

/** Role → action types a session of that role may propose (ORGANIZATION.md §4.2; Rule of Two). */
export const ROLE_ACTIONS: Readonly<Record<string, readonly string[]>> = {
  cos: ['chat.send', 'commitment.record', 'github.issue.create', 'consult.request'],
  // The owner's own Lead sessions (chat, attach) may propose claims; a consult callee keeps only its R0 internals
  // (sessionActions), so it proposes through its reply's proposed_claims instead (D-170).
  project_lead: ['memory.propose'],
  qreader: [],
  writer: [],
  checker: [],
};

// ─────────────────────────────── audit ───────────────────────────────

export interface AuditEntry {
  actor: string;
  event: string;
  ref?: string | null;
  sessionId?: string | null;
  /** ids, hashes, counts and reasons only: never message content (§13.1). */
  payload?: JsonObject | null;
}

export async function audit(tx: Tx, e: AuditEntry): Promise<void> {
  const payload = e.payload ?? null;
  await tx`
    INSERT INTO audit_log (actor, session_id, event, ref, payload)
    VALUES (${e.actor}, ${e.sessionId ?? null}, ${e.event}, ${e.ref ?? null}, ${payload === null ? null : tx.json(payload)})`;
}

// ─────────────────────────────── halt ───────────────────────────────

export async function isHalted(tx: Tx, deps: GateDeps): Promise<boolean> {
  if (deps.haltSentinel !== undefined && existsSync(deps.haltSentinel)) return true;
  try {
    const [row] = await tx<{ level: string | null }[]>`SELECT value->>'level' AS level FROM system_flags WHERE key = 'halt'`;
    // A missing flag row halts (fail closed). `soft` is the pause (§9.8): it stops new activations in orch, never the
    // gate, so the owner can still approve and execute cards that were already pending (D-196).
    return row === undefined || (row.level !== 'none' && row.level !== 'soft');
  } catch {
    return true;
  }
}

/** The Telegram lock (src/gate/control.ts), read inside the caller's transaction; unreadable counts as locked. */
async function telegramLockedTx(tx: Tx): Promise<boolean> {
  const [r] = await tx<{ locked: boolean | null }[]>`
    SELECT (value->>'locked')::boolean AS locked FROM system_flags WHERE key = 'telegram_lock'`;
  return r?.locked === true;
}

// ─────────────────────────────── sessions ───────────────────────────────

export interface OpenSessionInput {
  agentId: string;
  domain: string;
  originChannel: 'telegram' | 'cli' | 'web' | 'event' | 'consult';
  caseId?: string | null;
  treeId?: string;
  parentId?: string | null;
  runId?: string | null;
  ttlSeconds: number;
  budgetTokens: number;
  /** Shedding class at the metering proxy (D-104): owner-triggered work outlives event-driven work. */
  priority?: 'owner' | 'event';
  /**
   * The least-trusted thing the session starts from (§5.4): its trigger's integrity, `untrusted` for anything that
   * reads external text or mounts a repo. Claims it writes are lowered to it (D-67). Default `untrusted`.
   */
  integrity?: 'owner' | 'system' | 'untrusted';
}

export interface OpenedSession {
  id: string;
  treeId: string;
  token: string;
  allowedActions: readonly string[];
}

/**
 * Internal R0 actions a consult callee may keep from its role profile (ORGANIZATION.md §6.3 "Session capabilities"):
 * a callee never holds an action with an external effect, whatever its definition says, and always holds
 * `consult.reply`.
 */
const R0_INTERNAL: ReadonlySet<string> = new Set(['consult.request', 'consult.reply']);

/** The capability set the gate computes for a new session (§6.3 F02). */
export function sessionActions(roleActions: readonly string[], originChannel: OpenSessionInput['originChannel']): string[] {
  if (originChannel !== 'consult') return [...roleActions];
  return [...new Set([...roleActions.filter((a) => R0_INTERNAL.has(a)), 'consult.reply'])];
}

/** Mints a session. The token is returned once and only its hash is stored. Capabilities come from the role. */
export async function openSession(sql: Sql, deps: GateDeps, input: OpenSessionInput): Promise<OpenedSession> {
  return sql.begin((tx) => openSessionTx(tx, deps, input));
}

/** openSession inside the caller's transaction (the consult handler mints the callee session with its request). */
export async function openSessionTx(tx: Tx, deps: GateDeps, input: OpenSessionInput): Promise<OpenedSession> {
  const now = clock(deps);
  if (!(input.ttlSeconds > 0 && input.ttlSeconds <= 24 * 3600)) throw new Error('ttlSeconds out of range');
  {
    const [agent] = await tx<{ role: string; status: string }[]>`SELECT role, status FROM agents WHERE id = ${input.agentId}`;
    if (!agent) throw new Error('unknown agent');
    if (agent.status !== 'active') throw new Error('agent not active');
    let depth = 0;
    let treeId = input.treeId ?? null;
    if (input.parentId) {
      const [parent] = await tx<{ depth: number; tree_id: string }[]>`
        SELECT depth, tree_id FROM sessions WHERE id = ${input.parentId} AND revoked_at IS NULL`;
      if (!parent) throw new Error('parent session not found or revoked');
      depth = parent.depth + 1;
      treeId = parent.tree_id;
    }
    const allowed = sessionActions((deps.roleActions ?? ROLE_ACTIONS)[agent.role] ?? [], input.originChannel);
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(now.getTime() + input.ttlSeconds * 1000);
    const [row] = await tx<{ id: string; tree_id: string }[]>`
      INSERT INTO sessions (tree_id, parent_id, run_id, agent_id, domain, depth, case_id, origin_channel,
                            allowed_actions, token_hash, budget_tokens, priority, expires_at, created_at, integrity)
      VALUES (coalesce(${treeId}::uuid, uuidv7()), ${input.parentId ?? null}, ${input.runId ?? null}, ${input.agentId},
              ${input.domain}, ${depth}, ${input.caseId ?? null}, ${input.originChannel}, ${[...allowed]}::text[],
              ${sha256(token)}, ${input.budgetTokens}, ${input.priority ?? 'event'}, ${expiresAt}, ${now},
              ${input.parentId ? await parentIntegrity(tx, input.parentId, input.integrity) : (input.integrity ?? 'untrusted')})
      RETURNING id, tree_id`;
    if (!row) throw new Error('session insert failed');
    await audit(tx, { actor: 'gate', event: 'session.open', ref: row.id, sessionId: row.id,
      payload: { agent: input.agentId, depth, actions: allowed.length } });
    return { id: row.id, treeId: row.tree_id, token, allowedActions: allowed };
  }
}

/** A child session is never more trusted than its parent at the time of the call (§5.4). */
async function parentIntegrity(tx: Tx, parentId: string, own: OpenSessionInput['integrity']): Promise<string> {
  const [p] = await tx<{ integrity: string }[]>`SELECT integrity FROM sessions WHERE id = ${parentId}`;
  const rank = { untrusted: 0, system: 1, owner: 2 } as Record<string, number>;
  const a = p?.integrity ?? 'untrusted', b = own ?? 'untrusted';
  return (rank[a] ?? 0) <= (rank[b] ?? 0) ? a : b;
}

/** Resolves a presented session token (MCP tools, consult replies) to its session id, or null. */
export async function sessionByToken(sql: Sql, deps: GateDeps, token: string): Promise<string | null> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const [row] = await sql<{ id: string }[]>`
    SELECT id FROM sessions WHERE token_hash = ${sha256(token)}
      AND revoked_at IS NULL AND closed_at IS NULL AND expires_at > ${clock(deps)}`;
  return row?.id ?? null;
}

export async function closeSession(sql: Sql, sessionId: string): Promise<void> {
  await sql`UPDATE sessions SET closed_at = now() WHERE id = ${sessionId} AND closed_at IS NULL`;
}

/** Revokes a session and every session in its tree (`sbrain revoke session|tree`, §9.5). */
export async function revokeTree(sql: Sql, treeId: string, actor: string): Promise<number> {
  return sql.begin(async (tx) => {
    const rows = await tx`UPDATE sessions SET revoked_at = now() WHERE tree_id = ${treeId} AND revoked_at IS NULL RETURNING id`;
    await audit(tx, { actor, event: 'session.revoke_tree', ref: treeId, payload: { count: rows.length } });
    return rows.length;
  });
}

// ─────────────────────────────── propose ───────────────────────────────

export interface ProposeInput {
  sessionId: string;
  caseId: string | null;
  what: string;
  why: string;
  recommend: string;
  actions: readonly { type: string; params: unknown }[];
  /**
   * The pending proposal of the same case this one replaces (an edit instruction, §9.5). Without it, a second
   * proposal for the same case revision is treated as a crash re-run and returns the existing card (dedup_key).
   */
  supersedes?: string | null;
  /**
   * The ContentSpec a reply was written from, and what else it may draw on (D-38, issue #24). The gate checks every
   * `chat.send` text against it (no new dates, numbers, URLs, mentions, people or commitments) and requires the
   * bundle's `commitment.record` members to be exactly the spec's commitments.
   */
  content?: ProposeContent | null;
}

export interface ProposeContent {
  spec: ContentSpec;
  thread: readonly { text: string; author?: string | null }[];
  people?: readonly string[];
  recipient?: string | null;
  dates?: readonly string[];
}

export type ProposeResult =
  | { ok: true; proposalId: string; deduped: boolean; decision: DecisionKind; cardText: string }
  | { ok: false; reason: string; denied: { seq: number; reason: string }[] };

interface SessionRow {
  id: string;
  agent_id: string;
  domain: string;
  allowed_actions: string[];
  expires_at: Date;
  closed_at: Date | null;
  revoked_at: Date | null;
}

export async function propose(sql: Sql, deps: GateDeps, input: ProposeInput): Promise<ProposeResult> {
  const now = clock(deps);
  if (input.actions.length === 0 || input.actions.length > 10) {
    return { ok: false, reason: 'bundle_size', denied: [] };
  }
  for (const line of [input.what, input.why, input.recommend]) {
    if (line.length < 1 || line.length > 200 || /[\r\n]/.test(line)) return { ok: false, reason: 'card_lines', denied: [] };
  }
  return sql.begin(async (tx): Promise<ProposeResult> => {
    const session = await loadSession(tx, input.sessionId);
    if (!session) return { ok: false, reason: 'session_invalid', denied: [] };
    const halted = await isHalted(tx, deps);
    const knownRecipients = await loadKnownRecipients(tx);
    const policyRev = deps.registry.policyRev();
    const ctx = { now, halted, inProposal: true, phase: 'propose' as const, limitsOk: true, domain: session.domain, knownRecipients };
    const evaluated = input.actions.map((a) => evaluate(deps.registry, evalSession(session), a, ctx));
    const decision = bundleDecision(evaluated.map((e) => e.kind));

    if (decision === 'deny') {
      const denied = evaluated.flatMap((e, seq) => (e.kind === 'deny' ? [{ seq, reason: e.reason }] : []));
      for (const [seq, e] of evaluated.entries()) {
        if (e.kind !== 'deny') continue;
        const a = input.actions[seq];
        await tx`
          INSERT INTO actions (proposal_id, session_id, type, type_version, tier, params, derived, domain, policy_rev, seq,
                               action_hash, decision, decision_trace, status)
          VALUES (NULL, ${session.id}, ${a?.type.slice(0, 100) ?? ''}, ${e.spec?.version ?? 1}, ${e.tier ?? 'R3'},
                  ${tx.json({})}, ${tx.json({})}, ${session.domain}, ${policyRev}, ${seq}, ${sha256(`denied:${seq}`)},
                  'deny', ${tx.json(e.trace as unknown as JsonValue)}, 'denied')`;
      }
      await audit(tx, { actor: 'gate', event: 'proposal.denied', sessionId: session.id, ref: input.caseId,
        payload: { denied: denied.map((d) => `${d.seq}:${d.reason}`) } });
      return { ok: false, reason: 'denied', denied };
    }

    // Writer containment at the sink (D-38 b): deterministic, whatever the runner did.
    const contained = containmentCheck(deps, input);
    if (contained !== null) {
      await audit(tx, { actor: 'gate', event: 'proposal.denied', sessionId: session.id, ref: input.caseId,
        payload: { denied: [contained.reason], ...(contained.flags ? { flags: contained.flags } : {}) } });
      return { ok: false, reason: contained.reason, denied: [{ seq: contained.seq, reason: contained.reason }] };
    }

    let caseRow: { revision: number; respond_by: Date | null; thread_key: string } | undefined;
    if (input.caseId !== null) {
      [caseRow] = await tx<{ revision: number; respond_by: Date | null; thread_key: string }[]>`
        SELECT revision, respond_by, thread_key FROM cases WHERE id = ${input.caseId}`;
      if (!caseRow) return { ok: false, reason: 'unknown_case', denied: [] };
    }

    // Supersession (§9.5 Edit): the target must be a pending card of the same case. It is marked superseded
    // before the insert, so the new card can take its dedup slot; its card can never be approved again.
    const supersedes = input.supersedes ?? null;
    if (supersedes !== null) {
      if (input.caseId === null) return { ok: false, reason: 'supersede_needs_case', denied: [] };
      const [target] = await tx<{ case_id: string | null; status: string }[]>`
        SELECT case_id, status FROM proposals WHERE id = ${supersedes} FOR UPDATE`;
      if (!target || target.case_id !== input.caseId) return { ok: false, reason: 'supersede_target_unknown', denied: [] };
      if (target.status !== 'pending') return { ok: false, reason: `supersede_target:${target.status}`, denied: [] };
    }

    const [{ id: proposalId } = { id: '' }] = await tx<{ id: string }[]>`SELECT uuidv7()::text AS id`;
    const members = evaluated.map((e, seq) => {
      const spec = e.spec, params = e.params, derived = e.derived;
      if (!spec || !params || !derived) throw new Error('evaluated action is missing its spec');
      const hash = actionHash({ type: spec.type, type_version: spec.version, params, recipients: derived.recipients,
        domain: session.domain });
      return { seq, spec, params, derived, hash, evaluated: e };
    });
    const bundle = bundleHash({ proposalId, actionHashes: members.map((m) => m.hash), semantics: 'all_or_nothing' });
    const cardText = renderCard(deps, { what: input.what, why: input.why, recommend: input.recommend, decision },
      members.map((m) => ({ type: m.spec.type, params: m.params, derived: m.derived })));
    const maxTier = maxTierOf(members.map((m) => m.spec.tier));
    const respondBy = caseRow?.respond_by ?? null;
    const expiresAt = pendingExpiry(maxTier, respondBy, now);
    const dedupKey = input.caseId === null
      ? sha256(`proposal:${proposalId}`)
      : sha256(`${input.caseId}|${caseRow?.revision ?? 0}|${session.agent_id}`);

    if (supersedes !== null) {
      // Another live card already holds this case revision's slot: superseding one card must not stack a second.
      const [holder] = await tx<{ id: string }[]>`
        SELECT id FROM proposals WHERE dedup_key = ${dedupKey} AND status = 'pending' AND id <> ${supersedes}`;
      if (holder) return { ok: false, reason: 'supersede_conflict', denied: [] };
      await killProposal(tx, supersedes, 'superseded', 'superseded', { by: proposalId });
    }

    const inserted = await tx<{ id: string }[]>`
      INSERT INTO proposals (id, case_id, session_id, agent, what, why, recommend, semantics, bundle_hash, card_text,
                             rendered_hash, respond_by, thread_key, status, supersedes, dedup_key, expires_at, created_at)
      VALUES (${proposalId}, ${input.caseId}, ${session.id}, ${session.agent_id}, ${input.what}, ${input.why},
              ${input.recommend}, 'all_or_nothing', ${bundle}, ${cardText}, ${renderedHash(cardText)}, ${respondBy},
              ${caseRow?.thread_key ?? null}, 'pending', ${supersedes}, ${dedupKey}, ${expiresAt}, ${now})
      ON CONFLICT (dedup_key) WHERE status = 'pending' DO NOTHING
      RETURNING id`;
    if (inserted.length === 0) {
      if (supersedes !== null) throw new Error('dedup slot taken after supersession'); // rolls the supersession back
      const [existing] = await tx<{ id: string; card_text: string }[]>`
        SELECT id, card_text FROM proposals WHERE dedup_key = ${dedupKey} AND status = 'pending'`;
      if (!existing) throw new Error('dedup conflict without a pending proposal');
      return { ok: true, proposalId: existing.id, deduped: true, decision, cardText: existing.card_text };
    }

    const insertedMembers: { actionId: string; type: string; params: JsonObject }[] = [];
    for (const m of members) {
      const [row] = await tx<{ id: string }[]>`
        INSERT INTO actions (proposal_id, session_id, type, type_version, tier, params, derived, domain, policy_rev, seq,
                             action_hash, decision, decision_trace, status)
        VALUES (${proposalId}, ${session.id}, ${m.spec.type}, ${m.spec.version}, ${m.spec.tier}, ${tx.json(m.params)},
                ${tx.json(m.derived as unknown as JsonValue)}, ${session.domain}, ${policyRev}, ${m.seq}, ${m.hash},
                ${m.evaluated.kind}, ${tx.json(m.evaluated.trace as unknown as JsonValue)}, 'awaiting_approval')
        RETURNING id`;
      if (!row) throw new Error('action insert failed');
      insertedMembers.push({ actionId: row.id, type: m.spec.type, params: m.params });
    }
    if (input.content) {
      const spec = input.content.spec as unknown as JsonValue;
      await tx`
        INSERT INTO content_specs (proposal_id, session_id, case_id, spec, spec_hash, allowance)
        VALUES (${proposalId}, ${session.id}, ${input.caseId}, ${tx.json(spec)}, ${sha256(canonicalJson(spec))},
                ${tx.json({ thread: input.content.thread.map((m) => ({ text: m.text, author: m.author ?? null })),
                  people: [...(input.content.people ?? [])], recipient: input.content.recipient ?? null,
                  dates: [...(input.content.dates ?? [])] })})`;
    }
    // Bound claims (D-58): computed here from the commitment.record members, never listed by the agent. The card
    // already renders each of those members as its own line, so rendered_hash covers them.
    await bindCommitments(tx, { proposalId, sessionId: session.id, caseId: input.caseId, members: insertedMembers });
    crashPoint('gate.propose.after_bind_claims'); // inside the propose transaction: no proposal, no bound claim survives
    await audit(tx, { actor: 'gate', event: 'proposal.create', sessionId: session.id, ref: proposalId,
      payload: { bundle_hash: bundle.toString('hex'), actions: members.length, decision, tier: maxTier } });
    return { ok: true, proposalId, deduped: false, decision, cardText };
  });
}

/**
 * D-38 call site (b): every `chat.send` text passes containment against the spec ∪ thread, and the bundle's
 * commitment.record members are exactly the spec's commitments (same texts, each once). Returns the refusal, or null.
 */
function containmentCheck(deps: GateDeps, input: ProposeInput): { seq: number; reason: string; flags?: string } | null {
  const sends = input.actions.flatMap((a, seq) => (a.type === 'chat.send' ? [{ seq, a }] : []));
  const c = input.content ?? null;
  if (c === null) {
    const first = sends[0];
    return deps.containment === 'require' && first ? { seq: first.seq, reason: 'containment:no_content_spec' } : null;
  }
  for (const { seq, a } of sends) {
    const text = (a.params as { text?: unknown } | null)?.text;
    if (typeof text !== 'string') continue; // the schema check denies it
    const flags = checkSinkText(text, { spec: c.spec, thread: c.thread, ...(c.people ? { people: c.people } : {}),
      ...(c.recipient !== undefined ? { recipient: c.recipient } : {}), ...(c.dates ? { dates: c.dates } : {}) });
    if (flags.length > 0) return { seq, reason: 'containment:text', flags: formatFlags(flags) };
  }
  const want = c.spec.commitments.map((k) => k.what).sort();
  const records = input.actions.flatMap((a, seq) => (a.type === 'commitment.record' ? [{ seq, text: String((a.params as { text?: unknown }).text) }] : []));
  const got = records.map((r) => r.text).sort();
  if (want.length !== got.length || want.some((w, i) => w !== got[i])) {
    return { seq: records[0]?.seq ?? 0, reason: 'containment:commitments_not_in_spec' };
  }
  return null;
}

// ─────────────────────────────── card ───────────────────────────────

interface CardHead {
  what: string;
  why: string;
  recommend: string;
  decision: DecisionKind;
}

/** The exact text the owner approves. Deterministic: same rows, same registry, same time zone → same bytes. */
export function renderCard(deps: GateDeps, head: CardHead, members: readonly { type: string; params: JsonObject; derived: Derived }[]): string {
  const lines = [head.what, `Why: ${head.why}`, `Recommend: ${head.recommend}`, ''];
  for (const [i, m] of members.entries()) {
    const spec = deps.registry.get(m.type);
    if (!spec) throw new Error(`unregistered action on card: ${m.type}`);
    const [first = '', ...rest] = spec.render(m.params, m.derived, { timeZone: deps.timeZone });
    lines.push(`${i + 1}. ${first}`, ...rest);
    if (m.derived.newRecipient) lines.push(`   ⚠ new recipient: ${m.derived.recipients.join(', ')}`);
    for (const u of m.derived.urls) lines.push(`   link: ${u}`);
  }
  if (head.decision === 'needs_step_up') lines.push('', 'Needs confirmation in the CLI or the app (not Telegram).');
  return lines.join('\n');
}

interface ProposalRow {
  id: string;
  session_id: string;
  what: string;
  why: string;
  recommend: string;
  bundle_hash: Buffer;
  card_text: string;
  rendered_hash: Buffer;
  respond_by: Date | null;
  status: string;
  expires_at: Date;
}

interface ActionRow {
  id: string;
  type: string;
  type_version: number;
  tier: Tier;
  params: JsonObject;
  derived: Derived;
  domain: string;
  seq: number;
  action_hash: Buffer;
  decision: DecisionKind;
  status: string;
}

/** Re-renders a stored proposal from its rows (used on every tap: a mismatch means the card is stale). */
export function rerender(deps: GateDeps, p: ProposalRow, actions: readonly ActionRow[]): string {
  return renderCard(deps, { what: p.what, why: p.why, recommend: p.recommend, decision: bundleDecision(actions.map((a) => a.decision)) },
    actions.map((a) => ({ type: a.type, params: a.params, derived: a.derived })));
}

export async function getCard(sql: Db, deps: GateDeps, proposalId: string): Promise<{ text: string; renderedHash: string } | null> {
  const [p] = await sql<ProposalRow[]>`SELECT * FROM proposals WHERE id = ${proposalId}`;
  if (!p) return null;
  const actions = await sql<ActionRow[]>`SELECT * FROM actions WHERE proposal_id = ${proposalId} ORDER BY seq`;
  const text = rerender(deps, p, actions);
  return { text, renderedHash: renderedHash(text).toString('hex') };
}

// ─────────────────────────────── approve / reject ───────────────────────────────

export interface ApproveInput {
  proposalId: string;
  /** Hex prefix (≥ 8 chars) of the rendered_hash the owner saw, e.g. from Telegram callback data. */
  renderedHash: string;
  channel: 'telegram' | 'cli' | 'web';
  channelRef?: string | null;
}

export type ApproveResult =
  | { ok: true; approvalId: string; expiresAt: Date }
  | { ok: false; reason: string; currentCard?: string };

export async function approve(sql: Sql, deps: GateDeps, input: ApproveInput): Promise<ApproveResult> {
  const now = clock(deps);
  if (!/^[0-9a-f]{8,64}$/.test(input.renderedHash)) return { ok: false, reason: 'bad_hash' };
  const result = await sql.begin(async (tx): Promise<ApproveResult> => {
    const [p] = await tx<ProposalRow[]>`SELECT * FROM proposals WHERE id = ${input.proposalId} FOR UPDATE`;
    if (!p) return { ok: false, reason: 'not_found' };
    if (p.status === 'superseded') {
      // A tap on a replaced card: refuse, and hand back the live card that replaced it (§9.5 callback data).
      const [next] = await tx<{ id: string }[]>`
        SELECT id FROM proposals WHERE supersedes = ${p.id} AND status = 'pending'`;
      const card = next ? await getCard(tx, deps, next.id) : null;
      return card ? { ok: false, reason: 'status:superseded', currentCard: card.text } : { ok: false, reason: 'status:superseded' };
    }
    if (p.status !== 'pending') return { ok: false, reason: `status:${p.status}` };
    const actions = await tx<ActionRow[]>`SELECT * FROM actions WHERE proposal_id = ${p.id} ORDER BY seq FOR UPDATE`;
    if (p.expires_at <= now) {
      await expireProposal(tx, p.id, 'pending_ttl');
      return { ok: false, reason: 'expired' };
    }
    if (await isHalted(tx, deps)) return { ok: false, reason: 'halted' };
    if (input.channel === 'telegram' && await telegramLockedTx(tx)) return { ok: false, reason: 'telegram_locked' };

    const current = rerender(deps, p, actions);
    if (!renderedHash(current).equals(p.rendered_hash)) {
      await invalidateProposal(tx, p.id, 'card_changed');
      return { ok: false, reason: 'card_changed' };
    }
    if (!p.rendered_hash.toString('hex').startsWith(input.renderedHash)) {
      return { ok: false, reason: 'stale_card', currentCard: current };
    }
    const decision = bundleDecision(actions.map((a) => a.decision));
    // needs_step_up (R3, a new recipient): the CLI only, until the app has owner re-auth (a passkey, P3; D-120, D-201).
    if (decision === 'needs_step_up' && input.channel !== 'cli') return { ok: false, reason: 'needs_strong_confirmation' };

    const expiresAt = approvalExpiry(maxTierOf(actions.map((a) => a.tier)), p.respond_by, now);
    if (expiresAt === null) return { ok: false, reason: 'too_late' };

    const [ap] = await tx<{ id: string }[]>`
      INSERT INTO approvals (proposal_id, bundle_hash, approved_action_ids, rendered_hash, channel, channel_ref,
                             decided_at, expires_at)
      VALUES (${p.id}, ${p.bundle_hash}, ${actions.map((a) => a.id)}::uuid[], ${p.rendered_hash}, ${input.channel},
              ${input.channelRef ?? null}, ${now}, ${expiresAt})
      RETURNING id`;
    if (!ap) throw new Error('approval insert failed');
    await tx`UPDATE proposals SET status = 'approved', decided_at = ${now} WHERE id = ${p.id}`;
    await tx`UPDATE actions SET status = 'approved' WHERE proposal_id = ${p.id}`;
    for (const a of actions) {
      await tx`
        INSERT INTO executions (action_id, authorization_kind, authorization_id, idem_key, status, queued_at)
        VALUES (${a.id}, 'approval', ${ap.id}, ${idemKey(a.action_hash, ap.id)}, 'queued', ${now})`;
    }
    await audit(tx, { actor: `owner:${input.channel}`, event: 'approval.create', ref: ap.id,
      payload: { proposal: p.id, bundle_hash: p.bundle_hash.toString('hex'), rendered_hash: p.rendered_hash.toString('hex'),
        actions: actions.length } });
    crashPoint('gate.approve.before_commit'); // rolled back: no approval; the redelivered tap approves
    return { ok: true, approvalId: ap.id, expiresAt };
  });
  return result;
}

export async function reject(sql: Sql, deps: GateDeps, input: { proposalId: string; channel: string; notNeeded?: boolean }): Promise<boolean> {
  const now = clock(deps);
  return sql.begin(async (tx) => {
    const rows = await tx`
      UPDATE proposals SET status = 'rejected', decided_at = ${now} WHERE id = ${input.proposalId} AND status = 'pending'
      RETURNING id`;
    if (rows.length === 0) return false;
    await tx`UPDATE actions SET status = 'cancelled' WHERE proposal_id = ${input.proposalId}`;
    await audit(tx, { actor: `owner:${input.channel}`, event: input.notNeeded ? 'proposal.not_needed' : 'proposal.reject',
      ref: input.proposalId });
    return true;
  });
}

/** Revokes an approval: nothing it authorized and not yet started will execute (§9.5 revocation). */
export async function revokeApproval(sql: Sql, approvalId: string, actor: string): Promise<boolean> {
  return sql.begin(async (tx) => {
    const [ap] = await tx<{ proposal_id: string }[]>`SELECT proposal_id FROM approvals WHERE id = ${approvalId}`;
    if (!ap) return false;
    await tx`SELECT id FROM proposals WHERE id = ${ap.proposal_id} FOR UPDATE`;
    const rows = await tx`UPDATE approvals SET revoked_at = now() WHERE id = ${approvalId} AND revoked_at IS NULL RETURNING id`;
    if (rows.length === 0) return false;
    await invalidateProposal(tx, ap.proposal_id, 'approval_revoked');
    await audit(tx, { actor, event: 'approval.revoke', ref: approvalId });
    return true;
  });
}

/**
 * Invalidates a proposal (a newer inbound on its thread, a superseding proposal, a changed card): pending or
 * approved-but-unstarted members never execute, and the approval is revoked. Caller holds the proposal row lock.
 */
export async function invalidateProposal(tx: Tx, proposalId: string, reason: string): Promise<void> {
  await killProposal(tx, proposalId, 'invalidated', reason);
}

/**
 * The one way a live bundle dies (D-81): the proposal takes `status`, every member that has not started takes the
 * matching action status, queued executions fail and the approval is revoked. Members already claimed (executing
 * or finished) are left alone: their effect may have happened. Caller holds the proposal row lock.
 */
async function killProposal(tx: Tx, proposalId: string, status: 'invalidated' | 'expired' | 'superseded', reason: string,
  extra: JsonObject = {}): Promise<void> {
  const actionStatus = status === 'superseded' ? 'cancelled' : status;
  await tx`UPDATE proposals SET status = ${status} WHERE id = ${proposalId} AND status IN ('pending', 'approved')`;
  await tx`UPDATE actions SET status = ${actionStatus}
           WHERE proposal_id = ${proposalId} AND status IN ('awaiting_approval', 'approved')`;
  await tx`UPDATE executions SET status = 'failed', error = ${`${status}:${reason}`}, finished_at = now()
           WHERE status = 'queued' AND action_id IN (SELECT id FROM actions WHERE proposal_id = ${proposalId})`;
  await tx`UPDATE approvals SET revoked_at = now() WHERE proposal_id = ${proposalId} AND revoked_at IS NULL`;
  const event = status === 'invalidated' ? 'proposal.invalidate' : status === 'expired' ? 'proposal.expire' : 'proposal.supersede';
  await audit(tx, { actor: 'gate', event, ref: proposalId, payload: { reason, ...extra } });
}

/**
 * A newer inbound message on a thread (§9.5 invalidation): orch calls this for every new inbound event, with the
 * event's thread_key and occurred_at. Every pending card on that thread, and every approved bundle with a member
 * not yet started, is invalidated when the message is newer than the one the case answers (the case's
 * source_event; the proposal's creation time when the case has none). A reply drafted at 10:00 does not go out
 * unchanged after a 10:05 message, even if that message is ingested late. Bundles already fully started are not
 * touched. Returns the invalidated proposal ids (orch routes their cases to recheck).
 */
export async function invalidateByInbound(sql: Sql, input: { threadKey: string; occurredAt: Date }): Promise<string[]> {
  return sql.begin((tx) => invalidateByInboundTx(tx, input));
}

/**
 * invalidateByInbound inside the caller's transaction: orch stores the event, invalidates and records its normalize
 * stage atomically, so a crash can't store the message without killing the cards it makes stale (#17).
 */
export async function invalidateByInboundTx(tx: Tx, input: { threadKey: string; occurredAt: Date }): Promise<string[]> {
  const rows = await tx<{ id: string }[]>`
    SELECT p.id FROM proposals p
      LEFT JOIN cases c ON c.id = p.case_id
      LEFT JOIN events e ON e.id = c.source_event
    WHERE p.thread_key = ${input.threadKey} AND p.status IN ('pending', 'approved')
      AND ${input.occurredAt}::timestamptz > coalesce(e.occurred_at, p.created_at)
    ORDER BY p.id
    FOR UPDATE OF p`;
  const out: string[] = [];
  for (const r of rows) {
    const [live] = await tx<{ n: number }[]>`
      SELECT count(*)::int AS n FROM actions WHERE proposal_id = ${r.id} AND status IN ('awaiting_approval', 'approved')`;
    if (!live || live.n === 0) continue;
    await killProposal(tx, r.id, 'invalidated', 'newer_inbound');
    out.push(r.id);
  }
  return out;
}

/**
 * Withdraws a card the owner has not decided yet (S-async: the Lead answered after the CoS went on without it, so
 * the card was made without the answer). Only a `pending` card: an approved one stays the owner's decision. Returns
 * whether it was withdrawn (orch's syncCases then rechecks the case).
 */
export async function invalidatePending(sql: Sql, proposalId: string, reason: string): Promise<boolean> {
  return sql.begin(async (tx) => {
    const [p] = await tx<{ status: string }[]>`SELECT status FROM proposals WHERE id = ${proposalId} FOR UPDATE`;
    if (p?.status !== 'pending') return false;
    await killProposal(tx, proposalId, 'invalidated', reason);
    return true;
  });
}

async function expireProposal(tx: Tx, proposalId: string, reason: string): Promise<void> {
  await killProposal(tx, proposalId, 'expired', reason);
}

/** Expires pending proposals past their TTL. Returns the expired ids (orch routes their cases to recheck). */
export async function expirePending(sql: Sql, deps: GateDeps): Promise<string[]> {
  const now = clock(deps);
  return sql.begin(async (tx) => {
    const rows = await tx<{ id: string }[]>`
      SELECT id FROM proposals WHERE status = 'pending' AND expires_at <= ${now} ORDER BY id FOR UPDATE SKIP LOCKED`;
    for (const r of rows) await expireProposal(tx, r.id, 'pending_ttl');
    return rows.map((r) => r.id);
  });
}

/**
 * Expires approved bundles whose approval ran out before every member started (§9.5 approval expiry). The outbox
 * already refuses them at execution; this sweep makes the expiry visible so orch can route the case to recheck.
 */
export async function expireApprovals(sql: Sql, deps: GateDeps): Promise<string[]> {
  const now = clock(deps);
  return sql.begin(async (tx) => {
    const rows = await tx<{ id: string }[]>`
      SELECT p.id FROM proposals p JOIN approvals ap ON ap.proposal_id = p.id AND ap.revoked_at IS NULL
      WHERE p.status = 'approved' AND ap.expires_at <= ${now}
        AND EXISTS (SELECT 1 FROM actions a WHERE a.proposal_id = p.id AND a.status = 'approved')
      ORDER BY p.id FOR UPDATE OF p SKIP LOCKED`;
    for (const r of rows) await killProposal(tx, r.id, 'expired', 'approval_expired');
    return rows.map((r) => r.id);
  });
}

// ─────────────────────────────── outbox ───────────────────────────────

export type ExecOutcome =
  | { actionId: string; status: 'succeeded'; externalRef: string }
  | { actionId: string; status: 'failed' | 'unknown' | 'skipped'; reason: string };

/**
 * Runs every queued execution whose turn has come, in bundle order. Safe to call concurrently: rows are claimed
 * under lock and an action can be claimed only once (approval_uses).
 */
export async function runOutbox(sql: Sql, deps: GateDeps, limit = 50): Promise<ExecOutcome[]> {
  const out: ExecOutcome[] = [];
  for (let i = 0; i < limit; i++) {
    const [next] = await sql<{ action_id: string; proposal_id: string }[]>`
      SELECT e.action_id, a.proposal_id FROM executions e JOIN actions a ON a.id = e.action_id
      WHERE e.status = 'queued'
        AND NOT EXISTS (SELECT 1 FROM actions b WHERE b.proposal_id = a.proposal_id AND b.seq < a.seq
                        AND b.status <> 'succeeded')
      ORDER BY e.queued_at, a.seq LIMIT 1`;
    if (!next) {
      out.push(...(await abortBrokenBundles(sql)));
      break;
    }
    const r = await executeOne(sql, deps, next.proposal_id, next.action_id);
    out.push(r);
    if (r.status === 'skipped' && r.reason === 'halted') break;
  }
  return out;
}

/** Queued members behind a failed member of an all_or_nothing bundle never run. */
async function abortBrokenBundles(sql: Sql): Promise<ExecOutcome[]> {
  const rows = await sql<{ action_id: string }[]>`
    UPDATE executions e SET status = 'failed', error = 'bundle_aborted', finished_at = now()
    FROM actions a
    WHERE a.id = e.action_id AND e.status = 'queued'
      AND EXISTS (SELECT 1 FROM actions b WHERE b.proposal_id = a.proposal_id AND b.seq < a.seq
                  AND b.status IN ('failed', 'unknown', 'cancelled', 'invalidated', 'expired'))
    RETURNING e.action_id`;
  if (rows.length > 0) {
    await sql`UPDATE actions SET status = 'cancelled' WHERE id = ANY(${rows.map((r) => r.action_id)}::uuid[])`;
  }
  return rows.map((r) => ({ actionId: r.action_id, status: 'failed', reason: 'bundle_aborted' }));
}

/** Member states that end an all_or_nothing bundle. */
const DEAD_MEMBER: ReadonlySet<string> = new Set(['invalidated', 'expired', 'cancelled', 'denied', 'failed', 'unknown']);

interface Claimed {
  action: ActionRow;
  idem: Buffer;
  params: JsonObject;
}

async function executeOne(sql: Sql, deps: GateDeps, proposalId: string, actionId: string): Promise<ExecOutcome> {
  const now = clock(deps);
  // Phase 1 (one transaction): every check, then the single-use claim. Lock order: proposal → execution → approval.
  const claim = await sql.begin(async (tx): Promise<Claimed | ExecOutcome> => {
    const skip = (reason: string): ExecOutcome => ({ actionId, status: 'skipped', reason });
    const [p] = await tx<ProposalRow[]>`SELECT * FROM proposals WHERE id = ${proposalId} FOR UPDATE`;
    const [e] = await tx<{ authorization_id: string | null; idem_key: Buffer; status: string }[]>`
      SELECT authorization_id, idem_key, status FROM executions WHERE action_id = ${actionId} FOR UPDATE SKIP LOCKED`;
    if (!p || !e || e.status !== 'queued') return skip('not_queued');
    if (await isHalted(tx, deps)) return skip('halted');

    const fail = async (reason: string): Promise<ExecOutcome> => {
      await invalidateProposal(tx, p.id, reason);
      return { actionId, status: 'failed', reason };
    };
    if (p.status !== 'approved') return fail(`proposal_${p.status}`);
    const [ap] = await tx<{ id: string; bundle_hash: Buffer; approved_action_ids: string[]; rendered_hash: Buffer;
      channel: string; expires_at: Date; revoked_at: Date | null }[]>`
      SELECT * FROM approvals WHERE id = ${e.authorization_id} FOR UPDATE`;
    if (!ap) return fail('approval_missing');
    if (!ap.bundle_hash.equals(p.bundle_hash)) return fail('bundle_hash_mismatch');
    if (!ap.rendered_hash.equals(p.rendered_hash)) return fail('rendered_hash_mismatch');
    if (!ap.approved_action_ids.includes(actionId)) return fail('action_not_approved');
    if (ap.revoked_at !== null) return fail('approval_revoked');
    if (ap.expires_at <= now) return fail('approval_expired');
    // A Telegram lock (D-197) revokes Telegram approvals when it is set; this catches one given in the same instant.
    if (ap.channel === 'telegram' && await telegramLockedTx(tx)) return fail('telegram_locked');

    const [action] = await tx<ActionRow[]>`SELECT * FROM actions WHERE id = ${actionId} FOR UPDATE`;
    const session = await loadSession(tx, p.session_id);
    if (!action || !session) return fail('missing_rows');

    // Recompute the bundle hash from the stored action hashes, and each action hash from what will be sent.
    const siblings = await tx<{ id: string; action_hash: Buffer; status: string }[]>`
      SELECT id, action_hash, status FROM actions WHERE proposal_id = ${p.id} ORDER BY seq`;
    if (!bundleHash({ proposalId: p.id, actionHashes: siblings.map((s) => s.action_hash), semantics: 'all_or_nothing' })
      .equals(p.bundle_hash)) return fail('bundle_hash_recompute');
    // all_or_nothing (D-81): one dead member, whatever its seq and however it died, keeps the others from starting.
    const dead = siblings.find((s) => s.id !== actionId && DEAD_MEMBER.has(s.status));
    if (dead) return fail(`bundle_member_${dead.status}`);

    const knownRecipients = await loadKnownRecipients(tx);
    const ev: Evaluated = evaluate(deps.registry, evalSession(session), { type: action.type, params: action.params },
      { now, halted: false, inProposal: true, phase: 'execute', limitsOk: true, domain: action.domain, knownRecipients });
    if (ev.kind === 'deny' || !ev.spec || !ev.params || !ev.derived) return fail(`recheck:${ev.reason}`);
    if (ev.spec.version !== action.type_version || ev.spec.tier !== action.tier) return fail('action_spec_changed');
    if (ev.kind === 'needs_step_up' && ap.channel !== 'cli') return fail('recheck:needs_strong_confirmation');
    const recomputed = actionHash({ type: ev.spec.type, type_version: ev.spec.version, params: ev.params,
      recipients: ev.derived.recipients, domain: action.domain });
    if (!recomputed.equals(action.action_hash)) return fail('action_hash_mismatch');

    const used = await tx`
      INSERT INTO approval_uses (approval_id, action_id, consumed_at) VALUES (${ap.id}, ${actionId}, ${now})
      ON CONFLICT DO NOTHING RETURNING action_id`;
    if (used.length === 0) {
      // Already consumed: refuse without touching the proposal (its first use may have succeeded), and don't
      // throw, so one bad row can't block the outbox.
      await tx`UPDATE executions SET status = 'failed', error = 'approval_already_used', finished_at = ${now}
               WHERE action_id = ${actionId}`;
      await audit(tx, { actor: 'gate', event: 'execution.reuse_refused', ref: actionId, payload: { approval: ap.id } });
      return { actionId, status: 'failed', reason: 'approval_already_used' };
    }
    crashPoint('gate.outbox.after_use_insert'); // inside the claim transaction: rolled back, the action stays queued
    await tx`UPDATE executions SET status = 'executing', started_at = ${now} WHERE action_id = ${actionId}`;
    await tx`UPDATE actions SET status = 'executing' WHERE id = ${actionId}`;
    await audit(tx, { actor: 'gate', event: 'execution.start', ref: actionId,
      payload: { approval: ap.id, idem_key: e.idem_key.toString('hex') } });
    if (ev.spec.transactional === true) return executeInClaim(tx, ev.spec, action, e.idem_key, ev.params);
    return { action, idem: e.idem_key, params: ev.params };
  });
  if (!('idem' in claim)) return claim;
  // restart: the execution is `executing` and nothing was sent; reconciliation finds it not sent (never a re-run)
  crashPoint('gate.outbox.after_claim');

  // Phase 2: the external effect, outside any transaction. Phase 3 records the outcome.
  const spec = deps.registry.get(claim.action.type);
  if (!spec) throw new Error('spec vanished between claim and execute');
  let outcome: ExecOutcome;
  let result: JsonValue = null;
  try {
    const r = await spec.execute(claim.params, { sql, idemKey: claim.idem, domain: claim.action.domain });
    // restart: the effect happened but the execution is still `executing`; reconciliation finds it sent
    crashPoint('gate.outbox.after_execute');
    outcome = { actionId, status: 'succeeded', externalRef: r.externalRef };
    result = r.result;
  } catch (err) {
    outcome = err instanceof NotSentError
      ? { actionId, status: 'failed', reason: 'not_sent' }
      : { actionId, status: 'unknown', reason: 'ambiguous_failure' }; // at-most-once: never retried blindly
  }
  await recordOutcome(sql, claim.action, outcome, result);
  return outcome;
}

/**
 * A `transactional` action (its effect is rows in this database): it executes inside the claim transaction, under a
 * savepoint, and its outcome commits with the claim. A crash anywhere in here rolls the claim back, so the action
 * is still queued and runs again (exactly once, #17); an executor error rolls back to the savepoint and is a clean
 * failure, never `unknown`.
 */
async function executeInClaim(tx: TxSql, spec: ActionSpec, action: ActionRow, idem: Buffer, params: JsonObject)
  : Promise<ExecOutcome> {
  crashPoint('gate.outbox.after_claim');
  let outcome: ExecOutcome;
  let result: JsonValue = null;
  try {
    const r = await tx.savepoint((sp) => spec.execute(params, { sql: sp, idemKey: idem, domain: action.domain, actionId: action.id })) as ExecuteResult;
    crashPoint('gate.outbox.after_execute');
    outcome = { actionId: action.id, status: 'succeeded', externalRef: r.externalRef };
    result = r.result;
  } catch (err) {
    outcome = { actionId: action.id, status: 'failed', reason: err instanceof NotSentError ? 'not_sent' : 'executor_error' };
  }
  await recordOutcomeTx(tx, action, outcome, result, ['executing']);
  return outcome;
}

/** Records an outcome for an execution in one of `from`; a no-op (returns false) if another worker got there first. */
async function recordOutcome(sql: Sql, action: ActionRow, outcome: ExecOutcome, result: JsonValue,
  from: readonly ('executing' | 'unknown')[] = ['executing']): Promise<boolean> {
  return sql.begin((tx) => recordOutcomeTx(tx, action, outcome, result, from));
}

async function recordOutcomeTx(tx: Tx, action: ActionRow, outcome: ExecOutcome, result: JsonValue,
  from: readonly ('executing' | 'unknown')[]): Promise<boolean> {
  const ok = outcome.status === 'succeeded';
  const updated = await tx`
    UPDATE executions SET status = ${outcome.status}, finished_at = now(),
      external_ref = ${ok ? outcome.externalRef : null}, result = ${tx.json(result)},
      error = ${ok ? null : outcome.reason}
    WHERE action_id = ${action.id} AND status = ANY(${[...from]}::text[])`;
  if (updated.count === 0) return false;
  await tx`UPDATE actions SET status = ${outcome.status} WHERE id = ${action.id}`;
  if (ok) {
    for (const r of action.derived.recipients) {
      await tx`INSERT INTO known_recipients (recipient, via) VALUES (${r}, 'approved_send') ON CONFLICT DO NOTHING`;
    }
  }
  await audit(tx, { actor: 'gate', event: `execution.${outcome.status}`, ref: action.id,
    payload: ok ? { external_ref: outcome.externalRef } : { reason: outcome.reason } });
  return true;
}

export interface BootRecovery {
  sessions: number;
  consults: number;
  reconciled: ExecOutcome[];
}

/**
 * Boot recovery (#17), for `sbrain serve` only and only while it holds the single-instance lock (D-113: one process
 * per database, so everything below belongs to a process that died):
 *   • sessions minted for event-driven work (step, proposal and consult-callee sessions) are closed: their holder
 *     died, and a Lead container that outlived it can no longer act through the gate with its token;
 *   • open consult requests are cancelled (their callee can't answer any more); the consult's re-run asks again;
 *   • executions left `executing` are reconciled now, without waiting for the 5-minute sweep: a provider lookup by
 *     idem_key, never a re-run (§9.6).
 */
export async function recoverAtBoot(sql: Sql, deps: GateDeps): Promise<BootRecovery> {
  const { sessions, consults } = await sql.begin(async (tx) => {
    const s = await tx`
      UPDATE sessions SET closed_at = now()
      WHERE closed_at IS NULL AND revoked_at IS NULL AND origin_channel IN ('event', 'consult') RETURNING id`;
    const c = await tx`
      UPDATE agent_messages SET status = 'cancelled' WHERE kind = 'consult.request' AND status = 'open' RETURNING id`;
    if (s.length + c.length > 0) {
      await audit(tx, { actor: 'gate', event: 'boot.recover', payload: { sessions: s.length, consults: c.length } });
    }
    return { sessions: s.length, consults: c.length };
  });
  return { sessions, consults, reconciled: await reconcileStuck(sql, deps, 0) };
}

/**
 * Reconciliation (§9.6), never a re-run. It covers two cases:
 *   • an execution left `executing` by a crash (older than `olderThanMs`);
 *   • an execution that ended `unknown` (an ambiguous executor failure), for up to `unknownMaxAgeMs` after it
 *     ended (finished_at is written by the database clock, so the window is measured on it too).
 * `spec.reconcile` looks the send up at the provider by idem_key: found → succeeded, provably absent → failed,
 * otherwise unknown (the CoS is told and must make a fresh proposal). An `unknown` that stays unknown is not
 * rewritten. Returns only the executions whose status changed.
 */
export async function reconcileStuck(sql: Sql, deps: GateDeps, olderThanMs = 5 * MIN, unknownMaxAgeMs = 24 * H)
  : Promise<ExecOutcome[]> {
  // 0 (boot recovery): every `executing` row belongs to a dead process, whatever clock wrote its started_at.
  const cutoff = olderThanMs === 0 ? null : new Date(clock(deps).getTime() - olderThanMs);
  const stuck = await sql<(ActionRow & { idem_key: Buffer; exec_status: 'executing' | 'unknown'; started_at: Date | null })[]>`
    SELECT a.*, e.idem_key, e.status AS exec_status, e.started_at FROM executions e JOIN actions a ON a.id = e.action_id
    WHERE (e.status = 'executing' AND (${cutoff}::timestamptz IS NULL OR e.started_at <= ${cutoff}))
       OR (e.status = 'unknown' AND e.finished_at >= now() - ${unknownMaxAgeMs} * interval '1 millisecond')
    ORDER BY e.started_at`;
  const out: ExecOutcome[] = [];
  for (const a of stuck) {
    const spec = deps.registry.get(a.type);
    let verdict: ReconcileVerdict = { status: 'unknown' };
    try {
      const parsed = spec?.schema.safeParse(a.params);
      if (spec?.reconcile && parsed?.success) {
        verdict = await spec.reconcile(parsed.data, { sql, idemKey: a.idem_key, domain: a.domain, startedAt: a.started_at });
      }
    } catch {
      verdict = { status: 'unknown' };
    }
    if (verdict.status === 'unknown' && a.exec_status === 'unknown') continue; // nothing learned
    const outcome: ExecOutcome = verdict.status === 'sent'
      ? { actionId: a.id, status: 'succeeded', externalRef: verdict.externalRef }
      : { actionId: a.id, status: verdict.status === 'not_sent' ? 'failed' : 'unknown', reason: `reconcile:${verdict.status}` };
    if (await recordOutcome(sql, a, outcome, null, [a.exec_status])) out.push(outcome);
  }
  return out;
}

// ─────────────────────────────── helpers ───────────────────────────────

function clock(deps: GateDeps): Date {
  return deps.now?.() ?? new Date();
}

async function loadSession(tx: Tx, id: string): Promise<SessionRow | undefined> {
  const [s] = await tx<SessionRow[]>`
    SELECT id, agent_id, domain, allowed_actions, expires_at, closed_at, revoked_at FROM sessions WHERE id = ${id}`;
  return s;
}

async function loadKnownRecipients(tx: Tx): Promise<Set<string>> {
  const rows = await tx<{ recipient: string }[]>`SELECT recipient FROM known_recipients`;
  return new Set(rows.map((r) => r.recipient));
}

function evalSession(s: SessionRow): EvalSession {
  return { id: s.id, domain: s.domain, allowedActions: s.allowed_actions, expiresAt: s.expires_at, closedAt: s.closed_at,
    revokedAt: s.revoked_at };
}

function maxTierOf(tiers: readonly Tier[]): Tier {
  return tiers.reduce<Tier>((m, t) => (TIER_RANK[t] > TIER_RANK[m] ? t : m), 'R0');
}

/** Pending TTL (§9.5): an R2 reply lives until respond_by (48 h if none); R1 72 h; R3 24 h; R0-only 72 h. */
export function pendingExpiry(tier: Tier, respondBy: Date | null, now: Date): Date {
  const t = now.getTime();
  const raw = tier === 'R3' ? t + 24 * H : tier === 'R2' ? (respondBy?.getTime() ?? t + 48 * H) : t + 72 * H;
  return new Date(Math.max(raw, t + 10 * MIN));
}

/**
 * Approval expiry (§9.5): R1 72 h, R2 24 h, R3 1 h, R0-only 24 h; a reply bound to respond_by expires at
 * min(decided + 24 h, respond_by − 1 h), at least 10 min from now, or the approval is refused (null).
 */
export function approvalExpiry(tier: Tier, respondBy: Date | null, now: Date): Date | null {
  const t = now.getTime();
  let exp = tier === 'R3' ? t + H : tier === 'R1' ? t + 72 * H : t + 24 * H;
  if (tier === 'R2' && respondBy !== null) exp = Math.min(exp, respondBy.getTime() - H);
  return exp - t < 10 * MIN ? null : new Date(exp);
}
