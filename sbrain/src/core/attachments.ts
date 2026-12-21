// Attachment files (D-128, issue #55): the content-addressed store under the data dir, and the two read helpers the
// Lead handoff uses (#10, #56). Connectors write files and rows (src/conn/attachments.ts); everyone else only reads.
//
// Layout: <data dir>/files/<sha256 hex>. A file is written once (to a temp name, then renamed), so a path that
// exists is always complete. No encryption, labels or disclosure rules (D-113, D-130).

import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Db } from './db.js';
import { sha256 } from './hash.js';

const SHA_RE = /^[0-9a-f]{64}$/;

/** What an attachment row's status can be (migrations 0004, 0054, 0056). Only `stored` has a file. */
export const ATTACHMENT_STATUSES = ['stored', 'skipped_too_large', 'skipped_kind', 'dropped', 'failed'] as const;
export type AttachmentStatus = (typeof ATTACHMENT_STATUSES)[number];

/** A kind the owner can skip (D-443): a MIME top-level type, lower-case ("video", "audio", "image", "application"). */
export const KIND_RE = /^[a-z][a-z0-9.+-]{0,63}$/;

/**
 * A MIME type's top-level type, lower-case ("Video/MP4" → "video"); null for no type or an empty one, which is never
 * skipped by kind. The same rule as SQL `mime_kind` (migration 0054).
 */
export function mimeKind(mime: string | null | undefined): string | null {
  if (mime === null || mime === undefined) return null;
  const k = (mime.split('/')[0] ?? '').replace(/^ +| +$/g, '').toLowerCase();
  return k === '' ? null : k;
}

/**
 * `sources.scope.attachments_skip_kinds` (D-443): the kinds the owner chose never to download, lower-cased; none when
 * the key is absent or not a list (off by default). Entries that are not kinds are ignored.
 */
export function skipKindsFromScope(scope: unknown): string[] {
  const v = scope !== null && typeof scope === 'object' && !Array.isArray(scope)
    ? (scope as Record<string, unknown>)['attachments_skip_kinds'] : undefined;
  if (!Array.isArray(v)) return [];
  return [...new Set(v.flatMap((k) => (typeof k === 'string' && KIND_RE.test(k.trim().toLowerCase()) ? [k.trim().toLowerCase()] : [])))];
}

/**
 * What is wrong with a scope's `attachments_skip_kinds` as the owner wrote it, or null when it is absent or a list of
 * kinds. The connectors read the list leniently (skipKindsFromScope never stops one); `sbrain source add --read-scope`
 * refuses a list they would ignore, so the owner never sets a skip that does nothing (a full MIME type, a string).
 */
export function skipKindsProblem(scope: unknown): string | null {
  if (scope === null || typeof scope !== 'object' || Array.isArray(scope)) return null;
  if (!Object.hasOwn(scope, 'attachments_skip_kinds')) return null;
  const v = (scope as Record<string, unknown>)['attachments_skip_kinds'];
  const bad = Array.isArray(v) ? v.find((k) => typeof k !== 'string' || !KIND_RE.test(k.trim().toLowerCase())) : v;
  if (Array.isArray(v) && bad === undefined) return null;
  return `attachments_skip_kinds is a list of MIME top-level types, e.g. ["video", "audio"] (not ${JSON.stringify(bad)})`;
}

/**
 * Serializes the removal of a stored file with the insert of a row that claims it (D-443). A connector writes a file
 * before its transaction and inserts the row in it; `drop-files` and `forget` remove a file once no committed stored
 * row uses it. The inserting transaction takes this lock shared and checks the file is still there; the remover takes
 * it exclusive around its check and removal. So either the remover sees the committed row and keeps the file, or the
 * insert sees the file gone and throws AttachmentFileGone (its transaction rolls back and the connector's retry
 * downloads the file again): a stored row never claims a removed file.
 */
