// The claim model's gate side (M2, issue #23; MEMORY.md §8.3–8.4; D-21, D-58, D-67). The status rules themselves
// live in SQL (migrations/0006_memory.sql: claim_insert, claim_transition and the write guard); this module is the
// only code that calls them with a `gate:*` actor (test/writers.test.ts):
//
//   • proposeClaim     an agent session's `memory_propose` (MCP) or a consult reply's proposed_claims: `proposed` or
//                      `inferred`, origin never above `agent`, `untrusted` when the session is;
//   • bindCommitments  at propose time, one `proposed` commitment claim per commitment.record member, derived by the
//                      gate from the member's params (never listed by the agent);
//   • confirmBound     inside commitment.record's execution: the approval that ran it confirms its bound claim;
//   • confirmClaims / rejectClaims   owner taps (recap card, single-claim card, CLI), each one an owner action with
//                      its own id in the audit log;
//   • l0Directives     the only claims allowed into standing context.
// Memory never feeds policy: nothing in src/gate/policy.ts or the approval path reads claims.

import { ClaimDraft } from '../core/protocol.js';
import type { Db, Sql, TxSql } from '../core/db.js';
import type { JsonObject } from '../core/hash.js';
import { audit, type GateDeps } from './gateway.js';

export const CLAIM_KINDS = ['fact', 'preference', 'directive', 'assumption', 'decision', 'commitment', 'request',
  'question', 'risk', 'procedure', 'learning', 'note', 'correction'] as const;
export type ClaimKind = (typeof CLAIM_KINDS)[number];
export type ClaimStatus = 'observed' | 'inferred' | 'proposed' | 'confirmed' | 'rejected' | 'superseded' | 'retracted';
export type ClaimOrigin = 'owner' | 'owner_confirmed' | 'system' | 'agent' | 'untrusted';

/** Kinds an agent may propose. Commitments come only from the gate (bound) or orch (observed owner commitments). */
export { AGENT_CLAIM_KINDS, ClaimDraft, ClaimEvidenceInput } from '../core/protocol.js';

/** Per-session ceiling on proposed claims (§9.10 per-session limits) [ASSUMPTION: 20]. */
export const MAX_PROPOSALS_PER_SESSION = 20;

/**
 * Bulk confirms (recap `Confirm all`, the brief) take only decisions, preferences and questions whose origin is the
 * owner (§5.7, D-58). Corrections, directives, procedures, learnings and anything else need their own tap, and an
 * untrusted claim always does.
 */
export const BULK_CONFIRMABLE_KINDS: ReadonlySet<ClaimKind> = new Set(['decision', 'preference', 'question']);
export function bulkConfirmable(c: { kind: string; origin: string; status: string }): boolean {
  return BULK_CONFIRMABLE_KINDS.has(c.kind as ClaimKind) && c.origin === 'owner'
    && (c.status === 'proposed' || c.status === 'inferred' || c.status === 'observed');
}

export type ProposeClaimResult = { ok: true; claimId: string } | { ok: false; error: string };

interface SessionScope {
  id: string;
  agent_id: string;
  domain: string;
  allowed_actions: string[];
  case_id: string | null;
}

async function liveSession(tx: Db, sessionId: string): Promise<SessionScope | null> {
  const [s] = await tx<SessionScope[]>`
    SELECT id, agent_id, domain, allowed_actions, case_id FROM sessions
    WHERE id = ${sessionId} AND revoked_at IS NULL AND closed_at IS NULL AND expires_at > now()`;
  return s ?? null;
}

/** The project a Lead agent (`pl:<name>`) works on, from the project entity's name. */
async function agentProject(tx: Db, agentId: string): Promise<string | null> {
  if (!agentId.startsWith('pl:')) return null;
  const [p] = await tx<{ id: string }[]>`
    SELECT id FROM entities WHERE kind = 'project' AND name = ${agentId.slice(3)} AND merged_into IS NULL LIMIT 1`;
  return p?.id ?? null;
}

/**
 * An agent session proposes a claim (actor `gate:agent`). Requires the session to hold `memory.propose`, or to be
 * a consult callee submitting its reply (`viaConsultReply`). Errors are reasons the agent can act on, never content.
 */
export async function proposeClaim(sql: Sql, _deps: GateDeps, input: { sessionId: string; draft: unknown;
  viaConsultReply?: string }): Promise<ProposeClaimResult> {
  return sql.begin((tx) => proposeClaimTx(tx, input));
}

