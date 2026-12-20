// The gemini-plan lane's metering (D-354): what the Antigravity CLI reports about the owner's Google AI plan, written
// where the picker, the brief and status read the other plans'. The llmproxy module is the only writer of `plan_windows`
// and `ledger` (test/writers.test.ts); the agy poller (./agy-poller.ts) and the agy step engine's hook come through here.
//
//   agyUsageWindows(envelope)  an `agy usage --output-format json` answer → plan_windows rows: the Gemini group's
//                              buckets by window (`5h` → `5h`, `weekly` → `7d`; another window is reported, not written),
//                              utilization = 1 − remaining_fraction, reset from reset_time (the epoch means none),
//                              status `rejected` on a bucket with nothing left, else `allowed`; an `overall` row when the
//                              group has no bucket, so a signed-in plan still has a reading
//   AGY_SIGNED_OUT             the `overall` row of a home that is not signed in: `rejected`, no reset (the next
//                              successful read replaces it), so the picker moves the Writer to gemini-api meanwhile
//   agyMeter(sql)              observe(windows): the lane's rows replaced as a set, never over a newer observation;
//                              recordCall(c): one `ledger` row per agy call (lane gemini-plan, provider google, tokens =
//                              the run's total tokens, no dollars: the plan bills it)

import type { Db, Sql } from '../core/db.js';
import { sha256 } from '../core/hash.js';
import type { AgyCall } from '../runner/agy.js';
import type { PlanWindow } from './usage.js';

export const AGY_LANE = 'gemini-plan';
export const AGY_ACCOUNT = 'default';

/** agy's bucket windows by name (`agy usage`): the same `5h` and `7d` as the other plans. */
export const AGY_WINDOWS: Readonly<Record<string, string>> = { '5h': '5h', weekly: '7d' };

/** The `overall` row of a home that is not signed in (or whose sign-in lapsed). */
export const AGY_SIGNED_OUT: PlanWindow = { window: 'overall', status: 'rejected', utilization: null, resetsAt: null, representative: false };

/**
 * True when the lane's last reading is AGY_SIGNED_OUT (the poller found the home not signed in, D-354): what the
 * Knowledge conversation says when a reading fails (D-443).
 */
export async function agySignedOut(sql: Db): Promise<boolean> {
  const rows = await sql<{ window_name: string; status: string | null; utilization: number | null }[]>`
    SELECT window_name, status, utilization FROM plan_windows WHERE lane = ${AGY_LANE} AND account = ${AGY_ACCOUNT}`;
  return rows.some((r) => r.window_name === AGY_SIGNED_OUT.window && r.status === AGY_SIGNED_OUT.status && r.utilization === null);
}

interface Bucket { id?: unknown; window?: unknown; remaining_fraction?: unknown; reset_time?: unknown }
interface Group { name?: unknown; buckets?: unknown }

/** The Gemini models' group: the one whose buckets are `gemini-*`, else the one named Gemini. */
function geminiGroup(groups: readonly Group[]): Group | null {
  const buckets = (g: Group): Bucket[] => (Array.isArray(g.buckets) ? (g.buckets as Bucket[]) : []);
  return groups.find((g) => buckets(g).some((b) => typeof b.id === 'string' && b.id.startsWith('gemini')))
    ?? groups.find((g) => typeof g.name === 'string' && /^gemini/i.test(g.name)) ?? null;
}

function resetDate(v: unknown): Date | null {
  if (typeof v !== 'string') return null;
  const t = Date.parse(v);
  return Number.isFinite(t) && t > 0 ? new Date(t) : null;
}

/**
 * The lane's plan_windows rows from an `agy usage` envelope, and the bucket windows no name maps to; null when the
 * envelope carries no usage data (an error, another shape).
 */
