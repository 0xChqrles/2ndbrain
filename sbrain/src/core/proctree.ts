// Kills agent sessions' whole process trees (ACTIONS.md §9.8; D-242, plan A3). A session runs Claude Code on the
// host with full tools: its Bash children, their children, and whatever they started through `sudo` (root-owned, so a
// SIGKILL from the `sbrain` user fails with EPERM) all have to die within a second of a halt, without the DB.
//
//   1. SIGSTOP every live root and every session group (`kill -STOP -<pgid>`): nothing in them forks while we look;
//   2. one `ps` snapshot for all the sessions of the halt: each live root's descendants, plus every member of its
//      process group (a backgrounded or daemonized child reparented to init that kept the group), all SIGSTOPped;
//      a second snapshot, if the time budget allows, for what was forked before the stop landed;
//   3. SIGKILL the groups and every pid; whatever we may not signal (another uid: sudo and its children) is killed by
//      `sudo -n kill -KILL`, fire and forget (the `sbrain` user has passwordless sudo on the VPS, D-242).
//
// A root that already exited (its leftovers, D-274): its pid may have been reused, so its old descendants are not
// looked up by parent; its process group is, since a group id is never reused while the group has a member.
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

/** The whole scan of one halt (both snapshots) fits in this, however many sessions there are. */
const SCAN_BUDGET_MS = 600;

function snapshot(timeoutMs: number): Proc[] | null {
  if (timeoutMs < 50) return null;
  try {
    const out = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,pgid=,uid='], { encoding: 'utf8', timeout: Math.min(400, timeoutMs),
      stdio: ['ignore', 'pipe', 'ignore'] });
    const procs: Proc[] = [];
    for (const line of out.split('\n')) {
      const f = line.trim().split(/\s+/).map(Number);
      if (f.length === 4 && f.every((n) => Number.isInteger(n))) procs.push({ pid: f[0] ?? 0, ppid: f[1] ?? 0, pgid: f[2] ?? 0, uid: f[3] ?? 0 });
    }
    return procs;
  } catch {
    return null; // no ps, or too slow: the groups and the roots are still killed
  }
}

/** The root's descendants and, with `group`, the members of its process group (root excluded). */
export function sessionProcesses(root: number, group: boolean, procs: readonly Proc[], o: { tree?: boolean } = {}): Proc[] {
  const found = new Map<number, Proc>();
  if (o.tree !== false) {
    const children = new Map<number, Proc[]>();
    for (const p of procs) children.set(p.ppid, [...(children.get(p.ppid) ?? []), p]);
    const stack = [root];
    while (stack.length > 0) {
      for (const c of children.get(stack.pop() ?? 0) ?? []) {
        if (found.has(c.pid) || c.pid === root) continue;
        found.set(c.pid, c);
        stack.push(c.pid);
      }
    }
  }
  if (group) for (const p of procs) if (p.pgid === root && p.pid !== root) found.set(p.pid, p);
  return [...found.values()];
}

const signal = (pid: number, sig: NodeJS.Signals | 0): 'ok' | 'gone' | 'eperm' => {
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

export interface SessionRoot {
  pid: number;
  group: boolean;
  /** The root is known to have exited (and been reaped): its pid is never signalled, only its group. */
  exited?: boolean;
}

/**
 * SIGKILLs every session rooted at `roots` and everything they started (see the header), with one scan for all of
 * them. Synchronous apart from the `sudo` fallback, which is spawned and not awaited. Returns how many processes were
 * signalled.
 */
export function killTrees(roots: readonly SessionRoot[], o: { sudo?: string | null } = {}): number {
  const started = Date.now();
  const me = typeof process.getuid === 'function' ? process.getuid() : -1;
  // A root that is gone and whose group is empty has nothing left: no scan for it.
  const live = roots.map((r) => ({ ...r, alive: r.exited !== true && signal(r.pid, 'SIGSTOP') !== 'gone' }))
    .filter((r) => r.alive || (r.group && signal(-r.pid, 0) !== 'gone'));
  if (live.length === 0) return 0;
  for (const r of live) if (r.group) signal(-r.pid, 'SIGSTOP');
  const seen = new Map<number, Proc>();
  const stop = (procs: readonly Proc[]): void => {
    for (const r of live) {
      for (const p of sessionProcesses(r.pid, r.group, procs, { tree: r.alive })) {
        if (seen.has(p.pid)) continue;
        seen.set(p.pid, p);
        if (p.uid === me) signal(p.pid, 'SIGSTOP');
      }
    }
  };
  const first = snapshot(SCAN_BUDGET_MS - (Date.now() - started));
  if (first) {
    stop(first);
    const second = snapshot(SCAN_BUDGET_MS - (Date.now() - started));
    if (second) stop(second);
  }
  const foreign: string[] = [];
  let n = 0;
  for (const r of live) {
    if (r.group && signal(-r.pid, 'SIGKILL') === 'eperm') foreign.push(`-${r.pid}`);
  }
  for (const target of [...live.filter((r) => r.alive).map((r) => r.pid), ...seen.keys()]) {
    const res = signal(target, 'SIGKILL');
    if (res === 'ok') n++;
    else if (res === 'eperm') foreign.push(String(target));
  }
  // A group with a member of another uid: the group kill above reached only ours.
  for (const r of live) {
    if (r.group && [...seen.values()].some((p) => p.uid !== me && p.pgid === r.pid) && !foreign.includes(`-${r.pid}`)) foreign.push(`-${r.pid}`);
  }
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

/** killTrees for one session. */
export function killTree(pid: number, o: KillTreeOptions & { exited?: boolean }): number {
  return killTrees([{ pid, group: o.group, ...(o.exited ? { exited: true } : {}) }], o.sudo === undefined ? {} : { sudo: o.sudo });
}