/** proposeClaim inside the caller's transaction (the consult reply stores its claims with the reply). */
export async function proposeClaimTx(tx: TxSql, input: { sessionId: string; draft: unknown; viaConsultReply?: string })
  : Promise<ProposeClaimResult> {
  const parsed = ClaimDraft.safeParse(input.draft);
  if (!parsed.success) return { ok: false, error: `invalid claim: ${parsed.error.issues[0]?.message ?? 'schema'}` };
  const d = parsed.data;
  {
    const s = await liveSession(tx, input.sessionId);
    if (!s) return { ok: false, error: 'session_invalid' };
    if (input.viaConsultReply === undefined && !s.allowed_actions.includes('memory.propose')) return { ok: false, error: 'not_allowed' };
    const [{ n } = { n: 0 }] = await tx<{ n: number }[]>`
      SELECT count(*)::int AS n FROM claims WHERE created_session = ${s.id}`;
    if (n >= MAX_PROPOSALS_PER_SESSION) return { ok: false, error: 'too_many_claims' };
    const projectId = await agentProject(tx, s.agent_id);
    const attrs: JsonObject = input.viaConsultReply ? { consult_reply: input.viaConsultReply } : {};
    try {
      // Under a savepoint: a refused insert (bad quote, foreign supersession) must leave the transaction usable.
      const [row] = await tx.savepoint((sp: TxSql) => sp<{ id: string }[]>`
        SELECT claim_insert('gate:agent', ${tx.json({
          session_id: s.id, author: s.agent_id, kind: d.kind, status: d.status ?? 'proposed', text: d.text,
          domain: s.domain, project_id: projectId, attrs, confidence: d.confidence ?? null,
          supersedes: d.supersedes ?? null, evidence: (d.evidence ?? []) as unknown as JsonObject[],
        })}) AS id`) as { id: string }[];
      if (!row) throw new Error('claim_insert returned nothing');
      await audit(tx, { actor: 'gate', event: 'claim.propose', sessionId: s.id, ref: row.id, payload: { kind: d.kind } });
      return { ok: true, claimId: row.id };
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === '23514' || code === '23503' || code === '42501' || code === '22P02') {
        return { ok: false, error: (err as Error).message.replace(/^claim_insert: /, '').slice(0, 200) };
      }
      throw err;
    }
  }
}

/**
 * Bound claims (D-58), inside the propose transaction: one `proposed` commitment claim per commitment.record member,
 * text and due date from the member's own params, evidence = the case's source event. Its origin follows the
 * proposing session's integrity and that event (an external ask makes it `untrusted`).
 */
export async function bindCommitments(tx: Db, input: { proposalId: string; sessionId: string; caseId: string | null;
  members: readonly { actionId: string; type: string; params: JsonObject }[] }): Promise<string[]> {
  const ids: string[] = [];
  const [s] = await tx<{ agent_id: string; domain: string }[]>`SELECT agent_id, domain FROM sessions WHERE id = ${input.sessionId}`;
  if (!s) throw new Error('bindCommitments: session not found');
  const [c] = input.caseId === null ? [] : await tx<{ source_event: string | null; project_id: string | null; sender_id: string | null }[]>`
    SELECT source_event, project_id, sender_id FROM cases WHERE id = ${input.caseId}`;
  for (const m of input.members) {
    if (m.type !== 'commitment.record') continue;
    const side = m.params['side'] === 'them' ? 'them' : 'me';
    const attrs: JsonObject = { side, due_at: (m.params['due_at'] as string | null) ?? null, proposal_id: input.proposalId,
      ...(c?.sender_id ? { counterparty_id: c.sender_id } : {}) };
    const [row] = await tx<{ id: string }[]>`
      SELECT claim_insert('gate:bound', ${tx.json({
        session_id: input.sessionId, author: s.agent_id, kind: 'commitment', status: 'proposed',
        text: String(m.params['text']), domain: s.domain, project_id: c?.project_id ?? null, attrs,
        evidence: c?.source_event ? [{ event_id: c.source_event }] : [],
      })}) AS id`;
    if (!row) throw new Error('claim_insert returned nothing');
    await tx`INSERT INTO proposal_claims (proposal_id, action_id, claim_id) VALUES (${input.proposalId}, ${m.actionId}, ${row.id})`;
    ids.push(row.id);
  }
  return ids;
}

/**
 * Called by commitment.record's executor inside the outbox claim transaction: the approval that authorized this
 * action confirms its bound claim (zero extra taps, D-58). Returns the confirmed claim id (a new `owner_confirmed`
 * claim when the bound one was untrusted), or null when the action has no bound claim (written before M2).
 */
