// The Lead's read-only checkout (issue #10; ROADMAP R5). A `git archive` export of one commit, so the Lead sees the
// tracked tree at a known SHA and nothing else: no `.git` (no hooks, no config, no history to mine), no untracked
// files, no `.env*` (excluded by pathspec and swept again after extraction), no symlink that leaves the tree. Files
// become 0444 and directories 0555; the docker path also mounts it read-only.

import { execFile, spawn } from 'node:child_process';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readlink, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

export interface PreparedRepo {
  /** The checkout root (mount it at /repo). */
  dir: string;
  /** The exported commit (full SHA). */
  commit: string;
  /** Paths removed by the sweep (relative), for the run record. */
  removed: string[];
  cleanup(): Promise<void>;
}

/** Names never exported (R5): `.env`, `.env.local`, `.envrc`, … at any depth. */
export function isExcluded(name: string): boolean {
  return name.startsWith('.env');
}

export async function prepareRepo(opts: { source: string; ref?: string; parentDir?: string }): Promise<PreparedRepo> {
  const ref = opts.ref ?? 'HEAD';
  if (ref.startsWith('-')) throw new Error('invalid ref');
  const { stdout } = await run('git', ['-C', opts.source, 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]);
  const commit = stdout.trim();
  if (!/^[0-9a-f]{40,64}$/.test(commit)) throw new Error('ref did not resolve to a commit');

  const root = await mkdtemp(join(opts.parentDir ?? tmpdir(), 'sbrain-repo-'));
  const dir = join(root, 'repo');
  const cleanup = async (): Promise<void> => {
    await makeWritable(root).catch(() => {});
    await rm(root, { recursive: true, force: true });
  };
  try {
    await mkdir(dir);
    await pipeArchive(opts.source, commit, dir);
    const removed = await sweep(dir);
    await freeze(dir);
    return { dir, commit, removed, cleanup };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

function pipeArchive(source: string, commit: string, dir: string): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const git = spawn('git', ['-C', source, 'archive', '--format=tar', commit, '--', '.', ':(exclude,glob)**/.env*'],
      { stdio: ['ignore', 'pipe', 'pipe'] });
    const tar = spawn('tar', ['-x', '-f', '-', '-C', dir], { stdio: ['pipe', 'ignore', 'pipe'] });
    let err = '';
    git.stderr.on('data', (c: Buffer) => (err += c.toString()));
    tar.stderr.on('data', (c: Buffer) => (err += c.toString()));
    git.stdout.pipe(tar.stdin);
    let pending = 2;
    const done = (name: string) => (code: number | null): void => {
      if (code !== 0) reject(new Error(`${name} exited ${code}: ${err.slice(0, 300)}`));
      else if (--pending === 0) resolvePromise();
    };
    git.on('close', done('git archive'));
    tar.on('close', done('tar'));
    git.on('error', reject);
    tar.on('error', reject);
  });
}

/** Removes excluded names and symlinks that are absolute or resolve outside the tree. */
async function sweep(root: string): Promise<string[]> {
  const removed: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (isExcluded(e.name)) {
        await rm(p, { recursive: true, force: true });
        removed.push(relative(root, p));
      } else if (e.isSymbolicLink()) {
        const target = await readlink(p);
        const inside = !isAbsolute(target) && !relative(root, resolve(dir, target)).startsWith('..');
        if (!inside) {
          await unlink(p);
          removed.push(relative(root, p));
        }
      } else if (e.isDirectory()) {
        await walk(p);
      }
    }
  };
  await walk(root);
  return removed;
}

async function freeze(root: string): Promise<void> {
  const walk = async (dir: string): Promise<void> => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile()) await chmod(p, 0o444);
    }
    await chmod(dir, 0o555);
  };
  await walk(root);
}

/**
 * Removes every checkout prepareRepo left under `parentDir` (boot recovery: a process killed during a consult never
 * ran its cleanup, and the read-only tree outlives it). Returns how many were removed.
 */
export async function removeCheckouts(parentDir: string): Promise<number> {
  let n = 0;
  const entries = await readdir(parentDir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    if (!e.isDirectory() || !e.name.startsWith('sbrain-repo-')) continue;
    const root = join(parentDir, e.name);
    await makeWritable(root).catch(() => {});
    await rm(root, { recursive: true, force: true });
    n++;
  }
  return n;
}

async function makeWritable(root: string): Promise<void> {
  const st = await lstat(root);
  if (!st.isDirectory()) return;
  await chmod(root, 0o755);
  for (const e of await readdir(root, { withFileTypes: true })) {
    if (e.isDirectory()) await makeWritable(join(root, e.name));
  }
}

