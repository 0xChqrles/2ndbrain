// knowledge/ synced both ways with the owner's private git remote (MEMORY.md §8.1, D-357). The owner clones the remote
// (Obsidian or any editor), edits files or drops material in inbox/, and pushes; sbrain pulls it in and pushes the
// agents' commits. Ops, like the backup: not an outbox action (it moves the owner's own memory to the owner's own repo).
//
//   one run     fetch origin/<branch> (the repository's current branch, pushed to the same name); bring it into the
//               local branch; push; a rejected push (the owner pushed meanwhile) loops fetch → merge → push. A remote
//               without the branch (an empty repo) gets the whole history on the first push.
//   the merge   computed off the working tree (`git merge-tree --write-tree`), so a session's uncommitted edits are never
//               touched or committed. The owner wins: a conflicting hunk takes the remote's side (`git merge-file
//               --theirs`), a modify/delete takes the remote's side (deleted if the owner deleted it, the owner's file if
//               an agent deleted it). The agents' losing version stays in history (the merge's first parent); history is
//               never rewritten and nothing is force-pushed. A remote that is ahead only is a fast-forward.
//   applying    under the commit queue's per-repository lock (orch/knowledge.ts `serialized`): the changed paths are
//               checked out from the result and the branch moves (compare-and-swap). A changed path that is dirty in the
//               working tree (a session is writing it) defers the whole run to the next one; a dirty path that already
//               holds the result (a run that died between the files and the ref) does not. Then the search index
//               follows HEAD. The network (fetch, push) runs outside the lock, so a slow remote never holds a commit.
//   halt        every git child is registered (core/children.ts) with its process group, so a halt kills it within the
//               second; a halted process starts no run. Network calls never prompt (GIT_TERMINAL_PROMPT=0); the
//               credentials are the sbrain user's own git config (on the VPS `gh auth git-credential` for github.com).
//
// When: after each `knowledge.commit` job and curator merge, every SYNC_EVERY_MS while serve runs, at serve start, and by
// hand (`sbrain knowledge sync`). Each run is a `knowledge_sync` check (ops/checks.ts): `sbrain status` and /status show
// the last ok run, ahead/behind and the last error; no ok run for an hour is alert 1 (information only). An unchanged
// no-op run only stamps the dead-man row, so the table does not grow every five minutes.

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { register } from '../core/children.js';
import type { Sql } from '../core/db.js';
import type { JsonObject } from '../core/hash.js';
import type { Logger } from '../core/log.js';
import { COMMIT_IDENTITY, lockError, reindex, serialized } from '../orch/knowledge.js';
import { recordCheck } from './checks.js';

/** The timer's period while serve runs. */
export const SYNC_EVERY_MS = 5 * 60_000;
/** A fetch or push that hangs (a dead connection) is killed after this long; the next run tries again. */
export const NETWORK_TIMEOUT_MS = 5 * 60_000;
const ZERO = '0000000000000000000000000000000000000000';

export interface SyncResult {
  ok: boolean;
  /** off: no remote configured; synced: in step; deferred: a changed path is dirty; halted; failed. */
  outcome: 'off' | 'synced' | 'deferred' | 'halted' | 'failed';
  branch: string | null;
  /** Remote commits brought in. */
  pulled: number;
  /** Local commits pushed. */
  pushed: number;
  /** The merge commit made (null: none, or a fast-forward). */
  merge: string | null;
  fastForward: boolean;
  /** Paths whose hunks or modify/delete resolved to the owner's side. */
  conflicts: string[];
  /** The dirty paths that deferred the run. */
  deferred: string[];
  /** Commits on the local branch not on the remote, and the other way, after the run. */
  ahead: number;
  behind: number;
  rounds: number;
  error: string | null;
}

interface GitOut {
  code: number | null;
  out: Buffer;
  err: string;
}

