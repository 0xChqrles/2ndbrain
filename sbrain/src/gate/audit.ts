// Audit chain verification and head export (SECURITY.md §9.12; issue #20; D-125). Read-only: nothing here writes.
//
// The chain is built by the `audit_chain` trigger (0002_core.sql): each row's hash covers the previous row's hash
// and the row itself. Verification walks the rows in seq order and checks both, recomputing each row's hash with
// `audit_row_hash()`, so it catches a superuser who bypassed the triggers to edit, insert or delete a row. Seq
// gaps alone are legitimate (a rolled-back writer burns a sequence value); a deleted row shows up as a broken link.
// A consistent rewrite of the whole tail, or a truncated tail, only shows against an anchor exported earlier and
// kept off-box: pass it as `anchor`.

import type { Sql } from '../core/db.js';

export interface AuditHead {
  seq: number;
  hash: string; // hex
  at: string; // ISO 8601
}

export type AuditBreak = 'prev_hash' | 'hash' | 'anchor_missing' | 'anchor_mismatch';

export interface AuditVerifyResult {
  ok: boolean;
  rows: number;
  head: AuditHead | null;
  /** First row that fails, and how. */
  broken: { seq: number; reason: AuditBreak } | null;
}

const GENESIS = Buffer.alloc(32);

interface Row {
  seq: string;
  at: Date;
  prev_hash: Buffer;
  hash: Buffer;
  recomputed: Buffer;
}

export async function verifyAuditChain(sql: Sql, opts: { anchor?: { seq: number; hash: string }; batch?: number } = {})
  : Promise<AuditVerifyResult> {
  const batch = opts.batch ?? 1000;
  // One read-only snapshot for the whole walk, so rows appended meanwhile can't make it inconsistent.
  return sql.begin('isolation level repeatable read read only', async (tx) => {
    let prev: Buffer = GENESIS;
    let last = -1n;
    let rows = 0;
    let head: AuditHead | null = null;
    let anchorSeen = false;
    for (;;) {
      const page = await tx<Row[]>`
        SELECT seq::text AS seq, at, prev_hash, hash,
               audit_row_hash(prev_hash, seq, at, actor, session_id, event, ref, payload_hash, payload) AS recomputed
        FROM audit_log WHERE seq > ${last.toString()}::bigint ORDER BY audit_log.seq LIMIT ${batch}`;
      for (const r of page) {
        const seq = Number(r.seq);
        if (!r.prev_hash.equals(prev)) return { ok: false, rows, head, broken: { seq, reason: 'prev_hash' } };
        if (!r.hash.equals(r.recomputed)) return { ok: false, rows, head, broken: { seq, reason: 'hash' } };
        if (opts.anchor && seq === opts.anchor.seq) {
          anchorSeen = true;
          if (r.hash.toString('hex') !== opts.anchor.hash.toLowerCase()) {
            return { ok: false, rows, head, broken: { seq, reason: 'anchor_mismatch' } };
          }
        }
        prev = r.hash;
        rows++;
        head = { seq, hash: r.hash.toString('hex'), at: r.at.toISOString() };
      }
      if (page.length < batch) break;
      last = BigInt(page[page.length - 1]?.seq ?? '0');
    }
    if (opts.anchor && !anchorSeen) return { ok: false, rows, head, broken: { seq: opts.anchor.seq, reason: 'anchor_missing' } };
    return { ok: true, rows, head, broken: null };
  });
}

/**
 * The chain head as of `asOf` (default: now): the value to anchor off-box once a day (§9.12). Posting it to the
 * System topic and storing it elsewhere is M4; this only produces it.
 */
export async function auditHead(sql: Sql, asOf?: Date): Promise<AuditHead | null> {
  const [r] = await sql<{ seq: string; hash: Buffer; at: Date }[]>`
    SELECT seq::text AS seq, hash, at FROM audit_log
    WHERE ${asOf ?? null}::timestamptz IS NULL OR at <= ${asOf ?? null}::timestamptz
    ORDER BY audit_log.seq DESC LIMIT 1`;
  return r ? { seq: Number(r.seq), hash: r.hash.toString('hex'), at: r.at.toISOString() } : null;
}
