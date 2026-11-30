// Registry of the child processes this process started (step-runner `claude -p` children, Lead harness sessions),
// so a halt can kill every one of them within 1 s (SECURITY.md §9.8). Whoever spawns a child registers it; the
// halt watcher (src/halt/) calls killAll() when the sentinel appears. Dependency-free: the untrusted runner loads it.

import type { ChildProcess } from 'node:child_process';

const live = new Set<ChildProcess>();

/** Tracks a child until it exits. Registering an already-exited child is a no-op. */
export function register(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  live.add(child);
  child.once('exit', () => live.delete(child));
}

/**
 * Sends SIGKILL (no grace period: a halt must not wait for a cooperative shutdown) to every registered child that
 * is still running and forgets it. Returns how many were signalled.
 */
export function killAll(signal: NodeJS.Signals = 'SIGKILL'): number {
  let n = 0;
  for (const child of [...live]) {
    live.delete(child);
    if (child.exitCode !== null || child.signalCode !== null) continue;
    try {
      if (child.kill(signal)) n++;
    } catch {
      // already gone
    }
  }
  return n;
}

/** How many registered children are still tracked (tests, `/status`). */
export function liveCount(): number {
  return live.size;
}