/**
 * git in `dir`, never prompting, registered for halt with its process group (a fetch's `git-remote-https`, a credential
 * helper die with it). `timeoutMs`: killed after that long (network calls only).
 */
function run(dir: string, args: readonly string[], o: { input?: string | Buffer; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {})
  : Promise<GitOut> {
  return new Promise((resolve) => {
    const child = spawn('git', ['-C', dir, ...args], { stdio: ['pipe', 'pipe', 'pipe'], detached: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...o.env } });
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
    const timer = o.timeoutMs === undefined ? null : setTimeout(killGroup, o.timeoutMs);
    const chunks: Buffer[] = [];
    let err = '';
    let done = false;
    const finish = (r: GitOut): void => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve(r);
    };
    child.stdout.on('data', (c: Buffer) => chunks.push(c));
    child.stderr.on('data', (c: Buffer) => { err = (err + c.toString('utf8')).slice(-4000); });
    child.on('error', (e) => finish({ code: null, out: Buffer.alloc(0), err: e.message }));
    child.on('close', (code) => finish({ code: code ?? null, out: Buffer.concat(chunks), err }));
    // A killed git whose grandchild still holds a pipe never closes it: the exit decides, a moment later.
    child.on('exit', (code, signal) => {
      if (signal !== null) setTimeout(() => finish({ code: null, out: Buffer.concat(chunks), err: `${err}killed (${signal})` }), 200);
      else setTimeout(() => finish({ code: code ?? null, out: Buffer.concat(chunks), err }), 2_000);
    });
    child.stdin.on('error', () => { /* the child exited early: close reports it */ });
    child.stdin.end(o.input ?? '');
  });
}

class SyncError extends Error {}
class Deferred extends Error {
  readonly paths: string[];
  constructor(paths: string[]) {
    super('deferred');
    this.paths = paths;
  }
}

const firstLine = (s: string): string => s.split('\n').map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('hint:'))
  .join(' ').replace(/https?:\/\/\S+/g, '<remote>').slice(0, 200);

async function ok(dir: string, args: readonly string[], what: string, o?: Parameters<typeof run>[2]): Promise<Buffer> {
  const r = await run(dir, args, o);
  if (r.code === 0) return r.out;
  if (lockError(r.err)) throw new Deferred([]);
  throw new SyncError(`${what}: ${firstLine(r.err) || `git exited ${r.code ?? 'by a signal'}`}`);
}

const text = (b: Buffer): string => b.toString('utf8').trim();
const nul = (b: Buffer): string[] => b.toString('utf8').split('\0').filter((p) => p !== '');

async function revParse(dir: string, rev: string): Promise<string | null> {
  const r = await run(dir, ['rev-parse', '-q', '--verify', `${rev}^{commit}`]);
  return r.code === 0 ? text(r.out) : null;
}

async function isAncestor(dir: string, a: string, b: string): Promise<boolean> {
  return (await run(dir, ['merge-base', '--is-ancestor', a, b])).code === 0;
}

async function count(dir: string, range: string): Promise<number> {
  return Number(text(await ok(dir, ['rev-list', '--count', range], 'rev-list')));
}

/** `remote.origin.url` set to `url` (added when missing, with the default fetch refspec). */
async function ensureOrigin(dir: string, url: string): Promise<void> {
  const r = await run(dir, ['config', '--get', 'remote.origin.url']);
  if (r.code !== 0) await ok(dir, ['remote', 'add', 'origin', url], 'remote add');
  else if (text(r.out) !== url) await ok(dir, ['remote', 'set-url', 'origin', url], 'remote set-url');
}

