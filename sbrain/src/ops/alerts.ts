// The four alerts (M4, issue #36; ARCHITECTURE.md §13.1 "Exactly 4 alerts"; D-228). Deterministic: SQL over our own
// tables, no model. serve runs monitorTick() every minute (startMonitor):
//
//   1  a dead-lettered job (once per failed job, grouped by task), or a dead-man miss (cron_expectations overdue; the
//      knowledge sync with no ok run for an hour, D-357)
//   2  a connector stale for more than 2× its heartbeat interval (the connector's `_alive` cursor, src/conn/main.ts), or a
//      Google sign-in Google refused (its `_auth` cursor, conn/google/account.ts; D-364),
//      or a WhatsApp link not linked, banned, outdated, replaced or offline for 15 min, or whose phone was not seen for
//      10 days (conn/whatsapp/health.ts, D-369)
//   3  a budget halt or freeze: the halt flag set by anything but the owner, or a whole lane ladder exhausted (step 4,
//      plan B1, D-295: every lane of a route's ladder refused by its vendor; one lane refused is silent, the ladder
//      moves on, INTERFACE §11)
//   4  the latest backup, restore test, selftest or nightly live run failed
//
// A condition opens one `alerts` row (one open row per key) and one notification through the notifier (kind
// `system`): alerts 3 and 4 are system-critical (an interrupt, held by nothing; D-322), 1 and 2 go
// to the daily brief, or, while the brief is off (brief_time "off"), are a decision: now or at the next decision
// window (D-432). The row resolves when the condition clears; a later recurrence opens a new row and notifies
// again. Event-like conditions (a dead-lettered job) open and resolve at once: they are told once.

