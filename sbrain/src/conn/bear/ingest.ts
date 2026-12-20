// The server side of the Bear source (D-360): `sbrain bear ingest <source>` reads the pusher's NDJSON lines on stdin
// (conn/bear/raw.ts BearLine) and stores them like any connector, in raw_inbound, attachments and its own cursors only.
//
//   note line   one raw row per note version, deduplicated by note id + stamp (sha256 of the note's fields): a resend
//               after a lost connection stores nothing twice. Its version (events.object_version) is the modification
//               time in seconds, raised past the note's last stored version when Bear reports the same second twice
//               (a trash or a restore can leave `modified` unchanged). Attachments are stored with the row, in one
//               transaction (content-addressed files, D-128); a file the pusher shipped before comes without bytes and
//               is found by its key `<note id>/<file name>#<size>`.
//   live line   every note id Bear has (trash and archive included). A note this source stored whose last row is not a
//               deletion and that is missing from it was deleted for good in Bear: one `deleted` row, keyed by the
//               note id and the stamp it ended, so a retry stores it once.
//   cursors     `_last_push` (the batch's sent_at; `sbrain status` shows it) and `_first_run` (information only).
//
// Nothing is sent anywhere; the rows' insert trigger enqueues their normalize jobs (migration 0005).

import { StringDecoder } from 'node:string_decoder';
import type { Readable } from 'node:stream';
import { canonicalJson, sha256, type JsonValue } from '../../core/hash.js';
import type { Db, Sql } from '../../core/db.js';
import { insertAttachments, prepareAttachments, type AttachmentRef } from '../attachments.js';
import { bearExternalId, BearLine, RawBear, type BearFile, type BearNote } from './raw.js';

export interface BearIngestResult {
  notes: number;
  stored: number;
  duplicates: number;
  deleted: number;
  /** Attachment rows written with the new versions. */
  files: number;
  /** Ids in the live list; null when the batch had none (deletions are only found with one). */
  live: number | null;
}

export class BearIngestError extends Error {
  override name = 'BearIngestError';
}

/** The source row the ingest writes for: it must be a Bear source and active. */
async function loadBearSource(sql: Db, sourceId: string): Promise<{ account: string }> {
  const [row] = await sql<{ connector: string; account_ref: string; status: string }[]>`
    SELECT connector, account_ref, status FROM sources WHERE id = ${sourceId}`;
  if (!row) throw new BearIngestError(`source ${sourceId}: not found (sbrain source add ${sourceId} --connector bear --account <label> --domain personal)`);
  if (row.connector !== 'bear') throw new BearIngestError(`source ${sourceId}: not a bear source`);
  if (row.status !== 'active') throw new BearIngestError(`source ${sourceId}: ${row.status}`);
  return { account: row.account_ref };
}

/** The note's stamp: sha256 of its canonical JSON. Any change Bear shows (text, place, tags, title, files) is a new one. */
export function noteStamp(note: BearNote): string {
  return sha256(canonicalJson(note as unknown as JsonValue)).toString('hex');
}

const MIME: Readonly<Record<string, string>> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', heic: 'image/heic', webp: 'image/webp',
  pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json',
  // Video and audio have a type too, so the source's `attachments_skip_kinds` applies to them (D-443); migration 0055
  // gave rows stored before the same types (keep the two lists alike).
  mp4: 'video/mp4', m4v: 'video/x-m4v', mov: 'video/quicktime', webm: 'video/webm',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg',
};

function mimeOf(name: string): string | null {
  const ext = /\.([A-Za-z0-9]+)$/.exec(name)?.[1]?.toLowerCase();
  return ext === undefined ? null : MIME[ext] ?? null;
}

