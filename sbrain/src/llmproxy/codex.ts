// The codex lane's metering (ROADMAP §16 step 4, plan C7, C8, L2; D-303): what Codex reports about a ChatGPT account,
// written where the picker, the brief and status read the Claude plans'. The llmproxy module is the only writer of
// `plan_windows` and `ledger` (test/writers.test.ts); the poller (./codex-poller.ts) and the codex driver's hooks
// (harness/codex/driver.ts onRateLimits, onTurnUsage) come through here.
//
//   codexLimitsFromRead(r)     an `account/rateLimits/read` answer → the account's limits (the `codex` bucket)
//   mergeCodexUpdate(prev, u)  a sparse `account/rateLimits/updated` merged into the last limits (null fields keep the
//                              previous value, as the protocol says)
//   codexPlanWindows(limits)   → plan_windows rows: each window by its duration (300 min → `5h`, 10080 min → `7d`;
//                              another duration is reported, not written), utilization = usedPercent / 100, resets
//                              from Unix seconds; status `rejected` on every window when ordinary usage is not
//                              allowed, on the windows at 100% when a limit was reached (every window when none is),
//                              an `overall` row when there is no window to carry it; else `allowed`
//   codexMeter(sql)            observe(account, limits): the account's rows replaced as a set (a window Codex no longer
//                              reports goes), never over a newer observation (an older one is dropped whole);
//                              recordTurn(u): one `ledger` row per codex turn (lane `codex`, provider `openai`, tokens =
//                              the turn's total tokens, no dollars: the ChatGPT plan bills it)

import type { Sql } from '../core/db.js';
import { sha256 } from '../core/hash.js';
import type { CodexTurnUsage } from '../harness/codex/driver.js';
import type { GetAccountRateLimitsResponse } from '../harness/codex/protocol/index.js';
import type { RateLimitSnapshot } from '../harness/codex/protocol/v2/RateLimitSnapshot.js';
import type { RateLimitWindow } from '../harness/codex/protocol/v2/RateLimitWindow.js';
import type { PlanWindow } from './usage.js';

/** The metered bucket sbrain reads (`rateLimitsByLimitId` key); the single-bucket view is its fallback. */
export const CODEX_LIMIT_ID = 'codex';

/** Window names by `windowDurationMins` (plan L2): the same `5h` and `7d` as the Claude plans. */
export const CODEX_WINDOWS: Readonly<Record<number, string>> = { 300: '5h', 10_080: '7d' };

/** An account's limits: the backend's permission for ordinary usage (null: unknown) and the `codex` bucket. */
export interface CodexLimits {
  ordinaryUsageAllowed: boolean | null;
  snapshot: RateLimitSnapshot;
}

/** The account's limits from a full read: the `codex` bucket when the multi-bucket view has it. */
export function codexLimitsFromRead(r: GetAccountRateLimitsResponse): CodexLimits {
  return { ordinaryUsageAllowed: r.ordinaryUsageAllowed, snapshot: r.rateLimitsByLimitId?.[CODEX_LIMIT_ID] ?? r.rateLimits };
}

/**
 * A rolling update merged into the last limits: a null field keeps the previous value (the protocol: "nullable account
 * metadata may be unavailable in a rolling update and does not clear a previously observed value"), so a `rejected`
 * stays until the next full read [ASSUMPTION: a null `rateLimitReachedType` in an update means unknown, not cleared].
 * An update for another bucket is ignored (null); with no previous read the update stands alone.
 */
export function mergeCodexUpdate(prev: CodexLimits | null, u: RateLimitSnapshot): CodexLimits | null {
  if (u.limitId !== null && u.limitId !== CODEX_LIMIT_ID) return null;
  if (prev === null) return { ordinaryUsageAllowed: null, snapshot: u };
  const p = prev.snapshot;
  const keep = <T>(a: T | null, b: T | null): T | null => (a !== null ? a : b);
  return {
    ordinaryUsageAllowed: prev.ordinaryUsageAllowed,
    snapshot: {
      limitId: keep(u.limitId, p.limitId), limitName: keep(u.limitName, p.limitName), normalModelSlug: keep(u.normalModelSlug, p.normalModelSlug),
      primary: keep(u.primary, p.primary), secondary: keep(u.secondary, p.secondary), credits: keep(u.credits, p.credits),
      individualLimit: keep(u.individualLimit, p.individualLimit), spendControlReached: keep(u.spendControlReached, p.spendControlReached),
      planType: keep(u.planType, p.planType), rateLimitReachedType: keep(u.rateLimitReachedType, p.rateLimitReachedType),
    },
  };
}

/**
 * A reset time: Unix seconds [ASSUMPTION: codex-rs `resets_at` is seconds since the epoch]; a value that can only be
 * milliseconds (after the year 33658 in seconds) is read as milliseconds.
 */
function resetDate(v: number | null): Date | null {
  if (v === null || !Number.isFinite(v) || v <= 0) return null;
  return new Date(v > 1e12 ? v : v * 1000);
}

