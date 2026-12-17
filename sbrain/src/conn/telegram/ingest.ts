// Raw ingestion for the Telegram connector (ARCHITECTURE.md §7.1–7.3; D-127, D-128; issue #54). The connector only
// INSERTs into raw_inbound (dedup on source + account + external id), attachments, and its own source_cursors:
//   `pts`          the common update box state, JSON {pts, qts, date}, advanced by the getDifference sweep;
//   `msg:<peer>`   the newest message id swept from one chat's history.
// Live updates never move a cursor, so whatever arrived while disconnected is always swept. Normalizing is orch's.

import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import type { Db, Sql } from '../../core/db.js';
import type { Logger } from '../../core/log.js';
import { insertAttachments, maxBytesFromScope, prepareAttachments, type PreparedAttachment } from '../attachments.js';
import type { TelegramApi, TgItem, TgState } from './api.js';
import { externalId, RawTelegram } from './raw.js';
import type { TgChat } from './shape.js';

export const TelegramScope = z.looseObject({
  /** Chats never read, whatever their kind (marked ids). */
  exclude: z.array(z.string()).default([]),
  attachments_max_bytes: z.number().int().nonnegative().optional(),
});
export type TelegramScope = z.infer<typeof TelegramScope>;

export interface TelegramSource {
  id: string;
  /** sources.account_ref: the owner's Telegram user id. */
  account: string;
  scope: TelegramScope;
  /** Where attachments go (D-128); null: files are not downloaded. */
  files: { dataDir: string; maxBytes: number } | null;
}

/** Every chat the account sees (private chats, groups, broadcast channels: D-321), except the ones the owner excluded. */
export function inScope(scope: TelegramScope, chat: TgChat): boolean {
  return !scope.exclude.includes(chat.peer);
}

/**
 * The source must exist, be a `telegram_user` source and be active (§7.2; `sbrain source add` registers it), and the
 * session must belong to the account the row names. No direction check (D-239, plan T3).
 */
export async function loadTelegramSource(sql: Db, sourceId: string, ownerId: string, dataDir: string | null): Promise<TelegramSource> {
  const [row] = await sql<{ connector: string; account_ref: string; status: string; scope: unknown }[]>`
    SELECT connector, account_ref, status, scope FROM sources WHERE id = ${sourceId}`;
  if (!row) throw new Error(`source ${sourceId}: not found`);
  if (row.connector !== 'telegram_user') throw new Error(`source ${sourceId}: not a telegram_user source`);
  if (row.status !== 'active') throw new Error(`source ${sourceId}: ${row.status}`);
  if (row.account_ref !== ownerId) throw new Error(`source ${sourceId}: session belongs to another account`);
  const scope = TelegramScope.parse(row.scope ?? {});
  return { id: sourceId, account: ownerId, scope,
    files: dataDir === null ? null : { dataDir, maxBytes: maxBytesFromScope(scope) } };
}

export interface StoreResult {
  stored: number;
  duplicates: number;
  /** Out of scope, or not a message the connector stores. */
  skipped: number;
}

/**
 * Stores items (files downloaded first, outside the transaction), and moves `cursor` in the same transaction when
 * given. Throws on a database error.
 */
