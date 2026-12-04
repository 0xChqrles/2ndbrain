// The owner's revocation surface on the gate's side (M3, issue #31; ACTIONS.md §9.5 "Revocation", C-14, D-71; as
// built: D-195, D-197). Every function is audited and takes effect at the next check of the object it revokes:
//
//   revokeSession(id)     the session and every session below it (its consult callees): their tokens stop working at
//                         the metering proxy and the gate's MCP endpoint at once, and an approved action proposed
//                         under one of them never executes (the outbox re-evaluates the proposing session, §9.6)
//   revokeTree(id)        the same for a whole case tree (gateway.ts)
//   revokeApproval(id)    gateway.ts: nothing that approval authorized and not yet started executes
//   revokeSource(id)      the source stops being ingested: normalize drops its raw rows, the connector stops
//
// The Telegram lock (D-197) is gone (D-253).
//
// The agent pause (`sbrain agent pause`) is an orch-owned DB override (agents.status): src/orch/control.ts.

import type { Db, Sql } from '../core/db.js';
import { audit } from './gateway.js';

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
