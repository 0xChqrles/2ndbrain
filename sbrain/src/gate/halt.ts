// The gate's side of the kill switch (ACTIONS.md §9.8, D-24, D-59; issue #13). The gate owns `system_flags`
// (D-119), so src/halt/ sets and clears the halt flag only through these functions. The sentinel file is
// written before this runs and is enough on its own: `isHalted` reads the sentinel first and the DB flag second.
//
// setHalt: flag `hard`, NOTIFY sbrain_halt, and every approved bundle that still has a member not started is stopped:
// its queued members are cancelled (`cancelled:halted`) (plan G6, D-258; the case parking went with the case
// pipeline, D-329). An action queued before a halt therefore never executes after the resume: the owner restarts on
// purpose (R6 freeze drill).
// reconcileHalt (M4, D-216): the same, done late by serve when the sentinel is present but the halt never reached
// the DB (it was stopped or unreachable when `sbrain halt` ran).
// clearHalt: flag `none`. Only `sbrain resume --confirm` (CLI) calls it. It records which sentinel it resumes, so the
// reconciler never re-halts during a resume, and revokes itself when the halt never reached the DB (D-216).
//
// setPause / clearPause (M3, issue #31; §9.8 "/pause (soft)", D-196): flag `soft`. A pause starts no new activation
// (orch's worker claims no model task) but leaves the gate working: queued actions still execute. It never downgrades a hard halt, and clearing it never clears one.
// pauseUntil (D-350): the pause of a live-instance migration, marked `ends_with` <mark> on the flag (an owner's pause
// already on gets the mark), so code clears that pause, and no other, when the work it waited for is done.

import { existsSync } from 'node:fs';
import type { Db, Sql } from '../core/db.js';
import { audit, cancelUnstarted } from './gateway.js';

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

async function haltTx(tx: Db, input: HaltInput, extra: Record<string, string | boolean> = {}): Promise<string[]> {
  const reason = clip(input.reason);
  const value = { level: 'hard', reason, at: new Date().toISOString() };
  await tx`
    INSERT INTO system_flags (key, value, updated_by) VALUES ('halt', ${tx.json(value)}, ${input.actor})
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`;
  const revoked = await cancelUnstarted(tx);
  await audit(tx, { actor: input.actor, event: 'system.halt',
    payload: { level: 'hard', revoked: revoked.length, ...(reason === null ? {} : { reason }), ...extra } });
  await tx`SELECT pg_notify(${HALT_CHANNEL}, 'hard')`;
  return revoked;
}

/**
 * Sets the halt flag and stops every bundle with unstarted members. Returns the invalidated proposal ids,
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
 * succeeds. It does what setHalt would have done (flag `hard`, bundles with unstarted members stopped), so the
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
 * reconciled it) the bundles with unstarted members are stopped here first (R6, D-216).
 */
export async function clearHalt(sql: Sql, input: HaltInput & { sentinelHash?: string | null }): Promise<{ revoked: string[] }> {
  const reason = clip(input.reason);
  const hash = input.sentinelHash ?? null;
  return sql.begin(async (tx) => {
    const [row] = await tx<{ level: string | null }[]>`SELECT value->>'level' AS level FROM system_flags WHERE key = 'halt' FOR UPDATE`;
    const revoked = hash !== null && row?.level !== 'hard' ? await cancelUnstarted(tx) : [];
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

export type PauseResult = { ok: true } | { ok: false; reason: 'halted' | 'not_paused' | 'already_paused' | 'not_marked' };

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

/**
 * Ends a soft pause (`/unpause`, `sbrain unpause`). A hard halt is left alone: only `resume --confirm` clears it.
 * `mark`: only the pause `pauseUntil` marked with it (code ending its own pause, D-350); a pause set again since is kept.
 */
export async function clearPause(sql: Sql, input: HaltInput, mark?: string): Promise<PauseResult> {
  return sql.begin(async (tx) => {
    const [row] = await tx<{ level: string | null; ends: string | null }[]>`
      SELECT value->>'level' AS level, value->>'ends_with' AS ends FROM system_flags WHERE key = 'halt' FOR UPDATE`;
    if (row?.level !== 'soft') return { ok: false, reason: row?.level === 'none' ? 'not_paused' : 'halted' };
    if (mark !== undefined && row.ends !== mark) return { ok: false, reason: 'not_marked' };
    await tx`UPDATE system_flags SET value = ${tx.json({ level: 'none' })}, updated_by = ${input.actor}, updated_at = now()
             WHERE key = 'halt'`;
    await audit(tx, { actor: input.actor, event: 'system.unpause', payload: mark === undefined ? null : { mark } });
    return { ok: true };
  });
}

/**
 * The soft pause of a live-instance migration (D-350), in the caller's transaction: set and marked when nothing is on,
 * marked when the owner's pause is on (it then ends with the work), left alone under a hard halt.
 */
export async function pauseUntil(tx: Db, input: HaltInput & { mark: string }): Promise<'set' | 'marked' | 'halted'> {
  const [row] = await tx<{ level: string | null }[]>`SELECT value->>'level' AS level FROM system_flags WHERE key = 'halt' FOR UPDATE`;
  if (row !== undefined && row.level !== 'none' && row.level !== 'soft') return 'halted';
  const reason = clip(input.reason);
  if (row?.level === 'soft') {
    await tx`UPDATE system_flags SET value = value || ${tx.json({ ends_with: input.mark })}, updated_by = ${input.actor}, updated_at = now()
             WHERE key = 'halt'`;
  } else {
    const value = { level: 'soft', reason, at: new Date().toISOString(), ends_with: input.mark };
    await tx`
      INSERT INTO system_flags (key, value, updated_by) VALUES ('halt', ${tx.json(value)}, ${input.actor})
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`;
  }
  await audit(tx, { actor: input.actor, event: 'system.pause', payload: { mark: input.mark, ...(reason === null ? {} : { reason }),
    kept: row?.level === 'soft' } });
  return row?.level === 'soft' ? 'marked' : 'set';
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
