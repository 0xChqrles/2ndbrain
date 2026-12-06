// Lane headroom, the read model of the engine pool (ROADMAP §16 step 4, plan B1; INTERFACE.md §11.5; D-295). Read-only:
// the same inputs as the lane pick (picker.ts `readPoolInputs`) and the same thresholds (pool.ts `metered` at the
// `event` limit, `spendCapReason` on the owner's `lane_budgets`), so the brief, `sbrain status`, the cockpit's `/status`
// and alert 3 say what the picker does.
//
//   readHeadroom(sql, o)      one entry per lane: each Claude plan and codex account (its binding window, utilization,
//                             reset, and whether it is at the reserve or refused), then claude-api and gemini-api (spend
//                             this UTC day and month, the caps in force)
//   lanesText(h, tz)          the brief's `Lanes:` text, the same in status and /status; null when nothing was observed
//                             (no `plan_windows` row, no API spend this month), so replay and selftest output stay
//                             byte-stable
//   exhaustedLadders(sql, o)  the routes whose whole ladder has no lane with room for system work (`event`): alert 3.
//                             Reaching one lane's reserve is silent (INTERFACE §11): the ladder moves on
//
// Lanes: with the configuration (serve, the status CLI) the configured lanes, in config order, even before any
// observation; without it (tests, replay, `sbrain brief` in a shell) the lanes seen in `plan_windows` and the API lanes
// that spent this month. A window whose reset has passed is ignored, as by the picker; observations are not aged out,
// because a lane at its reserve gets no calls (the pick defers them) and so no fresh header until it resets.

import type { InstanceConfig } from '../core/config.js';
import type { Db } from '../core/db.js';
import { CLAUDE_PLAN_LANES, loadLanes, poolLanes, type ClaudeLane, type Lane } from '../core/lanes.js';
import type { LaneRef, Models } from '../runner/models.js';
import { readPoolInputs, type PoolInputs } from './picker.js';
import { metered, pickLane, priorityLimit, refuses, type PoolLanes, type PoolWindow } from './pool.js';
import { spendCapReason, type ApiLane, type LaneBudget, type LaneSpend } from './prices.js';
import { parseShedPolicy, type ShedPolicy } from './usage.js';

/** What the headroom is read against: the configured lanes (absent: the observed ones) and SBRAIN_PLAN_SHED. */
export interface HeadroomConfig {
  lanes?: PoolLanes | null;
  policy?: ShedPolicy | undefined;
}

export type LaneHeadroom =
  | { kind: 'metered'; lane: Lane; account: string;
      /** Rows in `plan_windows` (any age); false: configured but never observed. */
      observed: boolean;
      /** Rows whose reset has not passed. */
      live: number;
      /** The binding window (the fullest live one), null without a live window. */
      window: PoolWindow | null;
      /** At the `event` limit or refused: system work skips it (D-207); reopens when all its blocking windows reset. */
      full: boolean;
      /** A blocking window with a refusing status (`rejected`), else null. */
      refused: PoolWindow | null;
      reopensAt: Date | null }
  | { kind: 'api'; lane: ApiLane; account: string; spend: LaneSpend; budget: LaneBudget; capped: string | null };

/**
 * The instance's configuration for a CLI (`sbrain status`, `sbrain brief`): its lanes (names only; a credential that
 * cannot be read from this shell leaves the observed lanes) and SBRAIN_PLAN_SHED (malformed: the default, as serve
 * would refuse to start on it anyway).
 */
export async function instanceHeadroomConfig(cfg: InstanceConfig, env: NodeJS.ProcessEnv = process.env): Promise<HeadroomConfig> {
  const policy = parseShedPolicy(env['SBRAIN_PLAN_SHED']) ?? undefined;
  const lanes = await loadLanes(cfg, env).then(poolLanes, () => null);
  return { lanes, policy };
}

