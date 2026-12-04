// The gate's side of the kill switch (SECURITY.md §9.8, D-24, D-59; issue #13). The gate owns `system_flags`
// (D-119), so src/halt/ sets and clears the halt flag only through these functions. The sentinel file is
// written before this runs and is enough on its own: `isHalted` reads the sentinel first and the DB flag second.
//
// setHalt: flag `hard`, NOTIFY sbrain_halt, and every approval whose bundle still has a member that has not
// started is revoked (its proposal is invalidated, so the case goes back to recheck). An approval given before a
// halt therefore never executes after the resume: the owner re-approves on purpose (R6 freeze drill).
// reconcileHalt (M4, D-216): the same, done late by serve when the sentinel is present but the halt never reached
// the DB (it was stopped or unreachable when `sbrain halt` ran).
// clearHalt: flag `none`. Only `sbrain resume --confirm` (CLI) calls it. It records which sentinel it resumes, so the
// reconciler never re-halts during a resume, and revokes itself when the halt never reached the DB (D-216).
//
// setPause / clearPause (M3, issue #31; §9.8 "/pause (soft)", D-196): flag `soft`. A pause starts no new activation
// (orch's worker claims no model task) but leaves the gate working: pending cards can still be approved and their
// actions executed. It never downgrades a hard halt, and clearing it never clears one.

import { existsSync } from 'node:fs';
import type { Db, Sql } from '../core/db.js';
import { audit, invalidateProposal } from './gateway.js';

export const HALT_CHANNEL = 'sbrain_halt';

export interface HaltInput {
  /** Who asked, e.g. `owner:telegram`, `owner:cli`. */
  actor: string;
  /** Free text from the owner, kept short. */
  reason?: string | null;
}

function clip(reason: string | null | undefined): string | null {
  const r = (reason ?? '').replace(/\s+/g, ' ').trim();
  return r === '' ? null : r.slice(0, 200);
}

/** Revokes every approval whose bundle still has a member that has not started. Returns the invalidated proposal ids. */
async function revokeUnstarted(tx: Db): Promise<string[]> {
  const rows = await tx<{ id: string }[]>`
    SELECT p.id FROM proposals p
    WHERE p.status = 'approved'
      AND EXISTS (SELECT 1 FROM actions a WHERE a.proposal_id = p.id AND a.status = 'approved')
    ORDER BY p.id FOR UPDATE OF p`;
  for (const r of rows) await invalidateProposal(tx, r.id, 'halted');
  return rows.map((r) => r.id);
}

async function haltTx(tx: Db, input: HaltInput, extra: Record<string, string | boolean> = {}): Promise<string[]> {
  const reason = clip(input.reason);
  const value = { level: 'hard', reason, at: new Date().toISOString() };
  await tx`
    INSERT INTO system_flags (key, value, updated_by) VALUES ('halt', ${tx.json(value)}, ${input.actor})
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`;
  const revoked = await revokeUnstarted(tx);
  await audit(tx, { actor: input.actor, event: 'system.halt',
    payload: { level: 'hard', revoked: revoked.length, ...(reason === null ? {} : { reason }), ...extra } });
  await tx`SELECT pg_notify(${HALT_CHANNEL}, 'hard')`;
  return revoked;
}

/**
 * Sets the halt flag and revokes every approval with unstarted members. Returns the invalidated proposal ids,
 * including those serve's reconciler revoked for this same halt in the moment between the sentinel and this call
 * (it watches the sentinel `haltAll` writes first): the owner is told what their halt revoked either way.
 */
export async function setHalt(sql: Sql, input: HaltInput): Promise<{ revoked: string[] }> {
  return sql.begin(async (tx) => {
    const [row] = await tx<{ level: string | null; by: string; ids: string[] | null }[]>`
      SELECT value->>'level' AS level, updated_by AS by,
             ARRAY(SELECT jsonb_array_elements_text(coalesce(value->'reconciled_revoked', '[]'::jsonb))) AS ids
      FROM system_flags WHERE key = 'halt' FOR UPDATE`;
    const prior = row?.level === 'hard' && row.by === RECONCILER ? row.ids ?? [] : [];
    return { revoked: [...prior, ...await haltTx(tx, input)] };
  });
}

/** The actor serve's reconciler writes the flag as (src/halt/reconcile.ts). */
export const RECONCILER = 'system:halt-sentinel';

/**
 * The halt reached the sentinel but not the DB (D-216): serve calls this while the sentinel is present, until it
 * succeeds. It does what setHalt would have done (flag `hard`, approvals with unstarted members revoked), so the
 * DB says what the sentinel says. A no-op when the flag is already `hard`, or when `clearHalt` has just resumed this
 * very sentinel (`sentinelHash`, see sentinelHash in src/halt/sentinel.ts): resume clears the flag first and the
 * sentinel last, and the gap between the two must not re-halt.
 */