// ─────────────────────────────── mirrors ───────────────────────────────

const REPO_RE = /^([A-Za-z0-9-]+)\/([A-Za-z0-9_-][A-Za-z0-9._-]*)$/;

/** Where a project's repo (`owner/name`, the project's `repo` attribute) is mirrored: `<root>/<owner>/<name>` (§13.4). */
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
 * Git for mirrors: never prompts for credentials (a private or missing repo fails instead of hanging), ignores the
 * user's and the system's git config (no credential helper, no URL rewrite, no hooks path), runs no hook.
 */
function mirrorGit(args: readonly string[], timeoutMs: number, dir?: string): Promise<{ stdout: string }> {
  // With a dir: repository discovery stops there, so a mirror path inside another checkout never reads that one.
  const env = { ...(dir ? { GIT_CEILING_DIRECTORIES: dirname(resolve(dir)) } : {}), PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: process.env['HOME'] ?? '/', GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ASKPASS: '/bin/false', SSH_ASKPASS: '/bin/false' };
  return run('git', ['-c', 'core.hooksPath=/dev/null', ...args], { env, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 });
}

/** The mirror's `origin` URL, or null: a synthetic mirror (`buildSyntheticRepo`, `sim seed`) has no remote. */
export async function mirrorOrigin(dir: string): Promise<string | null> {
  try {
    const { stdout } = await mirrorGit(['-C', dir, 'config', '--get', 'remote.origin.url'], 10_000, dir);
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/**
 * Clones `url` as a bare mirror at `dir` (`git clone --mirror`), or fetches it when `dir` is already a mirror of
 * that URL. Refuses a `dir` that exists with another origin or none (never clobbers a synthetic mirror).
 */
export async function cloneMirror(url: string, dir: string, opts: { timeoutMs?: number } = {}): Promise<{ status: 'cloned' | 'fetched'; head: string }> {
  if (url.startsWith('-')) throw new Error('invalid url');
  const timeoutMs = opts.timeoutMs ?? 10 * 60_000;
  const exists = await lstat(dir).then(() => true, () => false);
  let status: 'cloned' | 'fetched';
  if (exists) {
    const origin = await mirrorOrigin(dir);
    if (origin !== url) throw new Error(origin === null ? 'the mirror directory exists and is not a mirror' : 'the mirror directory has another origin');
    await mirrorGit(['-C', dir, 'fetch', '--prune', '--quiet'], timeoutMs, dir);
    status = 'fetched';
  } else {
    await mkdir(join(dir, '..'), { recursive: true });
    try {
      await mirrorGit(['clone', '--mirror', '--quiet', '--', url, dir], timeoutMs);
    } catch (err) {
      await rm(dir, { recursive: true, force: true });
      throw err;
    }
    status = 'cloned';
  }
  const { stdout } = await mirrorGit(['-C', dir, 'rev-parse', '--verify', 'HEAD^{commit}'], 10_000, dir);
  return { status, head: stdout.trim() };
}

export type FetchStatus = 'fetched' | 'skipped' | 'failed';

/**
 * Refreshes a real mirror before a checkout (`git fetch --prune`), with a short timeout. A mirror with no origin (the
 * synthetic ones) is skipped. Never throws: on failure the caller uses the mirror as it is (`failed`, with a reason
 * free of URLs and output).
 */
export async function fetchMirror(dir: string, opts: { timeoutMs?: number } = {}): Promise<{ status: FetchStatus; reason?: string }> {
  if ((await mirrorOrigin(dir)) === null) return { status: 'skipped' };
  try {
    await mirrorGit(['-C', dir, 'fetch', '--prune', '--quiet'], opts.timeoutMs ?? 20_000, dir);
    return { status: 'fetched' };
  } catch (err) {
    const e = err as { killed?: boolean; code?: unknown; signal?: unknown };
    return { status: 'failed', reason: e.killed || e.signal === 'SIGKILL' ? 'timeout' : `exit ${String(e.code ?? 'unknown')}` };
  }
}

/** Fixture names that can't be committed in this repo as-is (a `.env` is ignored and flagged): renamed when built. */
const FIXTURE_RENAMES: Readonly<Record<string, string>> = { _dotenv: '.env' };

/**
 * Builds a synthetic repo (e.g. `fixtures/synthetic/repos/runtime-synth`) as a git repository at `targetDir`, replacing
 * whatever is there: one commit with a fixed author and date, so the same files always give the same SHA. A nested
 * `.git` can't be committed here, hence the build at run time. The planted `.env` is committed on purpose (R5): the
 * Lead's checkout (prepareRepo) must not contain it.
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