/** The note's attachments as refs: the bytes the line carries, else none (an earlier copy is reused by its key). */
function attachmentRefs(note: BearNote, files: readonly BearFile[]): AttachmentRef[] {
  const byName = new Map(files.map((f) => [f.filename, f]));
  return note.attachments.map((name) => {
    const f = byName.get(name);
    const bytes = f?.base64 ?? null;
    return { fileKey: `${note.id}/${name}#${f?.size ?? '?'}`, name, mime: mimeOf(name), size: f?.size ?? null, link: null,
      fetch: bytes === null ? null : async () => Buffer.from(bytes, 'base64') };
  });
}

/** Serializes the writes of one source (two pushes at once would race for a note's next version). */
async function lockSource(tx: Db, sourceId: string): Promise<void> {
  await tx`SELECT pg_advisory_xact_lock(hashtext(${`bear-ingest:${sourceId}`}))`;
}

async function storeNote(sql: Sql, sourceId: string, account: string, note: BearNote, files: readonly BearFile[], dataDir: string)
  : Promise<{ stored: boolean; files: number }> {
  const stamp = noteStamp(note);
  const externalId = `note:${note.id}:${stamp}`;
  const [seen] = await sql`SELECT 1 FROM raw_inbound WHERE source_id = ${sourceId} AND account = ${account} AND external_id = ${externalId}`;
  if (seen) return { stored: false, files: 0 };
  // Files are written before the transaction (content-addressed, so an aborted one leaves only an unreferenced copy).
  const prepared = note.attachments.length === 0 ? [] : await prepareAttachments(sql, sourceId, attachmentRefs(note, files),
    { dataDir, maxBytes: Number.POSITIVE_INFINITY });
  return sql.begin(async (tx) => {
    await lockSource(tx, sourceId);
    const [prev] = await tx<{ max: number | null; n: number }[]>`
      SELECT max((payload->>'version')::int) AS max, count(*)::int AS n FROM raw_inbound
      WHERE source_id = ${sourceId} AND account = ${account} AND payload->>'kind' = 'note' AND payload->'note'->>'id' = ${note.id}`;
    const seconds = Math.max(1, Math.floor(new Date(note.modified).getTime() / 1000));
    const version = Math.max(seconds, (prev?.max ?? 0) + 1);
    const raw = RawBear.parse({ v: 1, kind: 'note', account, version, first: (prev?.n ?? 0) === 0, stamp, note });
    const rows = await tx<{ id: string }[]>`
      INSERT INTO raw_inbound (source_id, account, external_id, payload)
      VALUES (${sourceId}, ${account}, ${bearExternalId(raw)}, ${tx.json(raw as never)})
      ON CONFLICT (source_id, account, external_id) DO NOTHING RETURNING id`;
    const id = rows[0]?.id;
    if (id === undefined) return { stored: false, files: 0 };
    await insertAttachments(tx, id, sourceId, prepared);
    return { stored: true, files: prepared.length };
  });
}

/** A deletion row for every stored note missing from the live list (see the header). Returns how many were new. */
async function storeDeletions(sql: Sql, sourceId: string, account: string, live: ReadonlySet<string>, now: Date): Promise<number> {
  return sql.begin(async (tx) => {
    await lockSource(tx, sourceId);
    const last = await tx<{ note_id: string; kind: string; title: string | null; stamp: string | null }[]>`
      SELECT DISTINCT ON (k.note_id) k.note_id, r.payload->>'kind' AS kind, r.payload->'note'->>'title' AS title,
             r.payload->>'stamp' AS stamp
      FROM raw_inbound r, LATERAL (SELECT coalesce(r.payload->'note'->>'id', r.payload->>'note_id') AS note_id) k
      WHERE r.source_id = ${sourceId} AND r.account = ${account} AND k.note_id IS NOT NULL
      ORDER BY k.note_id, r.received_at DESC, r.id DESC`;
    let n = 0;
    for (const l of last) {
      if (l.kind !== 'note' || live.has(l.note_id)) continue;
      const raw = RawBear.parse({ v: 1, kind: 'deleted', account, note_id: l.note_id, title: l.title, at: now.toISOString() });
      const rows = await tx`
        INSERT INTO raw_inbound (source_id, account, external_id, payload)
        VALUES (${sourceId}, ${account}, ${bearExternalId(raw, l.stamp ?? undefined)}, ${tx.json(raw as never)})
        ON CONFLICT (source_id, account, external_id) DO NOTHING RETURNING id`;
      n += rows.length;
    }
    return n;
  });
}

