// `sbrain forget event|claim|source|person <id>` (M4, issue #34; MEMORY.md §8.8 "As built (M4)"; D-212, D-213). An
// owner action on the CLI: one transaction, one action id, one audit row with counts (never content).
//
//   forgetPlan   what the target reaches (forget_scope, read-only): shown before --confirm
//   forget       invalidates every live card in the scope through the gate's own invalidateProposal (a pending or
//                approved-but-unstarted bundle never executes; an executed one keeps its approval and hashes), then
//                memory_forget (migrations/0011_memory_ops.sql; 0021 wraps it for the step-2 tables, 0023 adds
//                missions.review and mission_events) deletes and wipes, and the audit row is appended
//
// This module is the only caller of memory_forget (test/writers.test.ts). The hash-chained audit log holds ids and
// hashes only, so nothing in it is rewritten and `sbrain audit verify` still passes.

import type { Sql } from '../core/db.js';
import { audit, invalidateProposal, type GateDeps } from './gateway.js';

export const FORGET_KINDS = ['event', 'claim', 'source', 'person'] as const;
export type ForgetKind = (typeof FORGET_KINDS)[number];

export interface ForgetScope {
  kind: ForgetKind;
  target: string;
  events: string[];
  raw: string[];
  people: string[];
  cases: string[];
  sessions: string[];
  proposals: string[];
  actions: string[];
  agent_messages: string[];
  lineages: string[];
  versions: string[];
  commitments: string[];
}

export type ForgetPlanResult = { ok: true; scope: ForgetScope; liveProposals: number } | { ok: false; error: string };

function refusal(err: unknown): string | null {
  const code = (err as { code?: string }).code;
  return code === 'P0002' || code === '22023' || code === '22P02' ? (err as Error).message.replace(/^forget: /, '') : null;
}

/** What `forget` would reach. Read-only. */
export async function forgetPlan(sql: Sql, kind: ForgetKind, target: string): Promise<ForgetPlanResult> {
  try {
    const [r] = await sql<{ s: ForgetScope }[]>`SELECT forget_scope(${kind}, ${target}) AS s`;
    if (!r) return { ok: false, error: 'no scope' };
    const [l] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM proposals WHERE id = ANY(${r.s.proposals}::uuid[]) AND forget_live_proposal(id)`;
    return { ok: true, scope: r.s, liveProposals: l?.n ?? 0 };
  } catch (err) {
    const why = refusal(err);
    if (why !== null) return { ok: false, error: why };
    throw err;
  }
}

export interface ForgetCounts {
  events: number;
  raw: number;
  cases: number;
  proposals: number;
  actions: number;
  agent_messages: number;
  notifications: number;
  claims_retracted: number;
  claim_versions_wiped: number;
  commitments: number;
  briefs: number;
  recaps: number;
  /** Delivered Telegram messages that showed the content: not deleted (D-213). */
  telegram_residue: number;
  /** Step-2 copies redacted (migration 0021, D-284): heartbeat digests, missions, `agent` notifications, session outputs. */
  heartbeats: number;
  /** Missions whose brief, report and review were redacted (0023 adds the review, D-308). */
  missions: number;
  /** Rows of mission_events deleted: the redacted missions' and any showing a fragment (migration 0023, D-308). */
  mission_events: number;
  agent_notifications: number;
  background_runs: number;
}

export type ForgetResult = { ok: true; actionId: string; invalidated: number; counts: ForgetCounts;
  /** sha256 of attachment files whose rows were deleted; the caller deletes the blobs nothing references any more. */
  files: string[] } | { ok: false; error: string };

export async function forget(sql: Sql, deps: GateDeps, input: { kind: ForgetKind; target: string; channel: 'cli' })
  : Promise<ForgetResult> {
  void deps;
  try {
    return await sql.begin(async (tx) => {
      const [{ id: actionId } = { id: '' }] = await tx<{ id: string }[]>`SELECT uuidv7()::text AS id`;
      const [sc] = await tx<{ s: ForgetScope }[]>`SELECT forget_scope(${input.kind}, ${input.target}) AS s`;
      if (!sc) throw new Error('forget_scope returned nothing');
      // Live cards die first, the gate's way (D-81): approvals revoked, unstarted members never run.
      let invalidated = 0;
      const live = await tx<{ id: string }[]>`
        SELECT id FROM proposals WHERE id = ANY(${sc.s.proposals}::uuid[]) AND forget_live_proposal(id)
        ORDER BY id FOR UPDATE`;
      for (const p of live) {
        await invalidateProposal(tx, p.id, 'forgotten');
        invalidated++;
      }
      const [r] = await tx<{ out: ForgetCounts & { files: string[] } }[]>`
        SELECT memory_forget('gate:owner', ${input.kind}, ${input.target}, ${actionId}) AS out`;
      if (!r) throw new Error('memory_forget returned nothing');
      const { files, ...counts } = r.out;
      await audit(tx, { actor: `owner:${input.channel}`, event: 'memory.forget', ref: actionId,
        payload: { kind: input.kind, target: input.target, invalidated, ...counts } });
      return { ok: true as const, actionId, invalidated, counts, files };
    });
  } catch (err) {
    const why = refusal(err);
    if (why !== null) return { ok: false, error: why };
    throw err;
  }
}
