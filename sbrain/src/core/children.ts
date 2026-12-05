// Registry of the child processes this process started (step-runner `claude -p` children, agent sessions),
// so a halt can kill every one of them within 1 s (ACTIONS.md §9.8). Whoever spawns a child registers it; the
// halt watcher (src/halt/) calls killAll() when the sentinel appears. Dependency-free: the untrusted runner loads it.

import { killTrees, type SessionRoot } from './proctree.js';

/**
 * Anything halt can kill: a ChildProcess, or a wrapper whose kill also stops what the process started (an agent
 * session's wrapper kills its whole process tree, sudo children included: core/proctree.ts).
 */
export interface Child {
  readonly exitCode?: number | null;
  readonly signalCode?: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals): boolean | void;
  once(event: 'exit', listener: (...args: unknown[]) => void): unknown;
  /**
   * An agent session's root: killAll kills every such tree with one process scan (core/proctree.ts killTrees), so
   * the halt stays within its second however many sessions run; `kill` is not called for it.
   */
  readonly tree?: SessionRoot;
}

const live = new Set<Child>();

const exited = (c: Child): boolean => (c.exitCode ?? null) !== null || (c.signalCode ?? null) !== null;

/** Tracks a child until it exits. Registering an already-exited child is a no-op. */
export function register(child: Child): void {
  if (exited(child)) return;
  live.add(child);
  child.once('exit', () => live.delete(child));
}

/**
 * Sends SIGKILL (no grace period: a halt must not wait for a cooperative shutdown) to every registered child that
 * is still running and forgets it. Returns how many were signalled.
 */
export function killAll(signal: NodeJS.Signals = 'SIGKILL'): number {
  let n = 0;
  const trees: SessionRoot[] = [];
  for (const child of [...live]) {
    live.delete(child);
    if (exited(child)) continue;
    if (child.tree) {
      trees.push(child.tree);
      n++;
      continue;
    }
    try {
      if (child.kill(signal) !== false) n++;
    } catch {
      // already gone
    }
  }
  if (trees.length > 0) killTrees(trees);
  return n;
}

/** How many registered children are still tracked (tests, `/status`). */
export function liveCount(): number {
  return live.size;
}

/**
 * Until the returned function is called, SIGHUP, SIGTERM and SIGINT kill every registered child first (agent sessions
 * with their whole trees), then call `onSignal`, which ends the process its own way. Without this, Node's default
 * action ends the process at once and a session that leads its own process group outlives it, with nothing left to
 * halt it (D-274). Any process that runs agent sessions outside serve (`sbrain chat`) installs it.
 */
export function killChildrenOnSignals(onSignal: (signal: NodeJS.Signals) => void,
  signals: readonly NodeJS.Signals[] = ['SIGHUP', 'SIGTERM', 'SIGINT']): () => void {
  const handler = (signal: NodeJS.Signals): void => {
    killAll();
    onSignal(signal);
  };
  for (const s of signals) process.on(s, handler);
  return () => {
    for (const s of signals) process.off(s, handler);
  };
}
