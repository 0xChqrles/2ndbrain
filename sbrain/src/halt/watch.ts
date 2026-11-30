// Per-process halt watcher (SECURITY.md §9.8 step 3): when the sentinel appears, every child process this process
// registered (src/core/children.ts) is killed within 1 s. fs.watch on the sentinel's directory reacts at once; a
// 250 ms existence poll backs it up (fs.watch can miss events, and the directory may not exist yet). Dependency-free.

import { watch, type FSWatcher } from 'node:fs';
import { basename, dirname } from 'node:path';
import { killAll as killAllChildren } from '../core/children.js';
import type { Logger } from '../core/log.js';
import { sentinelPresent } from './sentinel.js';

export interface SentinelWatch {
  stop(): void;
  /** Whether the sentinel was present at the last check. */
  halted(): boolean;
}

/**
 * Calls `onHalt` each time the sentinel goes from absent to present (and once at start if it is already there),
 * `whileHalted` on every later check while it stays, and `onClear` when it goes away.
 */
export function watchSentinel(path: string, onHalt: () => void,
  opts: { pollMs?: number; onClear?: () => void; whileHalted?: () => void } = {}): SentinelWatch {
  let present = false;
  let stopped = false;
  const check = (): void => {
    if (stopped) return;
    const now = sentinelPresent(path);
    try {
      if (now === present) {
        if (now) opts.whileHalted?.(); // a child registered after the halt is killed on the next tick
        return;
      }
      present = now;
      if (now) onHalt();
      else opts.onClear?.();
    } catch {
      // a failing handler must not stop the watch
    }
  };
  let watcher: FSWatcher | null = null;
  try {
    const name = basename(path);
    watcher = watch(dirname(path), { persistent: false }, (_event, file) => {
      if (file === null || file === name || String(file) === name) check();
    });
    watcher.on('error', () => {
      watcher?.close();
      watcher = null; // the poll carries on
    });
  } catch {
    watcher = null; // directory missing or not watchable: poll only
  }
  const timer = setInterval(check, opts.pollMs ?? 250);
  timer.unref();
  check();
  return {
    stop() {
      stopped = true;
      clearInterval(timer);
      watcher?.close();
    },
    halted: () => present,
  };
}

/** Installs the watcher every long-lived process runs: on halt, kill every registered child. */
export function startHaltWatcher(opts: { sentinel: string; killAll?: () => number; log?: Logger; pollMs?: number }): SentinelWatch {
  const kill = opts.killAll ?? (() => killAllChildren());
  return watchSentinel(opts.sentinel, () => {
    const killed = kill();
    opts.log?.warn('halt sentinel present: children killed', { killed });
  }, {
    ...(opts.pollMs === undefined ? {} : { pollMs: opts.pollMs }),
    whileHalted: () => {
      const killed = kill();
      if (killed > 0) opts.log?.warn('halted: late children killed', { killed });
    },
    onClear: () => opts.log?.info('halt sentinel cleared'),
  });
}
