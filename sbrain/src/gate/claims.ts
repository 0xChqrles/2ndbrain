// The claim model's gate side (M2, issue #23; MEMORY.md §8.3–8.4; D-21, D-58, D-67). The status rules themselves
// live in SQL (migrations/0006_memory.sql: claim_insert, claim_transition and the write guard); this module is the
// only code that calls them with a `gate:*` actor (test/writers.test.ts):
//
//   • proposeClaim     an agent session's `memory_propose` (MCP) or a consult reply's proposed_claims: `proposed` or
//                      `inferred`, origin never above `agent`, lowered by its evidence;
//   • bindCommitments  at propose time, one `proposed` commitment claim per commitment.record member, derived by the
//                      gate from the member's params (never listed by the agent);
//   • confirmBound     inside commitment.record's execution: the approval that ran it confirms its bound claim;
//   • confirmClaims / rejectClaims   owner taps (recap card, single-claim card, CLI), each one an owner action with
//                      its own id in the audit log;
//   • correctClaim     `sbrain memory correct` (M4, D-211): an owner-origin, confirmed claim supersedes the old one;
//   • l0Directives     the only claims allowed into standing context.
// Memory never feeds policy: nothing in src/gate/policy.ts or the approval path reads claims.

import { createHash } from 'node:crypto';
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
  case_id: string | null;
}

/** Expiry is judged on the gate's clock (as `gateway.authenticate` does), not the database's, so a dev sim offset
 * or a test's fixed clock can't make a session the gate just opened look expired. */
