// The lane pick with its inputs read (ROADMAP §16 step 4, plan commit 6, L4–L7, L9, L10; D-293): `plan_windows`, the
// API lanes' spend this UTC day and month and the owner's `lane_budgets` are read (never written: the proxy and the
// poller write them), and pool.ts `pickLane` decides. Read-only, so a pick adds no write anywhere; the callers open the
// session on the lane it names (`sessions.lane`) or defer the work.
//
// Built only where lanes are configured (`sbrain serve`, attach, chat): tests, the replay harness and the crash
// harness run without a picker, and every session then runs on the default plan, as before the pool.
//
//   route     the models.yaml route whose ladder is walked (lead, lead_thorough, qreader, cos, recap, writer, ...)
//   only      keep these ladder lanes (attach and chat: the plans only, plan L7; background agent sessions: the plans,
//             waiting beats paying)
//   exclude   lanes already refused in this activation (a tool-less step's fallover, plan L10)
//   prefer    a conversation's pinned lane (threads.engine_lane, L9), or a mission's pin on a re-entry (D-305): kept
//             while it is eligible, if it is a plan or codex. A paid
//             API lane (claude-api, gemini-api) is never sticky: the full ladder is walked again, so a thread that fell
//             over to the Console key goes back to a plan as soon as one has room (L6, L7: the API lane is overflow only)
// A codex account is picked only with a reading from the last CODEX_FRESH_MS (a lapsed sign-in leaves none) and while
// it has a free session slot in this process (`codexBusy`, serve: codexSessionsOpen at SBRAIN_CODEX_MAX_SESSIONS;
// D-305 (5), D-306). One passed over for either caps a queue answer at CODEX_RETRY_MS from now (D-307).

import type { Db, Sql } from '../core/db.js';
import type { Lane } from '../core/lanes.js';
import { modelRoute, type LaneRef, type Models } from '../runner/models.js';
import { CODEX_FRESH_MS, CODEX_RETRY_MS, pickLane, type Harness, type Pick, type PickPriority, type PoolLanes, type PoolWindow } from './pool.js';
import { API_LANES, resolveLaneBudgets, type ApiLane, type LaneBudgets, type LaneSpend } from './prices.js';
import { pgMeterStore } from './store.js';
import type { ShedPolicy } from './usage.js';

export interface LanePickRequest {
  route: string;
  priority: PickPriority;
  only?: readonly LaneRef[];
  harness?: Harness;
  exclude?: readonly Lane[];
  prefer?: Lane | null;
}

export interface LanePicker {
  pick(req: LanePickRequest): Promise<Pick>;
  /** What it picks from: the configured lanes, the route table and the shed policy (the brief's Lanes line, D-295). */
  readonly pool: { lanes: PoolLanes; models: Models; policy?: ShedPolicy };
}

export interface LanePickerOptions {
  sql: Sql;
  /** The configured lanes, in config order (core/lanes.ts `Lanes` fits). */
  lanes: PoolLanes;
  models: Models;
  /** SBRAIN_PLAN_SHED (default DEFAULT_SHED). */
  policy?: ShedPolicy;
  /** Plan windows reset on real time, like the proxy's reads (store.ts). Default the wall clock. */
  now?: () => Date;
  /** A codex account with no free session slot in this process (serve: the driver's per-account cap, D-303). */
  codexBusy?: (account: string) => boolean;
}

/** The configured lanes minus `exclude`, or only `lane` when given. */
function laneSubset(lanes: PoolLanes, keep: (l: Lane) => boolean): PoolLanes {
  return {
    claude: lanes.claude.filter((c) => keep(c.lane)),
    codex: keep('codex') ? lanes.codex : [],
    gemini: lanes.gemini !== null && keep('gemini-api') ? lanes.gemini : null,
  };
}

/** What the picker decides from, as read now: every `plan_windows` row, and with `api` the caps and the API spend. */
export interface PoolInputs {
  windows: PoolWindow[];
  budgets: LaneBudgets;
  spend?: Record<ApiLane, LaneSpend>;
}

/**
 * Reads the picker's inputs (read-only). The one reader for the pick, the brief's Lanes line, `sbrain status`, `/status`
 * and alert 3 (headroom.ts), so they all see the same rows. `Db`: a transaction works too (the brief builds in one).
 */
export async function readPoolInputs(sql: Db, o: { api: boolean }): Promise<PoolInputs> {
  const rows = await sql<{ lane: Lane; account: string; window_name: string; status: string | null; utilization: number | null;
    resets_at: Date | null; observed_at: Date }[]>`
    SELECT lane, account, window_name, status, utilization, resets_at, observed_at FROM plan_windows ORDER BY lane, account, window_name`;
  const windows: PoolWindow[] = rows.map((r) => ({ lane: r.lane, account: r.account, window: r.window_name, status: r.status,
    utilization: r.utilization, resetsAt: r.resets_at, observedAt: r.observed_at }));
  if (!o.api) return { windows, budgets: resolveLaneBudgets(null) };
  const store = pgMeterStore(sql as Sql); // laneBudgets and spentUsd only run plain queries, which a transaction has too
  const [budgets, api, gemini] = await Promise.all([store.laneBudgets(), store.spentUsd('claude-api'), store.spentUsd('gemini-api')]);
  return { windows, budgets: resolveLaneBudgets(budgets), spend: { 'claude-api': api, 'gemini-api': gemini } };
}

export function createLanePicker(o: LanePickerOptions): LanePicker {
  return {
    pool: { lanes: o.lanes, models: o.models, ...(o.policy ? { policy: o.policy } : {}) },
    async pick(req) {
      const route = modelRoute(o.models, req.route);
      const ladder = req.only ? route.ladder.filter((s) => req.only?.includes(s.lane)) : route.ladder;
      const apiLanes = ladder.some((s) => s.lane === 'claude-api' || s.lane === 'gemini-api');
      const { windows, budgets, spend } = await readPoolInputs(o.sql, { api: apiLanes });
      const exclude = new Set(req.exclude ?? []);
      const busy = o.codexBusy ? o.lanes.codex.map((c) => c.account).filter((a) => o.codexBusy?.(a) === true) : [];
      const base = {
        ladder, priority: req.priority, windows, now: o.now?.() ?? new Date(), budgets, codexFreshMs: CODEX_FRESH_MS,
        codexRetryMs: CODEX_RETRY_MS,
        ...(busy.length > 0 ? { codexBusy: busy } : {}),
        ...(o.policy ? { policy: o.policy } : {}), ...(req.harness ? { harness: req.harness } : {}),
        ...(spend ? { spend } : {}),
      };
      const prefer = req.prefer ?? null;
      if (prefer !== null && !exclude.has(prefer) && !(API_LANES as readonly Lane[]).includes(prefer)) {
        const kept = pickLane({ ...base, lanes: laneSubset(o.lanes, (l) => l === prefer) });
        if (kept.kind === 'lane') return kept;
      }
      return pickLane({ ...base, lanes: laneSubset(o.lanes, (l) => !exclude.has(l)) });
    },
  };
}

/** A queue answer for the owner: when the first lane reopens, or that nothing says when. */
export function exhaustedText(until: Date | null, timeZone = 'UTC'): string {
  if (until === null) return 'no lane says when it reopens';
  const at = new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false }).format(until);
  return `the first one reopens ${at} ${timeZone}`;
}
