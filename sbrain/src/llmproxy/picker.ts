// The lane pick with its inputs read (ROADMAP §16 step 4, plan commit 6, L4–L7, L9, L10; D-293): `plan_windows` is read
// (never written: the proxy and the poller write it), and pool.ts `pickLane` decides. Read-only, so a pick adds no write anywhere; the callers open the
// session on the lane it names (`sessions.lane`) or defer the work.
//
// Built only where lanes are configured (`sbrain serve`, attach, chat): tests, the replay harness and the crash
// harness run without a picker, and every session then runs on the default plan, as before the pool.
//
//   route     the models.yaml route whose ladder is walked (lead, lead_thorough, qreader, recap, writer, ...)
//   only      keep these ladder lanes (a codex-only or plans-only caller: the review's other vendor, attach's Remote
//             Control session, which needs a claude.ai login)
//   exclude   lanes already refused in this activation (a tool-less step's fallover, plan L10)
//   prefer    a conversation's pinned lane (threads.engine_lane, L9), or a mission's pin on a re-entry (D-305): kept
//             while it is eligible, if it is a plan or codex. A paid
//             API lane (claude-api, gemini-api) is never sticky: the full ladder is walked again, so a thread that fell
//             over to the Console key goes back to a plan as soon as Anthropic serves one again (L6, L7: the plans come first)
// A codex account is picked only with a reading from the last CODEX_FRESH_MS (a lapsed sign-in leaves none; D-306). One
// passed over caps a queue answer at CODEX_RETRY_MS from now (D-307). No reserve, spend cap or session cap (D-316).

import type { Db, Sql } from '../core/db.js';
import type { Lane } from '../core/lanes.js';
import { modelRoute, type LaneRef, type Models } from '../runner/models.js';
import { CODEX_FRESH_MS, CODEX_RETRY_MS, pickLane, type Harness, type Pick, type PoolLanes, type PoolWindow } from './pool.js';
import { API_LANES, type ApiLane, type LaneSpend } from './prices.js';
import { pgMeterStore } from './store.js';

export interface LanePickRequest {
  route: string;
  only?: readonly LaneRef[];
  harness?: Harness;
  exclude?: readonly Lane[];
  prefer?: Lane | null;
}

export interface LanePicker {
  pick(req: LanePickRequest): Promise<Pick>;
  /** What it picks from: the configured lanes and the route table (the brief's Lanes line, D-295). */
  readonly pool: { lanes: PoolLanes; models: Models };
}

export interface LanePickerOptions {
  sql: Sql;
  /** The configured lanes, in config order (core/lanes.ts `Lanes` fits). */
  lanes: PoolLanes;
  models: Models;
  /** Plan windows reset on real time, like the proxy's reads (store.ts). Default the wall clock. */
  now?: () => Date;
}

/** The configured lanes minus `exclude`, or only `lane` when given. */
function laneSubset(lanes: PoolLanes, keep: (l: Lane) => boolean): PoolLanes {
  return {
    claude: lanes.claude.filter((c) => keep(c.lane)),
    codex: keep('codex') ? lanes.codex : [],
    gemini: lanes.gemini !== null && keep('gemini-api') ? lanes.gemini : null,
    geminiPlan: lanes.geminiPlan && keep('gemini-plan') ? lanes.geminiPlan : null,
  };
}

/** What the picker decides from, as read now: every `plan_windows` row, and with `api` the API spend (display only). */
export interface PoolInputs {
  windows: PoolWindow[];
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
  if (!o.api) return { windows };
  const store = pgMeterStore(sql as Sql); // spentUsd only runs a plain query, which a transaction has too
  const [api, gemini] = await Promise.all([store.spentUsd('claude-api'), store.spentUsd('gemini-api')]);
  return { windows, spend: { 'claude-api': api, 'gemini-api': gemini } };
}

export function createLanePicker(o: LanePickerOptions): LanePicker {
  return {
    pool: { lanes: o.lanes, models: o.models },
    async pick(req) {
      const route = modelRoute(o.models, req.route);
      const ladder = req.only ? route.ladder.filter((s) => req.only?.includes(s.lane)) : route.ladder;
      const { windows } = await readPoolInputs(o.sql, { api: false });
      const exclude = new Set(req.exclude ?? []);
      const base = {
        ladder, windows, now: o.now?.() ?? new Date(), codexFreshMs: CODEX_FRESH_MS, codexRetryMs: CODEX_RETRY_MS,
        ...(req.harness ? { harness: req.harness } : {}),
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
