// Kills an agent session's whole process tree (ACTIONS.md §9.8; D-242, plan A3). A session runs Claude Code on the
// host with full tools: its Bash children, their children, and whatever they started through `sudo` (root-owned, so a
// SIGKILL from the `sbrain` user fails with EPERM) all have to die within a second of a halt, without the DB.
//
//   1. one `ps` snapshot: every descendant of the session's root, plus every member of its process group (a
//      backgrounded or daemonized child that was reparented to init but kept the group);
//   2. SIGSTOP all of them (nothing forks while we look), a second snapshot for what was forked in between;
//   3. SIGKILL the group and every pid; whatever we may not signal (another uid: sudo and its children) is killed by
//      `sudo -n kill -KILL`, fire and forget (the `sbrain` user has passwordless sudo on the VPS, D-242).
//
// Not covered (accepted, ACTIONS.md §14): a process that left both the tree and the group (setsid daemons), docker
// containers, systemd units and cron jobs an agent created. Dependency-free (node builtins only).

import { execFileSync, spawn } from 'node:child_process';

interface Proc {
  pid: number;
  ppid: number;
  pgid: number;
  uid: number;
}

function snapshot(): Proc[] | null {
  try {
    const out = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,pgid=,uid='], { encoding: 'utf8', timeout: 500, stdio: ['ignore', 'pipe', 'ignore'] });
    const procs: Proc[] = [];
    for (const line of out.split('\n')) {
      const f = line.trim().split(/\s+/).map(Number);
      if (f.length === 4 && f.every((n) => Number.isInteger(n))) procs.push({ pid: f[0] ?? 0, ppid: f[1] ?? 0, pgid: f[2] ?? 0, uid: f[3] ?? 0 });
    }
    return procs;
  } catch {
    return null; // no ps: the group and the root are still killed
  }
}

/** The root's descendants and, with `group`, the members of its process group (root excluded). */
export function sessionProcesses(root: number, group: boolean, procs: readonly Proc[]): Proc[] {
  const children = new Map<number, Proc[]>();
  for (const p of procs) children.set(p.ppid, [...(children.get(p.ppid) ?? []), p]);
  const found = new Map<number, Proc>();
  const stack = [root];
  while (stack.length > 0) {
    for (const c of children.get(stack.pop() ?? 0) ?? []) {
      if (found.has(c.pid) || c.pid === root) continue;
      found.set(c.pid, c);
      stack.push(c.pid);
    }
  }
  if (group) for (const p of procs) if (p.pgid === root && p.pid !== root) found.set(p.pid, p);
  return [...found.values()];
}

const signal = (pid: number, sig: NodeJS.Signals): 'ok' | 'gone' | 'eperm' => {
  try {
    process.kill(pid, sig);
    return 'ok';
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM' ? 'eperm' : 'gone';
  }
};

export interface KillTreeOptions {
  /** The root leads its own process group (spawned `detached`): signal the whole group. Never for the owner's TUI. */
  group: boolean;
  /** `sudo` binary for processes of another uid; null: don't try. Default `sudo`. */
  sudo?: string | null;
}

/**
 * SIGKILLs the session rooted at `pid` and everything it started (see the header). Synchronous apart from the `sudo`
 * fallback, which is spawned and not awaited. Returns how many processes were signalled.
 */
export function killTree(pid: number, o: KillTreeOptions): number {
  const me = typeof process.getuid === 'function' ? process.getuid() : -1;
  const first = snapshot();
  const seen = new Map<number, Proc>();
  const stop = (list: readonly Proc[]): void => {
    for (const p of list) {
      if (seen.has(p.pid)) continue;
      seen.set(p.pid, p);
      if (p.uid === me) signal(p.pid, 'SIGSTOP');
    }
  };
  if (first) {
    if (signal(pid, 'SIGSTOP') !== 'gone') stop(sessionProcesses(pid, o.group, first));
    const second = snapshot();
    if (second) stop(sessionProcesses(pid, o.group, second));
  }
  const foreign: string[] = [];
  let n = 0;
  if (o.group) {
    const r = signal(-pid, 'SIGKILL');
    if (r === 'eperm') foreign.push(`-${pid}`);
  }
  for (const target of [pid, ...seen.keys()]) {
    const r = signal(target, 'SIGKILL');
    if (r === 'ok') n++;
    else if (r === 'eperm') foreign.push(String(target));
  }
  // A group with a member of another uid: the group kill above reached only ours.
  if (o.group && [...seen.values()].some((p) => p.uid !== me && p.pgid === pid) && !foreign.includes(`-${pid}`)) foreign.push(`-${pid}`);
  const sudo = o.sudo === undefined ? 'sudo' : o.sudo;
  if (foreign.length > 0 && sudo !== null) {
    try {
      spawn(sudo, ['-n', 'kill', '-KILL', '--', ...foreign], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
    } catch {
      // no sudo: nothing more this user can do
    }
  }
  return n;
}
