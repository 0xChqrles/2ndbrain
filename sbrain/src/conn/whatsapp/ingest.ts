// Raw ingestion for the WhatsApp connector (ARCHITECTURE.md §7.1–7.3; D-368, D-369). Like every connector it only
// INSERTs into raw_inbound (dedup on source + account + external id: the chat JID and the message id) and writes its
// own source_cursors:
//   `wa_state`       the sidecar's connection state, JSON {state, detail?, expire_at?}; its updated_at is when the state
//                    last changed (status line and alerts, ops/alerts.ts)
//   `wa_phone_seen`  the last time the owner's phone was seen active, epoch seconds (WhatsApp unlinks a companion after
//                    about 14 days without the phone online; alert 2 at 10 days)
// Normalizing is orch's (orch/stages.ts → normalize.ts).

import { z } from 'zod';
import type { Db, Sql } from '../../core/db.js';
import { externalId, Jid, RawWhatsApp } from './raw.js';

export interface WhatsAppSource {
  id: string;
  /** sources.account_ref: the owner's phone number, digits only (what `sbrain whatsapp login` printed). */
  account: string;
}

/** The source must exist, be a `whatsapp` source and be active (§7.2; `sbrain source add` registers it). */
export async function loadWhatsAppSource(sql: Db, sourceId: string): Promise<WhatsAppSource> {
  const [row] = await sql<{ connector: string; account_ref: string; status: string }[]>`
    SELECT connector, account_ref, status FROM sources WHERE id = ${sourceId}`;
  if (!row) throw new Error(`source ${sourceId}: not found`);
  if (row.connector !== 'whatsapp') throw new Error(`source ${sourceId}: not a whatsapp source`);
  if (row.status !== 'active') throw new Error(`source ${sourceId}: ${row.status}`);
  return { id: sourceId, account: row.account_ref.replace(/^\+/, '') };
}

// ─────────────────────────────── the sidecar's lines ───────────────────────────────

export const SidecarState = z.enum(['connecting', 'connected', 'disconnected', 'unpaired', 'logged_out', 'replaced', 'temp_ban',
  'outdated', 'busy']);
export type SidecarState = z.infer<typeof SidecarState>;

/** Every line `sbrain-whatsapp run` writes on stdout (sbrain/sidecars/whatsapp/wire.go, run.go). */
export const SidecarLine = z.discriminatedUnion('t', [
  z.object({ t: z.literal('state'), state: SidecarState, detail: z.string().optional(), expire_s: z.number().int().optional() }),
  z.object({ t: z.literal('me'), jid: Jid, number: z.string().regex(/^\d{5,20}$/), push_name: z.string().optional() }),
  z.object({ t: z.literal('phone'), ts: z.number().int().nonnegative() }),
  z.object({ t: z.literal('history'), type: z.string(), chunk: z.number().int(), progress: z.number().int(),
    conversations: z.number().int(), messages: z.number().int(), skipped: z.number().int() }),
  z.object({ t: z.literal('flush'), seq: z.number().int().positive() }),
  // A `msg` line is validated record by record when stored (storeRecords): one bad record never loses its batch.
  z.looseObject({ t: z.literal('msg') }),
]);
export type SidecarLine = z.infer<typeof SidecarLine>;

/** Parses one stdout line; null for anything that is not a known line (logged by the caller, never fatal). */
export function parseLine(line: string): SidecarLine | null {
  let j: unknown;
  try {
    j = JSON.parse(line);
  } catch {
    return null;
  }
  const r = SidecarLine.safeParse(j);
  return r.success ? r.data : null;
}

// ─────────────────────────────── storing ───────────────────────────────

export interface StoreResult {
  stored: number;
  duplicates: number;
  /** Not a valid record, or another account's. */
  skipped: number;
}

/**
 * Stores one batch (the `msg` lines before a `flush`) in one transaction. Records that fail validation are skipped
 * (counted), never fatal: the batch is acknowledged so WhatsApp does not deliver it again forever. Throws on a
 * database error (the caller does not acknowledge; the server delivers the batch again).
 */
export async function storeRecords(sql: Sql, src: WhatsAppSource, lines: readonly Record<string, unknown>[]): Promise<StoreResult> {
  const result: StoreResult = { stored: 0, duplicates: 0, skipped: 0 };
  const rows: RawWhatsApp[] = [];
  for (const line of lines) {
    const { t: _t, ...rest } = line;
    const parsed = RawWhatsApp.safeParse(rest);
    if (!parsed.success || parsed.data.owner !== src.account) {
      result.skipped++;
      continue;
    }
    rows.push(parsed.data);
  }
  if (rows.length === 0) return result;
  await sql.begin(async (tx) => {
    for (const raw of rows) {
      const ins = await tx<{ id: string }[]>`
        INSERT INTO raw_inbound (source_id, account, external_id, payload)
        VALUES (${src.id}, ${src.account}, ${externalId(raw)}, ${tx.json(raw as never)})
        ON CONFLICT (source_id, account, external_id) DO NOTHING
        RETURNING id`;
      if (ins.length === 0) result.duplicates++;
      else result.stored++;
    }
  });
  return result;
}

// ─────────────────────────────── cursors ───────────────────────────────

export const STATE_CURSOR = 'wa_state';
export const PHONE_CURSOR = 'wa_phone_seen';

export interface StoredState {
  state: SidecarState | 'wrong_account';
  detail?: string;
  /** A temporary ban's end, as WhatsApp announced it (ISO). */
  expire_at?: string;
}

/**
 * Records the connection state. The row's updated_at moves only when the state changes, so it reads "since when";
 * the detail (a retry delay, a reason) is refreshed in place.
 */
export async function writeState(sql: Db, sourceId: string, s: StoredState): Promise<void> {
  const value = JSON.stringify(s);
  await sql`
    INSERT INTO source_cursors (source_id, cursor_key, value, updated_at) VALUES (${sourceId}, ${STATE_CURSOR}, ${value}, now())
    ON CONFLICT (source_id, cursor_key) DO UPDATE SET value = EXCLUDED.value,
      updated_at = CASE WHEN source_cursors.value::jsonb->>'state' IS DISTINCT FROM EXCLUDED.value::jsonb->>'state'
                        THEN now() ELSE source_cursors.updated_at END`;
}

export async function readState(sql: Db, sourceId: string): Promise<(StoredState & { since: Date }) | null> {
  const [r] = await sql<{ value: string; updated_at: Date }[]>`
    SELECT value, updated_at FROM source_cursors WHERE source_id = ${sourceId} AND cursor_key = ${STATE_CURSOR}`;
  if (!r) return null;
  try {
    return { ...(JSON.parse(r.value) as StoredState), since: r.updated_at };
  } catch {
    return null;
  }
}

/** The owner's phone was seen at `ts` (epoch seconds); the cursor only moves forward. */
export async function phoneSeen(sql: Db, sourceId: string, ts: number): Promise<void> {
  await sql`
    INSERT INTO source_cursors (source_id, cursor_key, value, updated_at) VALUES (${sourceId}, ${PHONE_CURSOR}, ${String(ts)}, now())
    ON CONFLICT (source_id, cursor_key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
    WHERE source_cursors.value::bigint < EXCLUDED.value::bigint`;
}
