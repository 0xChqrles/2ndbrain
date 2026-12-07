// The four alerts (M4, issue #36; ARCHITECTURE.md §13.1 "Exactly 4 alerts"; D-228). Deterministic: SQL over our own
// tables, no model. serve runs monitorTick() every minute (startMonitor):
//
//   1  a dead-lettered job (once per failed job, grouped by task), or a dead-man miss (cron_expectations overdue)
//   2  a connector stale for more than 2× its heartbeat interval (the connector's `_alive` cursor, src/conn/main.ts)
//   3  a budget halt or freeze: the halt flag set by anything but the owner, or a whole lane ladder exhausted (step 4,
//      plan B1, D-295: no lane of a route's ladder has room for system work; one lane reaching its reserve is silent,
//      the ladder moves on, INTERFACE §11)
//   4  the latest backup, restore test, selftest, nightly live run or audit-chain verification failed
//
// A condition opens one `alerts` row (one open row per key) and one notification through the notifier (kind
// `system`): alerts 3 and 4 are system-critical (an interrupt, subject to the daily cap and `off` mode), 1 and 2 go
// to the daily brief. The row resolves when the condition clears; a later recurrence opens a new row and notifies
// again. Event-like conditions (a dead-lettered job) open and resolve at once: they are told once.
// The monitor also verifies the audit chain once a day and records it as the `audit_verify` check.

import { CONNECTOR_HEARTBEAT_MS } from '../conn/main.js';
import type { Sql } from '../core/db.js';
import type { Logger } from '../core/log.js';
import { verifyAuditChain } from '../gate/audit.js';
import { exhaustedLadders, type HeadroomConfig } from '../llmproxy/headroom.js';
import { exhaustedText } from '../llmproxy/picker.js';
import { defaultModels } from '../runner/models.js';
import { notify, type NotifierDeps } from '../orch/notifier.js';
import { EXPECTATIONS, lastChecks, overdueJobs, recordCheck } from './checks.js';

export type AlertNo = 1 | 2 | 3 | 4;

export interface AlertCondition {
  alert: AlertNo;
  /** Stable identity of the condition (one open alert per key). */
  key: string;
  /** Code-written text only (no content from messages), ≤ 90 characters each. */
  what: string;
  why?: string;
  recommend?: string;
  /** Told once, then resolved (a dead-lettered job), instead of staying open while the condition holds. */
  oneShot?: boolean;
}

/**
 * What alert 3 reads the ladders against: the configured lanes, the route table and SBRAIN_PLAN_SHED (serve: the lane
 * picker's). Absent (tests, an older caller): the lanes observed in `plan_windows` and the repo's route table.
 */
export type AlertPool = HeadroomConfig;
const CHECKS_ALERTED = ['backup', 'restore_test', 'selftest', 'nightly_live', 'audit_verify'] as const;

const LABEL: Record<string, string> = {
  backup: 'backup', restore_test: 'restore test', selftest: 'selftest', nightly_live: 'nightly live run',
  audit_verify: 'audit-chain verification',
};

function hoursSince(since: Date, now: Date): number {
  return Math.max(0, Math.round((now.getTime() - since.getTime()) / 3_600_000));
}