/** origin/<branch> fetched; null when the remote has no such branch (an empty repository). */
async function fetch(dir: string, branch: string, timeoutMs: number): Promise<string | null> {
  const ref = `refs/remotes/origin/${branch}`;
  const r = await run(dir, ['fetch', '-q', '--no-tags', '--no-write-fetch-head', 'origin', `+refs/heads/${branch}:${ref}`], { timeoutMs });
  if (r.code !== 0) {
    if (/couldn't find remote ref/i.test(r.err)) {
      await run(dir, ['update-ref', '-d', ref]);
      return null;
    }
    throw new SyncError(`fetch: ${firstLine(r.err) || 'failed'}`);
  }
  return revParse(dir, ref);
}

interface Stage {
  mode: string;
  oid: string;
}

/**
 * The tree of HEAD merged with `theirs`, the owner winning every conflict: a content conflict takes the remote's hunks,
 * a modify/delete the remote's side. Returns the tree and the paths resolved to the remote.
 */
async function ownerWinsTree(dir: string, ours: string, theirs: string): Promise<{ tree: string; conflicts: string[] }> {
  const r = await run(dir, ['merge-tree', '--write-tree', '-z', '--no-messages', '--allow-unrelated-histories', ours, theirs]);
  if (r.code !== 0 && r.code !== 1) throw new SyncError(`merge-tree: ${firstLine(r.err) || 'failed'}`);
  const [tree = '', ...entries] = r.out.toString('utf8').split('\0');
  if (!/^[0-9a-f]{40,64}$/.test(tree)) throw new SyncError('merge-tree: no tree');
  if (r.code === 0) return { tree, conflicts: [] };
  const stages = new Map<string, Map<number, Stage>>();
  for (const e of entries) {
    const m = /^(\d+) ([0-9a-f]+) ([123])\t([\s\S]+)$/.exec(e);
    if (!m) continue;
    const path = m[4] ?? '';
    const s = stages.get(path) ?? new Map<number, Stage>();
    s.set(Number(m[3]), { mode: m[1] ?? '', oid: m[2] ?? '' });
    stages.set(path, s);
  }
  const lines: string[] = [];
  const tmp = mkdtempSync(join(tmpdir(), 'sbrain-sync-'));
  try {
    for (const [path, s] of stages) {
      const base = s.get(1);
      const mine = s.get(2);
      const owner = s.get(3);
      if (!owner) { // the owner deleted it: deleted
        lines.push(`0 ${ZERO}\t${path}`);
        continue;
      }
      if (!mine || owner.mode !== mine.mode || !/^100/.test(owner.mode)) { // an agent deleted it, or not two plain files
        lines.push(`${owner.mode} ${owner.oid}\t${path}`);
        continue;
      }
      const blob = async (st: Stage | undefined, name: string): Promise<string> => {
        const f = join(tmp, name);
        writeFileSync(f, st ? await ok(dir, ['cat-file', 'blob', st.oid], 'cat-file') : Buffer.alloc(0));
        return f;
      };
      const [fo, fb, ft] = [await blob(mine, 'ours'), await blob(base, 'base'), await blob(owner, 'theirs')];
      const m = await run(dir, ['merge-file', '-q', '-p', '--theirs', fo, fb, ft]);
      if (m.code !== 0 || m.out.includes(0)) { // binary, or merge-file could not: the owner's file whole
        lines.push(`${owner.mode} ${owner.oid}\t${path}`);
        continue;
      }
      const oid = text(await ok(dir, ['hash-object', '-w', '--stdin'], 'hash-object', { input: m.out }));
      lines.push(`${owner.mode} ${oid}\t${path}`);
    }
    const index = join(tmp, 'index');
    const env = { GIT_INDEX_FILE: index };
    await ok(dir, ['read-tree', tree], 'read-tree', { env });
    await ok(dir, ['update-index', '-z', '--index-info'], 'update-index', { env, input: lines.map((l) => `${l}\0`).join('') });
    return { tree: text(await ok(dir, ['write-tree'], 'write-tree', { env })), conflicts: [...stages.keys()].sort() };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** Every path the working tree or the index has changed against HEAD, untracked files included. */
async function dirtyPaths(dir: string): Promise<string[]> {
  const out = await ok(dir, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all'], 'status');
  return nul(out).filter((e) => e.length > 3).map((e) => e.slice(3));
}

/** The blob of `rev:path` (null: absent there). */
async function blobAt(dir: string, rev: string, path: string): Promise<string | null> {
  const r = await run(dir, ['rev-parse', '-q', '--verify', `${rev}:${path}`]);
  return r.code === 0 ? text(r.out) : null;
}

/** Whether a dirty `path` already holds the target (a run that died between the files and the ref): not a blocker. */
async function alreadyApplied(dir: string, head: string, target: string, path: string): Promise<boolean> {
  const want = await blobAt(dir, target, path);
  const abs = join(dir, path);
  const work = existsSync(abs) ? text(await ok(dir, ['hash-object', '--', path], 'hash-object')) : null;
  if (work !== want) return false;
  const staged = nul(await ok(dir, ['ls-files', '-s', '-z', '--', path], 'ls-files'))[0];
  const idx = staged ? (/^\d+ ([0-9a-f]+) /.exec(staged)?.[1] ?? null) : null;
  return idx === want || idx === await blobAt(dir, head, path);
}

/**
 * HEAD moved to `target` (a descendant of HEAD) under the commit lock: the changed paths checked out from it, the
 * branch compare-and-swapped. A changed path a session is writing defers (Deferred); nothing else in the working tree or
 * the index is touched. Returns the changed paths.
 */
async function apply(dir: string, head: string, target: string, why: string): Promise<string[]> {
  const changed = nul(await ok(dir, ['diff', '--name-only', '-z', '--no-renames', head, target], 'diff'));
  const dirty = await dirtyPaths(dir);
  const blocking: string[] = [];
  for (const p of changed) {
    const hits = dirty.filter((d) => d === p || d.startsWith(`${p}/`) || p.startsWith(`${d}/`));
    if (hits.length === 0) continue;
    if (hits.length === 1 && hits[0] === p && await alreadyApplied(dir, head, target, p)) continue;
    blocking.push(...hits);
  }
  if (blocking.length > 0) throw new Deferred([...new Set(blocking)].sort());
  const present: string[] = [];
  const gone: string[] = [];
  for (const p of changed) ((await blobAt(dir, target, p)) === null ? gone : present).push(p);
  const list = (ps: string[]): string => ps.map((p) => `${p}\0`).join('');
  if (gone.length > 0) {
    await ok(dir, ['--literal-pathspecs', 'rm', '-q', '-f', '--ignore-unmatch', '--pathspec-from-file=-', '--pathspec-file-nul'],
      'rm', { input: list(gone) });
  }
  if (present.length > 0) {
    await ok(dir, ['--literal-pathspecs', 'checkout', target, '--pathspec-from-file=-', '--pathspec-file-nul'], 'checkout',
      { input: list(present) });
  }
  await ok(dir, ['update-ref', '-m', why, 'HEAD', target, head], 'update-ref');
  return changed;
}

interface Integrated {
  changed: boolean;
  pulled: number;
  merge: string | null;
  fastForward: boolean;
  conflicts: string[];
}

/** origin/<branch> brought into the local branch, the owner winning (see the header). Under the commit lock. */
async function integrate(dir: string, branch: string, remote: string | null): Promise<Integrated> {
  const none: Integrated = { changed: false, pulled: 0, merge: null, fastForward: false, conflicts: [] };
  const head = await revParse(dir, 'HEAD');
  if (head === null) throw new SyncError('the knowledge repository has no commit');
  if (remote === null || await isAncestor(dir, remote, head)) return none;
  const pulled = await count(dir, `${head}..${remote}`);
  if (await isAncestor(dir, head, remote)) {
    await apply(dir, head, remote, `knowledge sync: fast-forward to origin/${branch}`);
    return { changed: true, pulled, merge: null, fastForward: true, conflicts: [] };
  }
  const { tree, conflicts } = await ownerWinsTree(dir, head, remote);
  const message = [`knowledge sync: merge the owner's edits from origin/${branch}`, '',
    `${pulled} commit${pulled === 1 ? '' : 's'} from the remote.`,
    ...(conflicts.length === 0 ? [] : [`Conflicts resolved to the owner's side (the agents' version stays in the first parent):`,
      ...conflicts.map((p) => `- ${p}`)])].join('\n');
  const merge = text(await ok(dir, [...COMMIT_IDENTITY, 'commit-tree', tree, '-p', head, '-p', remote, '-F', '-'], 'commit-tree',
    { input: `${message}\n` }));
  await apply(dir, head, merge, `knowledge sync: merge origin/${branch}`);
  return { changed: true, pulled, merge, fastForward: false, conflicts };
}

async function aheadBehind(dir: string, branch: string): Promise<{ ahead: number; behind: number }> {
  const remote = await revParse(dir, `refs/remotes/origin/${branch}`);
  if (remote === null) return { ahead: (await revParse(dir, 'HEAD')) === null ? 0 : await count(dir, 'HEAD'), behind: 0 };
  const [a = '0', b = '0'] = text(await ok(dir, ['rev-list', '--left-right', '--count', `HEAD...${remote}`], 'rev-list')).split(/\s+/);
  return { ahead: Number(a), behind: Number(b) };
}

export interface SyncOptions {
  dir: string;
  /** SBRAIN_KNOWLEDGE_REMOTE; null or empty: no sync. */
  remote: string | null | undefined;
  /** The halt: checked before each round. */
  halted?: () => boolean;
  /** After a run that changed HEAD's files (serve: reindex). */
  onChanged?: () => Promise<void>;
  networkTimeoutMs?: number;
  /** Tests: called between the fetch and the push of each round (a push race). */
  beforePush?: (round: number) => Promise<void>;
}

/** One sync (see the header). Never throws: the result says what happened. */
export async function syncKnowledge(o: SyncOptions): Promise<SyncResult> {
  const r: SyncResult = { ok: true, outcome: 'off', branch: null, pulled: 0, pushed: 0, merge: null, fastForward: false, conflicts: [],
    deferred: [], ahead: 0, behind: 0, rounds: 0, error: null };
  if (!o.remote) return r;
  const { dir } = o;
  const timeoutMs = o.networkTimeoutMs ?? NETWORK_TIMEOUT_MS;
  let changed = false;
  try {
    if (!existsSync(join(dir, '.git'))) throw new SyncError('the knowledge directory is not a git repository');
    const b = await run(dir, ['symbolic-ref', '-q', '--short', 'HEAD']);
    if (b.code !== 0) throw new SyncError('the knowledge repository is not on a branch');
    const branch = text(b.out);
    r.branch = branch;
    await ensureOrigin(dir, o.remote);
    let lastRejectedAt: string | null | undefined;
    for (;;) {
      if (o.halted?.()) { // a halt between rounds (or one that killed a git child whose failure read as no change)
        r.ok = false;
        r.outcome = 'halted';
        return r;
      }
      r.rounds++;
      const remote = await fetch(dir, branch, timeoutMs);
      const step = await serialized(dir, () => integrate(dir, branch, remote));
      if (step.changed) {
        changed = true;
        r.pulled += step.pulled;
        r.merge = step.merge ?? r.merge;
        r.fastForward ||= step.fastForward;
        r.conflicts = [...new Set([...r.conflicts, ...step.conflicts])].sort();
      }
      const head = await revParse(dir, 'HEAD');
      if (head === null || head === remote) break;
      await o.beforePush?.(r.rounds);
      const n = remote === null ? await count(dir, head) : await count(dir, `${remote}..${head}`);
      const p = await run(dir, ['push', '-q', '--no-verify', 'origin', `${head}:refs/heads/${branch}`], { timeoutMs });
      if (p.code === 0) {
        await ok(dir, ['update-ref', `refs/remotes/origin/${branch}`, head], 'update-ref');
        r.pushed += n;
        break;
      }
      // Rejected because the remote moved (the owner pushed meanwhile): fetch, merge and push again. Rejected while the
      // remote stayed where it was is not a race: fail.
      if (!/rejected|non-fast-forward|fetch first|failed to update ref|stale info/i.test(p.err) || lastRejectedAt === remote) {
        throw new SyncError(`push: ${firstLine(p.err) || 'failed'}`);
      }
      lastRejectedAt = remote;
    }
    r.outcome = 'synced';
  } catch (err) {
    if (err instanceof Deferred) {
      r.outcome = 'deferred';
      r.deferred = err.paths;
    } else {
      r.ok = false;
      r.outcome = o.halted?.() ? 'halted' : 'failed';
      r.error = err instanceof SyncError ? err.message : err instanceof Error ? `${err.name}: ${err.message.slice(0, 160)}` : 'unknown';
    }
  }
  if (r.branch !== null) {
    const ab = await aheadBehind(dir, r.branch).catch(() => null);
    if (ab) Object.assign(r, ab);
  }
  if (changed) await o.onChanged?.();
  return r;
}

/** The check's detail: counts and short git errors only (paths stay in the private repo's history). */
export function syncDetail(r: SyncResult): JsonObject {
  return { outcome: r.outcome, branch: r.branch, pulled: r.pulled, pushed: r.pushed, merge: r.merge, fast_forward: r.fastForward,
    conflicts: r.conflicts.length, deferred: r.deferred.length, ahead: r.ahead, behind: r.behind, rounds: r.rounds,
    ...(r.error === null ? {} : { error: r.error }) };
}

/**
 * Records a run as a `knowledge_sync` check: one `system_checks` row, except an ok run that did nothing and found the
 * same state as the last row, which only stamps the dead-man row. Off and halted runs record nothing.
 */
export async function recordSync(sql: Sql, r: SyncResult, at: Date = new Date()): Promise<void> {
  if (r.outcome === 'off' || r.outcome === 'halted') return;
  const detail = syncDetail(r);
  const idle = r.ok && r.outcome === 'synced' && r.pulled === 0 && r.pushed === 0;
  if (idle) {
    const [last] = await sql<{ ok: boolean; detail: JsonObject }[]>`
      SELECT ok, detail FROM system_checks WHERE kind = 'knowledge_sync' ORDER BY at DESC, id DESC LIMIT 1`;
    if (last?.ok && last.detail['outcome'] === 'synced' && last.detail['ahead'] === r.ahead && last.detail['behind'] === r.behind
      && last.detail['pulled'] === 0 && last.detail['pushed'] === 0) {
      await sql`UPDATE cron_expectations SET last_run_at = ${at}, last_ok_at = ${at} WHERE job = 'knowledge_sync'`;
      return;
    }
  }
  await recordCheck(sql, { kind: 'knowledge_sync', ok: r.ok, detail, at });
}

function agoText(d: Date | null, now: Date): string {
  if (!d) return 'never';
  const min = Math.round((now.getTime() - d.getTime()) / 60_000);
  return min < 1 ? 'just now' : min < 120 ? `${min} min ago` : min < 2880 ? `${Math.round(min / 60)} h ago` : `${Math.round(min / 1440)} d ago`;
}

/** One line for `sbrain status` and /status: the last ok run, ahead/behind, the last error since; null when never run. */
export async function syncStatusText(sql: Sql, now: Date, ago: (d: Date | null, now: Date) => string = agoText)
  : Promise<string | null> {
  const [e] = await sql<{ last_run_at: Date | null; last_ok_at: Date | null; overdue: boolean }[]>`
    SELECT last_run_at, last_ok_at, coalesce(last_ok_at, armed_at) + alert_after < ${now} AS overdue
    FROM cron_expectations WHERE job = 'knowledge_sync'`;
  if (!e) return null;
  const [last] = await sql<{ detail: JsonObject }[]>`
    SELECT detail FROM system_checks WHERE kind = 'knowledge_sync' ORDER BY at DESC, id DESC LIMIT 1`;
  // The first failure since the last ok run, and the latest one's error.
  const [fail] = await sql<{ since: Date | null; error: string | null }[]>`
    SELECT min(at) AS since, (array_agg(detail->>'error' ORDER BY at DESC, id DESC))[1] AS error FROM system_checks
    WHERE kind = 'knowledge_sync' AND NOT ok AND at > coalesce(${e.last_ok_at}::timestamptz, '-infinity')`;
  const d = last?.detail ?? {};
  const n = (k: string): string => (typeof d[k] === 'number' ? String(d[k]) : '?');
  return `last ok ${ago(e.last_ok_at, now)}; ahead ${n('ahead')}, behind ${n('behind')}`
    + `${d['outcome'] === 'deferred' ? `; deferred (${n('deferred')} dirty path${d['deferred'] === 1 ? '' : 's'})` : ''}`
    + `${fail?.since ? `; FAILING since ${ago(fail.since, now)}: ${(fail.error ?? 'unknown').slice(0, 120)}` : ''}`
    + `${e.overdue ? ' (OVERDUE)' : ''}`;
}

/** The serve side: runs coalesced (one at a time; a request during a run makes one more), recorded, and logged. */
export interface KnowledgeSyncer {
  /** Asks for a run soon (after a commit); returns at once. */
  request(): void;
  /** Runs one now (after any running one) and returns its result. */
  runNow(): Promise<SyncResult>;
  /** Stops the timer and waits for the running one. */
  stop(): Promise<void>;
}

export function startKnowledgeSync(o: { sql: Sql; dir: string; remote: string | null | undefined; halted: () => boolean; log: Logger;
  everyMs?: number | null; now?: () => Date }): KnowledgeSyncer {
  const once = async (): Promise<SyncResult> => {
    const r = await syncKnowledge({ dir: o.dir, remote: o.remote, halted: o.halted,
      onChanged: async () => { await reindex(o.sql, o.dir); } });
    await recordSync(o.sql, r, o.now?.() ?? new Date()).catch((err: unknown) =>
      o.log.warn('knowledge sync: record failed', { error: err instanceof Error ? err.name : 'Error' }));
    if (r.outcome === 'failed') o.log.warn('knowledge sync failed', { error: r.error ?? 'unknown' });
    else if (r.pulled > 0 || r.pushed > 0 || r.outcome === 'deferred') {
      o.log.info('knowledge sync', { outcome: r.outcome, pulled: r.pulled, pushed: r.pushed, conflicts: r.conflicts.length,
        deferred: r.deferred.length });
    }
    return r;
  };
  // One run at a time; every request while one runs shares a single next run, which starts after it.
  let chain: Promise<unknown> = Promise.resolve();
  let queued: Promise<SyncResult> | null = null;
  const schedule = (): Promise<SyncResult> => {
    if (queued) return queued;
    const next = chain.then(() => {
      queued = null;
      return once();
    });
    queued = next;
    chain = next.catch(() => undefined);
    return next;
  };
  const enabled = Boolean(o.remote);
  let stopped = false;
  const tick = (): void => {
    if (!enabled || stopped || o.halted()) return;
    void schedule().catch((err: unknown) => o.log.error('knowledge sync crashed', { error: err instanceof Error ? err.name : 'Error' }));
  };
  const timer = enabled && o.everyMs ? setInterval(tick, o.everyMs) : null;
  timer?.unref();
  tick(); // at serve start
  return {
    request: tick,
    runNow: schedule,
    async stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      await chain;
    },
  };
}
