// Attachment download and rows for connectors (D-128, issue #55). A connector turns each file on an inbound message
// into an AttachmentRef, downloads it here *before* opening the transaction that inserts the raw row, then inserts
// the raw row and its attachment rows together, so a raw row never exists without its attachment rows.
//
// Outcomes: `stored` (bytes under <data dir>/files/<sha256>), `skipped_too_large` (declared or actual size over the
// source's cap, with a link to the original), `failed` (no download URL, a download error, a refused method).

import { z } from 'zod';
import { DEFAULT_ATTACHMENT_MAX_BYTES, exists, filePath, putFile } from '../core/attachments.js';
import type { Db } from '../core/db.js';

export interface AttachmentRef {
  /** The provider's id for the file, stable across messages (Slack `F…`, Telegram `doc:<id>` / `photo:<id>`). */
  fileKey: string;
  name: string | null;
  mime: string | null;
  /** The size the provider declares, if any: over the cap means no download at all. */
  size: number | null;
  /** A link to the original (the message permalink or the provider's file page); https only. */
  link: string | null;
  /** Downloads at most `maxBytes` (throws AttachmentTooLarge beyond); null when the provider gives no way to. */
  fetch: ((maxBytes: number) => Promise<Uint8Array>) | null;
}

export type AttachmentStatus = 'stored' | 'skipped_too_large' | 'failed';

export interface PreparedAttachment {
  fileKey: string;
  name: string | null;
  mime: string | null;
  size: number | null;
  link: string | null;
  status: AttachmentStatus;
  sha256: string | null;
}

export class AttachmentTooLarge extends Error {
  override name = 'AttachmentTooLarge';
}

export interface AttachmentOptions {
  dataDir: string;
  maxBytes: number;
}

/** `sources.scope.attachments_max_bytes` (a non-negative integer), else the D-128 default of 20 MB. */
export function maxBytesFromScope(scope: unknown): number {
  const r = z.looseObject({ attachments_max_bytes: z.number().int().nonnegative().optional() }).safeParse(scope);
  return (r.success ? r.data.attachments_max_bytes : undefined) ?? DEFAULT_ATTACHMENT_MAX_BYTES;
}

/**
 * Downloads and stores each file (never throws for one file: a failure is recorded as `failed`). A file this source
 * already stored under the same provider id is reused without downloading it again.
 */
export async function prepareAttachments(sql: Db, sourceId: string, refs: readonly AttachmentRef[], opts: AttachmentOptions)
  : Promise<PreparedAttachment[]> {
  const out: PreparedAttachment[] = [];
  for (const ref of refs) {
    const base = { fileKey: ref.fileKey, name: ref.name, mime: ref.mime, size: ref.size, link: safeLink(ref.link) };
    const [seen] = await sql<{ sha256: string; size: string | null }[]>`
      SELECT sha256, size::text AS size FROM attachments
      WHERE source_id = ${sourceId} AND file_key = ${ref.fileKey} AND status = 'stored'
      ORDER BY created_at DESC LIMIT 1`;
    if (seen && (await exists(filePath(opts.dataDir, seen.sha256)))) {
      out.push({ ...base, size: seen.size === null ? ref.size : Number(seen.size), status: 'stored', sha256: seen.sha256 });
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
      out.push({ ...base, size: bytes.byteLength, status: 'stored', sha256: await putFile(opts.dataDir, bytes) });
    } catch (err) {
      out.push({ ...base, status: err instanceof AttachmentTooLarge ? 'skipped_too_large' : 'failed', sha256: null });
    }
  }
  return out;
}

export async function insertAttachments(tx: Db, rawId: string, sourceId: string, prepared: readonly PreparedAttachment[]): Promise<void> {
  for (const [i, a] of prepared.entries()) {
    await tx`
      INSERT INTO attachments (raw_id, source_id, ordinal, file_key, name, mime, size, sha256, status, original_link)
      VALUES (${rawId}, ${sourceId}, ${i}, ${a.fileKey}, ${a.name}, ${a.mime}, ${a.size}, ${a.sha256}, ${a.status}, ${a.link})`;
  }
}

/** Reads a response body, failing as soon as it passes `maxBytes` (a declared size can be absent or wrong). */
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

function safeLink(link: string | null): string | null {
  return link !== null && /^https:\/\/\S+$/.test(link) ? link : null;
}
