// Project repos and the agents' worktrees (D-242, plan A2, D-273).
//
//   base clone   `<mirrors>/<owner>/<name>`: a bare clone of the project's GitHub repo whose fetch refspec keeps the
//                remote's branches under refs/remotes/origin/* (cloneMirror; a v1.1 `--mirror` clone is converted on
//                its next fetch), so `fetch --prune` never touches the agents' own branches. The synthetic world's
//                repos (buildSyntheticRepo) are plain repositories without an origin and serve as bases the same way.
//   worktrees    `git worktree add` on the base: a Lead keeps one persistent, writable worktree on branch
//                `lead/<project>` at `<data>/worktrees/lead/<project>` (never deleted: it holds the Lead's uncommitted
//                work; backed up, ops/backup.ts); a mission gets one per run on `mission/<id>`, kept after it ends for
//                the owning agent's review (orch/missions.ts, D-281; removeWorktree is never called on it). Each run first
//                fast-forwards a Lead's branch to the base's default branch when it can (never losing work).
//   lease        one session at a time in a Lead's worktree, across processes (leaseLeadWorktree, `<dir>.lease`): a
//                run that finds it busy works in a side worktree on a branch of its own off the Lead's (D-274).
//   quick        each quick-answer process its own worktree `<worktrees>/quick/<slug>.<id>` on branch
//                `quick/<slug>.<id>` off the base's upstream (quickWorktree), removed when the process is retired:
//                two processes never share a directory, and each starts on the upstream's newest commit (D-438).
//
// Git runs with the user's own config (identity, credential helper: agents push from their worktrees) and never
// prompts (GIT_TERMINAL_PROMPT=0, timeouts), so a private or missing repo fails instead of hanging.

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFile, link, lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { uptime } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { Logger } from '../core/log.js';

const run = promisify(execFile);

// ─────────────────────────────── base clones ───────────────────────────────

const REPO_RE = /^([A-Za-z0-9-]+)\/([A-Za-z0-9_-][A-Za-z0-9._-]*)$/;

/** Where a project's repo (`owner/name`, the project's `repo` attribute) is cloned: `<root>/<owner>/<name>` (§13.4). */
export function mirrorDir(root: string, repo: string): string {
  const m = REPO_RE.exec(repo);
  if (!m) throw new Error('invalid repo name');
  return join(root, m[1] ?? '', m[2] ?? '');
}

/** The default clone URL of a GitHub `owner/name` (public repos; issue #32). */
export function githubUrl(repo: string): string {
  if (!REPO_RE.test(repo)) throw new Error('invalid repo name');
  return `https://github.com/${repo}.git`;
}

/**
 * Git with the user's config, never prompting (a repo that needs credentials the helper doesn't have fails instead of
 * hanging), killed at the timeout. With `dir`, repository discovery stops above it, so a base path inside another
 * checkout never reads that one.
 */
function git(args: readonly string[], timeoutMs: number, dir?: string): Promise<{ stdout: string }> {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', ...(dir ? { GIT_CEILING_DIRECTORIES: dirname(resolve(dir)) } : {}) };
  return run('git', [...args], { env, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 });
}