export async function reconcileHalt(sql: Sql, input: HaltInput & { sentinelHash: string }): Promise<{ changed: boolean; revoked: string[] }> {
  return sql.begin(async (tx) => {
    const [row] = await tx<{ level: string | null; resumed: string | null }[]>`
      SELECT value->>'level' AS level, value->>'resumed_sentinel' AS resumed FROM system_flags WHERE key = 'halt' FOR UPDATE`;
    if (row?.level === 'hard' || (row !== undefined && row.resumed === input.sentinelHash)) return { changed: false, revoked: [] };
    const revoked = await haltTx(tx, input, { reconciled: true });
    // Kept on the flag so a `setHalt` racing this one (the same halt) can report them (D-238).
    await tx`UPDATE system_flags SET value = value || jsonb_build_object('reconciled_revoked', ${tx.json(revoked)}::jsonb) WHERE key = 'halt'`;
    return { changed: true, revoked };
  });
}

/**
 * Clears the halt flag (resume). The sentinel file is the caller's to remove, after this succeeds. `sentinelHash` is
 * the hash of the sentinel being resumed (null when none is present): it is stored with the flag so serve's
 * reconciler leaves this resume alone, and when the flag is not `hard` (the halt never reached the DB and no serve
 * reconciled it) the approvals with unstarted members are revoked here first (R6, D-216).
 */
export async function clearHalt(sql: Sql, input: HaltInput & { sentinelHash?: string | null }): Promise<{ revoked: string[] }> {
  const reason = clip(input.reason);
  const hash = input.sentinelHash ?? null;
  return sql.begin(async (tx) => {
    const [row] = await tx<{ level: string | null }[]>`SELECT value->>'level' AS level FROM system_flags WHERE key = 'halt' FOR UPDATE`;
    const revoked = hash !== null && row?.level !== 'hard' ? await revokeUnstarted(tx) : [];
    const value = hash === null ? { level: 'none' } : { level: 'none', resumed_sentinel: hash };
    await tx`
      INSERT INTO system_flags (key, value, updated_by) VALUES ('halt', ${tx.json(value)}, ${input.actor})
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`;
    const payload = { ...(reason === null ? {} : { reason }), ...(revoked.length > 0 ? { revoked: revoked.length } : {}) };
    await audit(tx, { actor: input.actor, event: 'system.resume', payload: Object.keys(payload).length === 0 ? null : payload });
    await tx`SELECT pg_notify(${HALT_CHANNEL}, 'none')`;
    return { revoked };
  });
}

/** The DB flag's level (`none`, `soft`, `hard`), or null when the row is missing. */
export async function haltFlag(sql: Sql): Promise<{ level: string | null; reason: string | null } | null> {
  const [row] = await sql<{ level: string | null; reason: string | null }[]>`
    SELECT value->>'level' AS level, value->>'reason' AS reason FROM system_flags WHERE key = 'halt'`;
  return row ?? null;
}

export type PauseResult = { ok: true } | { ok: false; reason: 'halted' | 'not_paused' | 'already_paused' };

/** Sets the soft pause (`/pause`, `sbrain pause`). Refused while hard-halted: the halt is stronger. */
export async function setPause(sql: Sql, input: HaltInput): Promise<PauseResult> {
  const reason = clip(input.reason);
  return sql.begin(async (tx) => {
    const [row] = await tx<{ level: string | null }[]>`SELECT value->>'level' AS level FROM system_flags WHERE key = 'halt' FOR UPDATE`;
    if (row?.level === 'soft') return { ok: false, reason: 'already_paused' };
    if (row !== undefined && row.level !== 'none') return { ok: false, reason: 'halted' };
    const value = { level: 'soft', reason, at: new Date().toISOString() };
    await tx`
      INSERT INTO system_flags (key, value, updated_by) VALUES ('halt', ${tx.json(value)}, ${input.actor})
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`;
    await audit(tx, { actor: input.actor, event: 'system.pause', payload: reason === null ? null : { reason } });
    return { ok: true };
  });
}

/** Ends a soft pause (`/unpause`, `sbrain unpause`). A hard halt is left alone: only `resume --confirm` clears it. */
export async function clearPause(sql: Sql, input: HaltInput): Promise<PauseResult> {
  return sql.begin(async (tx) => {
    const [row] = await tx<{ level: string | null }[]>`SELECT value->>'level' AS level FROM system_flags WHERE key = 'halt' FOR UPDATE`;
    if (row?.level !== 'soft') return { ok: false, reason: row?.level === 'none' ? 'not_paused' : 'halted' };
    await tx`UPDATE system_flags SET value = ${tx.json({ level: 'none' })}, updated_by = ${input.actor}, updated_at = now()
             WHERE key = 'halt'`;
    await audit(tx, { actor: input.actor, event: 'system.unpause', payload: null });
    return { ok: true };
  });
}

/** `hard` (halted: the sentinel, the flag, or an unreadable/missing flag), `soft` (paused) or `none`. */
export async function controlLevel(sql: Sql, sentinel?: string): Promise<'hard' | 'soft' | 'none'> {
  if (sentinel !== undefined && existsSync(sentinel)) return 'hard';
  try {
    const [row] = await sql<{ level: string | null }[]>`SELECT value->>'level' AS level FROM system_flags WHERE key = 'halt'`;
    return row?.level === 'none' ? 'none' : row?.level === 'soft' ? 'soft' : 'hard';
  } catch {
    return 'hard';
  }
}