const planOrCodex = (l: Lane): boolean => l === 'codex' || (CLAUDE_PLAN_LANES as readonly Lane[]).includes(l);

/** The lanes to report: the configured ones, else the observed plans and codex accounts (API lanes: see readHeadroom). */
export function reportedLanes(config: HeadroomConfig, windows: readonly PoolWindow[]): PoolLanes {
  if (config.lanes) return config.lanes;
  const seen = new Map<string, { lane: Lane; account: string }>();
  for (const w of windows) if (planOrCodex(w.lane)) seen.set(`${w.lane}\u0000${w.account}`, { lane: w.lane, account: w.account });
  const rows = [...seen.values()].sort((x, y) => (x.lane === y.lane ? (x.account < y.account ? -1 : 1) : x.lane < y.lane ? -1 : 1));
  return {
    claude: rows.filter((r) => r.lane !== 'codex').map((r) => ({ lane: r.lane as ClaudeLane, account: r.account })),
    codex: rows.filter((r) => r.lane === 'codex').map((r) => ({ account: r.account })),
    gemini: null,
  };
}

/** The headroom of every reported lane from inputs already read. Pure. */
export function headroomOf(inputs: PoolInputs, config: HeadroomConfig, now: Date): LaneHeadroom[] {
  const limit = priorityLimit('event', config.policy);
  const lanes = reportedLanes(config, inputs.windows);
  const out: LaneHeadroom[] = [];
  const meter = (lane: Lane, account: string): void => {
    const m = metered(lane, account, inputs.windows, null, now, limit);
    out.push({ kind: 'metered', lane, account, observed: inputs.windows.some((w) => w.lane === lane && w.account === account), live: m.live,
      window: m.bindingWindow, full: !m.ok, refused: m.blocking.find(refuses) ?? null, reopensAt: m.ok ? null : m.reopensAt });
  };
  for (const c of lanes.claude) if ((CLAUDE_PLAN_LANES as readonly Lane[]).includes(c.lane)) meter(c.lane, c.account);
  for (const c of lanes.codex) meter('codex', c.account);
  const api: { lane: ApiLane; account: string | undefined }[] = config.lanes
    ? [{ lane: 'claude-api', account: config.lanes.claude.find((c) => c.lane === 'claude-api')?.account },
      { lane: 'gemini-api', account: config.lanes.gemini?.account }]
    : [{ lane: 'claude-api', account: 'default' }, { lane: 'gemini-api', account: 'default' }];
  for (const a of api) {
    if (a.account === undefined) continue;
    const spend = inputs.spend?.[a.lane] ?? { dayMicros: 0, monthMicros: 0 };
    if (!config.lanes && spend.monthMicros <= 0) continue; // not configured as far as we know, and nothing spent
    const budget = inputs.budgets[a.lane];
    out.push({ kind: 'api', lane: a.lane, account: a.account, spend, budget, capped: spendCapReason(budget, spend) });
  }
  return out;
}

/** Reads the headroom now (plan windows reset on real time, like the picker's reads: default the wall clock). */
export async function readHeadroom(sql: Db, config: HeadroomConfig = {}, now: Date = new Date()): Promise<LaneHeadroom[]> {
  return headroomOf(await readPoolInputs(sql, { api: true }), config, now);
}

const pct = (u: number | null): string => (u === null ? '?' : `${Math.round(u * 100)}%`);
const usd = (micros: number): string => `$${(micros / 1_000_000).toFixed(2)}`;
const cap = (dollars: number): string => (Number.isInteger(dollars) ? `$${dollars}` : `$${dollars.toFixed(2)}`);
function when(at: Date, tz: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .format(at).replace(',', '');
}

