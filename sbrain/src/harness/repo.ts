// The Lead's read-only checkout (issue #10; ROADMAP R5). A `git archive` export of one commit, so the Lead sees the
// tracked tree at a known SHA and nothing else: no `.git` (no hooks, no config, no history to mine), no untracked
// files, no `.env*` (excluded by pathspec and swept again after extraction), no symlink that leaves the tree. Files
// become 0444 and directories 0555; the docker path also mounts it read-only.

import { execFile, spawn } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, readdir, readlink, rm, unlink } from 'node:fs/promises';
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

async function makeWritable(root: string): Promise<void> {
  const st = await lstat(root);
  if (!st.isDirectory()) return;
  await chmod(root, 0o755);
  for (const e of await readdir(root, { withFileTypes: true })) {
    if (e.isDirectory()) await makeWritable(join(root, e.name));
  }
}