async function stampCursors(sql: Sql, sourceId: string, sentAt: string): Promise<void> {
  await sql`INSERT INTO source_cursors (source_id, cursor_key, value, updated_at) VALUES (${sourceId}, '_last_push', ${sentAt}, now())
            ON CONFLICT (source_id, cursor_key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
  await sql`INSERT INTO source_cursors (source_id, cursor_key, value, updated_at) VALUES (${sourceId}, '_first_run', now()::text, now())
            ON CONFLICT (source_id, cursor_key) DO NOTHING`;
}

/**
 * Ingests one push (see the header). Lines are handled as they come, so a full first import (every note, whole) never
 * sits in memory at once. Throws BearIngestError on a malformed batch; what was stored before the error stays (every
 * row is idempotent, the pusher sends again).
 */
export async function ingestBear(sql: Sql, sourceId: string, lines: AsyncIterable<string>,
  opts: { dataDir: string; now?: () => Date }): Promise<BearIngestResult> {
  const { account } = await loadBearSource(sql, sourceId);
  const now = opts.now ?? (() => new Date());
  const result: BearIngestResult = { notes: 0, stored: 0, duplicates: 0, deleted: 0, files: 0, live: null };
  let sentAt: string | null = null;
  let ended = false;
  for await (const text of lines) {
    if (text.trim() === '') continue;
    if (ended) throw new BearIngestError('a line after the live list');
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new BearIngestError('a line is not JSON');
    }
    const parsed = BearLine.safeParse(json);
    if (!parsed.success) throw new BearIngestError(`a malformed line: ${parsed.error.issues[0]?.path.join('.') ?? '?'} ${parsed.error.issues[0]?.message ?? ''}`);
    const line = parsed.data;
    if (line.type === 'batch') {
      if (sentAt !== null) throw new BearIngestError('two batch lines');
      sentAt = line.sent_at;
      continue;
    }
    if (sentAt === null) throw new BearIngestError('the first line is not the batch line');
    if (line.type === 'note') {
      result.notes += 1;
      const r = await storeNote(sql, sourceId, account, line.note, line.files, opts.dataDir);
      if (r.stored) result.stored += 1;
      else result.duplicates += 1;
      result.files += r.files;
      continue;
    }
    ended = true;
    result.live = line.ids.length;
    result.deleted = await storeDeletions(sql, sourceId, account, new Set(line.ids), now());
  }
  if (sentAt === null) throw new BearIngestError('an empty batch');
  await stampCursors(sql, sourceId, sentAt);
  return result;
}

/**
 * The lines of a stream (stdin), split on `\n` only: no line-length bound (a note of any size is one line), and none of
 * readline's other line endings (it also splits on U+2028 and U+2029, which JSON leaves unescaped inside strings, so a
 * note holding one would be cut in two). Reading starts at the first iteration, so nothing is lost while the ingest
 * reads the source row.
 */
export async function* linesOf(stream: Readable): AsyncGenerator<string> {
  const decoder = new StringDecoder('utf8');
  let parts: string[] = [];
  for await (const chunk of stream as AsyncIterable<Buffer | string>) {
    let s = typeof chunk === 'string' ? chunk : decoder.write(chunk);
    for (let i = s.indexOf('\n'); i !== -1; i = s.indexOf('\n')) {
      parts.push(s.slice(0, i));
      yield parts.join('');
      parts = [];
      s = s.slice(i + 1);
    }
    if (s !== '') parts.push(s);
  }
  const rest = decoder.end();
  if (rest !== '') parts.push(rest);
  if (parts.length > 0) yield parts.join('');
}
