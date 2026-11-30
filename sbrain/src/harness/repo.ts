// The Lead's read-only checkout (issue #10; ROADMAP R5). A `git archive` export of one commit, so the Lead sees the
// tracked tree at a known SHA and nothing else: no `.git` (no hooks, no config, no history to mine), no untracked
// files, no `.env*` (excluded by pathspec and swept again after extraction), no symlink that leaves the tree. Files
// become 0444 and directories 0555; the docker path also mounts it read-only.

import { execFile, spawn } from 'node:child_process';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readlink, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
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
