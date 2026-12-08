// The search index of the knowledge repository (MEMORY.md §8.6; plan step 4b S2; D-336): `knowledge_files` holds the
// sections of every file at HEAD, split at `##` headings by code, for memory_search. Read from git objects, never
// from the working tree, so a file a running session is half-way through writing is not indexed. Incremental: the
// files that changed between the indexed commit and HEAD; a full rebuild when there is no indexed commit or git no
// longer knows it. An instance cache: not exported, rebuilt from the repository.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { register } from '../core/children.js';
import type { Sql } from '../core/db.js';

export interface Section {
  section: number;
  /** The `##` heading's title; null for section 0 (the text before the first heading). */
  heading: string | null;
  /** The section's text, its heading line included. */
  text: string;
}

const HEADING_RE = /^##[ \t]+(.+?)[ \t#]*$/;
const FENCE_RE = /^\s*(```|~~~)/;
const ENTITY_RE = /^sbrain-entity:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s*$/i;
const PROJECT_RE = /^projects\/([a-z0-9][a-z0-9_-]{0,31})\//;

/**
 * A file's sections: a new one at each `##` line outside a fenced code block. Section 0 is the text before the first
 * heading and is left out when it is blank; the numbers stay positional, so `path#n` names the same section however
 * section 0 turns out.
 */
export function splitSections(text: string): Section[] {
  const out: Section[] = [];
  let cur: Section = { section: 0, heading: null, text: '' };
  const lines: string[] = [];
  let fenced = false;
  const flush = (): void => {
    cur.text = lines.join('\n').replace(/\s+$/, '');
    if (cur.text.trim() !== '') out.push(cur);
    lines.length = 0;
  };
  for (const line of text.split(/\r?\n/)) {
    if (FENCE_RE.test(line)) fenced = !fenced;
    const h = fenced ? null : HEADING_RE.exec(line);
    if (h) {
      flush();
      cur = { section: cur.section + 1, heading: h[1] ?? '', text: '' };
    }
    lines.push(line);
  }
  flush();
  return out;
}

/** `project:<slug>` for a file under `projects/<slug>/`, else `main` (MEMORY.md §8.7). */
export function fileScope(path: string): string {
  const m = PROJECT_RE.exec(path);
  return m?.[1] ? `project:${m[1]}` : 'main';
}

/** Files that are not memory: anything under a dot directory (`.sbrain/`, `.git*`) or a dotfile. */
export function indexable(path: string): boolean {
  return path !== '' && !path.includes('\n') && !path.split('/').some((p) => p.startsWith('.'));
}

/** Runs git in `dir`; the child is registered, so a halt kills it. Resolves with stdout, or null on a non-zero exit. */
export function git(dir: string, args: readonly string[], input?: string): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const child = spawn('git', ['-C', dir, ...args], { stdio: ['pipe', 'pipe', 'ignore'] });
    register(child);
    const chunks: Buffer[] = [];
    child.stdout.on('data', (c: Buffer) => chunks.push(c));
    child.on('error', () => resolve(null));
    child.on('close', (code) => resolve(code === 0 ? Buffer.concat(chunks) : null));
    child.stdin.on('error', () => { /* the child exited early: close reports it */ });
    child.stdin.end(input ?? '');
  });
}

/** The blobs at `rev` for `paths`, by path; a path that is missing there or is not a text blob is absent. */
export async function readBlobs(dir: string, rev: string, paths: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (paths.length === 0) return out;
  const buf = await git(dir, ['cat-file', '--batch'], paths.map((p) => `${rev}:${p}\n`).join(''));
  if (buf === null) throw new Error('git cat-file failed');
  let at = 0;
  for (const path of paths) {
    const nl = buf.indexOf(0x0a, at);
    if (nl < 0) break;
    const header = buf.subarray(at, nl).toString('utf8');
    at = nl + 1;
    const m = /^[0-9a-f]+ (\w+) (\d+)$/.exec(header);
    if (!m) continue; // `<object> missing` or ambiguous: no content follows
    const size = Number(m[2]);
    const body = buf.subarray(at, at + size);
    at += size + 1;
    if (m[1] !== 'blob' || body.includes(0)) continue; // a submodule or a binary file
    out.set(path, body.toString('utf8'));
  }
  return out;
}

export interface ReindexResult {
  /** The commit the index now reflects; null when the repository has none (or is not there). */
  head: string | null;
  /** Paths re-read (changed, added or deleted since the indexed commit); every file on a full rebuild. */
  paths: number;
  full: boolean;
}

/**
 * Brings `knowledge_files` to the repository's HEAD. Idempotent: a second call at the same HEAD reads nothing. A
 * rename is a delete plus an add. Serialized by an advisory lock; a pass that finds another already moved the index
 * leaves it. `sbrain serve` calls it at boot and on every sweep (orch/start.ts).
 */
export async function reindex(sql: Sql, dir: string): Promise<ReindexResult> {
  if (!existsSync(join(dir, '.git'))) return { head: null, paths: 0, full: false };
  const top = (await git(dir, ['log', '-1', '--format=%H%x00%cI', 'HEAD']))?.toString('utf8').trim() ?? '';
  const [head = '', time = ''] = top.split('\0');
  if (head === '') return { head: null, paths: 0, full: false };
  const [row] = await sql<{ head: string }[]>`SELECT head FROM knowledge_index`;
  const last = row?.head ?? null;
  if (last === head) return { head, paths: 0, full: false };
  const diff = last === null ? null : await git(dir, ['diff', '--name-only', '-z', '--no-renames', last, head]);
  const full = diff === null;
  const listed = full ? await git(dir, ['ls-tree', '-r', '-z', '--name-only', head]) : diff;
  if (listed === null) throw new Error('git ls-tree failed');
  const paths = listed.toString('utf8').split('\0').filter((p) => p !== '');
  const blobs = await readBlobs(dir, head, paths.filter(indexable));
  const rows = [...blobs].flatMap(([path, text]) => {
    const entity = ENTITY_RE.exec(text.split('\n', 1)[0] ?? '')?.[1]?.toLowerCase() ?? null;
    return splitSections(text).map((s) => ({ path, section: s.section, heading: s.heading, text: s.text, entity_id: entity,
      scope: fileScope(path), commit: head, changed_at: new Date(time) }));
  });
  let moved = false;
  await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext('knowledge_index'))`;
    const [now] = await tx<{ head: string }[]>`SELECT head FROM knowledge_index`;
    if ((now?.head ?? null) !== last) {
      moved = true;
      return;
    }
    if (full) await tx`DELETE FROM knowledge_files`;
    else await tx`DELETE FROM knowledge_files WHERE path = ANY(${paths}::text[])`;
    for (let i = 0; i < rows.length; i += 500) {
      await tx`INSERT INTO knowledge_files ${tx(rows.slice(i, i + 500), 'path', 'section', 'heading', 'text', 'entity_id', 'scope',
        'commit', 'changed_at')}`;
    }
    await tx`INSERT INTO knowledge_index (id, head, at) VALUES (true, ${head}, now())
             ON CONFLICT (id) DO UPDATE SET head = EXCLUDED.head, at = EXCLUDED.at`;
  });
  return moved ? { head: null, paths: 0, full: false } : { head, paths: paths.length, full };
}