export function agyUsageWindows(envelope: unknown): { windows: PlanWindow[]; unmapped: string[] } | null {
  const e = (envelope ?? {}) as Record<string, unknown>;
  const data = ((e['command'] ?? {}) as Record<string, unknown>)['data'] as Record<string, unknown> | undefined;
  if (e['status'] !== 'SUCCESS' || !data || !Array.isArray(data['groups'])) return null;
  const group = geminiGroup(data['groups'] as Group[]);
  const unmapped: string[] = [];
  const seen = new Map<string, { fraction: number; reset: Date | null }>();
  for (const b of group && Array.isArray(group.buckets) ? (group.buckets as Bucket[]) : []) {
    const name = typeof b.window === 'string' ? AGY_WINDOWS[b.window] : undefined;
    if (name === undefined) {
      unmapped.push(String(b.window));
      continue;
    }
    const fraction = typeof b.remaining_fraction === 'number' && Number.isFinite(b.remaining_fraction) ? b.remaining_fraction : 1;
    if (!seen.has(name)) seen.set(name, { fraction, reset: resetDate(b.reset_time) });
  }
  const entries = [...seen.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const used = (f: number): number => Math.min(1, Math.max(0, 1 - f));
  const top = entries.reduce((m, [, w]) => Math.max(m, used(w.fraction)), -Infinity);
  // the binding window: the fullest, ties to the longer window (7d sorts after 5h)
  const representative = [...entries].reverse().find(([, w]) => used(w.fraction) === top)?.[0] ?? null;
  const windows: PlanWindow[] = entries.map(([name, w]) => ({ window: name, status: w.fraction <= 0 ? 'rejected' : 'allowed',
    utilization: used(w.fraction), resetsAt: w.reset, representative: name === representative }));
  if (windows.length === 0) windows.push({ window: 'overall', status: 'allowed', utilization: null, resetsAt: null, representative: false });
  return { windows, unmapped };
}

export interface AgyMeter {
  /** Replaces the lane's plan_windows rows with these, unless a newer observation is already there. */
  observe(windows: readonly PlanWindow[], observedAt?: Date): Promise<void>;
  /** One ledger row for an agy call. */
  recordCall(c: AgyCall): Promise<void>;
}

export function agyMeter(sql: Sql, o: { now?: () => Date } = {}): AgyMeter {
  const now = (): Date => o.now?.() ?? new Date();
  return {
    async observe(windows, observedAt = now()) {
      const names = windows.map((w) => w.window);
      await sql.begin(async (tx) => {
        const [newer] = await tx<{ n: number }[]>`
          SELECT 1 AS n FROM plan_windows WHERE lane = ${AGY_LANE} AND account = ${AGY_ACCOUNT} AND observed_at > ${observedAt} LIMIT 1`;
        if (newer !== undefined) return;
        for (const w of windows) {
          await tx`
            INSERT INTO plan_windows (lane, account, provider, window_name, status, utilization, resets_at, representative, observed_at)
            VALUES (${AGY_LANE}, ${AGY_ACCOUNT}, 'google', ${w.window}, ${w.status}, ${w.utilization}, ${w.resetsAt}, ${w.representative}, ${observedAt})
            ON CONFLICT (lane, account, window_name) DO UPDATE SET status = EXCLUDED.status, utilization = EXCLUDED.utilization,
              resets_at = EXCLUDED.resets_at, representative = EXCLUDED.representative, observed_at = EXCLUDED.observed_at
            WHERE plan_windows.observed_at <= EXCLUDED.observed_at`;
        }
        await tx`
          DELETE FROM plan_windows WHERE lane = ${AGY_LANE} AND account = ${AGY_ACCOUNT} AND observed_at <= ${observedAt}
            AND NOT (window_name = ANY(${names}::text[]))`;
      });
    },
    async recordCall(c) {
      const usage = { input_tokens: c.usage.inputTokens, output_tokens: c.usage.outputTokens, thinking_tokens: c.usage.thinkingTokens,
        cache_read_tokens: c.usage.cacheReadTokens, total_tokens: c.usage.totalTokens, duration_ms: c.durationMs };
      // The session is the one the token hashes to (null if it is gone): the gate stores only the hash.
      await sql`
        INSERT INTO ledger (session_id, provider, model, kind, tokens, usage, incomplete, status, lane, account, usd_micros)
        VALUES ((SELECT id FROM sessions WHERE token_hash = ${sha256(c.sessionToken)}), 'google', ${c.model}, 'settle',
                ${Math.max(0, Math.floor(c.usage.totalTokens))}, ${sql.json(usage)}, ${!c.ok}, NULL, ${AGY_LANE}, ${AGY_ACCOUNT}, NULL)`;
    },
  };
}
