// Postgres-backed MeterStore. The llmproxy module is the only writer of `ledger` and `plan_windows`
// (test/writers.test.ts). Session lookups go through the same token hash the gate stores.

import { existsSync } from 'node:fs';
import type { Sql } from '../core/db.js';
import { sha256 } from '../core/hash.js';
import type { Lane } from '../core/lanes.js';
import type { LaneAccount, MeterStore, Scope, Settlement } from './proxy.js';
import type { PlanWindow } from './usage.js';

/**
 * Plan A: the lane whose rows status, alerts and the selftest print without a lane label (the one plan before the
 * pool, so their output is unchanged), and the proxy's default filing lane when its caller names none (D-287, D-290).
 */
export const DEFAULT_CLAUDE_LANE = { lane: 'claude-a', account: 'a' } as const;

/**
 * How status, alerts and the selftest name a plan_windows row: nothing for plan A (the one plan before the pool, so
 * their output is unchanged), `<lane>/<account> ` for any other lane.
 */
export function planLaneLabel(lane: string, account: string): string {
  return lane === DEFAULT_CLAUDE_LANE.lane && account === DEFAULT_CLAUDE_LANE.account ? '' : `${lane}/${account} `;
}

/**
 * `now` is the clock sessions were minted on (serve's shared clock: the wall clock plus the dev sim offset), so a
 * session's expiry is judged the way the gate set it; plan windows reset, and API spend is counted, on real time.
 * The proxy decides where a call is filed (its credential's lane, D-290); the store writes what it is given.
 */
export function pgMeterStore(sql: Sql, opts: { haltSentinel?: string; now?: () => Date } = {}): MeterStore {
  const now = (): Date => opts.now?.() ?? new Date();
  return {
    async resolve(key) {
      if (!/^[A-Za-z0-9_-]{43}$/.test(key)) return null;
      const [row] = await sql<{ id: string; priority: 'owner' | 'event'; budget_tokens: string; lane: Lane | null }[]>`
        SELECT id, priority, budget_tokens, lane FROM sessions
        WHERE token_hash = ${sha256(key)} AND revoked_at IS NULL AND closed_at IS NULL AND expires_at > ${now()}`;
      return row ? ({ sessionId: row.id, priority: row.priority, budgetTokens: Number(row.budget_tokens), lane: row.lane } satisfies Scope) : null;
    },
    async spent(sessionId) {
      const [row] = await sql<{ t: string }[]>`SELECT coalesce(sum(tokens), 0)::text AS t FROM ledger WHERE session_id = ${sessionId}`;
      return Number(row?.t ?? 0);
    },
    async halted() {
      if (opts.haltSentinel !== undefined && existsSync(opts.haltSentinel)) return true;
      try {
        const [row] = await sql<{ level: string | null }[]>`SELECT value->>'level' AS level FROM system_flags WHERE key = 'halt'`;
        // a pause (`soft`) lets in-flight activations finish and owner sessions run (§9.8, D-196)
        return row === undefined || (row.level !== 'none' && row.level !== 'soft');
      } catch {
        return true; // fail closed
      }
    },
    async planWindows(at: LaneAccount) {
      const rows = await sql<{ window_name: string; status: string | null; utilization: number | null; resets_at: Date | null; representative: boolean }[]>`
        SELECT window_name, status, utilization, resets_at, representative FROM plan_windows
        WHERE lane = ${at.lane} AND account = ${at.account}
          AND (resets_at IS NULL OR resets_at > ${new Date()})
        ORDER BY window_name`;
      return rows.map((r) => ({ window: r.window_name, status: r.status, utilization: r.utilization, resetsAt: r.resets_at, representative: r.representative }));
    },
    async settle(s: Settlement) {
      await sql`
        INSERT INTO ledger (session_id, provider, model, kind, tokens, usage, incomplete, status, lane, account, usd_micros)
        VALUES (${s.sessionId}, ${s.provider}, ${s.model}, 'settle', ${s.tokens}, ${sql.json({ ...s.usage })}, ${s.incomplete}, ${s.status},
                ${s.lane}, ${s.account}, ${s.usdMicros})`;
    },
    async observePlan(at: LaneAccount, windows: readonly PlanWindow[]) {
      for (const w of windows) {
        await sql`
          INSERT INTO plan_windows (lane, account, provider, window_name, status, utilization, resets_at, representative, observed_at)
          VALUES (${at.lane}, ${at.account}, 'anthropic', ${w.window}, ${w.status}, ${w.utilization},
                  ${w.resetsAt}, ${w.representative}, ${now()})
          ON CONFLICT (lane, account, window_name) DO UPDATE SET status = EXCLUDED.status, utilization = EXCLUDED.utilization,
            resets_at = EXCLUDED.resets_at, representative = EXCLUDED.representative, observed_at = EXCLUDED.observed_at
          WHERE plan_windows.observed_at <= EXCLUDED.observed_at`;
      }
    },
    async laneBudgets() {
      const [r] = await sql<{ value: unknown }[]>`SELECT value FROM owner_settings WHERE key = 'lane_budgets'`;
      return r?.value ?? null;
    },
    async spentUsd(lane) {
      // UTC day and calendar month [ASSUMPTION: the Console's billing period], on the database's clock like ledger.at.
      const [r] = await sql<{ day: string; month: string }[]>`
        SELECT coalesce(sum(usd_micros) FILTER (WHERE at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'), 0)::text AS day,
               coalesce(sum(usd_micros), 0)::text AS month
        FROM ledger
        WHERE lane = ${lane} AND usd_micros IS NOT NULL
          AND at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`;
      return { dayMicros: Number(r?.day ?? 0), monthMicros: Number(r?.month ?? 0) };
    },
  };
}
