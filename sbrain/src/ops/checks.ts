// Ops checks and the dead-man table (M4; ARCHITECTURE.md §13.1, §13.4; D-227). Every scheduled ops job (backup,
// restore test, selftest, nightly live run, the knowledge sync) records each run with recordCheck():
// one `system_checks` row, and its `cron_expectations` row armed on the first run and stamped on every run. The
// monitor (src/ops/alerts.ts) turns a failed run into alert 4 and an overdue job into alert 1.
// `detail` carries ids, counts, hashes, durations and error names only, never content (§13.1).

import type { Db } from '../core/db.js';
import type { JsonObject } from '../core/hash.js';

const H = 3_600_000;
const D = 24 * H;

/** The scheduled jobs and their cadence. `alert_after` leaves a margin for a late timer or a slow run. */
export const EXPECTATIONS = {
  backup: { everyMs: D, alertAfterMs: 26 * H },
  restore_test: { everyMs: 7 * D, alertAfterMs: 8 * D },
  selftest: { everyMs: 7 * D, alertAfterMs: 8 * D }, // every deploy, and weekly with the restore test
  nightly_live: { everyMs: D, alertAfterMs: 26 * H },
  // knowledge/ with the owner's remote (ops/knowledge-sync.ts, D-357): every 5 min while serve runs; armed by its first
  // run, never by `sbrain ops arm` (an instance without SBRAIN_KNOWLEDGE_REMOTE never syncs).
  knowledge_sync: { everyMs: 5 * 60_000, alertAfterMs: H },
} as const satisfies Record<string, { everyMs: number; alertAfterMs: number }>;
export type CheckKind = keyof typeof EXPECTATIONS;
export const CHECK_KINDS = Object.keys(EXPECTATIONS) as CheckKind[];
/** The kinds `sbrain ops arm` arms on a new instance: the scheduled jobs every instance runs. */
export const ARMED_KINDS: readonly CheckKind[] = CHECK_KINDS.filter((k) => k !== 'knowledge_sync');

export function isCheckKind(s: string): s is CheckKind {
  return Object.hasOwn(EXPECTATIONS, s);
}

const interval = (ms: number): string => `${Math.round(ms / 1000)} seconds`;

/** Records one run of a scheduled job and arms (or stamps) its dead-man row. Returns the check id. */
export async function recordCheck(sql: Db, input: { kind: CheckKind; ok: boolean; detail?: JsonObject; at?: Date }): Promise<number> {
  const at = input.at ?? new Date();
  const e = EXPECTATIONS[input.kind];
  const [row] = await sql<{ id: string }[]>`
    INSERT INTO system_checks (kind, ok, detail, at) VALUES (${input.kind}, ${input.ok}, ${sql.json(input.detail ?? {})}, ${at})
    RETURNING id::text`;
  await sql`
    INSERT INTO cron_expectations (job, expected_every, alert_after, armed_at, last_run_at, last_ok_at)
    VALUES (${input.kind}, ${interval(e.everyMs)}::interval, ${interval(e.alertAfterMs)}::interval, ${at}, ${at},
            ${input.ok ? at : null})
    ON CONFLICT (job) DO UPDATE SET last_run_at = EXCLUDED.last_run_at,
      last_ok_at = coalesce(EXCLUDED.last_ok_at, cron_expectations.last_ok_at),
      expected_every = EXCLUDED.expected_every, alert_after = EXCLUDED.alert_after`;
  return Number(row?.id ?? 0);
}

/**
 * Arms dead-man rows without a run (`sbrain ops arm`, run by provision.sh on the VPS): from now on each job must
 * succeed within its `alert_after`. Already armed rows are left alone.
 */
export async function armExpectations(sql: Db, kinds: readonly CheckKind[], at: Date = new Date()): Promise<string[]> {
  const armed: string[] = [];
  for (const kind of kinds) {
    const e = EXPECTATIONS[kind];
    const r = await sql`
      INSERT INTO cron_expectations (job, expected_every, alert_after, armed_at)
      VALUES (${kind}, ${interval(e.everyMs)}::interval, ${interval(e.alertAfterMs)}::interval, ${at})
      ON CONFLICT (job) DO NOTHING`;
    if (r.count > 0) armed.push(kind);
  }
  return armed;
}

export interface LastCheck {
  kind: string;
  ok: boolean;
  at: Date;
  detail: JsonObject;
}

/** The latest run of each job kind. */
export async function lastChecks(sql: Db): Promise<LastCheck[]> {
  return sql<LastCheck[]>`
    SELECT DISTINCT ON (kind) kind, ok, at, detail FROM system_checks ORDER BY kind, at DESC, id DESC`;
}

/** Jobs whose last ok run (or arming) is older than their `alert_after`. */
export async function overdueJobs(sql: Db, now: Date): Promise<{ job: string; since: Date }[]> {
  return sql<{ job: string; since: Date }[]>`
    SELECT job, coalesce(last_ok_at, armed_at) AS since FROM cron_expectations
    WHERE coalesce(last_ok_at, armed_at) + alert_after < ${now} ORDER BY job`;
}