/** The base's `origin` URL, or null: a synthetic repo (`buildSyntheticRepo`, `sim seed`) has no remote. */
export async function mirrorOrigin(dir: string): Promise<string | null> {
  try {
    const { stdout } = await git(['-C', dir, 'config', '--get', 'remote.origin.url'], 10_000, dir);
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

const ORIGIN_REFSPEC = '+refs/heads/*:refs/remotes/origin/*';

/** A v1.1 `git clone --mirror` fetched into refs/heads (and pruned them): it now keeps origin's under refs/remotes. */
async function ensureOriginRefspec(dir: string): Promise<void> {
  const mirror = await git(['-C', dir, 'config', '--get', 'remote.origin.mirror'], 10_000, dir).then((r) => r.stdout.trim(), () => '');
  const spec = await git(['-C', dir, 'config', '--get-all', 'remote.origin.fetch'], 10_000, dir).then((r) => r.stdout.trim(), () => '');
  if (mirror === '' && spec === ORIGIN_REFSPEC) return;
  if (mirror !== '') await git(['-C', dir, 'config', '--unset', 'remote.origin.mirror'], 10_000, dir);
  await git(['-C', dir, 'config', '--replace-all', 'remote.origin.fetch', ORIGIN_REFSPEC], 10_000, dir);
}

const fetchOrigin = async (dir: string, timeoutMs: number): Promise<void> => {
  await ensureOriginRefspec(dir);
  await git(['-C', dir, 'fetch', '--prune', '--quiet', 'origin'], timeoutMs, dir);
};

/**
 * The ref a new Lead branch starts from and is fast-forwarded to: origin's copy of the base's default branch
 * (`refs/remotes/origin/<HEAD's branch>`), or that local branch when there is no origin copy (synthetic repos).
 */
export async function upstreamRef(base: string): Promise<string> {
  const head = await git(['-C', base, 'symbolic-ref', '--quiet', 'HEAD'], 10_000, base).then((r) => r.stdout.trim(), () => '');
  if (!head.startsWith('refs/heads/')) return 'HEAD';
  const remote = `refs/remotes/origin/${head.slice('refs/heads/'.length)}`;
  const ok = await git(['-C', base, 'rev-parse', '--verify', '--quiet', `${remote}^{commit}`], 10_000, base).then(() => true, () => false);
  return ok ? remote : head;
}

/**
 * Clones `url` as a bare base at `dir` (origin's branches under refs/remotes/origin/*), or fetches it when `dir` is
 * already a clone of that URL. Refuses a `dir` that exists with another origin or none (never clobbers a synthetic
 * repo). `head`: the commit of origin's default branch.
 */
export async function cloneMirror(url: string, dir: string, opts: { timeoutMs?: number } = {}): Promise<{ status: 'cloned' | 'fetched'; head: string }> {
  if (url.startsWith('-')) throw new Error('invalid url');
  const timeoutMs = opts.timeoutMs ?? 10 * 60_000;
  const exists = await lstat(dir).then(() => true, () => false);
  let status: 'cloned' | 'fetched';
  if (exists) {
    const origin = await mirrorOrigin(dir);
    if (origin !== url) throw new Error(origin === null ? 'the mirror directory exists and is not a mirror' : 'the mirror directory has another origin');
    await fetchOrigin(dir, timeoutMs);
    status = 'fetched';
  } else {
    await mkdir(join(dir, '..'), { recursive: true });
    try {
      await git(['clone', '--bare', '--quiet', '--', url, dir], timeoutMs);
      await fetchOrigin(dir, timeoutMs);
    } catch (err) {
      await rm(dir, { recursive: true, force: true });
      throw err;
    }
    status = 'cloned';
  }
  const { stdout } = await git(['-C', dir, 'rev-parse', '--verify', `${await upstreamRef(dir)}^{commit}`], 10_000, dir);
  return { status, head: stdout.trim() };
}

export type FetchStatus = 'fetched' | 'skipped' | 'failed';

/**
 * Refreshes a real base before a run (`git fetch --prune origin`), with a short timeout. A base with no origin (the
 * synthetic ones) is skipped. Never throws: on failure the caller uses the base as it is (`failed`, with a reason free
 * of URLs and output).
 */
export async function fetchMirror(dir: string, opts: { timeoutMs?: number } = {}): Promise<{ status: FetchStatus; reason?: string }> {
  if ((await mirrorOrigin(dir)) === null) return { status: 'skipped' };
  try {
    await fetchOrigin(dir, opts.timeoutMs ?? 20_000);
    return { status: 'fetched' };
  } catch (err) {
    const e = err as { killed?: boolean; code?: unknown; signal?: unknown };
    return { status: 'failed', reason: e.killed || e.signal === 'SIGKILL' ? 'timeout' : `exit ${String(e.code ?? 'unknown')}` };
  }
}

// ─────────────────────────────── worktrees ───────────────────────────────

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** A Lead's workspace: `pl:<project>` → `<worktrees>/lead/<project>` on branch `lead/<project>` (plan A2). */
export function leadWorkspace(worktreesDir: string, agentId: string): { dir: string; branch: string } {
  const slug = agentId.slice(agentId.indexOf(':') + 1);
  if (!agentId.includes(':') || !SLUG_RE.test(slug)) throw new Error('invalid agent id for a worktree');
  return { dir: join(worktreesDir, 'lead', slug), branch: `lead/${slug}` };
}

/** A mission's per-run workspace: `<worktrees>/mission/<id>` on branch `mission/<id>` (plan A9). */
export function missionWorkspace(worktreesDir: string, missionId: string): { dir: string; branch: string } {
  if (!SLUG_RE.test(missionId)) throw new Error('invalid mission id for a worktree');
  return { dir: join(worktreesDir, 'mission', missionId), branch: `mission/${missionId}` };
}

export interface Worktree {
  dir: string;
  branch: string;
  /** HEAD when ensureWorktree returned. */
  commit: string;
  /** `created`: added now; `kept`: it was there; `recreated`: an unusable directory was moved aside first. */
  status: 'created' | 'kept' | 'recreated';
}

const missing = (err: unknown): boolean => (err as NodeJS.ErrnoException).code === 'ENOENT';

/**
 * Whether `dir` is a working tree of `base` (its toplevel is `dir`, its common git dir is the base's). False only on a
 * positive mismatch: no `.git`, a `.git` file whose gitdir is gone (the base was rebuilt), or git naming another
 * toplevel or common dir. Any other failure (a git timeout, ENOMEM) throws: the run fails and nothing is moved.
 */
async function isWorktreeOf(base: string, dir: string): Promise<boolean> {
  const dotGit = join(dir, '.git');
  const st = await lstat(dotGit).catch((err: unknown) => { if (missing(err)) return null; throw err; });
  if (st === null) return false;
  if (st.isFile()) {
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(await readFile(dotGit, 'utf8'));
    if (!m?.[1]) return false;
    const gitdir = resolve(dir, m[1]);
    if (!(await lstat(gitdir).then(() => true, (err: unknown) => { if (missing(err)) return false; throw err; }))) return false;
  }
  const [top, common, baseCommon] = await Promise.all([
    git(['-C', dir, 'rev-parse', '--show-toplevel'], 10_000, dir),
    git(['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'], 10_000, dir),
    git(['-C', base, 'rev-parse', '--path-format=absolute', '--git-common-dir'], 10_000, base),
  ]);
  const real = async (p: string): Promise<string> => realpath(p.trim()).catch(() => p.trim());
  return (await real(top.stdout)) === (await real(dir)) && (await real(common.stdout)) === (await real(baseCommon.stdout));
}

const locks = new Map<string, Promise<unknown>>();
/** One ensureWorktree at a time per directory in this process (an owner turn and a mission report may race for a Lead's). */
function serialized<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const settled = next.catch(() => undefined);
  locks.set(key, settled);
  void settled.then(() => { if (locks.get(key) === settled) locks.delete(key); });
  return next;
}

/**
 * Makes sure `dir` is a writable worktree of `base` on `branch`, and returns it. Idempotent: an existing worktree is
 * kept as it is (uncommitted work included) and its branch fast-forwarded to the base's default branch when that is a
 * fast-forward (`merge --ff-only`, never losing work; a diverged or conflicting branch is left alone). A new one starts
 * on `branch` if it exists, else on a new branch from upstreamRef. A directory that is not a usable worktree of this
 * base (the base was rebuilt, a restore brought back only the files) is never deleted: it is moved to
 * `<dir>.orphaned-<time>` and a fresh worktree takes its place.
 */
export function ensureWorktree(o: { base: string; dir: string; branch: string; log?: Logger }): Promise<Worktree> {
  return serialized(resolve(o.dir), async () => {
    const T = 60_000;
    let status: Worktree['status'] = 'kept';
    if (await lstat(o.dir).then(() => true, () => false)) {
      if (!(await isWorktreeOf(o.base, o.dir))) {
        const aside = `${o.dir}.orphaned-${new Date().toISOString().replace(/[:.]/g, '-')}`;
        await rename(o.dir, aside);
        o.log?.warn('worktree directory was not a worktree of its base: moved aside', { dir: o.dir, aside });
        status = 'recreated';
      }
    } else {
      status = 'created';
    }
    const start = await upstreamRef(o.base);
    if (status !== 'kept') {
      await mkdir(dirname(o.dir), { recursive: true });
      await git(['-C', o.base, 'worktree', 'prune'], T, o.base); // forgets worktrees whose directory is gone
      const exists = await git(['-C', o.base, 'show-ref', '--verify', '--quiet', `refs/heads/${o.branch}`], T, o.base).then(() => true, () => false);
      try {
        await git(['-C', o.base, 'worktree', 'add', '--quiet', ...(exists ? [o.dir, o.branch] : ['-b', o.branch, o.dir, start])], T, o.base);
      } catch (err) {
        // Another process added it meanwhile (`sbrain attach` next to serve): use theirs.
        if (!(await isWorktreeOf(o.base, o.dir))) throw err;
      }
    } else {
      await git(['-C', o.dir, 'merge', '--ff-only', '--quiet', start], T, o.dir).catch((err: unknown) => {
        // Diverged, or uncommitted work in the way: left as it is (never losing work), and said.
        o.log?.warn('worktree not fast-forwarded: it stays on its commit', { dir: o.dir, branch: o.branch,
          err: String(err instanceof Error ? err.message : err).slice(0, 200) });
      });
    }
    const { stdout } = await git(['-C', o.dir, 'rev-parse', 'HEAD'], T, o.dir);
    return { dir: o.dir, branch: o.branch, commit: stdout.trim(), status };
  });
}

// ─────────────────────────────── the Lead's lease ───────────────────────────────

/** A Lead's workspace for one session: its worktree, or a side one when another session holds it (D-274). */
export interface LeadLease extends Worktree {
  /** The branch of the Lead's own worktree (`lead/<project>`); differs from `branch` in a side worktree. */
  leadBranch: string;
  /** Another session held the Lead's worktree: this one runs in a side worktree on a branch of its own. */
  side: boolean;
  /**
   * Ends the session: frees the Lead's worktree, or removes the side worktree (kept when it has uncommitted work; its
   * branch kept when it has commits). Idempotent; never throws.
   */
  release(): Promise<void>;
}

/** How long a headless run waits for a busy Lead worktree before it takes a side worktree. */
export const LEASE_WAIT_MS = 5_000;
const LEASE_POLL_MS = 100;
/** Lease files this process holds: the in-process half of the lease (the file is the cross-process half). */
const heldLeases = new Set<string>();

/** When this host booted, in minutes: a lease written before a reboot is stale even if its pid is in use again. */
const bootMinute = (): number => Math.round((Date.now() / 1000 - uptime()) / 60);

function leaseHolderAlive(text: string): boolean {
  try {
    const h = JSON.parse(text) as { pid?: unknown; boot?: unknown };
    if (typeof h.pid !== 'number' || !Number.isInteger(h.pid) || h.pid <= 0) return false;
    if (typeof h.boot === 'number' && Math.abs(h.boot - bootMinute()) > 2) return false;
    if (h.pid === process.pid) return false; // ours but not in heldLeases: a leak from a run that never released
    process.kill(h.pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'; // alive under another uid; unparseable or ESRCH: stale
  }
}

/** One attempt at the lease file: written whole, then linked into place (atomic, fails if it exists). */
async function tryLease(file: string): Promise<boolean> {
  if (heldLeases.has(file)) return false;
  heldLeases.add(file); // reserved before any await: two runs of this process never both pass
  let ok = false;
  try {
    const body = `${JSON.stringify({ pid: process.pid, boot: bootMinute(), at: new Date().toISOString() })}\n`;
    for (let attempt = 0; attempt < 2 && !ok; attempt++) {
      const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}`;
      await writeFile(tmp, body);
      try {
        await link(tmp, file);
        ok = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      } finally {
        await rm(tmp, { force: true });
      }
      if (ok) break;
      const text = await readFile(file, 'utf8').catch(() => null);
      if (text === null) continue; // released meanwhile
      if (leaseHolderAlive(text)) return false;
      // Stale (its process died, or before a reboot): take it over unless someone else just did.
      if ((await readFile(file, 'utf8').catch(() => null)) === text) await rm(file, { force: true });
    }
    return ok;
  } finally {
    if (!ok) heldLeases.delete(file);
  }
}

async function dropLease(file: string): Promise<void> {
  if (!heldLeases.delete(file)) return;
  const text = await readFile(file, 'utf8').catch(() => null);
  try {
    if (text !== null && (JSON.parse(text) as { pid?: unknown }).pid === process.pid) await rm(file, { force: true });
  } catch {
    // not ours any more
  }
}

/**
 * The Lead's worktree for one session, held until `release()` (D-274): one session at a time works in it and only
 * the holder runs ensureWorktree (whose fast-forward and move-aside touch the directory), across processes (`sbrain
 * attach` or `chat` next to serve) through `<dir>.lease` ({pid, boot}; a dead holder's lease is taken over). A run
 * that still finds it busy after `waitMs` gets a side worktree `<dir>.run-<id>` on a new branch `<branch>.run-<id>`
 * off the Lead's branch (its commits included), so two sessions never share a directory or a branch.
 */
export async function leaseLeadWorktree(o: { base: string; dir: string; branch: string; log?: Logger; waitMs?: number }): Promise<LeadLease> {
  const file = `${resolve(o.dir)}.lease`;
  await mkdir(dirname(file), { recursive: true });
  const deadline = Date.now() + (o.waitMs ?? LEASE_WAIT_MS);
  while (!(await tryLease(file))) {
    if (Date.now() >= deadline) return sideWorktree(o);
    await new Promise((r) => setTimeout(r, LEASE_POLL_MS));
  }
  try {
    const wt = await ensureWorktree(o);
    let released = false;
    return { ...wt, leadBranch: o.branch, side: false, release: async () => {
      if (released) return;
      released = true;
      await dropLease(file);
    } };
  } catch (err) {
    await dropLease(file);
    throw err;
  }
}

async function sideWorktree(o: { base: string; dir: string; branch: string; log?: Logger }): Promise<LeadLease> {
  const T = 60_000;
  const id = `${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
  const own = await git(['-C', o.base, 'show-ref', '--verify', '--quiet', `refs/heads/${o.branch}`], T, o.base).then(() => true, () => false);
  const start = own ? `refs/heads/${o.branch}` : await upstreamRef(o.base);
  const w = await runWorktree({ base: o.base, dir: `${o.dir}.run-${id}`, branch: `${o.branch}.run-${id}`, start,
    ...(o.log ? { log: o.log } : {}) });
  o.log?.warn('the Lead\'s worktree is busy (another session): this run works in a side worktree', { dir: w.dir, branch: w.branch });
  return { ...w, leadBranch: o.branch, side: true };
}

/** A worktree of one run, and its removal (kept when it has uncommitted work; its branch kept when it has commits). */
export interface RunWorktree extends Worktree {
  /** Idempotent; never throws. */
  release(): Promise<void>;
}

/** A new worktree `dir` on a new branch `branch` from `start`, removed by release() unless it holds work. */
async function runWorktree(o: { base: string; dir: string; branch: string; start: string; log?: Logger }): Promise<RunWorktree> {
  const T = 60_000;
  const { dir, branch } = o;
  await mkdir(dirname(dir), { recursive: true });
  await serialized(`base:${resolve(o.base)}`, () => git(['-C', o.base, 'worktree', 'add', '--quiet', '-b', branch, dir, o.start], T, o.base));
  const commit = (await git(['-C', dir, 'rev-parse', 'HEAD'], T, dir)).stdout.trim();
  let released = false;
  return { dir, branch, commit, status: 'created', release: async () => {
    if (released) return;
    released = true;
    try {
      const dirty = await git(['-C', dir, 'status', '--porcelain'], T, dir).then((r) => r.stdout.trim() !== '', () => true);
      if (dirty) {
        o.log?.warn('worktree kept: it has uncommitted work', { dir, branch });
        return;
      }
      const ahead = await git(['-C', o.base, 'rev-list', '--count', `${commit}..refs/heads/${branch}`], T, o.base)
        .then((r) => Number(r.stdout.trim()), () => 1);
      await serialized(`base:${resolve(o.base)}`, () => removeWorktree(o.base, dir));
      if (ahead === 0) await git(['-C', o.base, 'branch', '-D', '--quiet', branch], T, o.base).catch(() => undefined);
      else o.log?.info('branch kept with the run\'s commits', { branch, commits: ahead });
    } catch {
      // cleanup only: the worktree stays where it is
    }
  } };
}

/** The directory names quickWorktree makes under `<worktrees>/quick/`: `<slug>.q<id>`. */
const QUICK_DIR_RE = /^[a-z0-9][a-z0-9_-]{0,31}\.q[0-9a-z]+-[0-9a-f]{6}$/;

/**
 * A quick-answer process's own worktree of `base` (see the header): `<worktreesDir>/quick/<slug>.q<id>` on a new branch
 * of the same name under `quick/`, from the upstream's newest commit (upstreamRef).
 */
export async function quickWorktree(o: { base: string; worktreesDir: string; slug: string; log?: Logger }): Promise<RunWorktree> {
  const id = `q${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
  return runWorktree({ base: o.base, dir: join(o.worktreesDir, 'quick', `${o.slug}.${id}`), branch: `quick/${o.slug}.${id}`,
    start: await upstreamRef(o.base), ...(o.log ? { log: o.log } : {}) });
}

/**
 * Boot recovery for the quick worktrees a stopped serve left (its processes are gone): each `<slug>.q<id>` directory
 * under `<worktreesDir>/quick/` but those in `inUse` is removed as release() would (kept with uncommitted work, its
 * branch kept with commits). Returns how many were removed.
 */
export async function sweepQuickWorktrees(worktreesDir: string, inUse: ReadonlySet<string> = new Set(), log?: Logger): Promise<number> {
  const T = 60_000;
  const root = join(worktreesDir, 'quick');
  let n = 0;
  for (const name of await readdir(root).catch(() => [] as string[])) {
    const dir = join(root, name);
    if (!QUICK_DIR_RE.test(name) || inUse.has(dir)) continue;
    try {
      const common = (await git(['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'], T, dir)).stdout.trim();
      const base = (await git(['-C', common, 'rev-parse', '--is-bare-repository'], T, common)).stdout.trim() === 'true'
        ? common : dirname(common);
      const commit = (await git(['-C', dir, 'rev-parse', 'HEAD'], T, dir)).stdout.trim();
      const w = { base, dir, branch: `quick/${name}`, commit };
      const dirty = await git(['-C', dir, 'status', '--porcelain'], T, dir).then((r) => r.stdout.trim() !== '', () => true);
      if (dirty) {
        log?.warn('quick worktree kept: it has uncommitted work', { dir });
        continue;
      }
      const start = await upstreamRef(base);
      const ahead = await git(['-C', base, 'rev-list', '--count', `${start}..refs/heads/${w.branch}`], T, base)
        .then((r) => Number(r.stdout.trim()), () => 1);
      await serialized(`base:${resolve(base)}`, () => removeWorktree(base, dir));
      if (ahead === 0) await git(['-C', base, 'branch', '-D', '--quiet', w.branch], T, base).catch(() => undefined);
      n++;
    } catch {
      // not a worktree any more, or git failed: left where it is
    }
  }
  return n;
}

/** A worktree's HEAD, or null when it can't be read (a mission's report names it, D-281). */
export async function worktreeHead(dir: string): Promise<string | null> {
  return git(['-C', dir, 'rev-parse', 'HEAD'], 10_000, dir).then((r) => r.stdout.trim() || null, () => null);
}

/** Removes a per-run worktree and forgets it; the branch stays. Never used on a Lead's worktree. */
export async function removeWorktree(base: string, dir: string): Promise<void> {
  await git(['-C', base, 'worktree', 'remove', '--force', dir], 60_000, base).catch(() => undefined);
  await rm(dir, { recursive: true, force: true });
  await git(['-C', base, 'worktree', 'prune'], 60_000, base).catch(() => undefined);
}

/**
 * Boot recovery: `git worktree prune` on every base under `mirrorsDir` (`<owner>/<name>`), so worktrees whose directory
 * is gone are forgotten. It never deletes a directory. Returns how many bases were pruned.
 */
export async function pruneWorktrees(mirrorsDir: string): Promise<number> {
  let n = 0;
  for (const owner of await readdir(mirrorsDir, { withFileTypes: true }).catch(() => [])) {
    if (!owner.isDirectory()) continue;
    for (const name of await readdir(join(mirrorsDir, owner.name), { withFileTypes: true }).catch(() => [])) {
      if (!name.isDirectory()) continue;
      const base = join(mirrorsDir, owner.name, name.name);
      if (await git(['-C', base, 'worktree', 'prune'], 30_000, base).then(() => true, () => false)) n++;
    }
  }
  return n;
}

/**
 * `sim seed`'s synthetic base: built from the fixture when missing, kept when already at the fixture's commit, and
 * moved to a changed fixture's commit by a fetch (never rebuilt): the Leads' `lead/*` branches and their commits
 * live in this repository and survive every `dev up` (D-274).
 */
export async function seedSyntheticRepo(fixtureDir: string, targetDir: string): Promise<{ commit: string; files: number; status: 'built' | 'kept' | 'updated' }> {
  const tmp = `${targetDir}.seed-${process.pid}-${randomBytes(3).toString('hex')}`;
  try {
    const built = await buildSyntheticRepo(fixtureDir, tmp);
    const current = await git(['-C', targetDir, 'rev-parse', '--verify', '--quiet', 'refs/heads/main^{commit}'], 10_000, targetDir)
      .then((r) => r.stdout.trim(), () => null);
    if (current === built.commit) return { ...built, status: 'kept' };
    if (current !== null) {
      await git(['-C', targetDir, 'fetch', '--quiet', '--update-head-ok', tmp, '+refs/heads/main:refs/heads/main'], 60_000, targetDir);
      await git(['-C', targetDir, 'reset', '--hard', '--quiet', 'refs/heads/main'], 60_000, targetDir);
      return { ...built, status: 'updated' };
    }
    await rm(targetDir, { recursive: true, force: true }); // not a repository: nothing of a Lead's can be in it
    await mkdir(dirname(targetDir), { recursive: true });
    await rename(tmp, targetDir);
    return { ...built, status: 'built' };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

/** Fixture names that can't be committed in this repo as-is (a `.env` is ignored and flagged): renamed when built. */
const FIXTURE_RENAMES: Readonly<Record<string, string>> = { _dotenv: '.env' };

/**
 * Builds a synthetic repo (e.g. `fixtures/synthetic/repos/runtime-synth`) as a git repository at `targetDir`, replacing
 * whatever is there: one commit with a fixed author and date, so the same files always give the same SHA. A nested
 * `.git` can't be committed here, hence the build at run time. It is a worktree base like a real repo's clone (no
 * origin: never fetched). Its `.env` is a v1.1 leftover, committed like any file.
 */
export async function buildSyntheticRepo(fixtureDir: string, targetDir: string): Promise<{ commit: string; files: number }> {
  await rm(targetDir, { recursive: true, force: true });
  let files = 0;
  const copy = async (from: string, to: string): Promise<void> => {
    await mkdir(to, { recursive: true });
    for (const e of await readdir(from, { withFileTypes: true })) {
      const target = join(to, FIXTURE_RENAMES[e.name] ?? e.name);
      if (e.isDirectory()) await copy(join(from, e.name), target);
      else if (e.isFile()) {
        await copyFile(join(from, e.name), target);
        files++;
      }
    }
  };
  await copy(fixtureDir, targetDir);
  const who = 'sbrain synthetic';
  const mail = 'synthetic@example.invalid';
  const date = '2026-11-02T10:00:00Z';
  const env = { PATH: process.env['PATH'] ?? '/usr/bin:/bin', GIT_AUTHOR_NAME: who, GIT_AUTHOR_EMAIL: mail,
    GIT_COMMITTER_NAME: who, GIT_COMMITTER_EMAIL: mail, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args: string[]) => run('git', ['-C', targetDir, '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], { env });
  await git('init', '-q', '-b', 'main');
  await git('add', '-A', '-f'); // -f: an excludes file must not drop the planted .env
  await git('commit', '-q', '-m', 'runtime-synth: synthetic toy scheduler (sbrain demo world)');
  const { stdout } = await git('rev-parse', 'HEAD');
  return { commit: stdout.trim(), files };
}
