// Serve's halt reconciler (M4, issue #37; D-216; ACTIONS.md §9.8). `sbrain halt` writes the sentinel first and sets
// the DB flag second, best effort: with the DB stopped or unreachable the flag step fails, and the approvals it would
// have revoked stay approved. The sentinel still stops everything (the gate skips every execution while it exists),
// but once it is removed an approval given before the halt would execute, which R6 forbids.
//
// So while the sentinel is present, serve keeps calling reconcileHalt (src/gate/halt.ts) until one call succeeds: it
// sets the flag `hard` and revokes what setHalt would have, unless the flag is already `hard` or a resume of this
// very sentinel is in progress. One attempt at a time: with the DB stalled, the attempt waits with it and lands when
// the DB answers; a failed attempt is retried after `retryMs`. `sbrain resume --confirm` revokes too when no serve ran.

import type { Sql } from '../core/db.js';
import type { Logger } from '../core/log.js';
import { RECONCILER, reconcileHalt } from '../gate/halt.js';
import { readSentinel, sentinelHash, sentinelReason } from './sentinel.js';
import { watchSentinel, type SentinelWatch } from './watch.js';

export function startHaltReconciler(opts: { sql: Sql; sentinel: string; log?: Logger; pollMs?: number; retryMs?: number }): SentinelWatch {
  const retryMs = opts.retryMs ?? 1_000;
  /** The sentinel (by hash) the DB is known to agree with. */
  let settled: string | null = null;
  let busy = false;
  let lastFailure = 0;
  const attempt = (): void => {
    const content = readSentinel(opts.sentinel);
    if (content === null || busy) return;
    const hash = sentinelHash(content);
    if (hash === settled || Date.now() - lastFailure < retryMs) return;
    busy = true;
    reconcileHalt(opts.sql, { actor: RECONCILER, reason: sentinelReason(content), sentinelHash: hash })
      .then((r) => {
        settled = hash;
        if (r.changed) opts.log?.warn('halt reached the DB late: flag set, approved bundles stopped', { revoked: r.revoked.length });
      })
      .catch((err: unknown) => {
        lastFailure = Date.now();
        opts.log?.warn('halt not yet in the DB; retrying', { error: err instanceof Error ? err.name : 'unknown' });
      })
      .finally(() => {
        busy = false;
      });
  };
  return watchSentinel(opts.sentinel, attempt, {
    whileHalted: attempt,
    onClear: () => {
      settled = null;
    },
    ...(opts.pollMs === undefined ? {} : { pollMs: opts.pollMs }),
  });
}
