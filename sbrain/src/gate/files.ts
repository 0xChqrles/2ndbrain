// A source's attachment files by kind (D-443): `sbrain source files <id>` counts them, `sbrain source drop-files <id>
// --kind <kind>` removes the stored files of one kind (a MIME top-level type: video, audio…) and stops their download.
// The owner's ingestion setting, like `scope.attachments_max_bytes`, never a cap on agents: nothing is skipped unless
// the owner ran it or set `scope.attachments_skip_kinds` himself.
//
// drop-files, in this order:
//   1. the kind is added to the source's `scope.attachments_skip_kinds` (idempotent) and committed: prepareAttachments
//      reads the list per message, so a running connector downloads no more of the kind from here on;
//   2. batch after batch (the next DROP_BATCH stored rows of the kind, so 100 000 rows never sit in memory), file by
//      file, one short transaction each: the file's lock is taken (lockFile, the one insertAttachments takes shared);
//      the file is removed from <data dir>/files/<sha256> unless a stored row that is not being dropped (any source,
//      any kind, or no MIME type) uses it; a file already gone is not an error; then every stored row of the source and
//      kind with that file becomes `skipped_kind`, sha256 null, the name, MIME type, size and link kept, and it commits;
//   3. one audit_log entry with the run's counts (no file names).
// A crash between a file's removal and its commit rolls the rows' update back: those rows still say `stored`, their
// file is gone (attachmentPath and attachmentText check the file exists; memory_get and message_find may show its path
// until then), and the next run finds them and finishes them. A finished run leaves no stored row of the kind on the
// source, so no row claims a file it removed.
//
// `--chat <id>` instead of `--kind` (D-445, a `telegram_user` source): the same steps for the stored files on one chat's
// messages (raw rows whose external id starts with `<chat id>:`), whatever their kind. Step 1 adds the chat to the
// source's `scope.exclude` (the connector reads it when it starts: restart serve so it stops reading the chat), and
// the rows become `dropped`. The chat's messages are kept.
// A download in flight is harmless: a connector that read the list before
// step 1 and stores a row of the kind is found by the next run; a connector of another source (or kind) that is about
// to claim a file being removed either committed first (the file is kept) or finds it gone under the lock and rolls
// back, and its next pass downloads it again (AttachmentFileGone). Stopping serve first avoids even that retry.

import { rm, stat } from 'node:fs/promises';
import { filePath, KIND_RE, lockFile, skipKindsFromScope, type AttachmentStatus } from '../core/attachments.js';
import type { Db, Sql } from '../core/db.js';
import type { JsonObject } from '../core/hash.js';
import { audit } from './gateway.js';

/** Rows read per batch (each of their files is then handled in its own transaction). */
export const DROP_BATCH = 500;

export interface FilesLine {
  /** The MIME top-level type; null when the row has no MIME type. */
  kind: string | null;
  status: string;
  rows: number;
  /** Distinct files (sha256) among the rows: stored rows only have one. */
  files: number;
  /** The sum of the rows' sizes (the stored size, else the size the provider declared). */
  bytes: number;
}

/** The source's attachment rows by kind and status; null when there is no such source. */
export async function sourceFiles(sql: Db, sourceId: string): Promise<FilesLine[] | null> {
  const [src] = await sql`SELECT 1 FROM sources WHERE id = ${sourceId}`;
  if (!src) return null;
  const rows = await sql<{ kind: string | null; status: string; rows: number; files: number; bytes: string }[]>`
    SELECT mime_kind(mime) AS kind, status, count(*)::int AS rows, count(DISTINCT sha256)::int AS files,
           coalesce(sum(size), 0)::text AS bytes
    FROM attachments WHERE source_id = ${sourceId}
    GROUP BY 1, 2 ORDER BY 1 NULLS LAST, 2`;
  return rows.map((r) => ({ ...r, bytes: Number(r.bytes) }));
}

/** What drop-files removes: the source's stored files of one kind, or those on one chat's messages (D-445). */
export type DropTarget = { kind: string } | { chat: string };
/** A Telegram chat as raw rows name it (the marked id: `-1001700000001`, or a user id). */
export const CHAT_RE = /^-?[0-9]{1,20}$/;
const targetOf = (t: string | DropTarget): DropTarget => typeof t === 'string' ? { kind: t } : t;
/** The status the dropped rows take: the kind is skipped from now on, or the file was removed with its chat. */
const statusOf = (t: DropTarget): AttachmentStatus => 'kind' in t ? 'skipped_kind' : 'dropped';

