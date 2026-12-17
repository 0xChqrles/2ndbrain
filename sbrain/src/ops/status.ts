// `sbrain status` and `sbrain heartbeat` (M4, issue #36; ARCHITECTURE.md §13.1 "sbrain status (one screen)", the
// external dead-man heartbeat; as built: D-233).
//
//   status      one screen, read-only: serve running (its advisory lock is held), halt / pause, the inbound items
//               queued or in a session, failed jobs, open alerts, the last run of each ops check, the knowledge sync
//               (last ok, ahead/behind, the error while failing; D-357), connector heartbeats, the
//               brief's Lanes line (step 4, plan B1, D-295: llmproxy/headroom.ts, in the owner's time zone; omitted
//               while no lane was observed) and every plan window. Exit 0 always (a report, not a check).
//   heartbeat   the external dead-man (sbrain-heartbeat.timer, every 5 min): when the box is healthy (the database
//               answers and serve holds its lock) it fetches SBRAIN_HEARTBEAT_URL with no payload (healthchecks.io,
//               Uptime Kuma push, Better Stack: any service that alerts when the pings stop). An unhealthy box sends
//               nothing, so the service's own grace period raises the alarm; "the box is down" needs no code at all.

import type { Sql } from '../core/db.js';
import { EXPORT_CONNECTORS } from '../gate/sources.js';
import { lanesText, readHeadroom, type HeadroomConfig } from '../llmproxy/headroom.js';
import { planLaneLabel } from '../llmproxy/store.js';
import { healthProblem, phoneProblem, whatsappHealth } from '../conn/whatsapp/health.js';
import { loadAttention } from '../orch/notifier.js';
import { SERVE_LOCK_KEY } from '../serve.js';
import { syncStatusText } from './knowledge-sync.js';

/** Whether a live `sbrain serve` holds its single-instance lock on this database (D-164). */
export async function serveRunning(sql: Sql): Promise<boolean> {
  // A bigint advisory key below 2^32 shows as classid 0, objid = key, objsubid 1.
  const [r] = await sql<{ held: boolean }[]>`
    SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND classid = 0
                   AND objid = ${SERVE_LOCK_KEY} AND objsubid = 1 AND database = (SELECT oid FROM pg_database WHERE datname = current_database())) AS held`;
  return r?.held === true;
}

export interface HeartbeatResult {
  healthy: boolean;
  pinged: boolean;
  reason: string;
}

export async function heartbeat(o: { sql: Sql; url: string | null; fetchImpl?: typeof fetch; timeoutMs?: number }): Promise<HeartbeatResult> {
  let healthy = false;
  let reason = 'ok';
  try {
    healthy = await serveRunning(o.sql);
    if (!healthy) reason = 'serve is not running';
  } catch (err) {
    reason = `database: ${err instanceof Error ? (err as NodeJS.ErrnoException).code ?? err.name : 'unknown'}`;
  }
  if (!healthy || o.url === null) return { healthy, pinged: false, reason: o.url === null && healthy ? 'no SBRAIN_HEARTBEAT_URL' : reason };
  const res = await (o.fetchImpl ?? fetch)(o.url, { method: 'GET', signal: AbortSignal.timeout(o.timeoutMs ?? 10_000) })
    .catch((err: unknown) => err instanceof Error ? err : new Error('fetch failed'));
  if (res instanceof Error) return { healthy, pinged: false, reason: `ping failed: ${res.name}` };
  return { healthy, pinged: res.ok, reason: res.ok ? 'ok' : `ping answered ${res.status}` };
}