export async function storeItems(sql: Sql, src: TelegramSource, items: readonly TgItem[], via: RawTelegram['via'],
  cursor?: { key: string; value: string; monotonic: boolean }): Promise<StoreResult> {
  const result: StoreResult = { stored: 0, duplicates: 0, skipped: 0 };
  const rows: { raw: RawTelegram; prepared: PreparedAttachment[] }[] = [];
  for (const it of items) {
    const parsed = inScope(src.scope, it.chat)
      ? RawTelegram.safeParse({ v: 1, via, owner_id: src.account, chat: it.chat, message: it.message,
        ...(it.senderBot === true ? { sender_bot: true } : {}), ...(it.senderPhone ? { sender_phone: it.senderPhone } : {}),
        ...(it.senderName !== undefined ? { sender_name: it.senderName } : {}) })
      : null;
    if (!parsed?.success) {
      result.skipped++;
      continue;
    }
    const raw = parsed.data;
    let prepared: PreparedAttachment[] = [];
    if (src.files && it.attachments.length > 0) {
      // A caption imported without media still needs its files on the regular sweep.
      const [seen] = await sql`SELECT 1 FROM raw_inbound r
        WHERE source_id = ${src.id} AND account = ${src.account} AND external_id = ${externalId(raw.message)}
          AND (NOT (payload ? 'message') OR EXISTS (SELECT 1 FROM attachments a WHERE a.raw_id=r.id))`;
      if (!seen) prepared = await prepareAttachments(sql, src.id, it.attachments, src.files);
    }
    rows.push({ raw, prepared });
  }
  if (rows.length === 0 && !cursor) return result;
  await sql.begin(async (tx) => {
    for (const { raw, prepared } of rows) {
      const ins = await tx<{ id: string }[]>`
        INSERT INTO raw_inbound (source_id, account, external_id, payload)
        VALUES (${src.id}, ${src.account}, ${externalId(raw.message)}, ${tx.json(raw as never)})
        ON CONFLICT (source_id, account, external_id) DO NOTHING
        RETURNING id`;
      const id = ins[0]?.id;
      if (id === undefined) {
        if (prepared.length) {
          const [prior] = await tx<{ id: string }[]>`SELECT id FROM raw_inbound
            WHERE source_id=${src.id} AND account=${src.account} AND external_id=${externalId(raw.message)}
              AND payload ? 'message' FOR UPDATE`;
          if (prior && !(await tx`SELECT 1 FROM attachments WHERE raw_id=${prior.id} LIMIT 1`).length) {
            await insertAttachments(tx, prior.id, src.id, prepared);
          }
        }
        result.duplicates++;
        continue;
      }
      await insertAttachments(tx, id, src.id, prepared);
      result.stored++;
    }
    if (cursor) await writeCursor(tx, src.id, cursor);
  });
  return result;
}

