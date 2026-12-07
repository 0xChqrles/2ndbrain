// Lane headroom, the read model of the engine pool (ROADMAP §16 step 4, plan B1; INTERFACE.md §11.5; D-295). Read-only:
// the same inputs as the lane pick (picker.ts `readPoolInputs`) and the same thresholds (pool.ts `metered` at the
// `event` limit, `spendCapReason` on the owner's `lane_budgets`), so the brief, `sbrain status`, the cockpit's `/status`
// and alert 3 say what the picker does. A plan or codex account is judged for the models the route table runs on it
// (the enabled rungs of its ladder entry, D-296): a window scoped to another model family (`7d_sonnet` when every plan
// rung is Opus) neither closes the lane nor names its binding window, as it never stops a pick.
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
// Lanes: with the configuration (serve, the status and brief CLIs) the configured lanes, in config order, even before
// any observation; without it (tests, replay, a shell that cannot see a Claude plan's credential) the lanes seen in
// `plan_windows` and the API lanes that spent this month. A window whose reset has passed is ignored, as by the picker; a
// plan's observations are not aged out, because a plan at its reserve gets no calls (the pick defers them) and so no
// fresh header until it resets. A codex account's are (D-306): the poller reads it every 5 min whatever its use, so a
// reading older than CODEX_FRESH_MS (a lapsed sign-in) closes it for the picker and alert 3, and its line says so.
// While sbrain is halted the poller reads nothing, so alert 3 then judges codex accounts by their last reading
// (`codexFresh: false`, D-307).

import { systemDirPath, type InstanceConfig } from '../core/config.js';
import type { Db } from '../core/db.js';
import { CLAUDE_PLAN_LANES, defaultPlanLane, loadLanes, poolLanes, type ClaudeLane, type Lane } from '../core/lanes.js';
import { defaultModels, LANE_REFS, loadModels, type LaneRef, type Models } from '../runner/models.js';
import { readPoolInputs, type PoolInputs } from './picker.js';
import { CODEX_FRESH_MS, freshness, metered, pickLane, priorityLimit, refuses, type PoolLanes, type PoolWindow } from './pool.js';
import { spendCapReason, type ApiLane, type LaneBudget, type LaneSpend } from './prices.js';
import { parseShedPolicy, type ShedPolicy } from './usage.js';

/**
 * What the headroom is read against: the configured lanes (absent: the observed ones), the route table (absent: the
 * repo's system/models.yaml) and SBRAIN_PLAN_SHED.
 */
export interface HeadroomConfig {
  lanes?: PoolLanes | null;
  models?: Models | undefined;
  policy?: ShedPolicy | undefined;
}

export type LaneHeadroom =
  | { kind: 'metered'; lane: Lane; account: string;
      /** Rows in `plan_windows` (any age); false: configured but never observed. */
      observed: boolean;
      /** Rows whose reset has not passed. */
      live: number;
      /**
       * The binding window: the fullest live one that applies to a model the routes run on the lane (when the lane is
       * open, to one it is open for); null without such a window.
       */
      window: PoolWindow | null;
      /**
       * At the `event` limit or refused for every model the routes run on it: system work skips it (D-207); reopens
       * when, for one of those models, all its blocking windows reset.
       */
      full: boolean;
      /** A blocking window with a refusing status (`rejected`), else null. */
      refused: PoolWindow | null;
      /**
       * Open for some of the lane's models only (a full `7d_opus` while the Fable rung still runs there): the window
       * that closes it to the others (a refusing one first, else the fullest); null otherwise.
       */
      closedFor: PoolWindow | null;
      reopensAt: Date | null;
      /** A codex account observed, but not within CODEX_FRESH_MS: its latest reading (the picker passes it over, D-306). */
      staleSince?: Date | null }
  | { kind: 'api'; lane: ApiLane; account: string; spend: LaneSpend; budget: LaneBudget; capped: string | null };

/**
 * The instance's configuration for a CLI (`sbrain status`, `sbrain brief`): its lanes (names only), its route table and
 * SBRAIN_PLAN_SHED (malformed: the default, as serve would refuse to start on it anyway). Lanes that do not describe a
 * running instance leave the observed lanes: a credential this shell cannot read, or no Claude plan among the ones it
 * can (serve refuses to start without one, NO_CLAUDE_PLAN, so this shell just does not see the instance's
 * credentials). A route table that does not load leaves the repo's.
 */
