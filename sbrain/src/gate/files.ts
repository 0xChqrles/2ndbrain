// A source's attachment files by kind (D-443): `sbrain source files <id>` counts them, `sbrain source drop-files <id>
// --kind <kind>` removes the stored files of one kind (a MIME top-level type: video, audio…) and stops their download.
// The owner's ingestion setting, like `scope.attachments_max_bytes`, never a cap on agents: nothing is skipped unless
// the owner ran it or set `scope.attachments_skip_kinds` himself.
//
// drop-files, in this order:
//   1. the kind is added to the source's `scope.attachments_skip_kinds` (idempotent) and committed: prepareAttachments
//      reads the list per message, so a running connector downloads no more of the kind from here on;
//   2. batch after batch (DROP_BATCH rows, one transaction each, so 100 000 rows never sit in memory or in one
//      transaction): the source's `stored` rows of the kind are locked; each of their files is removed from
//      <data dir>/files/<sha256> unless a stored row that is not being dropped (another source, or another kind) uses
//      the same file; a file already gone is not an error; then the rows become `skipped_kind`, sha256 null, the name,
//      MIME type, size and link kept, and the batch commits;
//   3. one audit_log entry with the run's counts (no file names).
// A crash between a file's removal and its batch's commit rolls the batch's row updates back: those rows still say
// `stored`, their file is gone (attachmentPath and attachmentText check the file exists; memory_get and message_find
// may show its path until then), and the next run finds them and finishes them. A finished run leaves no stored row of the kind on the source, so no row claims a file it
// removed. A row a download in flight stored after step 1 (it read the list before) is found by the next run; pausing
// the source first avoids that race.

import { rm, stat } from 'node:fs/promises';
import { filePath, KIND_RE, skipKindsFromScope } from '../core/attachments.js';
import type { Db, Sql } from '../core/db.js';
import type { JsonObject } from '../core/hash.js';
import { audit } from './gateway.js';

/** Rows per batch (one transaction each). */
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

export interface DropPlan {
  /** The source's stored rows of the kind. */
  rows: number;
  /** Their distinct files. */
  files: number;
  /** Of those, the files another stored row still uses (another source or kind): kept on disk. */
  kept: number;
  /** The bytes of the files that would be removed (each file once). */
  bytes: number;
  /** True when the kind is already in the source's skip list. */
  skipped: boolean;
}

export type DropError = 'no_source' | 'bad_kind';

/** What drop-files would do (nothing changed): the dry run. */
export async function dropFilesPlan(sql: Db, sourceId: string, kind: string): Promise<DropPlan | DropError> {
  if (!KIND_RE.test(kind)) return 'bad_kind';
  const [src] = await sql<{ scope: unknown }[]>`SELECT scope FROM sources WHERE id = ${sourceId}`;
  if (!src) return 'no_source';
  const [r] = await sql<{ rows: number; files: number; kept: number; bytes: string }[]>`
    WITH d AS (SELECT sha256, size FROM attachments
               WHERE source_id = ${sourceId} AND status = 'stored' AND mime_kind(mime) = ${kind}),
         f AS (SELECT sha256, max(size) AS size FROM d GROUP BY sha256),
         k AS (SELECT f.sha256 FROM f WHERE EXISTS (SELECT 1 FROM attachments o
                 WHERE o.sha256 = f.sha256 AND o.status = 'stored'
                   AND NOT (o.source_id = ${sourceId} AND mime_kind(o.mime) IS NOT DISTINCT FROM ${kind})))
    SELECT (SELECT count(*)::int FROM d) AS rows, (SELECT count(*)::int FROM f) AS files, (SELECT count(*)::int FROM k) AS kept,
           (SELECT coalesce(sum(size), 0)::text FROM f WHERE sha256 NOT IN (SELECT sha256 FROM k)) AS bytes`;
  return { rows: r?.rows ?? 0, files: r?.files ?? 0, kept: r?.kept ?? 0, bytes: Number(r?.bytes ?? 0),
    skipped: skipKindsFromScope(src.scope).includes(kind) };
}

export interface DropResult {
  /** True when this run added the kind to the source's skip list (false: it was there already). */
  added: boolean;
  /** Rows turned `skipped_kind`. */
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
  /** Rows per batch (default DROP_BATCH). */
  batch?: number;
  /** Tests: called after each file's removal, before its batch's rows are updated (a throw here is a crash). */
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
export async function dropFiles(sql: Sql, sourceId: string, kind: string, o: DropOptions): Promise<DropResult | DropError> {
  if (!KIND_RE.test(kind)) return 'bad_kind';
  const [src] = await sql`SELECT 1 FROM sources WHERE id = ${sourceId}`;
  if (!src) return 'no_source';
  const added = await addSkipKind(sql, sourceId, kind);
  const r: DropResult = { added, rows: 0, removed: 0, missing: 0, kept: 0, bytes: 0 };
  const kept = new Set<string>();
  const gone = new Set<string>(); // removed by this run: a later batch's row with the same file is not "missing"
  const limit = Math.max(1, o.batch ?? DROP_BATCH);
  for (;;) {
    const n = await sql.begin(async (tx) => {
      const rows = await tx<{ id: string; sha256: string }[]>`
        SELECT id::text, sha256 FROM attachments
        WHERE source_id = ${sourceId} AND status = 'stored' AND mime_kind(mime) = ${kind}
        ORDER BY id LIMIT ${limit} FOR UPDATE`;
      if (rows.length === 0) return 0;
      const shas = [...new Set(rows.map((x) => x.sha256))];
      // Still used by a stored row this run does not drop: another source, or another kind (or no MIME type).
      const used = new Set((await tx<{ sha256: string }[]>`
        SELECT DISTINCT sha256 FROM attachments
        WHERE sha256 = ANY(${shas}::text[]) AND status = 'stored'
          AND NOT (source_id = ${sourceId} AND mime_kind(mime) IS NOT DISTINCT FROM ${kind})`).map((x) => x.sha256));
      let removed = 0, missing = 0, bytes = 0;
      const mine: string[] = [];
      for (const sha of shas) {
        if (used.has(sha)) {
          kept.add(sha);
          continue;
        }
        const size = await removeFile(filePath(o.dataDir, sha));
        if (size !== null) {
          removed++;
          bytes += size;
          mine.push(sha);
        } else if (!gone.has(sha)) missing++;
        await o.afterRemove?.(sha);
      }
      await tx`
        UPDATE attachments SET status = 'skipped_kind', sha256 = NULL
        WHERE id = ANY(${rows.map((x) => x.id)}::uuid[]) AND status = 'stored'`;
      // Counted once the batch commits (a throw above leaves them uncounted, and the rows stored).
      r.removed += removed;
      r.missing += missing;
      r.bytes += bytes;
      for (const sha of mine) gone.add(sha);
      return rows.length;
    });
    if (n === 0) break;
    r.rows += n;
  }
  r.kept = kept.size;
  await audit(sql, { actor: o.actor, event: 'source.drop_files',
    payload: { source: sourceId, kind, added: r.added, rows: r.rows, removed: r.removed, missing: r.missing, kept: r.kept, bytes: r.bytes } });
  return r;
}
