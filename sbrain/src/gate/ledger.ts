// The ledger and the correction walk (life-context design §3.2, §3.5; MEMORY §8.10; D-373, D-377 to D-379). Code owns
// the mechanics, agents the judgment (design §0.2):
//
//   derived_from   what each derived item rests on: `source` rows name raw items (events, the owner's turns, documents),
//                  `basis` rows name other derived items (claims, tasks, knowledge file sections). Written by `record`
//                  (gate/record.ts) and, for the citations in knowledge/ files, by the indexer (orch/knowledge.ts).
//   reviseItem     an item changed under a cause: every current item reachable from it through the ledger is suspect at
//                  once, in the same transaction (one statement, migrations/0049 ledger_revise), and the homes of its
//                  direct dependents are queued for a recheck.
//   keepItem       a recheck found an item still sound: its flag is cleared and the walk stops there (early cutoff).
//   rechecks       the queue, one row per (home, cause): enqueue only in step 1; the handlers (a conversation's reader,
//                  the day pass, a curator run, the ticket sync) come with the steps that build them (§6 rows 4 to 6).
//
// A suspect flag is information for whoever reads the item next: nothing is refused or held because of it.

import type { Db } from '../core/db.js';

export const LEDGER_ITEM_KINDS = ['claim', 'task', 'file', 'action'] as const;
export type LedgerItemKind = (typeof LEDGER_ITEM_KINDS)[number];
export const LEDGER_ON_KINDS = ['event', 'message', 'doc', 'claim', 'task', 'file', 'owner_act'] as const;
export type LedgerOnKind = (typeof LEDGER_ON_KINDS)[number];

export interface LedgerItem {
  kind: LedgerItemKind;
  id: string;
}

export interface LedgerRow {
  on_kind: LedgerOnKind;
  on_id: string;
  role: 'source' | 'basis';
}

/** Writes an item's ledger rows (idempotent: the same row twice is one row). */
export async function addLedgerRows(tx: Db, item: LedgerItem, rows: readonly LedgerRow[], runId: string | null): Promise<void> {
  for (const r of rows) {
    await tx`
      INSERT INTO derived_from (item_kind, item_id, on_kind, on_id, role, run_id)
      VALUES (${item.kind}, ${item.id}, ${r.on_kind}, ${r.on_id}, ${r.role}, ${runId})
      ON CONFLICT DO NOTHING`;
  }
}

/** Copies an item's ledger rows of one role to another (a claim's new version that keeps that support). */
export async function copyLedgerRows(tx: Db, from: LedgerItem, to: LedgerItem, role: 'source' | 'basis'): Promise<void> {
  await tx`
    INSERT INTO derived_from (item_kind, item_id, on_kind, on_id, role, run_id)
    SELECT ${to.kind}, ${to.id}, on_kind, on_id, role, run_id FROM derived_from
    WHERE item_kind = ${from.kind} AND item_id = ${from.id} AND role = ${role} AND NOT (on_kind = ${to.kind} AND on_id = ${to.id})
    ON CONFLICT DO NOTHING`;
}

/** A new cause: one revision of the memory, under which its walk runs. */
export async function newCause(tx: Db): Promise<string> {
  const [r] = await tx<{ id: string }[]>`SELECT uuidv7()::text AS id`;
  if (!r) throw new Error('uuidv7 returned nothing');
  return r.id;
}

export type ItemChange = 'revised' | 'retracted' | 'forgotten';

/**
 * `item` changed under `cause` (revised: `newId` is a claim's new version; retracted; forgotten). Logs it and marks
 * suspect every current item that rests on it, directly or not; queues the homes of its direct dependents. Returns the
 * number of items marked.
 */
export async function reviseItem(tx: Db, input: { item: { kind: string; id: string }; change: ItemChange; cause: string;
  actor: string; newId?: string | null; runId?: string | null; why?: string | null }): Promise<number> {
  const [r] = await tx<{ n: number }[]>`
    SELECT ledger_revise(${input.item.kind}, ${input.item.id}, ${input.newId ?? null}, ${input.change}, ${input.cause},
                         ${input.actor}, ${input.runId ?? null}, ${input.why ?? null}) AS n`;
  return r?.n ?? 0;
}

/**
 * A recheck kept `item` under `cause`: its flag is cleared and what was suspect only through it is cut. Returns the
 * number of items cut, or null when the item was not suspect under that cause.
 */
export async function keepItem(tx: Db, input: { item: LedgerItem; cause: string; actor: string; runId?: string | null;
  why?: string | null }): Promise<number | null> {
  const [r] = await tx<{ n: number }[]>`
    SELECT ledger_keep(${input.item.kind}, ${input.item.id}, ${input.cause}, ${input.actor}, ${input.runId ?? null},
                       ${input.why ?? null}) AS n`;
  const n = r?.n ?? -1;
  return n < 0 ? null : n;
}

export interface SuspectFlag {
  cause: string;
  home: string;
  since: Date;
}

/** The open suspect flags of an item (none: it is sound as far as the ledger knows). */
export async function suspectFlags(sql: Db, item: LedgerItem): Promise<SuspectFlag[]> {
  return sql<SuspectFlag[]>`
    SELECT cause::text, home, since FROM suspects WHERE item_kind = ${item.kind} AND item_id = ${item.id} AND outcome IS NULL
    ORDER BY since, cause`;
}

export interface Recheck {
  home: string;
  cause: string;
  enqueuedAt: Date;
}

/** The rechecks waiting for a handler, oldest first. */
export async function pendingRechecks(sql: Db): Promise<Recheck[]> {
  return sql<Recheck[]>`
    SELECT home, cause::text, enqueued_at AS "enqueuedAt" FROM recheck_queue WHERE done_at IS NULL ORDER BY enqueued_at, home, cause`;
}

/** What a recheck of (home, cause) is given: the items of that home still suspect under that cause. */
export async function recheckItems(sql: Db, home: string, cause: string): Promise<LedgerItem[]> {
  return sql<LedgerItem[]>`
    SELECT item_kind AS kind, item_id AS id FROM suspects WHERE home = ${home} AND cause = ${cause} AND outcome IS NULL
    ORDER BY since, item_kind, item_id`;
}

/**
 * A recheck of (home, cause) ran. It leaves the queue when nothing of its home is suspect under the cause any more;
 * otherwise (an item it left, or one a revision during the run made suspect again) it stays queued, at the back. A later
 * change under the cause re-opens a finished one. Returns whether it left the queue.
 */
export async function recheckDone(tx: Db, home: string, cause: string): Promise<boolean> {
  const [r] = await tx<{ done: boolean }[]>`
    UPDATE recheck_queue q SET
      done_at = CASE WHEN open.n = 0 THEN now() END,
      enqueued_at = CASE WHEN open.n = 0 THEN q.enqueued_at ELSE clock_timestamp() END
    FROM (SELECT count(*)::int AS n FROM suspects WHERE home = ${home} AND cause = ${cause} AND outcome IS NULL) open
    WHERE q.home = ${home} AND q.cause = ${cause} AND q.done_at IS NULL
    RETURNING q.done_at IS NOT NULL AS done`;
  return r?.done ?? true;
}