export async function lockFile(tx: Db, sha: string, mode: 'shared' | 'exclusive'): Promise<void> {
  const key = `attachment-file:${sha}`;
  if (mode === 'shared') await tx`SELECT pg_advisory_xact_lock_shared(hashtextextended(${key}, 0))`;
  else await tx`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}

/** A file a connector stored was removed (drop-files, forget) before its row committed: the transaction must retry. */
export class AttachmentFileGone extends Error {
  override name = 'AttachmentFileGone';
  constructor(sha: string) {
    super(`attachment file ${sha} was removed before its row was written; the message is read again on the next pass`);
  }
}

/**
 * Where a reader shows why an attachment has no file: the status as stored, except `skipped_kind` and `dropped`, said
 * in words (the owner's setting, D-443; the owner's removal of a chat's files, D-445), so an agent does not take either
 * for a failure.
 */
export function absentFileNote(status: string): string {
  if (status === 'dropped') return "removed: the owner dropped this chat's files (the original stays on the provider)";
  return status === 'skipped_kind' ? "not downloaded: the owner's setting skips this kind of file" : status;
}

export function filePath(dataDir: string, sha: string): string {
  if (!SHA_RE.test(sha)) throw new Error('invalid sha256');
  return join(dataDir, 'files', sha);
}

/** Stores bytes content-addressed and returns their sha256 (hex). Idempotent: an existing file is left as is. */
export async function putFile(dataDir: string, bytes: Uint8Array): Promise<string> {
  const sha = sha256(bytes).toString('hex');
  const dest = filePath(dataDir, sha);
  if (await exists(dest)) return sha;
  await mkdir(join(dataDir, 'files'), { recursive: true, mode: 0o700 });
  const tmp = join(dataDir, 'files', `.tmp-${randomBytes(8).toString('hex')}`);
  try {
    await writeFile(tmp, bytes, { mode: 0o600, flag: 'wx' });
    await rename(tmp, dest);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
  return sha;
}

export async function exists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

interface Row {
  status: string;
  sha256: string | null;
  name: string | null;
  mime: string | null;
}

async function stored(sql: Db, dataDir: string, id: string): Promise<(Row & { path: string }) | null> {
  const [row] = await sql<Row[]>`SELECT status, sha256, name, mime FROM attachments WHERE id = ${id}`;
  if (!row || row.status !== 'stored' || row.sha256 === null) return null;
  const path = filePath(dataDir, row.sha256);
  return (await exists(path)) ? { ...row, path } : null;
}

/** The stored file of an attachment, for a Lead task that cites it (D-129); null when it was not stored. */
export async function attachmentPath(sql: Db, dataDir: string, id: string): Promise<string | null> {
  return (await stored(sql, dataDir, id))?.path ?? null;
}

/**
 * The whole text of a text-like attachment (D-128, no excerpt cut since D-321). Null for binary files, files that were
 * not stored, and files that contain a NUL (binary whatever the MIME type says): those are read by path (D-129).
 */
export async function attachmentText(sql: Db, dataDir: string, id: string): Promise<string | null> {
  const row = await stored(sql, dataDir, id);
  if (!row || !isTextLike(row.mime, row.name)) return null;
  const bytes = await readFile(row.path);
  if (bytes.includes(0)) return null;
  return new TextDecoder('utf-8').decode(bytes);
}

const TEXT_MIME = /^(text\/|application\/(json|xml|yaml|x-yaml|toml|javascript|x-sh|x-shellscript|sql|x-ndjson|ld\+json|csv|x-diff|x-patch)\b)|\+(json|xml)$/i;
const TEXT_EXT = new Set(['txt', 'md', 'markdown', 'log', 'csv', 'tsv', 'json', 'jsonl', 'ndjson', 'yaml', 'yml', 'toml', 'ini',
  'xml', 'html', 'htm', 'css', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'c', 'h', 'cpp',
  'hpp', 'cs', 'swift', 'sol', 'cairo', 'move', 'sh', 'bash', 'zsh', 'sql', 'diff', 'patch', 'env', 'conf', 'cfg', 'tex', 'rst',
  'org', 'adoc', 'graphql', 'proto', 'tf', 'nix', 'lock']);

/** Text-like by MIME type, or by extension when the type is missing or generic (`application/octet-stream`). */
export function isTextLike(mime: string | null, name: string | null): boolean {
  if (mime && TEXT_MIME.test(mime)) return true;
  if (mime && mime !== 'application/octet-stream') return false;
  const ext = name?.match(/\.([A-Za-z0-9]+)$/)?.[1]?.toLowerCase();
  return ext !== undefined && TEXT_EXT.has(ext);
}
