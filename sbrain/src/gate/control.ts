// The owner's revocation surface on the gate's side (M3, issue #31; SECURITY.md §9.5 "Revocation", C-14, D-71; as
// built: D-195, D-197). Every function is audited and takes effect at the next check of the object it revokes:
//
//   revokeSession(id)     the session and every session below it (its consult callees): their tokens stop working at
//                         the metering proxy and the gate's MCP endpoint at once, and an approved action proposed
//                         under one of them never executes (the outbox re-evaluates the proposing session, §9.6)
//   revokeTree(id)        the same for a whole case tree (gateway.ts)
//   revokeApproval(id)    gateway.ts: nothing that approval authorized and not yet started executes
//   revokeSource(id)      the source stops being ingested: normalize drops its raw rows, the connector stops
//   setTelegramLock()     nothing is decided from Telegram any more; approvals given there and not yet started are
//                         revoked; cards go out as pointer lines without content. Cleared from the CLI only.
//
// The agent pause (`sbrain agent pause`) is an orch-owned DB override (agents.status): src/orch/control.ts.

import type { Db, Sql } from '../core/db.js';
import { audit, invalidateProposal } from './gateway.js';

/** Revokes a session and its descendants (parent chain). Returns how many sessions were revoked now. */
export async function revokeSession(sql: Sql, sessionId: string, actor: string): Promise<number> {
  return sql.begin(async (tx) => {
    const rows = await tx<{ id: string }[]>`
      WITH RECURSIVE sub AS (
        SELECT id FROM sessions WHERE id = ${sessionId}
        UNION SELECT s.id FROM sessions s JOIN sub ON s.parent_id = sub.id)
      UPDATE sessions SET revoked_at = now() WHERE id IN (SELECT id FROM sub) AND revoked_at IS NULL RETURNING id`;
    await audit(tx, { actor, event: 'session.revoke', ref: sessionId, payload: { count: rows.length } });
    return rows.length;
  });
}

export type RevokeSourceResult = { ok: true; connector: string; wasStatus: string } | { ok: false; reason: 'not_found' | 'already_revoked' };

/**
 * Revokes a source (§7.2): `sources.status = revoked`. Orch's normalize already drops raw rows of a revoked source;
 * a running connector notices within its status poll and stops (src/conn/main.ts). Destroying the credential and
 * revoking it at the provider are the caller's (the CLI deletes the files it knows; provider-side is manual).
 */
export async function revokeSource(sql: Sql, sourceId: string, actor: string): Promise<RevokeSourceResult> {
  return sql.begin(async (tx) => {
    const [s] = await tx<{ connector: string; status: string }[]>`SELECT connector, status FROM sources WHERE id = ${sourceId} FOR UPDATE`;
    if (!s) return { ok: false, reason: 'not_found' };
    if (s.status === 'revoked') return { ok: false, reason: 'already_revoked' };
    await tx`UPDATE sources SET status = 'revoked' WHERE id = ${sourceId}`;
    await audit(tx, { actor, event: 'source.revoke', payload: { source: sourceId, connector: s.connector, was: s.status } });
    return { ok: true, connector: s.connector, wasStatus: s.status };
  });
}

/** Whether the Telegram channel is locked. An unreadable flag counts as locked (fail closed). */
export async function telegramLocked(sql: Db): Promise<boolean> {
  try {
    const [r] = await sql<{ locked: boolean | null }[]>`
      SELECT (value->>'locked')::boolean AS locked FROM system_flags WHERE key = 'telegram_lock'`;
    return r?.locked === true;
  } catch {
    return true;
  }
}

/**
 * Locks the Telegram channel (`sbrain telegram lock`, D-197): approve-nothing, pointer-only. Every approval given
 * from Telegram whose bundle still has a member that has not started is revoked (the case goes back to recheck,
 * like after a halt). Returns the invalidated proposal ids.
 */
export async function setTelegramLock(sql: Sql, input: { actor: string; reason?: string | null }): Promise<{ revoked: string[] }> {
  return sql.begin(async (tx) => {
    const value = { locked: true, at: new Date().toISOString(), reason: (input.reason ?? '').slice(0, 200) || null };
    await tx`
      INSERT INTO system_flags (key, value, updated_by) VALUES ('telegram_lock', ${tx.json(value)}, ${input.actor})
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`;
    const rows = await tx<{ id: string }[]>`
      SELECT p.id FROM proposals p JOIN approvals ap ON ap.proposal_id = p.id AND ap.revoked_at IS NULL
      WHERE p.status = 'approved' AND ap.channel = 'telegram'
        AND EXISTS (SELECT 1 FROM actions a WHERE a.proposal_id = p.id AND a.status = 'approved')
      ORDER BY p.id FOR UPDATE OF p`;
    for (const r of rows) await invalidateProposal(tx, r.id, 'telegram_locked');
    await audit(tx, { actor: input.actor, event: 'telegram.lock', payload: { revoked: rows.length } });
    return { revoked: rows.map((r) => r.id) };
  });
}

/** Unlocks Telegram. The CLI is the only caller (the cockpit has no path to it). */
export async function clearTelegramLock(sql: Sql, input: { actor: string }): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`
      INSERT INTO system_flags (key, value, updated_by) VALUES ('telegram_lock', ${tx.json({ locked: false })}, ${input.actor})
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`;
    await audit(tx, { actor: input.actor, event: 'telegram.unlock', payload: null });
  });
}

/**
 * Cancels a case's consult requests that never got an answer (open, or timed out with no reply yet): a halt killed
 * their Lead (S-halt, D-198), so a reply can't come, and the restart must be able to ask again (a request that is not
 * cancelled counts as a duplicate). Returns how many were cancelled.
 */
export async function cancelCaseConsults(sql: Db, caseId: string, actor: string): Promise<number> {
  const rows = await sql<{ id: string }[]>`
    UPDATE agent_messages SET status = 'cancelled'
    WHERE kind = 'consult.request' AND case_id = ${caseId} AND status IN ('open', 'timed_out') RETURNING id`;
  if (rows.length > 0) await audit(sql, { actor, event: 'consult.cancel', ref: caseId, payload: { count: rows.length } });
  return rows.length;
}