/** SQL, in a WHERE over `attachments` (no alias): the row is one of the target's, its source apart. Null counts as no. */
function pick(q: Db, t: DropTarget) {
  return 'kind' in t ? q`mime_kind(mime) = ${t.kind}`
    : q`EXISTS (SELECT 1 FROM raw_inbound r WHERE r.id = attachments.raw_id AND r.external_id LIKE ${`${t.chat}:%`})`;
}
/** The same, never null: for use under NOT (a row with no MIME type is not of the kind). */
function picked(q: Db, t: DropTarget) {
  return 'kind' in t ? q`mime_kind(mime) IS NOT DISTINCT FROM ${t.kind}` : pick(q, t);
}

/** The target as given is not one: the error, else null. A chat needs a `telegram_user` source. */
function badTarget(t: DropTarget, connector: string): DropError | null {
  if ('kind' in t) return KIND_RE.test(t.kind) ? null : 'bad_kind';
  if (!CHAT_RE.test(t.chat)) return 'bad_chat';
  return connector === 'telegram_user' ? null : 'not_telegram';
}

export interface DropPlan {
  /** The source's stored rows of the kind. */
  rows: number;
  /** Their distinct files. */
  files: number;
  /** Of those, the files another stored row still uses (another source, kind or chat): kept on disk. */
  kept: number;
  /** The bytes of the files that would be removed (each file once). */
  bytes: number;
  /** True when the kind is already in the source's skip list (a chat: already in its `exclude`). */
  skipped: boolean;
}

export type DropError = 'no_source' | 'bad_kind' | 'bad_chat' | 'not_telegram';

/** What drop-files would do (nothing changed): the dry run. `target`: a kind, or `{ chat }`. */
export async function dropFilesPlan(sql: Db, sourceId: string, target: string | DropTarget): Promise<DropPlan | DropError> {
  const t = targetOf(target);
  if ('kind' in t && !KIND_RE.test(t.kind)) return 'bad_kind';
  const [src] = await sql<{ scope: unknown; connector: string }[]>`SELECT scope, connector FROM sources WHERE id = ${sourceId}`;
  if (!src) return 'no_source';
  const bad = badTarget(t, src.connector);
  if (bad) return bad;
  const [r] = await sql<{ rows: number; files: number; kept: number; bytes: string }[]>`
    WITH d AS (SELECT sha256, size FROM attachments
               WHERE source_id = ${sourceId} AND status = 'stored' AND ${pick(sql, t)}),
         f AS (SELECT sha256, max(size) AS size FROM d GROUP BY sha256),
         k AS (SELECT f.sha256 FROM f WHERE EXISTS (SELECT 1 FROM attachments
                 WHERE attachments.sha256 = f.sha256 AND status = 'stored'
                   AND NOT (source_id = ${sourceId} AND ${picked(sql, t)})))
    SELECT (SELECT count(*)::int FROM d) AS rows, (SELECT count(*)::int FROM f) AS files, (SELECT count(*)::int FROM k) AS kept,
           (SELECT coalesce(sum(size), 0)::text FROM f WHERE sha256 NOT IN (SELECT sha256 FROM k)) AS bytes`;
  return { rows: r?.rows ?? 0, files: r?.files ?? 0, kept: r?.kept ?? 0, bytes: Number(r?.bytes ?? 0),
    skipped: 'kind' in t ? skipKindsFromScope(src.scope).includes(t.kind) : excludedChats(src.scope).includes(t.chat) };
}

export interface DropResult {
  /** True when this run added the kind to the source's skip list, or the chat to its `exclude` (false: it was there). */
  added: boolean;
  /** Rows turned `skipped_kind` (a chat: `dropped`). */
  rows: number;
  /** Files removed from the data dir. */
  removed: number;
  /** Files that were already gone (an earlier run removed them, or they never were). */
  missing: number;
  /** Files kept because another stored row still uses them. */
  kept: number;
  /** The bytes the removed files took on disk. */
  bytes: number;
}

export interface DropOptions {
  dataDir: string;
  actor: string;
  /** Rows read per batch (default DROP_BATCH). */
  batch?: number;
  /** Tests: called after each file's removal, before its rows are updated (a throw here is a crash). */
  afterRemove?: (sha: string) => void | Promise<void>;
}

/** Adds the kind to the source's `scope.attachments_skip_kinds` (other keys and entries kept); false when it was there. */
async function addSkipKind(sql: Sql, sourceId: string, kind: string): Promise<boolean> {
  return sql.begin(async (tx) => {
    const [row] = await tx<{ scope: unknown }[]>`SELECT scope FROM sources WHERE id = ${sourceId} FOR UPDATE`;
    if (skipKindsFromScope(row?.scope).includes(kind)) return false;
    const scope = row?.scope !== null && typeof row?.scope === 'object' && !Array.isArray(row.scope) ? row.scope as JsonObject : {};
    const list = Array.isArray(scope['attachments_skip_kinds']) ? scope['attachments_skip_kinds'] : [];
    await tx`UPDATE sources SET scope = ${tx.json({ ...scope, attachments_skip_kinds: [...list, kind] })} WHERE id = ${sourceId}`;
    return true;
  });
}

