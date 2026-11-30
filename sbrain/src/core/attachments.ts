// Attachment files (D-128, issue #55): the content-addressed store under the data dir, and the two read helpers the
// Lead handoff uses (#10, #56). Connectors write files and rows (src/conn/attachments.ts); everyone else only reads.
//
// Layout: <data dir>/files/<sha256 hex>. A file is written once (to a temp name, then renamed), so a path that
// exists is always complete. No encryption, labels or disclosure rules (D-113, D-130).

import { randomBytes } from 'node:crypto';
import { mkdir, open, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Db } from './db.js';
import { sha256 } from './hash.js';

/** Default per-file cap (D-128); a source overrides it with `scope.attachments_max_bytes`. */
export const DEFAULT_ATTACHMENT_MAX_BYTES = 20 * 1024 * 1024;
/** How much of a text-like file Q-read sees (D-128: "the first ~8 KB"). */
export const EXCERPT_BYTES = 8 * 1024;

const SHA_RE = /^[0-9a-f]{64}$/;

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
 * The first ~8 KB of a text-like attachment, as Q-read sees it (D-128). Null for binary files, files that were not
 * stored, and files whose first bytes contain a NUL (binary whatever the MIME type says). A multi-byte character
 * cut by the limit is dropped.
 */
export async function attachmentExcerpt(sql: Db, dataDir: string, id: string): Promise<string | null> {
  const row = await stored(sql, dataDir, id);
  if (!row || !isTextLike(row.mime, row.name)) return null;
  const fh = await open(row.path, 'r');
  try {
    const buf = Buffer.alloc(EXCERPT_BYTES);
    const { bytesRead } = await fh.read(buf, 0, EXCERPT_BYTES, 0);
    const bytes = buf.subarray(0, bytesRead);
    if (bytes.includes(0)) return null;
    return new TextDecoder('utf-8').decode(bytes.subarray(0, utf8Boundary(bytes)));
  } finally {
    await fh.close();
  }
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

/** The length of the longest prefix of `b` that does not end inside a UTF-8 sequence. */
function utf8Boundary(b: Uint8Array): number {
  let i = b.length;
  // Walk back over continuation bytes (10xxxxxx) to the lead byte of the last sequence.
  let back = 0;
  while (i - back - 1 >= 0 && back < 3 && ((b[i - back - 1] ?? 0) & 0xc0) === 0x80) back++;
  const lead = b[i - back - 1];
  if (lead === undefined || lead < 0xc0) return i; // ASCII or a stray continuation: keep everything
  const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : 2;
  return back + 1 >= need ? i : i - back - 1;
}