async function liveSession(tx: Db, sessionId: string, at: Date): Promise<SessionScope | null> {
  const [s] = await tx<SessionScope[]>`
    SELECT id, agent_id, domain, case_id FROM sessions
    WHERE id = ${sessionId} AND revoked_at IS NULL AND closed_at IS NULL AND expires_at > ${at}`;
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
 * An agent session proposes a claim (actor `gate:agent`): any live session may (no capability set since D-256), and
 * a consult callee also does it through its reply (`viaConsultReply`). Errors are reasons the agent can act on,
 * never content.
 */
export async function proposeClaim(sql: Sql, deps: GateDeps, input: { sessionId: string; draft: unknown;
  viaConsultReply?: string }): Promise<ProposeClaimResult> {
  return sql.begin((tx) => proposeClaimTx(tx, { ...input, at: deps.now?.() ?? new Date() }));
}

/** proposeClaim inside the caller's transaction (the consult reply stores its claims with the reply). */
export async function proposeClaimTx(tx: TxSql, input: { sessionId: string; draft: unknown; viaConsultReply?: string;
  /** The gate's clock. */ at: Date })
  : Promise<ProposeClaimResult> {
  const parsed = ClaimDraft.safeParse(input.draft);
  if (!parsed.success) return { ok: false, error: `invalid claim: ${parsed.error.issues[0]?.message ?? 'schema'}` };
  const d = parsed.data;
  {
    const s = await liveSession(tx, input.sessionId, input.at);
    if (!s) return { ok: false, error: 'session_invalid' };
    const [{ n } = { n: 0 }] = await tx<{ n: number }[]>`
      SELECT count(*)::int AS n FROM claims WHERE created_session = ${s.id}`;
    if (n >= MAX_PROPOSALS_PER_SESSION) return { ok: false, error: 'too_many_claims' };
    const projectId = await agentProject(tx, s.agent_id);
    // Scope (plan T4): the case's when the session works one, else the Lead's project (claim_insert's fallback).
    const [cs] = s.case_id === null ? [] : await tx<{ scope: string }[]>`SELECT scope FROM cases WHERE id = ${s.case_id}`;
    const attrs: JsonObject = input.viaConsultReply ? { consult_reply: input.viaConsultReply } : {};
    try {
      // Under a savepoint: a refused insert (bad quote, foreign supersession) must leave the transaction usable.
      const [row] = await tx.savepoint((sp: TxSql) => sp<{ id: string }[]>`
        SELECT claim_insert('gate:agent', ${tx.json({
          session_id: s.id, author: s.agent_id, kind: d.kind, status: d.status ?? 'proposed', text: d.text,
          domain: s.domain, project_id: projectId, scope: cs?.scope ?? null, attrs, confidence: d.confidence ?? null,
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
 * text and due date from the member's own params, evidence = the case's source event. Its origin is computed from
 * that event (an external ask makes it `untrusted`), never above `agent`.
 */
export async function bindCommitments(tx: Db, input: { proposalId: string; sessionId: string; caseId: string | null;
  members: readonly { actionId: string; type: string; params: JsonObject }[] }): Promise<string[]> {
  const ids: string[] = [];
  const [s] = await tx<{ agent_id: string; domain: string }[]>`SELECT agent_id, domain FROM sessions WHERE id = ${input.sessionId}`;
  if (!s) throw new Error('bindCommitments: session not found');
  const [c] = input.caseId === null ? [] : await tx<{ source_event: string | null; project_id: string | null; sender_id: string | null;
    scope: string }[]>`
    SELECT source_event, project_id, sender_id, scope FROM cases WHERE id = ${input.caseId}`;
  for (const m of input.members) {
    if (m.type !== 'commitment.record') continue;
    const side = m.params['side'] === 'them' ? 'them' : 'me';
    const attrs: JsonObject = { side, due_at: (m.params['due_at'] as string | null) ?? null, proposal_id: input.proposalId,
      ...(c?.sender_id ? { counterparty_id: c.sender_id } : {}) };
    const [row] = await tx<{ id: string }[]>`
      SELECT claim_insert('gate:bound', ${tx.json({
        session_id: input.sessionId, author: s.agent_id, kind: 'commitment', status: 'proposed',
        text: String(m.params['text']), domain: s.domain, project_id: c?.project_id ?? null, scope: c?.scope ?? null, attrs,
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
 * claim when the bound one was untrusted), or null when the action has no bound claim (written before M2). An action
 * that ran without an approval (`auto`, D-241) confirms nothing: the owner did not see it, so its bound claim stays
 * `proposed` (plan G9; auto-confirmation rules are ROADMAP step 7) and is returned as is, so the commitment still
 * points at it (D-258).
 */
export async function confirmBound(tx: Db, actionId: string): Promise<string | null> {
  const [b] = await tx<{ claim_id: string; approval_id: string | null }[]>`
    SELECT pc.claim_id, e.authorization_id AS approval_id
    FROM proposal_claims pc JOIN executions e ON e.action_id = pc.action_id
    WHERE pc.action_id = ${actionId}`;
  if (!b) return null;
  const [cur] = await tx<{ id: string; status: string }[]>`
    SELECT id, status FROM claims WHERE lineage_id = (SELECT lineage_id FROM claims WHERE id = ${b.claim_id})
      AND upper_inf(recorded)`;
  if (!cur) return null;
  if (cur.status === 'confirmed' || b.approval_id === null) return cur.id;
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

export type CorrectResult = { ok: true; claimId: string; actionId: string; corrections: number } | { ok: false; error: string };

/**
 * The owner corrects a claim (`sbrain memory correct`, §8.8, D-211): a confirmed, owner-origin claim with the new text
 * supersedes it in the same lineage (claim_correct), and a commitments row that tracked the old claim follows the new
 * one. One owner action, its id in the audit log and on the new claim. Returns the lineage's correction count.
 */
export async function correctClaim(sql: Sql, deps: GateDeps, input: { claimId: string; text: string; channel: 'cli' })
  : Promise<CorrectResult> {
  void deps;
  return sql.begin(async (tx) => {
    const [{ id: actionId } = { id: '' }] = await tx<{ id: string }[]>`SELECT uuidv7()::text AS id`;
    let newId: string;
    try {
      const [row] = await tx.savepoint((sp: TxSql) => sp<{ id: string }[]>`
        SELECT claim_correct('gate:owner', ${input.claimId}, ${input.text}, ${actionId}, ${`memory.correct via ${input.channel}`}) AS id`) as { id: string }[];
      if (!row) throw new Error('claim_correct returned nothing');
      newId = row.id;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === '23514' || code === '22P02') return { ok: false as const, error: (err as Error).message.replace(/^claim_correct: /, '').slice(0, 200) };
      throw err;
    }
    await tx`UPDATE commitments SET claim_id = ${newId}, text = ${input.text.slice(0, 500)} WHERE claim_id = ${input.claimId}`;
    const [c] = await tx<{ corrections: number }[]>`
      SELECT corrections FROM claim_lineage_corrections WHERE lineage_id = (SELECT lineage_id FROM claims WHERE id = ${newId})`;
    await audit(tx, { actor: `owner:${input.channel}`, event: 'memory.correct', ref: actionId,
      payload: { claim: input.claimId, new_claim: newId, corrections: c?.corrections ?? 0 } });
    return { ok: true as const, claimId: newId, actionId, corrections: c?.corrections ?? 0 };
  });
}

/**
 * L0 (§5.3, §8.4): the owner's confirmed, clean directives in this domain. With `projectId` (a Lead): the global ones
 * and that project's; without it (the CoS): all of them.
 */
export async function l0Directives(sql: Db, scope: { domain: string; projectId?: string | null }): Promise<{ id: string; text: string }[]> {
  const all = scope.projectId === undefined;
  return sql<{ id: string; text: string }[]>`
    SELECT id::text, text FROM l0_directives
    WHERE domain = ${scope.domain} AND (${all} OR project_id IS NULL OR project_id = ${scope.projectId ?? null}::uuid)
    ORDER BY since`;
}

// ─────────────────────────────── memory cards (recap and single-claim, §5.7) ───────────────────────────────
// Orch writes the recap card's text and hash; a single-claim card is rendered here from the claim's rows. A tap is
// bound to the card's rendered hash like an action card (D-19): a card that no longer matches changes nothing.

export interface MemoryCard {
  text: string;
  renderedHash: string;
}

const KIND_LABEL: Readonly<Record<string, string>> = { decision: 'Decision', preference: 'Preference', assumption: 'Assumption',
  question: 'Open question', correction: 'Correction', directive: 'Directive', procedure: 'Procedure', learning: 'Learning',
  fact: 'Fact', risk: 'Risk', note: 'Note', commitment: 'Commitment' };
const ORIGIN_LABEL: Readonly<Record<string, string>> = { owner: 'your own words', owner_confirmed: 'confirmed by you',
  system: 'system', agent: "an agent's words", untrusted: 'external content' };

export async function getRecapCard(sql: Db, recapId: string): Promise<(MemoryCard & { status: string }) | null> {
  const [r] = await sql<{ card_text: string; rendered_hash: Buffer; status: string }[]>`
    SELECT card_text, rendered_hash, status FROM recaps WHERE id = ${recapId}`;
  return r ? { text: r.card_text, renderedHash: r.rendered_hash.toString('hex'), status: r.status } : null;
}

/** One claim as its own card: kind, text, origin and the supporting quotes, nothing else. Deterministic. */
export async function getClaimCard(sql: Db, claimId: string): Promise<(MemoryCard & { status: string; current: boolean }) | null> {
  const [c] = await sql<{ kind: string; text: string; origin: string; status: string; current: boolean; project: string | null }[]>`
    SELECT c.kind, c.text, c.origin, c.status, upper_inf(c.recorded) AS current, p.name AS project
    FROM claims c LEFT JOIN entities p ON p.id = c.project_id WHERE c.id = ${claimId}`;
  if (!c) return null;
  const ev = await sql<{ quote: string | null; seq: number | null; author: string | null }[]>`
    SELECT e.quote, m.seq, m.author FROM claim_evidence e LEFT JOIN messages m ON m.id = e.message_id
    WHERE e.claim_id = ${claimId} ORDER BY m.seq NULLS LAST, e.quote`;
  const lines = [`Memory${c.project ? ` · ${c.project}` : ''} · confirm separately`,
    `${KIND_LABEL[c.kind] ?? c.kind}: ${c.text.replace(/[\r\n]+/g, ' ')}`,
    `Origin: ${ORIGIN_LABEL[c.origin] ?? c.origin}${c.origin === 'untrusted' ? ' [external content]' : ''}`];
  for (const e of ev) {
    if (e.quote === null) continue;
    const who = e.author === 'owner' ? 'you' : e.author === 'agent' ? 'the Lead' : 'source';
    lines.push(`Quote (${who}${e.seq !== null ? `, turn ${e.seq}` : ''}): "${e.quote.replace(/[\r\n]+/g, ' ')}"`);
  }
  if (c.kind === 'directive') lines.push('Confirmed here, a directive takes effect in 24 h (from the CLI: at once).');
  const text = lines.join('\n');
  return { text, renderedHash: renderedHashHex(text), status: c.status, current: c.current };
}

function renderedHashHex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export type MemoryTapResult = { ok: true; confirmed: number; rejected: number; skipped: number } | { ok: false; reason: string };

/**
 * A tap on a recap card: `confirm` confirms its bulk-confirmable claims (owner-origin decisions, preferences and
 * questions), `discard` rejects them. Claims that need their own tap are left to their own cards either way.
 */
export async function decideRecap(sql: Sql, deps: GateDeps, input: { recapId: string; hash8: string;
  action: 'confirm' | 'discard'; channel: 'telegram' | 'cli' }): Promise<MemoryTapResult> {
  const pre = await sql.begin(async (tx) => {
    const [r] = await tx<{ claim_ids: string[]; rendered_hash: Buffer; status: string }[]>`
      SELECT claim_ids, rendered_hash, status FROM recaps WHERE id = ${input.recapId} FOR UPDATE`;
    if (!r) return { ok: false as const, reason: 'not_found' };
    if (!r.rendered_hash.toString('hex').startsWith(input.hash8)) return { ok: false as const, reason: 'stale_card' };
    if (r.status !== 'pending') return { ok: false as const, reason: `status:${r.status}` };
    const claims = await tx<{ id: string; kind: string; origin: string; status: string }[]>`
      SELECT id, kind, origin, status FROM claims WHERE id = ANY(${r.claim_ids}::uuid[]) AND upper_inf(recorded)`;
    await tx`UPDATE recaps SET status = ${input.action === 'confirm' ? 'confirmed' : 'discarded'}, decided_at = now()
             WHERE id = ${input.recapId}`;
    return { ok: true as const, ids: claims.filter(bulkConfirmable).map((c) => c.id), total: r.claim_ids.length };
  });
  if (!pre.ok) return pre;
  if (input.action === 'confirm') {
    const out = await confirmClaims(sql, deps, { claimIds: pre.ids, bulk: true, channel: input.channel, ref: input.recapId });
    return { ok: true, confirmed: Object.keys(out.confirmed).length, rejected: 0, skipped: pre.total - Object.keys(out.confirmed).length };
  }
  const n = await rejectClaims(sql, deps, { claimIds: pre.ids, channel: input.channel, ref: input.recapId });
  return { ok: true, confirmed: 0, rejected: n, skipped: pre.total - n };
}

/** A tap on a single-claim card: `confirm` (any kind: this is its own tap) or `reject`, bound to the card's hash. */
export async function decideClaim(sql: Sql, deps: GateDeps, input: { claimId: string; hash8: string;
  action: 'confirm' | 'reject'; channel: 'telegram' | 'cli' }): Promise<MemoryTapResult> {
  const card = await getClaimCard(sql, input.claimId);
  if (!card) return { ok: false, reason: 'not_found' };
  if (!card.renderedHash.startsWith(input.hash8)) return { ok: false, reason: 'stale_card' };
  if (!card.current || !['observed', 'inferred', 'proposed'].includes(card.status)) return { ok: false, reason: `status:${card.status}` };
  if (input.action === 'confirm') {
    const out = await confirmClaims(sql, deps, { claimIds: [input.claimId], bulk: false, channel: input.channel, ref: input.claimId });
    return { ok: true, confirmed: Object.keys(out.confirmed).length, rejected: 0, skipped: out.skipped.length };
  }
  const n = await rejectClaims(sql, deps, { claimIds: [input.claimId], channel: input.channel, ref: input.claimId });
  return { ok: true, confirmed: 0, rejected: n, skipped: 1 - n };
}