/** Evaluates the four conditions now (read-only; applyAlerts records them, which also moves the dead-letter mark). */
export async function evaluateAlerts(sql: Sql, now: Date, pool: AlertPool = {}): Promise<AlertCondition[]> {
  const out: AlertCondition[] = [];

  // 1a: dead-lettered jobs above the highest one already told (alert keys `job:<task>:<max id>`), grouped by task.
  const failed = await sql<{ task: string; n: number; max_id: string }[]>`
    WITH mark AS (SELECT coalesce(max((regexp_match(key, '^job:[^:]+:(\\d+)$'))[1]::bigint), 0) AS id FROM alerts WHERE key LIKE 'job:%')
    SELECT task, count(*)::int AS n, max(id)::text AS max_id FROM jobs
    WHERE status = 'failed' AND id > (SELECT id FROM mark) GROUP BY task ORDER BY task`;
  for (const f of failed) {
    out.push({ alert: 1, key: `job:${f.task}:${f.max_id}`, oneShot: true,
      what: `${f.n} ${f.task} job${f.n === 1 ? '' : 's'} failed after every retry`,
      why: 'the work it carried did not happen', recommend: 'sbrain status, then journalctl -u sbrain' });
  }
  // 1b: dead-man misses.
  for (const j of await overdueJobs(sql, now)) {
    out.push({ alert: 1, key: `cron:${j.job}`, what: `No successful ${LABEL[j.job] ?? j.job} for ${hoursSince(j.since, now)} h`,
      why: `expected every ${Math.round((EXPECTATIONS[j.job as keyof typeof EXPECTATIONS]?.everyMs ?? 0) / 3_600_000)} h`,
      recommend: `systemctl status sbrain-${j.job.replaceAll('_', '-')}.timer` });
  }

  // 2: stale connectors (only sources whose connector ever ran in this instance have an `_alive` cursor).
  const stale = await sql<{ id: string; at: Date }[]>`
    SELECT s.id, c.updated_at AS at FROM sources s JOIN source_cursors c ON c.source_id = s.id AND c.cursor_key = '_alive'
    WHERE s.status = 'active' AND c.updated_at < ${now}::timestamptz - make_interval(secs => ${(2 * CONNECTOR_HEARTBEAT_MS) / 1000}) ORDER BY s.id`;
  for (const s of stale) {
    const min = Math.max(1, Math.round((now.getTime() - s.at.getTime()) / 60_000));
    out.push({ alert: 2, key: `source:${s.id}`, what: `Connector ${s.id} silent for ${min} min`,
      why: 'new messages from this source are not coming in', recommend: 'journalctl -u sbrain; sbrain revoke source if intended' });
  }

  // 3: a halt nobody on the owner side set, or a ladder with no lane left for system work. `system:halt-sentinel` is
  // the reconciler writing the flag for a sentinel the owner wrote while the DB was down (D-216): the owner's own halt.
  const [halt] = await sql<{ level: string; by: string }[]>`
    SELECT coalesce(value->>'level', 'none') AS level, updated_by AS by FROM system_flags WHERE key = 'halt'`;
  if (halt && halt.level !== 'none' && !halt.by.startsWith('owner:') && halt.by !== 'system:halt-sentinel') {
    out.push({ alert: 3, key: 'halt:system', what: `Halted by ${halt.by.slice(0, 40)}`, why: 'no action or model call runs',
      recommend: 'sbrain status; sbrain resume --confirm when safe' });
  }
  // The picker's own decision (llmproxy/headroom.ts → pool.ts pickLane at the `event` limit), one condition per set of
  // rungs that could serve, keyed by it: `ladder:claude-plans` is the step routes, the heartbeat and (with no codex
  // account) missions waiting on both plans. It stays open while the ladder has no room (the pick defers the work, so
  // no call refreshes the windows until they reset) and resolves when one lane reopens. While halted the codex poller
  // reads nothing, so a codex account is judged by its last reading, not paged as stale (D-307).
  const halted = halt !== undefined && halt.level !== 'none';
  for (const x of await exhaustedLadders(sql, pool.models ?? defaultModels(), pool, now, { codexFresh: !halted })) {
    const rungs = x.ladder.split('+').join(', ');
    out.push({ alert: 3, key: `ladder:${x.ladder}`, what: clip90(`No lane has room for ${x.routes.join(', ')}`),
      why: clip90(`${rungs}: all full; ${exhaustedText(x.until)}`),
      recommend: 'the work waits; sbrain status shows each lane; lane_budgets caps the API lanes' });
  }

  // 4: the latest run of each checked job failed.
  for (const c of await lastChecks(sql)) {
    if (!(CHECKS_ALERTED as readonly string[]).includes(c.kind) || c.ok) continue;
    const err = typeof c.detail['error'] === 'string' ? `: ${String(c.detail['error']).slice(0, 40)}` : '';
    out.push({ alert: 4, key: `check:${c.kind}`, what: `${capitalize(LABEL[c.kind] ?? c.kind)} failed${err}`,
      why: c.kind === 'audit_verify' ? 'the audit chain does not verify' : 'recovery or a deploy check is not proven',
      recommend: `journalctl -u sbrain-${c.kind.replaceAll('_', '-')}` });
  }
  return out;
}

const clip90 = (s: string): string => (s.length > 90 ? `${s.slice(0, 89)}…` : s);