/** The chats in a source's `scope.exclude` (strings only; anything else reads as none). */
function excludedChats(scope: unknown): string[] {
  const list = scope !== null && typeof scope === 'object' && !Array.isArray(scope) ? (scope as JsonObject)['exclude'] : undefined;
  return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [];
}

/** Adds the chat to the source's `scope.exclude` (other keys and entries kept); false when it was there. */
async function addExclude(sql: Sql, sourceId: string, chat: string): Promise<boolean> {
  return sql.begin(async (tx) => {
    const [row] = await tx<{ scope: unknown }[]>`SELECT scope FROM sources WHERE id = ${sourceId} FOR UPDATE`;
    if (excludedChats(row?.scope).includes(chat)) return false;
    const scope = row?.scope !== null && typeof row?.scope === 'object' && !Array.isArray(row.scope) ? row.scope as JsonObject : {};
    const list = Array.isArray(scope['exclude']) ? scope['exclude'] : [];
    await tx`UPDATE sources SET scope = ${tx.json({ ...scope, exclude: [...list, chat] })} WHERE id = ${sourceId}`;
    return true;
  });
}

/** Removes one file; its size, or null when it was not there. */
async function removeFile(path: string): Promise<number | null> {
  let size: number;
  try {
    size = (await stat(path)).size;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  await rm(path, { force: true });
  return size;
}

/** drop-files --confirm (see the header). Safe to interrupt and run again; a second run changes nothing. */
export async function dropFiles(sql: Sql, sourceId: string, target: string | DropTarget, o: DropOptions): Promise<DropResult | DropError> {
  const t = targetOf(target);
  if ('kind' in t && !KIND_RE.test(t.kind)) return 'bad_kind';
  const [src] = await sql<{ connector: string }[]>`SELECT connector FROM sources WHERE id = ${sourceId}`;
  if (!src) return 'no_source';
  const bad = badTarget(t, src.connector);
  if (bad) return bad;
  const added = 'kind' in t ? await addSkipKind(sql, sourceId, t.kind) : await addExclude(sql, sourceId, t.chat);
  const status = statusOf(t);
  const r: DropResult = { added, rows: 0, removed: 0, missing: 0, kept: 0, bytes: 0 };
  const kept = new Set<string>();
  const limit = Math.max(1, o.batch ?? DROP_BATCH);
  let last: string | null = null;
  for (;;) {
    // The next rows left (oldest first, after the last one read: every row read is settled before the next batch, and
    // a throw ends the run); only their files are held in memory.
    const batch: { id: string; sha256: string }[] = await sql<{ id: string; sha256: string }[]>`
      SELECT id, sha256 FROM attachments
      WHERE source_id = ${sourceId} AND status = 'stored' AND ${pick(sql, t)}
        AND (${last}::uuid IS NULL OR id > ${last}::uuid)
      ORDER BY id LIMIT ${limit}`;
    if (batch.length === 0) break;
    last = batch[batch.length - 1]?.id ?? null;
    for (const sha of new Set(batch.map((x) => x.sha256))) {
      // One short transaction per file, holding only that file's lock (lockFile): a connector inserting a row that
      // claims the same file either committed before (its row is seen below, the file is kept) or waits and then finds
      // the file gone (it rolls back and downloads again). Never two locks at once, so no deadlock with a connector.
      const step = await sql.begin(async (tx) => {
        await lockFile(tx, sha, 'exclusive');
        // Still used by a stored row this run does not drop: another source, or another kind (or no MIME type), or
        // another chat.
        const [used] = await tx`
          SELECT 1 FROM attachments WHERE sha256 = ${sha} AND status = 'stored'
            AND NOT (source_id = ${sourceId} AND ${picked(tx, t)}) LIMIT 1`;
        let size: number | null = null;
        if (!used) {
          size = await removeFile(filePath(o.dataDir, sha));
          await o.afterRemove?.(sha);
        }
        // Every row of the target with this file, those a racing download committed since the batch included.
        const rows = await tx`
          UPDATE attachments SET status = ${status}, sha256 = NULL
          WHERE sha256 = ${sha} AND source_id = ${sourceId} AND status = 'stored' AND ${pick(tx, t)}`;
        return { used: Boolean(used), size, rows: rows.count };
      });
      // Counted once the step commits (a throw above leaves it uncounted, and its rows stored for the next run).
      r.rows += step.rows;
      if (step.used) kept.add(sha);
      else if (step.size !== null) {
        r.removed++;
        r.bytes += step.size;
      } else r.missing++;
    }
  }
  r.kept = kept.size;
  await audit(sql, { actor: o.actor, event: 'source.drop_files',
    payload: { source: sourceId, ...t, added: r.added, rows: r.rows, removed: r.removed, missing: r.missing, kept: r.kept, bytes: r.bytes } });
  return r;
}