export async function instanceHeadroomConfig(cfg: InstanceConfig, env: NodeJS.ProcessEnv = process.env): Promise<HeadroomConfig> {
  const policy = parseShedPolicy(env['SBRAIN_PLAN_SHED']) ?? undefined;
  const lanes = await loadLanes(cfg, env).then((l) => (defaultPlanLane(l) === null ? null : poolLanes(l)), () => null);
  let models: Models | undefined;
  try {
    models = loadModels(systemDirPath(cfg));
  } catch {
    models = undefined;
  }
  return { lanes, models, policy };
}

/**
 * The models the route table runs on a lane: the enabled rungs of its ladder entry (`claude-plans` for a plan, with an
 * Anthropic model, as the picker requires; `codex` for a codex account). Empty when no route uses it.
 */
export function laneModels(models: Models, ref: 'claude-plans' | 'codex'): string[] {
  const out = new Set<string>();
  for (const route of Object.values(models.routes)) {
    for (const s of route.ladder) {
      if (s.enabled && s.lane === ref && (ref !== 'claude-plans' || s.provider === 'anthropic')) out.add(s.model);
    }
  }
  return [...out].sort();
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

/** Among blocking windows (sorted by name), a refusing one first, else the fullest; null when there is none. */
function closing(blocking: readonly PoolWindow[]): PoolWindow | null {
  const top = blocking.reduce((b, x) => Math.max(b, x.utilization ?? 0), 0);
  return blocking.find(refuses) ?? blocking.find((x) => (x.utilization ?? 0) === top) ?? null;
}

/** The headroom of every reported lane from inputs already read. Pure. */
export function headroomOf(inputs: PoolInputs, config: HeadroomConfig, now: Date): LaneHeadroom[] {
  const limit = priorityLimit('event', config.policy);
  const lanes = reportedLanes(config, inputs.windows);
  const routes = config.models ?? defaultModels();
  const modelsOn = { 'claude-plans': laneModels(routes, 'claude-plans'), codex: laneModels(routes, 'codex') };
  const out: LaneHeadroom[] = [];
  const meter = (lane: Lane, account: string, ref: 'claude-plans' | 'codex'): void => {
    // the picker's verdict for each model the routes run here (no route uses it: every window applies)
    const forModels: (string | null)[] = modelsOn[ref].length > 0 ? modelsOn[ref] : [null];
    const ms = forModels.map((model) => metered(lane, account, inputs.windows, model, now, limit));
    const open = ms.filter((m) => m.ok);
    const full = open.length === 0;
    const judged = full ? ms : open;
    const byName = (x: PoolWindow, y: PoolWindow): number => (x.window < y.window ? -1 : x.window > y.window ? 1 : 0);
    const windows = judged.map((m) => m.bindingWindow).filter((x): x is PoolWindow => x !== null).sort(byName);
    const binding = windows.reduce((b, x) => Math.max(b, x.utilization ?? 0), 0);
    const window = windows.find((x) => (x.utilization ?? 0) === binding) ?? null;
    const reopens = ms.map((m) => m.reopensAt).filter((r): r is Date => r !== null);
    const stale = lane === 'codex' && freshness(lane, account, inputs.windows, now, CODEX_FRESH_MS) === 'stale';
    const latest = inputs.windows.filter((w) => w.lane === lane && w.account === account && w.observedAt != null)
      .reduce<Date | null>((m, w) => (m === null || (w.observedAt as Date) > m ? (w.observedAt as Date) : m), null);
    out.push({ kind: 'metered', lane, account, observed: inputs.windows.some((w) => w.lane === lane && w.account === account),
      ...(stale ? { staleSince: latest } : {}),
      live: Math.max(...ms.map((m) => m.live)), window, full,
      refused: full ? ms.flatMap((m) => m.blocking).sort(byName).find(refuses) ?? null : null,
      closedFor: full ? null : closing(ms.filter((m) => !m.ok).flatMap((m) => m.blocking).sort(byName)),
      reopensAt: full && reopens.length > 0 ? new Date(Math.min(...reopens.map((r) => r.getTime()))) : null });
  };
  for (const c of lanes.claude) if ((CLAUDE_PLAN_LANES as readonly Lane[]).includes(c.lane)) meter(c.lane, c.account, 'claude-plans');
  for (const c of lanes.codex) meter('codex', c.account, 'codex');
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

/**
 * One lane in words: `claude-a 5h 62% (resets Mon 14:00)`, `claude-a 7d 30% (resets Mon 14:00; 7d_opus 97% at
 * reserve)`, `claude-b 7d 96% (at reserve until Tue 09:00)`, `gemini-api $0.40/$20 this month`.
 */
export function laneText(h: LaneHeadroom, tz: string): string {
  if (h.kind === 'api') {
    const month = h.budget.monthUsd === null ? usd(h.spend.monthMicros) : `${usd(h.spend.monthMicros)}/${cap(h.budget.monthUsd)}`;
    const capped = h.capped === null ? '' : h.capped.startsWith('spend_cap_day') ? ' (day cap reached)' : ' (cap reached)';
    return `${h.lane} ${month} this month${capped}`;
  }
  const name = h.lane === 'codex' ? `codex/${h.account}` : h.lane;
  if (!h.observed) return `${name} no data yet`;
  if (h.staleSince !== undefined) return `${name} no fresh reading${h.staleSince ? ` (last ${when(h.staleSince, tz)})` : ''}`;
  if (h.window === null) return `${name} windows reset`;
  const until = h.reopensAt ? ` until ${when(h.reopensAt, tz)}` : '';
  if (h.refused) return `${name} ${h.refused.window} ${h.refused.status ?? ''} (refused${until})`;
  if (h.lane === 'codex' && h.window.utilization === null) return `${name} no window reported`; // a read with no 5h or 7d window (D-307)
  if (h.full) return `${name} ${h.window.window} ${pct(h.window.utilization)} (at reserve${until})`;
  const notes = [...(h.window.resetsAt ? [`resets ${when(h.window.resetsAt, tz)}`] : []),
    ...(h.closedFor ? [`${h.closedFor.window} ${refuses(h.closedFor) ? h.closedFor.status ?? '' : `${pct(h.closedFor.utilization)} at reserve`}`] : [])];
  return `${name} ${h.window.window} ${pct(h.window.utilization)}${notes.length > 0 ? ` (${notes.join('; ')})` : ''}`;
}

/** The `Lanes:` text (without the label), or null when no lane was ever observed and no API lane spent this month. */
export function lanesText(h: readonly LaneHeadroom[], tz: string): string | null {
  const observed = h.some((x) => (x.kind === 'metered' ? x.observed : x.spend.monthMicros > 0));
  return observed ? h.map((x) => laneText(x, tz)).join(' · ') : null;
}

export interface ExhaustedLadder {
  /**
   * The set of rungs that can serve (enabled and configured), in the fixed LANE_REFS order whatever their order in the
   * ladder, e.g. `claude-plans+claude-api`: alert 3's key, so routes that wait on the same lanes are one condition.
   */
  ladder: string;
  /** The routes waiting on it, in models.yaml order. */
  routes: string[];
  /** The first reopening (pool.ts), null when no window says. */
  until: Date | null;
}

export interface ExhaustedOptions {
  /**
   * Apply the picker's codex freshness rule (D-306); default true. False while sbrain is halted: the poller reads
   * nothing then, so a stale reading says nothing about the account (D-307).
   */
  codexFresh?: boolean;
}

/**
 * The routes whose whole ladder has no lane with room for system work, grouped by the rungs that could have served
 * them (so the four step routes on the plans are one condition, not four). A route with no configured rung is a
 * configuration gap, not an exhaustion, and is left out. Pure.
 */
export function exhaustedOf(inputs: PoolInputs, models: Models, config: HeadroomConfig, now: Date,
  o: ExhaustedOptions = {}): ExhaustedLadder[] {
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
      ...(o.codexFresh === false ? {} : { codexFreshMs: CODEX_FRESH_MS }),
      ...(config.policy ? { policy: config.policy } : {}), ...(inputs.spend ? { spend: inputs.spend } : {}) });
    if (p.kind !== 'queue') continue;
    const key = LANE_REFS.filter((r) => ladder.some((s) => s.lane === r)).join('+');
    const g = groups.get(key);
    if (!g) groups.set(key, { ladder: key, routes: [route.name], until: p.until });
    else {
      g.routes.push(route.name);
      if (p.until !== null && (g.until === null || p.until.getTime() < g.until.getTime())) g.until = p.until;
    }
  }
  return [...groups.values()];
}

export async function exhaustedLadders(sql: Db, models: Models, config: HeadroomConfig = {}, now: Date = new Date(),
  o: ExhaustedOptions = {}): Promise<ExhaustedLadder[]> {
  return exhaustedOf(await readPoolInputs(sql, { api: true }), models, config, now, o);
}