function capitalize(s: string): string {
  return s.length === 0 ? s : `${s[0]?.toUpperCase() ?? ''}${s.slice(1)}`;
}

export interface MonitorResult {
  opened: string[];
  resolved: string[];
}

/** Opens alerts for new conditions (and notifies), refreshes the open ones, resolves the cleared ones. */
export async function applyAlerts(sql: Sql, deps: NotifierDeps, conditions: readonly AlertCondition[], now: Date): Promise<MonitorResult> {
  const opened: string[] = [];
  const keys = conditions.map((c) => c.key);
  const resolved = (await sql<{ key: string }[]>`
    UPDATE alerts SET resolved_at = ${now} WHERE resolved_at IS NULL AND NOT (key = ANY(${keys}::text[])) RETURNING key`).map((r) => r.key);
  for (const c of conditions) {
    const [row] = await sql<{ id: string; inserted: boolean }[]>`
      INSERT INTO alerts (alert, key, what, opened_at, last_seen_at, resolved_at)
      VALUES (${c.alert}, ${c.key}, ${c.what.slice(0, 200)}, ${now}, ${now}, ${c.oneShot === true ? now : null})
      ON CONFLICT (key) WHERE resolved_at IS NULL DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at
      RETURNING id, (xmax = 0) AS inserted`;
    if (!row?.inserted) continue;
    const critical = c.alert === 3 || c.alert === 4;
    const n = await notify(deps, { kind: 'system', tier: critical ? 'interrupt' : 'brief', systemCritical: critical,
      dedupKey: `alert:${row.id}`,
      body: { what: `Alert ${c.alert}: ${c.what}`, ...(c.why ? { why: c.why } : {}), ...(c.recommend ? { recommend: c.recommend } : {}) } });
    if (n) await sql`UPDATE alerts SET notification_id = ${n.id} WHERE id = ${row.id}`;
    opened.push(c.key);
  }
  return { opened, resolved };
}

/** Verifies the audit chain when the last verification is older than a day; records it as `audit_verify`. */
export async function auditVerifyIfDue(sql: Sql, now: Date): Promise<boolean> {
  const [last] = await sql<{ at: Date }[]>`SELECT max(at) AS at FROM system_checks WHERE kind = 'audit_verify'`;
  if (last?.at && now.getTime() - last.at.getTime() < EXPECTATIONS.audit_verify.everyMs) return false;
  const started = Date.now();
  const r = await verifyAuditChain(sql);
  await recordCheck(sql, { kind: 'audit_verify', ok: r.ok, at: now, detail: { rows: r.rows, head_seq: r.head?.seq ?? null,
    head_hash: r.head?.hash ?? null, ms: Date.now() - started, ...(r.broken ? { error: `broken at ${r.broken.seq} (${r.broken.reason})` } : {}) } });
  return true;
}

/** One monitor pass: the daily audit verification, then the alerts. */
// Ops time is the wall clock, not the dev sim clock: the stamps it compares (checks, heartbeats, plan windows) are.
export async function monitorTick(sql: Sql, deps: NotifierDeps, now: Date = new Date(), pool: AlertPool = {}): Promise<MonitorResult> {
  await auditVerifyIfDue(sql, now);
  return applyAlerts(sql, deps, await evaluateAlerts(sql, now, pool), now);
}

/** serve's monitor: every `everyMs` (default a minute), never two passes at once. */
export function startMonitor(o: { sql: Sql; deps: NotifierDeps; log: Logger; everyMs?: number; pool?: AlertPool | null }): { stop(): Promise<void> } {
  let busy: Promise<void> | null = null;
  const timer = setInterval(() => {
    if (busy) return;
    busy = monitorTick(o.sql, o.deps, new Date(), o.pool ?? {})
      .then((r) => {
        if (r.opened.length + r.resolved.length > 0) o.log.warn('alerts changed', { opened: r.opened.join(','), resolved: r.resolved.join(',') });
      })
      .catch((err: unknown) => o.log.error('monitor failed', { error: err instanceof Error ? err.name : 'Error' }))
      .finally(() => { busy = null; });
  }, o.everyMs ?? 60_000);
  timer.unref();
  return {
    async stop() {
      clearInterval(timer);
      await busy;
    },
  };
}