/** One lane in words: `claude-a 5h 62% (resets Mon 14:00)`, `claude-b 7d 96% (at reserve until Tue 09:00)`, `gemini-api $0.40/$20 this month`. */
export function laneText(h: LaneHeadroom, tz: string): string {
  if (h.kind === 'api') {
    const month = h.budget.monthUsd === null ? usd(h.spend.monthMicros) : `${usd(h.spend.monthMicros)}/${cap(h.budget.monthUsd)}`;
    const capped = h.capped === null ? '' : h.capped.startsWith('spend_cap_day') ? ' (day cap reached)' : ' (cap reached)';
    return `${h.lane} ${month} this month${capped}`;
  }
  const name = h.lane === 'codex' ? `codex/${h.account}` : h.lane;
  if (!h.observed) return `${name} no data yet`;
  if (h.window === null) return `${name} windows reset`;
  const until = h.reopensAt ? ` until ${when(h.reopensAt, tz)}` : '';
  if (h.refused) return `${name} ${h.refused.window} ${h.refused.status ?? ''} (refused${until})`;
  if (h.full) return `${name} ${h.window.window} ${pct(h.window.utilization)} (at reserve${until})`;
  return `${name} ${h.window.window} ${pct(h.window.utilization)}${h.window.resetsAt ? ` (resets ${when(h.window.resetsAt, tz)})` : ''}`;
}

/** The `Lanes:` text (without the label), or null when no lane was ever observed and no API lane spent this month. */
export function lanesText(h: readonly LaneHeadroom[], tz: string): string | null {
  const observed = h.some((x) => (x.kind === 'metered' ? x.observed : x.spend.monthMicros > 0));
  return observed ? h.map((x) => laneText(x, tz)).join(' · ') : null;
}

export interface ExhaustedLadder {
  /** The ladder's rungs that can serve (enabled and configured), e.g. `claude-plans>claude-api`: alert 3's key. */
  ladder: string;
  /** The routes waiting on it, in models.yaml order. */
  routes: string[];
  /** The first reopening (pool.ts), null when no window says. */
  until: Date | null;
}

/**
 * The routes whose whole ladder has no lane with room for system work, grouped by the rungs that could have served
 * them (so the four step routes on the plans are one condition, not four). A route with no configured rung is a
 * configuration gap, not an exhaustion, and is left out. Pure.
 */
export function exhaustedOf(inputs: PoolInputs, models: Models, config: HeadroomConfig, now: Date): ExhaustedLadder[] {
  const lanes = reportedLanes(config, inputs.windows);
  const configured: Readonly<Record<LaneRef, boolean>> = {
    'claude-plans': lanes.claude.some((c) => (CLAUDE_PLAN_LANES as readonly Lane[]).includes(c.lane)),
    'claude-api': lanes.claude.some((c) => c.lane === 'claude-api'),
    codex: lanes.codex.length > 0,
    'gemini-api': lanes.gemini !== null,
  };
  const groups = new Map<string, ExhaustedLadder>();
  for (const route of Object.values(models.routes)) {
    const ladder = route.ladder.filter((s) => s.enabled && configured[s.lane]);
    if (ladder.length === 0) continue;
    const p = pickLane({ ladder, priority: 'event', windows: inputs.windows, lanes, now, budgets: inputs.budgets,
      ...(config.policy ? { policy: config.policy } : {}), ...(inputs.spend ? { spend: inputs.spend } : {}) });
    if (p.kind !== 'queue') continue;
    const key = [...new Set(ladder.map((s) => s.lane))].join('>');
    const g = groups.get(key);
    if (!g) groups.set(key, { ladder: key, routes: [route.name], until: p.until });
    else {
      g.routes.push(route.name);
      if (p.until !== null && (g.until === null || p.until.getTime() < g.until.getTime())) g.until = p.until;
    }
  }
  return [...groups.values()];
}

export async function exhaustedLadders(sql: Db, models: Models, config: HeadroomConfig = {}, now: Date = new Date()): Promise<ExhaustedLadder[]> {
  return exhaustedOf(await readPoolInputs(sql, { api: true }), models, config, now);
}
