// Postgres-backed MeterStore. The llmproxy module is the only writer of `ledger` and `plan_windows`
// (test/writers.test.ts). Session lookups go through the same token hash the gate stores.

import { existsSync } from 'node:fs';
import type { Sql } from '../core/db.js';
import { sha256 } from '../core/hash.js';
import type { MeterStore, Scope, Settlement } from './proxy.js';
import type { PlanWindow } from './usage.js';

/**
 * The lane and account the proxy files Claude calls and plan headers under when its caller names none (tests, the
 * eval suite's scratch proxy): plan A (D-287). serve and the standalone proxy pass the instance's default plan lane
 * (`claudeLane`), the one every unnamed spawn runs on, until plan commit 4 files each call by its credential's
 * fingerprint (D-289). Gemini calls are filed under the `gemini-api` lane, whose one key is account `default`.
 */
export const DEFAULT_CLAUDE_LANE = { lane: 'claude-a', account: 'a' } as const;
const GEMINI_LANE = { lane: 'gemini-api', account: 'default' } as const;

/**
 * How status, alerts and the selftest name a plan_windows row: nothing for plan A (the one plan before the pool, so
 * their output is unchanged), `<lane>/<account> ` for any other lane.
 */
export function planLaneLabel(lane: string, account: string): string {
  return lane === DEFAULT_CLAUDE_LANE.lane && account === DEFAULT_CLAUDE_LANE.account ? '' : `${lane}/${account} `;
}

/**
 * `now` is the clock sessions were minted on (serve's shared clock: the wall clock plus the dev sim offset), so a
 * session's expiry is judged the way the gate set it; plan windows reset on the provider's real time.
 */
export function pgMeterStore(sql: Sql, opts: { haltSentinel?: string; now?: () => Date; claudeLane?: { lane: string; account: string } } = {}): MeterStore {
  const now = (): Date => opts.now?.() ?? new Date();
  const claude = opts.claudeLane ?? DEFAULT_CLAUDE_LANE;
  return {
    async resolve(key) {
      if (!/^[A-Za-z0-9_-]{43}$/.test(key)) return null;
      const [row] = await sql<{ id: string; priority: 'owner' | 'event'; budget_tokens: string }[]>`
        SELECT id, priority, budget_tokens FROM sessions
        WHERE token_hash = ${sha256(key)} AND revoked_at IS NULL AND closed_at IS NULL AND expires_at > ${now()}`;
      return row ? ({ sessionId: row.id, priority: row.priority, budgetTokens: Number(row.budget_tokens) } satisfies Scope) : null;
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
    async planWindows() {
      const rows = await sql<{ window_name: string; status: string | null; utilization: number | null; resets_at: Date | null; representative: boolean }[]>`
        SELECT window_name, status, utilization, resets_at, representative FROM plan_windows
        WHERE lane = ${claude.lane} AND account = ${claude.account}
          AND (resets_at IS NULL OR resets_at > ${new Date()})`;
      return rows.map((r) => ({ window: r.window_name, status: r.status, utilization: r.utilization, resetsAt: r.resets_at, representative: r.representative }));
    },
    async settle(s: Settlement) {
      const { lane, account } = s.provider === 'google' ? GEMINI_LANE : claude;
      await sql`
        INSERT INTO ledger (session_id, provider, model, kind, tokens, usage, incomplete, status, lane, account)
        VALUES (${s.sessionId}, ${s.provider}, ${s.model}, 'settle', ${s.tokens}, ${sql.json({ ...s.usage })}, ${s.incomplete}, ${s.status},
                ${lane}, ${account})`;
    },
    async observePlan(windows: readonly PlanWindow[]) {
      for (const w of windows) {
        await sql`
          INSERT INTO plan_windows (lane, account, provider, window_name, status, utilization, resets_at, representative, observed_at)
          VALUES (${claude.lane}, ${claude.account}, 'anthropic', ${w.window}, ${w.status}, ${w.utilization},
                  ${w.resetsAt}, ${w.representative}, ${now()})
          ON CONFLICT (lane, account, window_name) DO UPDATE SET status = EXCLUDED.status, utilization = EXCLUDED.utilization,
            resets_at = EXCLUDED.resets_at, representative = EXCLUDED.representative, observed_at = EXCLUDED.observed_at
          WHERE plan_windows.observed_at <= EXCLUDED.observed_at`;
      }
    },
  };
}