const ago = (d: Date | null, now: Date): string => {
  if (!d) return 'never';
  const s = Math.round((now.getTime() - d.getTime()) / 1000);
  if (s < 120) return `${s} s ago`;
  if (s < 7200) return `${Math.round(s / 60)} min ago`;
  if (s < 172_800) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86_400)} d ago`;
};

/**
 * The web cockpit's line (D-413), from the environment only (no tailscale call): the public URL and the local listener,
 * or what to run when the cockpit is not on the tailnet. `sbrain cockpit expose --check` checks tailscale itself.
 */
export function webStatusText(env: NodeJS.ProcessEnv): string {
  if (env['SBRAIN_WEB'] === 'off') return 'off (SBRAIN_WEB=off)';
  const local = `${env['SBRAIN_WEB_HOST'] ?? '127.0.0.1'}:${env['SBRAIN_WEB_PORT'] ?? 8792}`;
  const url = env['SBRAIN_COCKPIT_URL']?.trim().replace(/\/+$/, '') ?? '';
  return url !== '' ? `${url} -> ${local} (sbrain cockpit expose --check verifies it)`
    : `${local} only, not on the tailnet (sudo sbrain cockpit expose)`;
}

/** The one-screen status as lines. `lanes`: the instance's lanes for the Lanes line (absent: the observed ones).
 * `env`: the service's environment, for the web cockpit's line (absent: no such line). */
export async function statusLines(sql: Sql, now: Date = new Date(), lanes: HeadroomConfig = {}, env?: NodeJS.ProcessEnv)
  : Promise<string[]> {
  const lines: string[] = [];
  const running = await serveRunning(sql);
  const [h] = await sql<{ level: string | null; by: string | null; at: Date | null }[]>`
    SELECT value->>'level' AS level, updated_by AS by, updated_at AS at FROM system_flags WHERE key = 'halt'`;
  const level = h?.level ?? 'none';
  lines.push(`serve      ${running ? 'running' : 'NOT RUNNING'}`);
  lines.push(`halt       ${level === 'none' ? 'no' : level === 'soft' ? `paused by ${h?.by} ${ago(h?.at ?? null, now)}` : `HALTED by ${h?.by} ${ago(h?.at ?? null, now)}`}`);
  if (env) lines.push(`web        ${webStatusText(env)}`);
  const [c] = await sql<{ inbound: number; oldest: Date | null; failed24: number; failed: number }[]>`
    SELECT (SELECT count(*)::int FROM jobs WHERE task = 'inbound' AND status IN ('queued', 'running')) AS inbound,
           (SELECT min(created_at) FROM jobs WHERE task = 'inbound' AND status IN ('queued', 'running')) AS oldest,
           (SELECT count(*)::int FROM jobs WHERE status = 'failed' AND updated_at > ${now}::timestamptz - interval '24 hours') AS failed24,
           (SELECT count(*)::int FROM jobs WHERE status = 'failed') AS failed`;
  lines.push(`inbound    ${c?.inbound ?? 0} item(s) queued or in a session; oldest ${c?.oldest ? ago(c.oldest, now) : 'none'}`);
  lines.push(`jobs       ${c?.failed24 ?? 0} failed in 24 h (${c?.failed ?? 0} in all)`);
  const alerts = await sql<{ alert: number; what: string; opened_at: Date }[]>`
    SELECT alert, what, opened_at FROM alerts WHERE resolved_at IS NULL ORDER BY opened_at`;
  lines.push(`alerts     ${alerts.length === 0 ? 'none open' : `${alerts.length} open`}`);
  for (const a of alerts) lines.push(`             [${a.alert}] ${a.what} (${ago(a.opened_at, now)})`);
  const checks = await sql<{ job: string; last_run_at: Date | null; last_ok_at: Date | null; ok: boolean | null; overdue: boolean }[]>`
    SELECT e.job, e.last_run_at, e.last_ok_at, s.ok, coalesce(e.last_ok_at, e.armed_at) + e.alert_after < ${now} AS overdue
    FROM cron_expectations e
    LEFT JOIN LATERAL (SELECT ok FROM system_checks WHERE kind = e.job ORDER BY at DESC, id DESC LIMIT 1) s ON true
    ORDER BY e.job`;
  if (checks.length === 0) lines.push('checks     none armed (no backup, restore test or selftest has run here)');
  for (const k of checks) {
    lines.push(`check      ${k.job.padEnd(13)} last ${k.ok === null ? 'never ran' : k.ok ? 'ok' : 'FAILED'} ${ago(k.last_run_at, now)}`
      + `${k.ok === false ? `; last ok ${ago(k.last_ok_at, now)}` : ''}${k.overdue ? ' (OVERDUE)' : ''}`);
  }
  const sync = await syncStatusText(sql, now, ago);
  if (sync !== null) lines.push(`knowledge  sync ${sync}`);
  // A bear or owntracks source has no connector process: its line shows the last push from the Mac (D-360) or the
  // phone (D-385), never an alert 2; an import runs no connector at all and has no line (D-362).
  const conns = await sql<{ id: string; status: string; pushed: boolean; at: Date | null }[]>`
    SELECT s.id, s.status, s.connector IN ('bear', 'owntracks') AS pushed, c.updated_at AS at FROM sources s
    LEFT JOIN source_cursors c ON c.source_id = s.id
      AND c.cursor_key = CASE WHEN s.connector IN ('bear', 'owntracks') THEN '_last_push' ELSE '_alive' END
    WHERE s.connector <> 'sim' AND s.connector <> ALL(${[...EXPORT_CONNECTORS]}::text[])
    ORDER BY s.id`;
  for (const s of conns) lines.push(`connector  ${s.id} (${s.status}): ${s.pushed ? 'last push' : 'heartbeat'} ${ago(s.at, now)}`);
  // The WhatsApp link (D-369): the sidecar's state since when, the phone's last sign of life, what is wrong.
  for (const w of await whatsappHealth(sql)) {
    const problem = healthProblem(w, now) ?? phoneProblem(w, now);
    lines.push(`whatsapp   ${w.id}: ${w.state === null ? 'never ran' : `${w.state} since ${ago(w.since, now)}`}`
      + `; phone seen ${ago(w.phoneSeen, now)}${problem ? ` (${problem.what}: ${problem.recommend})` : ''}`);
  }
  const lanesLine = lanesText(await readHeadroom(sql, lanes, now), (await loadAttention(sql, 'UTC')).timeZone);
  if (lanesLine !== null) lines.push(`lanes      ${lanesLine}`);
  const windows = await sql<{ lane: string; account: string; window_name: string; status: string | null; utilization: number | null;
    resets_at: Date | null }[]>`
    SELECT lane, account, window_name, status, utilization, resets_at FROM plan_windows
    ORDER BY lane, account, representative DESC, window_name`;
  for (const w of windows) {
    lines.push(`plan       ${planLaneLabel(w.lane, w.account)}${w.window_name}: ${w.utilization === null ? '?' : `${Math.round(w.utilization * 100)}%`} ${w.status ?? ''}`
      + `${w.resets_at ? `, resets ${w.resets_at.toISOString().slice(0, 16)}Z` : ''}`);
  }
  return lines;
}