export async function confirmBound(tx: Db, actionId: string): Promise<string | null> {
  const [b] = await tx<{ claim_id: string; approval_id: string | null }[]>`
    SELECT pc.claim_id, e.authorization_id AS approval_id
    FROM proposal_claims pc JOIN executions e ON e.action_id = pc.action_id
    WHERE pc.action_id = ${actionId}`;
  if (!b || b.approval_id === null) return null;
  const [cur] = await tx<{ id: string; status: string }[]>`
    SELECT id, status FROM claims WHERE lineage_id = (SELECT lineage_id FROM claims WHERE id = ${b.claim_id})
      AND upper_inf(recorded)`;
  if (!cur) return null;
  if (cur.status === 'confirmed') return cur.id;
  const [row] = await tx<{ id: string }[]>`
    SELECT claim_transition('gate:owner', ${cur.id}, 'confirmed', ${b.approval_id}, 'approved send') AS id`;
  return row?.id ?? null;
}

export interface ConfirmOutcome {
  /** Old claim id → the id that holds `confirmed` now. */
  confirmed: Record<string, string>;
  skipped: { id: string; reason: string }[];
}

/**
 * Owner confirms (recap card, single-claim card, CLI). `bulk` applies the bulk exclusions; a single tap confirms
 * any kind. Each call is one owner action: its id is written to the audit log and to every claim it confirms.
 */
export async function confirmClaims(sql: Sql, deps: GateDeps, input: { claimIds: readonly string[]; bulk: boolean;
  channel: 'telegram' | 'cli' | 'web'; ref?: string | null }): Promise<ConfirmOutcome> {
  return sql.begin(async (tx) => {
    const [{ id: actionId } = { id: '' }] = await tx<{ id: string }[]>`SELECT uuidv7()::text AS id`;
    const out: ConfirmOutcome = { confirmed: {}, skipped: [] };
    for (const id of input.claimIds) {
      const [c] = await tx<{ id: string; kind: string; origin: string; status: string; current: boolean }[]>`
        SELECT id, kind, origin, status, upper_inf(recorded) AS current FROM claims WHERE id = ${id} FOR UPDATE`;
      if (!c || !c.current) { out.skipped.push({ id, reason: 'not_current' }); continue; }
      if (c.status === 'confirmed') { out.confirmed[id] = id; continue; }
      if (!['observed', 'inferred', 'proposed'].includes(c.status)) { out.skipped.push({ id, reason: c.status }); continue; }
      if (input.bulk && !bulkConfirmable(c)) { out.skipped.push({ id, reason: 'needs_own_tap' }); continue; }
      const [row] = await tx<{ id: string }[]>`
        SELECT claim_transition('gate:owner', ${id}, 'confirmed', ${actionId}, ${`memory.confirm via ${input.channel}`}) AS id`;
      if (row) out.confirmed[id] = row.id;
    }
    await audit(tx, { actor: `owner:${input.channel}`, event: 'memory.confirm', ref: actionId,
      payload: { ref: input.ref ?? null, bulk: input.bulk, confirmed: Object.keys(out.confirmed).length, skipped: out.skipped.length } });
    void deps;
    return out;
  });
}

export async function rejectClaims(sql: Sql, deps: GateDeps, input: { claimIds: readonly string[];
  channel: 'telegram' | 'cli' | 'web'; ref?: string | null }): Promise<number> {
  return sql.begin(async (tx) => {
    const [{ id: actionId } = { id: '' }] = await tx<{ id: string }[]>`SELECT uuidv7()::text AS id`;
    let n = 0;
    for (const id of input.claimIds) {
      const [c] = await tx<{ status: string; current: boolean }[]>`
        SELECT status, upper_inf(recorded) AS current FROM claims WHERE id = ${id} FOR UPDATE`;
      if (!c || !c.current || !['observed', 'inferred', 'proposed'].includes(c.status)) continue;
      await tx`SELECT claim_transition('gate:owner', ${id}, 'rejected', ${actionId}, ${`memory.reject via ${input.channel}`})`;
      n++;
    }
    await audit(tx, { actor: `owner:${input.channel}`, event: 'memory.reject', ref: actionId,
      payload: { ref: input.ref ?? null, rejected: n } });
    void deps;
    return n;
  });
}

/** L0 (§5.3, §8.4): the owner's confirmed, clean directives in this domain (and project, when given). */
export async function l0Directives(sql: Db, scope: { domain: string; projectId?: string | null }): Promise<{ id: string; text: string }[]> {
  return sql<{ id: string; text: string }[]>`
    SELECT id::text, text FROM l0_directives
    WHERE domain = ${scope.domain} AND (project_id IS NULL OR project_id = ${scope.projectId ?? null}::uuid)
    ORDER BY since`;
}