async function writeCursor(tx: Db, sourceId: string, c: { key: string; value: string; monotonic: boolean }): Promise<void> {
  if (c.monotonic) {
    await tx`
      INSERT INTO source_cursors (source_id, cursor_key, value, updated_at)
      VALUES (${sourceId}, ${c.key}, ${c.value}, now())
      ON CONFLICT (source_id, cursor_key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
      WHERE source_cursors.value::bigint < EXCLUDED.value::bigint`;
  } else {
    await tx`
      INSERT INTO source_cursors (source_id, cursor_key, value, updated_at)
      VALUES (${sourceId}, ${c.key}, ${c.value}, now())
      ON CONFLICT (source_id, cursor_key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
  }
}

async function readCursor(sql: Db, sourceId: string, key: string): Promise<string | null> {
  const [row] = await sql<{ value: string }[]>`SELECT value FROM source_cursors WHERE source_id = ${sourceId} AND cursor_key = ${key}`;
  return row?.value ?? null;
}

export const PTS_CURSOR = 'pts';
export const historyCursorKey = (peer: string): string => `msg:${peer}`;
/**
 * `walk:<peer>`: how far an unfinished history read of one chat got, JSON {top, offset, min}: the newest id it saw,
 * the offset its next page starts at, and the `msg:` cursor it reads down to (0: none). Written with each page, so a
 * read cut short (an error, a restart) resumes where it stopped (D-430); ignored once `msg:` has moved past `min`.
 */
export const walkCursorKey = (peer: string): string => `walk:${peer}`;
const Walk = z.strictObject({ top: z.number().int().nonnegative(), offset: z.number().int().positive(), min: z.number().int().nonnegative() });

/** The unfinished read a `walk:` row records, when it reads down to this cursor (`min`); null otherwise. */
function walkOf(text: string | null, cur: number): z.infer<typeof Walk> | null {
  if (text === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null; // an unreadable row: the read starts over, as it did before walk rows existed
  }
  const w = Walk.safeParse(parsed);
  return w.success && w.data.min === cur ? w.data : null;
}

const State = z.strictObject({ pts: z.number().int(), qts: z.number().int(), date: z.number().int() });

/**
 * The reconnect sweep of the common update box (private chats and basic groups): `updates.getDifference` from the
 * stored state until caught up, each page stored with its state in one transaction. The first run only records the
 * current state (the history sweep does the backfill).
 */
export async function sweepDifference(sql: Sql, src: TelegramSource, api: TelegramApi)
  : Promise<StoreResult & { pages: number }> {
  const total = { stored: 0, duplicates: 0, skipped: 0, pages: 0 };
  const cur = await readCursor(sql, src.id, PTS_CURSOR);
  if (cur === null) {
    const st = await api.getState();
    await storeItems(sql, src, [], 'difference', { key: PTS_CURSOR, value: JSON.stringify(st), monotonic: false });
    return total;
  }
  let st: TgState = State.parse(JSON.parse(cur));
  for (;;) { // no page cap (D-321): until Telegram says the difference is final
    total.pages++;
    const d = await api.getDifference(st);
    const r = await storeItems(sql, src, d.items, 'difference', { key: PTS_CURSOR, value: JSON.stringify(d.state), monotonic: false });
    total.stored += r.stored;
    total.duplicates += r.duplicates;
    total.skipped += r.skipped;
    st = d.state;
    if (d.final) break;
  }
  return total;
}

export interface HistorySweepOptions {
  now: Date;
  /** How far back the first sweep of a chat reaches; absent (the default since D-321): the whole history. */
  backfillMs?: number;
  signal?: AbortSignal;
  pageSize?: number; // default 100 (Telegram's maximum)
  /** Each chat that ends incomplete is logged here, by error class or Telegram's code only (D-430). */
  log?: Logger;
  /** Waits out a flood wait (tests); default: an abortable timer. */
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface HistorySweepResult extends StoreResult {
  chats: number;
  /** Chats whose cursor could not advance (an error, or a page that did not move back); retried on the next sweep. */
  incomplete: string[];
  /** Why chats ended incomplete: error class (or `RpcError:<code>`, or `no_progress`) → chats (D-430). */
  errors: Record<string, number>;
}

/**
 * An error's class (and Telegram's error code, mtcute's RpcError `text`), never its message: it can quote content.
 * mtcute's errors leave `name` as 'Error', so the constructor's name says which one (MtPeerNotFoundError, RpcError).
 */
export function errName(err: unknown): string {
  if (!(err instanceof Error)) return 'error';
  const ctor = (err as { constructor?: { name?: unknown } }).constructor?.name;
  const name = err.name !== 'Error' ? err.name : typeof ctor === 'string' && /^\w{1,64}$/.test(ctor) ? ctor : err.name;
  const code = (err as { text?: unknown }).text;
  // mtcute folds the number of a code into %d (FLOOD_WAIT_%d, its `seconds` field).
  return typeof code === 'string' && /^[A-Z0-9_]+(?:%d[A-Z0-9_]*)?$/.test(code) ? `${name}:${code}` : name;
}

/**
 * The seconds of a flood wait, from Telegram's code (mtcute's RpcError `text`: `FLOOD_WAIT_%d` with `seconds`, or the
 * raw `FLOOD_WAIT_30`) or from the message; null when it is not one.
 */
export function floodWaitSeconds(err: unknown): number | null {
  if (err === null || typeof err !== 'object') return null;
  const { text, message, seconds } = err as { text?: unknown; message?: unknown; seconds?: unknown };
  if (typeof text === 'string' && /^FLOOD_(?:PREMIUM_)?WAIT_%d$/.test(text) && typeof seconds === 'number') return seconds;
  for (const s of [text, message]) {
    const m = typeof s === 'string' ? /\bFLOOD_(?:PREMIUM_)?WAIT_(\d+)\b/.exec(s) : null;
    if (m?.[1] !== undefined) return Number(m[1]);
  }
  return null;
}

/**
 * The newest message id a history read stored for every chat of the source, from the external ids (`<peer>:<id>`, an
 * edit `<peer>:<id>:e<date>`) of rows with `via` 'history' (a sweep's pages, or a reader's import under the same
 * source; D-430). A history read stores everything below its newest id down to where it stopped, so starting after
 * it skips nothing newer. Live and getDifference rows never seed: what arrived live has holes (a restart, a channel
 * getDifference does not cover), and seeding from them would skip those holes for good. One GROUP BY.
 */
async function storedTops(sql: Db, sourceId: string): Promise<Map<string, number>> {
  const rows = await sql<{ peer: string; top: string }[]>`
    SELECT split_part(external_id, ':', 1) AS peer, max(split_part(external_id, ':', 2)::bigint)::text AS top
    FROM raw_inbound
    WHERE source_id = ${sourceId} AND external_id ~ '^-?[0-9]+:[0-9]+(:e[0-9]+)?$' AND payload->>'via' = 'history'
    GROUP BY 1`;
  return new Map(rows.map((r) => [r.peer, Number(r.top)]));
}

/**
 * Per-chat history reconciliation: for each chat in scope with messages newer than its `msg:<peer>` cursor, fetch
 * them (`messages.getHistory` with min_id), durably store each page and advance the cursor only with the final page.
 * A repeated page is harmless (D-396). Covers supergroups and channels, which getDifference does not. Known limit: an edit to a message
 * older than the cursor is only seen live or through getDifference.
 *
 * A chat with no cursor but messages a history read stored (an import, an earlier sweep's pages) starts after the
 * newest of them, and that start is written as its cursor before any page is read (D-430): the archive is never walked
 * again over the API. A read cut short resumes from its `walk:` row instead, so the pages it did not reach are still
 * read. A chat with only live rows, or nothing stored, is read from its start (or the backfill window); what is
 * already stored deduplicates.
 */
export async function sweepHistory(sql: Sql, src: TelegramSource, api: TelegramApi, opts: HistorySweepOptions): Promise<HistorySweepResult> {
  const result: HistorySweepResult = { chats: 0, stored: 0, duplicates: 0, skipped: 0, incomplete: [], errors: {} };
  const oldest = opts.backfillMs === undefined ? null : Math.floor((opts.now.getTime() - opts.backfillMs) / 1000);
  const limit = opts.pageSize ?? 100;
  const wait = opts.wait ?? ((ms: number, signal?: AbortSignal) => sleep(ms, undefined, { signal }));
  let tops: Map<string, number> | null = null; // read once, at the first chat without a cursor
  const failed = (d: { chat: TgChat }, why: string): void => {
    result.incomplete.push(d.chat.peer);
    result.errors[why] = (result.errors[why] ?? 0) + 1;
    opts.log?.warn('telegram chat sweep incomplete', { error: why, kind: d.chat.kind });
  };

  for (const d of await api.dialogs()) {
    opts.signal?.throwIfAborted();
    if (!inScope(src.scope, d.chat)) continue;
    result.chats++;
    try {
      const key = historyCursorKey(d.chat.peer);
      const walkKey = walkCursorKey(d.chat.peer);
      const curText = await readCursor(sql, src.id, key);
      let cur = curText === null ? null : Number(curText);
      const walkText = await readCursor(sql, src.id, walkKey);
      const walk = walkOf(walkText, cur ?? 0);
      if (cur === null && walk === null) {
        tops ??= await storedTops(sql, src.id);
        const top = tops.get(d.chat.peer);
        if (top !== undefined) {
          await storeItems(sql, src, [], 'history', { key, value: String(top), monotonic: true });
          cur = top;
        }
      }
      if (cur !== null && d.topMessage <= cur) continue;

      let newest = Math.max(cur ?? 0, walk?.top ?? 0);
      let complete = false;
      let offsetId = walk?.offset ?? 0;
      for (;;) {
        opts.signal?.throwIfAborted();
        const items: TgItem[] = [];
        const before = offsetId;
        let batch: TgItem[];
        try {
          batch = await api.history(d.chat.peer, { minId: cur ?? 0, offsetId, limit });
        } catch (err) {
          // A wait longer than mtcute sleeps internally is also cached across peers.
          // Honour it here, then continue this page instead of failing every later chat.
          const seconds = floodWaitSeconds(err);
          if (seconds === null) throw err;
          await wait(Math.max(1, seconds) * 1000, opts.signal);
          continue;
        }
        let reachedOld = false;
        for (const it of batch) {
          const m = it.message as { id?: unknown; date?: unknown };
          if (typeof m.id !== 'number' || typeof m.date !== 'number') continue;
          newest = Math.max(newest, m.id);
          offsetId = offsetId === 0 ? m.id : Math.min(offsetId, m.id);
          if (cur === null && oldest !== null && m.date < oldest) reachedOld = true; // an owner-set backfill window
          else items.push(it);
        }
        // A short page may be a filtered slice. Finish at the lower bound or an empty page.
        complete = reachedOld || batch.length === 0 || offsetId === (cur ?? 0) + 1;
        opts.signal?.throwIfAborted();
        const r = await storeItems(sql, src, items, 'history', complete
          ? newest > (cur ?? 0) ? { key, value: String(newest), monotonic: true } : undefined
          : offsetId === 0 ? undefined
            : { key: walkKey, value: JSON.stringify({ top: newest, offset: offsetId, min: cur ?? 0 }), monotonic: false });
        result.stored += r.stored;
        result.duplicates += r.duplicates;
        result.skipped += r.skipped;
        if (complete || offsetId === before) break;
      }
      if (!complete) failed(d, 'no_progress'); // a page that did not move back
    } catch (err) {
      opts.signal?.throwIfAborted();
      failed(d, errName(err)); // one bad chat never blocks the others
    }
  }
  return result;
}
