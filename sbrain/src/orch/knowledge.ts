// The search index of the knowledge repository (MEMORY.md §8.6; plan step 4b S2; D-336): `knowledge_files` holds the
// sections of every file at HEAD, split at `##` headings by code, for memory_search. Read from git objects, never
// from the working tree, so a file a running session is half-way through writing is not indexed. Incremental: the
// files that changed between the indexed commit and HEAD; a full rebuild when there is no indexed commit or git no
// longer knows it. An instance cache: not exported, rebuilt from the repository.
// The commit queue (MEMORY §8.2, D-342): agents edit files, orch commits them. A turn's file edits (Edit, Write,
// NotebookEdit; Codex's fileChange) become one `knowledge.commit` job, enqueued with the turn's reply or output;
// `commitPaths` commits only those paths, one commit at a time per repository, then the index follows HEAD. The sync with
// the owner's remote (ops/knowledge-sync.ts, D-357) takes the same per-repository lock to bring the owner's edits in.

import { spawn } from 'node:child_process';
import { existsSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { register } from '../core/children.js';
import { crashPoint } from '../core/crash.js';
import type { Db, Sql } from '../core/db.js';
import type { JsonObject } from '../core/hash.js';
import { DeferJobError, enqueue } from './jobs.js';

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

// D-395. Only automatic prompt copies get a short citation. The originating file,
// search index, memory_get and the forget operation retain the complete provenance.
export function compactEvidence(body: string): string {
  return body.replace(/ · evidence ((?:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12} )+[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})(?= · state \{|$)/gim,
    (_, raw: string) => {
      const [first, ...others] = raw.split(' ');
      return ' · evidence ' + first + ' (+' + others.length + ' in file)';
    });
}

// An explicit Essentials section keeps a detailed history out of routine replies.
// Full profiles remain available on owner mention, search and explicit reads.
export function recipientContext(body: string): string {
  const sections = splitSections(body);
  const essentials = sections.find((s) => s.heading === 'Essentials');
  if (!essentials || !essentials.text.includes('\n')) return compactEvidence(body);
  return compactEvidence(sections.filter((s) => s.section === 0 || s === essentials).map((s) => s.text).join('\n\n'));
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
export async function git(dir: string, args: readonly string[], input?: string): Promise<Buffer | null> {
  const r = await gitRun(dir, args, input);
  return r.code === 0 ? r.out : null;
}

/** git in `dir` with its exit code and stderr (null code: it could not start); registered with its group, so a halt kills it. */
export function gitRun(dir: string, args: readonly string[], input?: string): Promise<{ code: number | null; out: Buffer; err: string }> {
  return new Promise((resolve) => {
    // Its own process group, killed whole by a halt: a hook, an alias or a helper git starts dies with it (a killed git
    // alone can leave a grandchild holding its pipes, and `close` would wait for it).
    const child = spawn('git', ['-C', dir, ...args], { stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    const killGroup = (): boolean => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
        return true;
      } catch {
        return child.kill('SIGKILL');
      }
    };
    register({ get exitCode() { return child.exitCode; }, get signalCode() { return child.signalCode; }, kill: killGroup,
      once: (e, l) => child.once(e, l) });
    const chunks: Buffer[] = [];
    let err = '';
    child.stdout.on('data', (c: Buffer) => chunks.push(c));
    child.stderr.on('data', (c: Buffer) => { err = (err + c.toString('utf8')).slice(-2000); });
    child.on('error', (e) => resolve({ code: null, out: Buffer.alloc(0), err: e.message }));
    child.on('close', (code) => resolve({ code: code ?? null, out: Buffer.concat(chunks), err }));
    child.stdin.on('error', () => { /* the child exited early: close reports it */ });
    child.stdin.end(input ?? '');
  });
}

// ─────────────────────────────── the commit queue (D-342) ───────────────────────────────

/** Commits carry an identity of their own, so they work before the sbrain user has one (as harness/knowledge.ts does). */
export const COMMIT_IDENTITY = ['-c', 'user.name=sbrain', '-c', 'user.email=sbrain@localhost', '-c', 'commit.gpgsign=false'];

/** One commit at a time per repository in this process (`sbrain serve` holds the single-instance lock, D-113). */
const commitChains = new Map<string, Promise<unknown>>();

/** Runs `fn` alone among the commits to `dir` in this process (commitPaths, the curator's merge, D-346). */
export function serialized<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const prev = commitChains.get(dir) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.catch(() => undefined);
  commitChains.set(dir, tail);
  void tail.then(() => { if (commitChains.get(dir) === tail) commitChains.delete(dir); });
  return next;
}

/** A git failure because another git process holds `.git/index.lock` (an agent's own git, a crash's leftover). */
export function lockError(err: string): boolean {
  return /index\.lock/.test(err);
}

export async function gitOrThrow(dir: string, args: readonly string[], what: string): Promise<Buffer> {
  const r = await gitRun(dir, args);
  if (r.code === 0) return r.out;
  // Another git holds the index: the job waits and tries again, without spending an attempt.
  if (lockError(r.err)) throw new DeferJobError(`knowledge ${what}: the index is locked`, 2_000);
  throw new Error(`knowledge ${what} failed: ${r.err.trim().slice(0, 300)}`);
}

/**
 * The paths of `touched` (absolute, a turn's file edits) that lie in the repository `dir`, relative to it; never under
 * `.git/`. A path outside it (a Lead's worktree, a scratch file) is not memory.
 */
export function knowledgePaths(dir: string, touched: readonly string[]): string[] {
  const roots = [resolve(dir)];
  try {
    const real = realpathSync(dir);
    if (real !== roots[0]) roots.push(real);
  } catch { /* not there: the plain path only */ }
  const out = new Set<string>();
  for (const t of touched) {
    for (const root of roots) {
      const rel = relative(root, resolve(root, t)).split(sep).join('/');
      if (rel === '' || rel.startsWith('../') || rel === '..' || isAbsolute(rel)) continue;
      if (rel === '.git' || rel.startsWith('.git/')) break;
      out.add(rel);
      break;
    }
  }
  return [...out].sort();
}

/**
 * Commits `paths` (relative to `dir`) as they are in the working tree, and only them (MEMORY §8.2, D-342): what other
 * sessions changed or staged stays out of the commit. One commit at a time per repository (in-process). Returns the new
 * commit, or null when none of the paths changed (a re-run after the commit, an edit undone). Another git holding the
 * index defers the job (DeferJobError); any other git failure throws. `opts.identity`: the author's `-c` arguments, sbrain's
 * (COMMIT_IDENTITY) by default; the web cockpit's owner corrections pass the owner's, so the curator sees an owner edit
 * (orch/curator.ts ownerEdits, issue #103).
 */
export async function commitPaths(dir: string, paths: readonly string[], message: string,
  opts: { identity?: readonly string[] } = {}): Promise<string | null> {
  if (paths.length === 0 || !existsSync(join(dir, '.git'))) return null;
  return serialized(dir, async () => {
    const status = await gitOrThrow(dir, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--', ...paths], 'status');
    const changed = status.toString('utf8').split('\0').filter((e) => e.length > 3).map((e) => e.slice(3));
    if (changed.length === 0) return null;
    await gitOrThrow(dir, ['add', '-A', '--', ...changed], 'add');
    const staged = await gitRun(dir, ['diff', '--cached', '--quiet', '--', ...changed]);
    if (staged.code === 0) return null; // the edits put the files back as they were at HEAD
    await gitOrThrow(dir, [...(opts.identity ?? COMMIT_IDENTITY), 'commit', '-q', '--no-verify', '-m', message, '--only', '--', ...changed], 'commit');
    crashPoint('orch.commit.after_git_commit'); // restart: the job runs again, finds nothing to commit, and reindexes
    return (await gitOrThrow(dir, ['rev-parse', 'HEAD'], 'rev-parse')).toString('utf8').trim();
  });
}

/**
 * Boot recovery (`sbrain serve`, under its single-instance lock): a `.git/index.lock` left by a git process that died
 * with sbrain would block every commit. Returns whether one was removed.
 */
export function removeStaleIndexLock(dir: string): boolean {
  const lock = join(dir, '.git', 'index.lock');
  if (!existsSync(lock)) return false;
  rmSync(lock, { force: true });
  return true;
}

/**
 * Boot recovery and the curator (D-346): a merge a dead process left half-done (`.git/MERGE_HEAD`) is aborted, so the
 * next commit is not refused. Returns whether one was.
 */
export async function abortStaleMerge(dir: string): Promise<boolean> {
  if (!existsSync(join(dir, '.git', 'MERGE_HEAD'))) return false;
  if ((await gitRun(dir, ['merge', '--abort'])).code !== 0) await gitRun(dir, ['reset', '-q', '--merge']);
  return true;
}

/** The `knowledge.commit` job's payload: the paths to commit, relative to the repository, and the commit message. */
export interface KnowledgeCommit extends JsonObject {
  paths: string[];
  message: string;
}

/**
 * Enqueues the commit of a turn's edits inside the repository (D-342), in the caller's transaction (the one that stores
 * the turn's reply or output): nothing when the turn edited no file there. `key`: one commit job per turn.
 */
export async function enqueueKnowledgeCommit(tx: Db, dir: string | null | undefined, touched: readonly string[] | undefined,
  key: string, message: string): Promise<boolean> {
  if (!dir || !touched || touched.length === 0) return false;
  const paths = knowledgePaths(dir, touched);
  if (paths.length === 0) return false;
  await enqueue(tx, 'knowledge.commit', { paths, message } satisfies KnowledgeCommit, { jobKey: `knowledge:commit:${key}` });
  return true;
}

/** The `knowledge.commit` job: the paths committed, then the search index brought to the new HEAD. */
export async function knowledgeCommitStage(deps: { sql: Sql; knowledgeDir?: string | null | undefined; knowledgeCommitted?: () => void },
  job: KnowledgeCommit): Promise<void> {
  if (!deps.knowledgeDir) return;
  const commit = await commitPaths(deps.knowledgeDir, job.paths, job.message);
  await reindex(deps.sql, deps.knowledgeDir);
  if (commit !== null) deps.knowledgeCommitted?.(); // the sync with the owner's remote pushes it (D-357)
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
  /** Sections the database refused (`path#section: error`), left out of the index (D-436); absent when none. */
  skipped?: string[];
}

/**
 * Brings `knowledge_files` to the repository's HEAD. Idempotent: a second call at the same HEAD reads nothing. A
 * rename is a delete plus an add. Serialized by an advisory lock; a pass that finds another already moved the index
 * starts again from there. `sbrain serve` calls it at boot and on every sweep (orch/start.ts).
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
  const rows = indexRows(blobs, head, time);
  const skipped: string[] = [];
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
    // One section the database refuses never keeps the others out (D-436): a batch that fails is inserted row by row,
    // each under its own savepoint, and a refused section is left out and reported.
    const insert = (db: Sql | typeof tx, batch: typeof rows) => db`INSERT INTO knowledge_files ${db(batch, 'path', 'section',
      'heading', 'text', 'entity_id', 'scope', 'commit', 'changed_at')}`;
    for (let i = 0; i < rows.length; i += 500) {
      const batch = rows.slice(i, i + 500);
      try {
        await tx.savepoint((sp) => insert(sp, batch));
      } catch {
        for (const row of batch) {
          try {
            await tx.savepoint((sp) => insert(sp, [row]));
          } catch (e) {
            skipped.push(`${row.path}#${row.section}: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
          }
        }
      }
    }
    await tx`INSERT INTO knowledge_index (id, head, at) VALUES (true, ${head}, now())
             ON CONFLICT (id) DO UPDATE SET head = EXCLUDED.head, at = EXCLUDED.at`;
  });
  // Another pass moved the index meanwhile (a commit job next to a note job, D-343): read again from where it is now, so
  // the last pass to finish leaves the index at the newest HEAD.
  return moved ? reindex(sql, dir) : { head, paths: paths.length, full, ...(skipped.length > 0 ? { skipped } : {}) };
}

// ─────────────────────────────── "To check" (D-346) ───────────────────────────────

const TO_CHECK_RE = /^to check$/i;
const INDEX_RE = /^(?:MEMORY\.md|projects\/([a-z0-9][a-z0-9_-]{0,31})\/PROJECT\.md)$/;

/**
 * `text` with `lines` added at the end of its `## To check` section; the section is made, before `## Dormant` (or at the
 * end), when there is none. Pure.
 */
export function withToCheck(text: string, lines: readonly string[]): string {
  if (lines.length === 0) return text;
  const rows = text.split('\n');
  const at = rows.findIndex((l) => TO_CHECK_RE.test(HEADING_RE.exec(l)?.[1]?.trim() ?? ''));
  if (at >= 0) {
    let end = rows.findIndex((l, i) => i > at && HEADING_RE.test(l));
    if (end < 0) end = rows.length;
    while (end > at + 1 && (rows[end - 1] ?? '').trim() === '') end--;
    rows.splice(end, 0, ...lines);
    return rows.join('\n');
  }
  const dormant = rows.findIndex((l) => /^dormant$/i.test(HEADING_RE.exec(l)?.[1]?.trim() ?? ''));
  if (dormant >= 0) {
    rows.splice(dormant, 0, '## To check', '', ...lines, '');
    return rows.join('\n');
  }
  return `${text.replace(/\s*$/, '')}\n\n## To check\n\n${lines.join('\n')}\n`;
}

/**
 * The items of the `## To check` sections of the indexes at HEAD (MEMORY.md, then each projects/<slug>/PROJECT.md,
 * prefixed `<slug>: `), for the daily brief (D-346). Empty without a repository.
 */
export async function toCheckAtHead(dir: string | null | undefined): Promise<string[]> {
  if (!dir || !existsSync(join(dir, '.git'))) return [];
  const listed = await git(dir, ['ls-tree', '-r', '-z', '--name-only', 'HEAD']);
  if (listed === null) return [];
  const paths = listed.toString('utf8').split('\0').filter((p) => INDEX_RE.test(p)).sort((a, b) => Number(a !== 'MEMORY.md') - Number(b !== 'MEMORY.md') || a.localeCompare(b));
  const blobs = await readBlobs(dir, 'HEAD', paths);
  return paths.flatMap((p) => {
    const slug = INDEX_RE.exec(p)?.[1];
    const section = splitSections(blobs.get(p) ?? '').find((x) => TO_CHECK_RE.test(x.heading?.trim() ?? ''));
    return (section?.text.split('\n').slice(1) ?? []).flatMap((l) => {
      const m = /^\s*[-*]\s+(.+?)\s*$/.exec(l);
      return m?.[1] ? [slug ? `${slug}: ${m[1]}` : m[1]] : [];
    });
  });
}

export function indexRows(blobs: Map<string, string>, head: string, time: string) {
  return [...blobs].flatMap(([path, text]) => {
    const entity = ENTITY_RE.exec(text.split('\n', 1)[0] ?? '')?.[1]?.toLowerCase() ?? null;
    return splitSections(text).map((s) => ({ path, section: s.section, heading: s.heading, text: s.text, entity_id: entity,
      scope: fileScope(path), commit: head, changed_at: new Date(time) }));
  });
}
