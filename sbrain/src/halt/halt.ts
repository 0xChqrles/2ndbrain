// Kill switch (ACTIONS.md §9.8, D-24, D-59; issue #13). `sbrain halt [reason]` (CLI) and `/halt` (cockpit) both
// call haltAll(); `sbrain resume --confirm`, `/resume` (cockpit) and the web Resume button call resumeAll() (D-322).
// The order is the contract:
//   1. write the sentinel: needs neither the gate nor the DB, and halts the gate and the proxy on its own;
//   2. best effort: the `system_flags` halt row through the gate (src/gate/halt.ts), which also cancels queued
//      actions that have not run yet;
//   3. kill every child process this process registered (other processes' watchers kill theirs on the sentinel).
// When step 2 fails (the DB is stopped or unreachable), serve's reconciler (./reconcile.ts) does it once the DB
// answers, and the resume does it if no serve did (D-216).
// Resume clears the DB flag first and the sentinel last, so a failure part-way leaves the system halted.

import { killAll as killAllChildren } from '../core/children.js';
import type { Sql } from '../core/db.js';
import { clearHalt, setHalt } from '../gate/halt.js';
import { clearSentinel, readSentinel, sentinelHash, writeSentinel } from './sentinel.js';

export interface HaltDeps {
  sentinel: string;
  /** Absent or unreachable → the flag step is skipped or fails; the sentinel still halts everything. */
  sql?: Sql | null;
  killAll?: () => number;
}

export interface HaltReport {
  sentinel: 'written' | 'failed';
  flag: 'set' | 'failed' | 'skipped';
  /** Approved bundles the halt stopped, asked or auto (D-258): their unstarted members never run. */
  revokedApprovals: number;
  killed: number;
  /** Error names only (no content). */
  errors: string[];
}

export async function haltAll(deps: HaltDeps, input: { actor: string; reason?: string | null }): Promise<HaltReport> {
  const report: HaltReport = { sentinel: 'failed', flag: 'skipped', revokedApprovals: 0, killed: 0, errors: [] };
  try {
    writeSentinel(deps.sentinel, { by: input.actor, reason: input.reason ?? null });
    report.sentinel = 'written';
  } catch (err) {
    report.errors.push(`sentinel:${errName(err)}`);
  }
  if (deps.sql) {
    try {
      const { revoked } = await withTimeout(setHalt(deps.sql, input), 5_000);
      report.flag = 'set';
      report.revokedApprovals = revoked.length;
    } catch (err) {
      report.flag = 'failed';
      report.errors.push(`flag:${errName(err)}`);
    }
  }
  report.killed = (deps.killAll ?? (() => killAllChildren()))();
  return report;
}

export interface ResumeReport {
  flag: 'cleared' | 'failed';
  sentinel: 'cleared' | 'kept' | 'failed';
  /** Approved bundles the halt could not stop (it never reached the DB, and no serve reconciled it), stopped now. */
  revokedApprovals: number;
  errors: string[];
}

/**
 * `sbrain resume --confirm`, `/resume` and the web cockpit's Resume (D-322). Needs the DB: a resume that can't clear the flag keeps the sentinel. The flag
 * is cleared with the hash of the sentinel being resumed (D-216).
 */
export async function resumeAll(deps: { sentinel: string; sql: Sql }, input: { actor: string; reason?: string | null }): Promise<ResumeReport> {
  const report: ResumeReport = { flag: 'failed', sentinel: 'kept', revokedApprovals: 0, errors: [] };
  try {
    const content = readSentinel(deps.sentinel);
    const { revoked } = await clearHalt(deps.sql, { ...input, sentinelHash: content === null ? null : sentinelHash(content) });
    report.revokedApprovals = revoked.length;
    report.flag = 'cleared';
  } catch (err) {
    report.errors.push(`flag:${errName(err)}`);
    return report;
  }
  try {
    clearSentinel(deps.sentinel);
    report.sentinel = 'cleared';
  } catch (err) {
    report.sentinel = 'failed';
    report.errors.push(`sentinel:${errName(err)}`);
  }
  return report;
}

function errName(err: unknown): string {
  if (err instanceof Error) return (err as NodeJS.ErrnoException).code ?? err.name;
  return 'unknown';
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}
