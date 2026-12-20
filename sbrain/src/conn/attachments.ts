// Attachment download and rows for connectors (D-128, issue #55). A connector turns each file on an inbound message
// into an AttachmentRef, downloads it here *before* opening the transaction that inserts the raw row, then inserts
// the raw row and its attachment rows together, so a raw row never exists without its attachment rows.
//
// Outcomes: `stored` (bytes under <data dir>/files/<sha256>), `skipped_kind` (the file's MIME top-level type is in the
// source's `scope.attachments_skip_kinds`, set by the owner; none by default, D-443), `skipped_too_large` (only when the
// owner set a per-source cap, `scope.attachments_max_bytes`; no cap by default since D-321), `failed` (no download URL, a
// download error).

import { z } from 'zod';
import { AttachmentFileGone, exists, filePath, lockFile, mimeKind, putFile, skipKindsFromScope, type AttachmentStatus }
  from '../core/attachments.js';
import type { Db } from '../core/db.js';

export type { AttachmentStatus } from '../core/attachments.js';

export interface AttachmentRef {
  /** The provider's id for the file, stable across messages (Slack `F…`, Telegram `doc:<id>` / `photo:<id>`). */
  fileKey: string;
  name: string | null;
  mime: string | null;
  /** The size the provider declares, if any: over the cap means no download at all. */
  size: number | null;
  /** A link to the original (the message permalink or the provider's file page), stored as given. */
  link: string | null;
  /** Downloads the file (at most `maxBytes`, Infinity unless the owner set a cap); null when the provider gives no way to. */
  fetch: ((maxBytes: number) => Promise<Uint8Array>) | null;
}

export interface PreparedAttachment {
  fileKey: string;
  name: string | null;
  mime: string | null;
  size: number | null;
  link: string | null;
  status: AttachmentStatus;
  sha256: string | null;
  /**
   * Where a stored file is (<data dir>/files/<sha256>): insertAttachments checks it is still there under the file's
   * lock (lockFile, D-443). Absent: no check (a row built by hand).
   */
  path?: string;
}

export class AttachmentTooLarge extends Error {
  override name = 'AttachmentTooLarge';
}

export interface AttachmentOptions {
  dataDir: string;
  maxBytes: number;
}

/** `sources.scope.attachments_max_bytes` (a non-negative integer) when the owner set one, else no cap (D-321). */
export function maxBytesFromScope(scope: unknown): number {
  const r = z.looseObject({ attachments_max_bytes: z.number().int().nonnegative().optional() }).safeParse(scope);
  return (r.success ? r.data.attachments_max_bytes : undefined) ?? Number.POSITIVE_INFINITY;
}

/** The kinds the source's owner chose never to download (D-443), read now: a change applies to the next message. */
async function skipKinds(sql: Db, sourceId: string): Promise<ReadonlySet<string>> {
  const [row] = await sql<{ scope: unknown }[]>`SELECT scope FROM sources WHERE id = ${sourceId}`;
  return new Set(skipKindsFromScope(row?.scope));
}

/**
 * Downloads and stores each file (never throws for one file: a failure is recorded as `failed`). A file whose kind the
 * owner skips on this source is `skipped_kind`, before anything else: never downloaded, never reused (D-443). A file
 * this source already stored under the same provider id is reused without downloading it again.
 */
export async function prepareAttachments(sql: Db, sourceId: string, refs: readonly AttachmentRef[], opts: AttachmentOptions)
  : Promise<PreparedAttachment[]> {
  const out: PreparedAttachment[] = [];
  // Read per call, not at the connector's start: `sbrain source drop-files` adds a kind while serve runs.
  const skipped = refs.length === 0 ? new Set<string>() : await skipKinds(sql, sourceId);
  for (const ref of refs) {
    const base = { fileKey: ref.fileKey, name: ref.name, mime: ref.mime, size: ref.size, link: ref.link };
    const kind = mimeKind(ref.mime);
    if (kind !== null && skipped.has(kind)) {
      out.push({ ...base, status: 'skipped_kind', sha256: null });
      continue;
    }
    const [seen] = await sql<{ sha256: string; size: string | null }[]>`
      SELECT sha256, size::text AS size FROM attachments
      WHERE source_id = ${sourceId} AND file_key = ${ref.fileKey} AND status = 'stored'
      ORDER BY created_at DESC LIMIT 1`;
    if (seen && (await exists(filePath(opts.dataDir, seen.sha256)))) {
      out.push({ ...base, size: seen.size === null ? ref.size : Number(seen.size), status: 'stored', sha256: seen.sha256,
        path: filePath(opts.dataDir, seen.sha256) });
      continue;
    }
    if (ref.size !== null && ref.size > opts.maxBytes) {
      out.push({ ...base, status: 'skipped_too_large', sha256: null });
      continue;
    }
    if (ref.fetch === null) {
      out.push({ ...base, status: 'failed', sha256: null });
      continue;
    }
    try {
      const bytes = await ref.fetch(opts.maxBytes);
      if (bytes.byteLength > opts.maxBytes) throw new AttachmentTooLarge();
      const sha = await putFile(opts.dataDir, bytes);
      out.push({ ...base, size: bytes.byteLength, status: 'stored', sha256: sha, path: filePath(opts.dataDir, sha) });
    } catch (err) {
      out.push({ ...base, status: err instanceof AttachmentTooLarge ? 'skipped_too_large' : 'failed', sha256: null });
    }
  }
  return out;
}

/**
 * Inserts a raw row's attachment rows, in the caller's transaction. A stored file is checked under its lock (lockFile):
 * when `sbrain source drop-files` or `forget` removed it since prepareAttachments (the same bytes dropped from another
 * source or kind), this throws AttachmentFileGone, the transaction rolls back and the connector's next pass downloads
 * the file again, so no stored row claims a file that is gone (D-443).
 */
export async function insertAttachments(tx: Db, rawId: string, sourceId: string, prepared: readonly PreparedAttachment[]): Promise<void> {
  for (const [i, a] of prepared.entries()) {
    if (a.status === 'stored' && a.sha256 !== null && a.path !== undefined) {
      await lockFile(tx, a.sha256, 'shared');
      if (!(await exists(a.path))) throw new AttachmentFileGone(a.sha256);
    }
    await tx`
      INSERT INTO attachments (raw_id, source_id, ordinal, file_key, name, mime, size, sha256, status, original_link)
      VALUES (${rawId}, ${sourceId}, ${i}, ${a.fileKey}, ${a.name}, ${a.mime}, ${a.size}, ${a.sha256}, ${a.status}, ${a.link})`;
  }
}

/** Reads a response body, failing as soon as it passes `maxBytes` (an owner-set cap; Infinity by default). */
export async function readCapped(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<Uint8Array> {
  if (body === null) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw new AttachmentTooLarge();
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks, total);
}
