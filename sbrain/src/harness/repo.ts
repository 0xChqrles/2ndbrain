// Project repos and the agents' worktrees (D-242, plan A2, D-273).
//
//   base clone   `<mirrors>/<owner>/<name>`: a bare clone of the project's GitHub repo whose fetch refspec keeps the
//                remote's branches under refs/remotes/origin/* (cloneMirror; a v1.1 `--mirror` clone is converted on
//                its next fetch), so `fetch --prune` never touches the agents' own branches. The synthetic world's
//                repos (buildSyntheticRepo) are plain repositories without an origin and serve as bases the same way.
//   worktrees    `git worktree add` on the base: a Lead keeps one persistent, writable worktree on branch
//                `lead/<project>` at `<data>/worktrees/lead/<project>` (never deleted: it holds the Lead's uncommitted
//                work; backed up, ops/backup.ts); a mission gets one per run (removeWorktree after). Each run first
//                fast-forwards a Lead's branch to the base's default branch when it can (never losing work).
//
// Git runs with the user's own config (identity, credential helper: agents push from their worktrees) and never
// prompts (GIT_TERMINAL_PROMPT=0, timeouts), so a private or missing repo fails instead of hanging.

import { execFile } from 'node:child_process';
import { copyFile, lstat, mkdir, readdir, realpath, rename, rm } from 'node:fs/promises';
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

/** Whether `dir` is a working tree of `base` (its toplevel is `dir`, its common git dir is the base's). */
async function isWorktreeOf(base: string, dir: string): Promise<boolean> {
  try {
    const [top, common, baseCommon] = await Promise.all([
      git(['-C', dir, 'rev-parse', '--show-toplevel'], 10_000, dir),
      git(['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'], 10_000, dir),
      git(['-C', base, 'rev-parse', '--path-format=absolute', '--git-common-dir'], 10_000, base),
    ]);
    const real = async (p: string): Promise<string> => realpath(p.trim()).catch(() => p.trim());
    return (await real(top.stdout)) === (await real(dir)) && (await real(common.stdout)) === (await real(baseCommon.stdout));
  } catch {
    return false;
  }
}

const locks = new Map<string, Promise<unknown>>();
/** One ensureWorktree at a time per directory in this process (a consult and an owner turn may race for a Lead's). */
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
      await git(['-C', o.dir, 'merge', '--ff-only', '--quiet', start], T, o.dir).catch(() => undefined);
    }
    const { stdout } = await git(['-C', o.dir, 'rev-parse', 'HEAD'], T, o.dir);
    return { dir: o.dir, branch: o.branch, commit: stdout.trim(), status };
  });
}

/** Removes a per-run worktree (a mission's) and forgets it; the branch stays. Never used on a Lead's worktree. */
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