import { CONNECTOR_HEARTBEAT_MS } from '../conn/main.js';
import { healthProblem, phoneProblem, whatsappHealth } from '../conn/whatsapp/health.js';
import type { Sql } from '../core/db.js';
import type { Logger } from '../core/log.js';
import { exhaustedLadders, type HeadroomConfig } from '../llmproxy/headroom.js';
import { exhaustedText } from '../llmproxy/picker.js';
import { defaultModels } from '../runner/models.js';
import { notify, type NotifierDeps } from '../orch/notifier.js';
import { EXPECTATIONS, lastChecks, overdueJobs } from './checks.js';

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
 * What alert 3 reads the ladders against: the configured lanes and the route table (serve: the lane picker's). Absent (tests, an older caller): the lanes observed in `plan_windows` and the repo's route table.
 */
export type AlertPool = HeadroomConfig;
const CHECKS_ALERTED = ['backup', 'restore_test', 'selftest', 'nightly_live'] as const;

const LABEL: Record<string, string> = {
  backup: 'backup', restore_test: 'restore test', selftest: 'selftest', nightly_live: 'nightly live run',
  knowledge_sync: 'knowledge sync',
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
      ...(j.job === 'knowledge_sync'
        ? { why: 'knowledge/ and the owner\'s remote drift apart', recommend: 'sbrain status; sbrain knowledge sync' }
        : { why: `expected every ${Math.round((EXPECTATIONS[j.job as keyof typeof EXPECTATIONS]?.everyMs ?? 0) / 3_600_000)} h`,
          recommend: `systemctl status sbrain-${j.job.replaceAll('_', '-')}.timer` }) });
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

  // 2b: a Google sign-in Google refused (the `_auth` cursor its connector stamps; R14, D-364): the connector stops, and
  // only a new login brings it back.
  const expired = await sql<{ id: string; label: string }[]>`
    SELECT s.id, s.account_ref AS label FROM sources s
      JOIN source_cursors c ON c.source_id = s.id AND c.cursor_key = '_auth' AND c.value = 'expired'
    WHERE s.status = 'active' ORDER BY s.id`;
  for (const s of expired) {
    out.push({ alert: 2, key: `google-auth:${s.id}`, what: `Google sign-in ${s.label} refused: ${s.id} reads nothing`,
      why: 'the refresh token was revoked or expired (a consent screen still in Testing expires it after 7 days)',
      recommend: `sudo sbrain google login ${s.label}` });
  }
  // 2 (WhatsApp, D-369): the link's own states; a heartbeat alone can't tell a running sidecar that is not linked.
  for (const w of await whatsappHealth(sql)) {
    for (const p of [healthProblem(w, now), phoneProblem(w, now)]) {
      if (p) out.push({ alert: 2, key: p.key, what: clip90(p.what), why: p.why, recommend: p.recommend });
    }
  }

  // 3: a halt nobody on the owner side set, or a ladder with no lane left for system work. `system:halt-sentinel` is
  // the reconciler writing the flag for a sentinel the owner wrote while the DB was down (D-216): the owner's own halt.
  const [halt] = await sql<{ level: string; by: string }[]>`
    SELECT coalesce(value->>'level', 'none') AS level, updated_by AS by FROM system_flags WHERE key = 'halt'`;
  if (halt && halt.level !== 'none' && !halt.by.startsWith('owner:') && halt.by !== 'system:halt-sentinel') {
    out.push({ alert: 3, key: 'halt:system', what: `Halted by ${halt.by.slice(0, 40)}`, why: 'no action or model call runs',
      recommend: 'sbrain status; sbrain resume --confirm when safe' });
  }
  // The picker's own decision (llmproxy/headroom.ts → pool.ts pickLane), one condition per set of
  // rungs that could serve, keyed by it: `ladder:claude-plans+claude-api` is the session routes and (with no codex
  // account) every Anthropic route, all refused. It stays open while the ladder is refused (the pick defers the work, so
  // no call refreshes the windows until they reset) and resolves when one lane reopens. While halted the codex poller
  // reads nothing, so a codex account is judged by its last reading, not paged as stale (D-307).
  const halted = halt !== undefined && halt.level !== 'none';
  for (const x of await exhaustedLadders(sql, pool.models ?? defaultModels(), pool, now, { codexFresh: !halted })) {
    const rungs = x.ladder.split('+').join(', ');
    out.push({ alert: 3, key: `ladder:${x.ladder}`, what: clip90(`No lane serves ${x.routes.join(', ')}`),
      why: clip90(`${rungs}: all refused; ${exhaustedText(x.until)}`),
      recommend: 'the work waits; sbrain status shows each lane' });
  }

  // 4: the latest run of each checked job failed.
  for (const c of await lastChecks(sql)) {
    if (!(CHECKS_ALERTED as readonly string[]).includes(c.kind) || c.ok) continue;
    const err = typeof c.detail['error'] === 'string' ? `: ${String(c.detail['error']).slice(0, 40)}` : '';
    out.push({ alert: 4, key: `check:${c.kind}`, what: `${capitalize(LABEL[c.kind] ?? c.kind)} failed${err}`,
      why: 'recovery or a deploy check is not proven',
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

/** brief_time "off": no daily brief is ever built (orch/brief.ts briefTimeOf), so brief-tier rows are never handed over. */
async function briefIsOff(sql: Sql): Promise<boolean> {
  const [r] = await sql<{ value: unknown }[]>`SELECT value FROM owner_settings WHERE key = 'brief_time'`;
  return r?.value === 'off';
}

/** Opens alerts for new conditions (and notifies), refreshes the open ones, resolves the cleared ones. */
export async function applyAlerts(sql: Sql, deps: NotifierDeps, conditions: readonly AlertCondition[], now: Date): Promise<MonitorResult> {
  const opened: string[] = [];
  const keys = conditions.map((c) => c.key);
  const resolved = (await sql<{ key: string }[]>`
    UPDATE alerts SET resolved_at = ${now} WHERE resolved_at IS NULL AND NOT (key = ANY(${keys}::text[])) RETURNING key`).map((r) => r.key);
  let briefOff: boolean | undefined;
  for (const c of conditions) {
    const [row] = await sql<{ id: string; inserted: boolean }[]>`
      INSERT INTO alerts (alert, key, what, opened_at, last_seen_at, resolved_at)
      VALUES (${c.alert}, ${c.key}, ${c.what.slice(0, 200)}, ${now}, ${now}, ${c.oneShot === true ? now : null})
      ON CONFLICT (key) WHERE resolved_at IS NULL DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at
      RETURNING id, (xmax = 0) AS inserted`;
    if (!row?.inserted) continue;
    const critical = c.alert === 3 || c.alert === 4;
    // Alerts 1 and 2 wait for the daily brief; with the brief off (brief_time "off", D-371) they would never be told,
    // so they go out as a decision instead (D-432).
    const tier = critical ? 'interrupt' : (briefOff ??= await briefIsOff(sql)) ? 'decide' : 'brief';
    const n = await notify(deps, { kind: 'system', tier, systemCritical: critical,
      dedupKey: `alert:${row.id}`,
      body: { what: `Alert ${c.alert}: ${c.what}`, ...(c.why ? { why: c.why } : {}), ...(c.recommend ? { recommend: c.recommend } : {}) } });
    if (n) await sql`UPDATE alerts SET notification_id = ${n.id} WHERE id = ${row.id}`;
    opened.push(c.key);
  }
  return { opened, resolved };
}

/** One monitor pass: evaluate the alerts and apply them. */
// Ops time is the wall clock, not the dev sim clock: the stamps it compares (checks, heartbeats, plan windows) are.
export async function monitorTick(sql: Sql, deps: NotifierDeps, now: Date = new Date(), pool: AlertPool = {}): Promise<MonitorResult> {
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