/** The account's plan_windows rows (lane `codex`), and the durations no window name maps to. */
export function codexPlanWindows(l: CodexLimits): { windows: PlanWindow[]; unmapped: number[] } {
  const s = l.snapshot;
  const unmapped: number[] = [];
  const seen = new Map<string, RateLimitWindow>();
  for (const w of [s.primary, s.secondary]) {
    if (w === null) continue;
    const name = w.windowDurationMins === null ? undefined : CODEX_WINDOWS[w.windowDurationMins];
    if (name === undefined) {
      unmapped.push(w.windowDurationMins ?? -1);
      continue;
    }
    if (!seen.has(name)) seen.set(name, w);
  }
  const refused = l.ordinaryUsageAllowed === false; // the backend's permission: no window to blame, every one refuses
  const reached = s.rateLimitReachedType !== null;
  const rejected = refused || reached;
  const entries = [...seen.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const full = entries.filter(([, w]) => w.usedPercent >= 100).map(([n]) => n);
  const all = entries.map(([n]) => n);
  const refusing = new Set(refused ? all : reached ? (full.length > 0 ? full : all) : []);
  const top = entries.reduce<number>((m, [, w]) => Math.max(m, w.usedPercent), -Infinity);
  // the binding window: the highest utilization, ties to the longer window (the later name sorts last: 7d after 5h)
  const representative = [...entries].reverse().find(([, w]) => w.usedPercent === top)?.[0] ?? null;
  const windows: PlanWindow[] = entries.map(([name, w]) => ({
    window: name, status: refusing.has(name) ? 'rejected' : 'allowed', utilization: Math.max(0, w.usedPercent) / 100,
    resetsAt: resetDate(w.resetsAt), representative: name === representative,
  }));
  // No window carries the answer: an `overall` row keeps it, so the account still has a reading. A refusal says
  // `rejected`; a read that succeeded with no 5h or 7d window (both null, or only unmapped durations) says `allowed`
  // with no utilization, so the picker's freshness rule (D-306) sees a signed-in account, not a lapsed one (D-307).
  if (windows.length === 0) {
    windows.push({ window: 'overall', status: rejected ? 'rejected' : 'allowed', utilization: null, resetsAt: null, representative: false });
  }
  return { windows, unmapped };
}

export interface CodexMeter {
  /** Replaces the account's plan_windows rows with these, unless a newer observation is already there (then nothing is written). */
  observe(account: string, windows: readonly PlanWindow[], observedAt?: Date): Promise<void>;
  /** One ledger row for a codex turn (plan C8). */
  recordTurn(u: CodexTurnUsage): Promise<void>;
}

export function codexMeter(sql: Sql, o: { now?: () => Date } = {}): CodexMeter {
  const now = (): Date => o.now?.() ?? new Date();
  return {
    async observe(account, windows, observedAt = now()) {
      const names = windows.map((w) => w.window);
      await sql.begin(async (tx) => {
        // An observation older than the account's rows is dropped whole: it would bring back a window the newer one no
        // longer carries. The per-row guards below cover a newer write that commits while this one runs.
        const [newer] = await tx<{ n: number }[]>`
          SELECT 1 AS n FROM plan_windows WHERE lane = 'codex' AND account = ${account} AND observed_at > ${observedAt} LIMIT 1`;
        if (newer !== undefined) return;
        for (const w of windows) {
          await tx`
            INSERT INTO plan_windows (lane, account, provider, window_name, status, utilization, resets_at, representative, observed_at)
            VALUES ('codex', ${account}, 'openai', ${w.window}, ${w.status}, ${w.utilization}, ${w.resetsAt}, ${w.representative}, ${observedAt})
            ON CONFLICT (lane, account, window_name) DO UPDATE SET status = EXCLUDED.status, utilization = EXCLUDED.utilization,
              resets_at = EXCLUDED.resets_at, representative = EXCLUDED.representative, observed_at = EXCLUDED.observed_at
            WHERE plan_windows.observed_at <= EXCLUDED.observed_at`;
        }
        // a window this observation does not carry (a rejection that cleared, a window Codex stopped reporting) goes
        await tx`
          DELETE FROM plan_windows WHERE lane = 'codex' AND account = ${account} AND observed_at <= ${observedAt}
            AND NOT (window_name = ANY(${names}::text[]))`;
      });
    },
    async recordTurn(u) {
      const usage = { input_tokens: u.inputTokens, cached_input_tokens: u.cachedInputTokens, cache_write_input_tokens: u.cacheWriteInputTokens,
        output_tokens: u.outputTokens, total_tokens: u.totalTokens, thread_id: u.threadId, turn_id: u.turnId };
      // The session is the one the token hashes to (null if it is gone): the gate stores only the hash.
      await sql`
        INSERT INTO ledger (session_id, provider, model, kind, tokens, usage, incomplete, status, lane, account, usd_micros)
        VALUES ((SELECT id FROM sessions WHERE token_hash = ${sha256(u.sessionToken)}), 'openai', ${u.model}, 'settle',
                ${Math.max(0, Math.floor(u.totalTokens))}, ${sql.json(usage)}, ${!u.completed}, NULL, 'codex', ${u.account}, NULL)`;
    },
  };
}
