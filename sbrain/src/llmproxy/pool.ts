// The engine pool's lane picker (ARCHITECTURE.md §12.2; ROADMAP §16 step 4, plan L4–L7, L10; D-291). Pure: no I/O, no
// clock, the same answer for the same input whatever the order of the window rows. The callers (picker.ts, wired into
// steps, owner turns, consults and the CLIs by D-293; missions by D-305) read `plan_windows`, the lane
// configuration and the API spend, call `pickLane`, open the session on the lane it names (`sessions.lane`), or defer the job until `until`.
//
// Rules, per ladder step in order (the route's ladder from system/models.yaml; a step with `enabled: false` is skipped):
//   claude-plans  among the configured plans (a, b) eligible for the priority, the plan in use: the one with the
//                 highest utilization on its binding window, ties to config order (a, then b). Stateless: it switches
//                 only when that plan reaches the reserve or resets (D-247 over §12.2's "soonest reset", plan L4).
//   codex         among the eligible accounts, the one whose weekly window resets soonest ("use it or lose it"). With
//                 `codexFreshMs` (the picker and alert 3 pass CODEX_FRESH_MS) an account is eligible only when one of
//                 its rows was observed within it: the poller reads every account every 5 min, so no fresh reading
//                 means a lapsed sign-in, a broken home or a halt the poller sat out, never "unused" (D-306, D-307).
//                 `codexBusy` accounts (at their per-process session cap, D-303) are passed over too. Either is
//                 transient (a slot frees, the poller reads again within minutes): with `codexRetryMs` (the picker
//                 passes CODEX_RETRY_MS) the queue time is capped at now + it, never a plan's reset days away (D-307).
//   claude-api,   eligible while under the owner's `lane_budgets` caps (prices.ts).
//   gemini-api
// Eligible (plans and codex): every live window that limits the step's model has an `allowed` / `allowed_warning`
// status (or none) and a utilization below the priority's limit: owner 0.95, event 0.95 (D-207, the proxy's own hard
// stop), mission 0.90 capped at the event limit (pre-flight, plan L5: a long mission does not start at 94% and get shed
// mid-run). A plan never observed is eligible at utilization 0 (our code never probes a plan, D-101); a codex account
// too, unless `codexFreshMs` is given (above). A window whose `resets_at` has passed has reset and is ignored.
// When no step has an eligible lane: queue until the earliest moment a blocked lane reopens (each blocked lane reopens
// when all its blocking windows have reset), capped at now + `codexRetryMs` when a codex account was passed over as
// busy or stale (D-307); null when nothing says when (plan L10: waiting beats paying).
// A Claude plan (an OAuth subscription token) is only ever picked for the `claude` harness (D-243).

import { CLAUDE_PLAN_LANES, type ClaudeLane, type Lane } from '../core/lanes.js';
import type { Effort, LadderStep, LaneRef, ModelRef, Thinking } from '../runner/models.js';
import { resolveLaneBudgets, spendCapReason, type ApiLane, type LaneBudgets, type LaneSpend } from './prices.js';
import { DEFAULT_SHED, windowApplies, type ShedPolicy } from './usage.js';

/** Who the work is for: the owner's own turn, event-driven system work, or a mission's pre-flight pick. */
export type PickPriority = 'owner' | 'event' | 'mission';
/** What runs the step: the unmodified claude binary, a codex app-server, or the proxy's Gemini route. */
export type Harness = 'claude' | 'codex' | 'gemini';

/** One `plan_windows` row. */
export interface PoolWindow {
  lane: Lane;
  account: string;
  window: string;
  status: string | null;
  utilization: number | null;
  resetsAt: Date | null;
  /** When it was written (plan_windows.observed_at); absent or null: unknown, never fresh for a codex account (D-306). */
  observedAt?: Date | null;
}

/**
 * How recent a codex account's latest reading must be for a pick (D-306): three of the poller's 5-minute reads
 * (llmproxy/codex-poller.ts CODEX_POLL_MS), so one or two failed reads do not close the account [ASSUMPTION].
 */
export const CODEX_FRESH_MS = 15 * 60_000;

/**
 * The longest a pick waits when a codex account was passed over as busy or stale (D-307): the poller's interval
 * (CODEX_POLL_MS), so the next pick sees its next reading, or a slot freed meanwhile, instead of waiting for a plan's
 * reset.
 */
export const CODEX_RETRY_MS = 5 * 60_000;

/** Whether an account's rows were observed within `freshMs` of `now`: `none` without a row (D-306). */
export function freshness(lane: Lane, account: string, windows: readonly PoolWindow[], now: Date, freshMs: number): 'fresh' | 'stale' | 'none' {
  const mine = windows.filter((w) => w.lane === lane && w.account === account);
  if (mine.length === 0) return 'none';
  return mine.some((w) => w.observedAt != null && now.getTime() - w.observedAt.getTime() <= freshMs) ? 'fresh' : 'stale';
}

/** The configured lanes, in config order (core/lanes.ts `Lanes` fits). */
export interface PoolLanes {
  claude: readonly { lane: ClaudeLane; account: string }[];
  codex: readonly { account: string }[];
  gemini: { account: string } | null;
}

export interface PickInput {
  /** The route's ladder, in order (runner/models.ts). */
  ladder: readonly LadderStep[];
  priority: PickPriority;
  windows: readonly PoolWindow[];
  lanes: PoolLanes;
  now: Date;
  /** Default `DEFAULT_SHED` (owner 0.95, event 0.95, mission 0.90); `SBRAIN_PLAN_SHED` overrides it. */
  policy?: ShedPolicy;
  /** Only steps this harness runs (e.g. a codex-only caller); default any. */
  harness?: Harness;
  /** The API lanes' spend this UTC day and month (absent: nothing spent). */
  spend?: Partial<Record<ApiLane, LaneSpend>>;
  /** The owner's caps (absent: the defaults, prices.ts). */
  budgets?: LaneBudgets;
  /**
   * A codex account is eligible only with a row observed within this many ms (D-306; the picker and alert 3 pass
   * CODEX_FRESH_MS). Absent: judged by its windows alone, a never-observed account at utilization 0 (D-291).
   */
  codexFreshMs?: number;
  /** Codex accounts at their session cap in this process (D-303, D-306): passed over, with no reopening time of their own. */
  codexBusy?: readonly string[];
  /**
   * With a codex account passed over as busy or stale, the queue time is at most `now` + this (D-307; the picker passes
   * CODEX_RETRY_MS). Absent (alert 3, the pure tests): the blocked lanes' first reopening alone.
   */
  codexRetryMs?: number;
}

export type Pick =
  | { kind: 'lane'; lane: Lane; account: string; harness: Harness; model: ModelRef; effort?: Effort; thinking?: Thinking;
      /** The ladder step it came from (0: the primary's). */
      step: number;
      /** The binding window's utilization on a plan or codex account (0 when never observed); null on an API lane. */
      utilization: number | null }
  | { kind: 'queue'; until: Date | null; reasons: string[] };

const HARNESS: Readonly<Record<LaneRef, Harness>> = { 'claude-plans': 'claude', 'claude-api': 'claude', codex: 'codex', 'gemini-api': 'gemini' };
const OK_STATUS = new Set(['allowed', 'allowed_warning']);
/** A window whose status refuses calls (`rejected`, or anything but `allowed` / `allowed_warning`). */
export const refuses = (w: { status: string | null }): boolean => w.status !== null && !OK_STATUS.has(w.status);

/**
 * The utilization at which a priority stops on a plan or codex account. A mission's pre-flight limit never exceeds the
 * event limit: a running mission is `event` work at the proxy, so a lower `SBRAIN_PLAN_SHED` event value would shed it
 * at once on a plan the pick let it start on (D-292).
 */
export function priorityLimit(priority: PickPriority, policy: ShedPolicy = DEFAULT_SHED): number {
  if (priority === 'mission') return Math.min(policy.mission ?? DEFAULT_SHED.mission ?? 0.9, policy.event);
  return priority === 'owner' ? policy.owner : policy.event;
}

/** A plan's or codex account's state for one model and one priority limit (the picker's; headroom.ts reads it too). */
export interface Metered {
  lane: Lane;
  account: string;
  ok: boolean;
  /** max utilization over the live windows that limit the model (0 when none). */
  binding: number;
  /** The live window that sets `binding` (ties to the window name), null when it has no live window. */
  bindingWindow: PoolWindow | null;
  /** Its live windows at or above the limit or with a refusing status, by window name. */
  blocking: readonly PoolWindow[];
  /** How many of its rows are live (their reset not passed). */
  live: number;
  /** When it reopens if blocked: the latest reset of its blocking windows; null when one of them has no reset. */
  reopensAt: Date | null;
  /** Its weekly window's reset, else its soonest live reset (codex order); +∞ when unknown. */
  resetKey: number;
  reason: string;
}

/**
 * A plan's or codex account's state for a model and a priority limit, from its own rows only. `model` null: every
 * window applies (headroom.ts, for a lane no route runs a model on).
 */
export function metered(lane: Lane, account: string, windows: readonly PoolWindow[], model: string | null, now: Date, limit: number): Metered {
  const live = windows.filter((w) => w.lane === lane && w.account === account && (w.resetsAt === null || w.resetsAt.getTime() > now.getTime())
    && windowApplies(w.window, model));
  const blocking = live.filter((w) => refuses(w) || (w.utilization !== null && w.utilization >= limit));
  const binding = live.reduce((m, w) => Math.max(m, w.utilization ?? 0), 0);
  const byName = (x: PoolWindow, y: PoolWindow): number => (x.window < y.window ? -1 : x.window > y.window ? 1 : 0);
  const bindingWindow = [...live].sort(byName).find((w) => (w.utilization ?? 0) === binding) ?? null;
  const resets = blocking.map((w) => w.resetsAt);
  const reopensAt = resets.length > 0 && resets.every((r) => r !== null)
    ? new Date(Math.max(...resets.map((r) => (r as Date).getTime()))) : null;
  const weekly = live.find((w) => w.window === '7d')?.resetsAt;
  const soonest = live.reduce((m, w) => (w.resetsAt === null ? m : Math.min(m, w.resetsAt.getTime())), Infinity);
  const resetKey = weekly ? weekly.getTime() : soonest;
  // the reason names the windows in a fixed order, so the answer does not depend on the order of the rows
  const sortedBlocking = [...blocking].sort(byName);
  const reason = sortedBlocking
    .map((w) => (refuses(w) ? `${w.window}_${w.status}` : `${w.window}_${Math.round((w.utilization ?? 0) * 100)}pct`))
    .join(',');
  return { lane, account, ok: blocking.length === 0, binding, bindingWindow, blocking: sortedBlocking, live: live.length, reopensAt, resetKey,
    reason };
}

/** Picks the lane for one piece of work, or says until when to queue it. */
export function pickLane(input: PickInput): Pick {
  const limit = priorityLimit(input.priority, input.policy);
  const budgets = input.budgets ?? resolveLaneBudgets(null);
  const reasons: string[] = [];
  const q: { until: number | null } = { until: null };
  let passedOver = false; // a codex account skipped as busy or stale: transient, so the queue time is capped (D-307)
  const blocked = (m: Metered): void => {
    reasons.push(`${m.lane}/${m.account}: ${m.reason}`);
    if (m.reopensAt !== null) q.until = q.until === null ? m.reopensAt.getTime() : Math.min(q.until, m.reopensAt.getTime());
  };

  for (const [i, step] of input.ladder.entries()) {
    const harness = HARNESS[step.lane];
    const where = `step ${i} ${step.lane}`;
    if (!step.enabled) {
      reasons.push(`${where}: disabled`);
      continue;
    }
    if (input.harness !== undefined && input.harness !== harness) {
      reasons.push(`${where}: not the ${input.harness} harness`);
      continue;
    }
    const chosen = (lane: Lane, account: string, utilization: number | null): Pick => ({ kind: 'lane', lane, account, harness,
      model: { provider: step.provider, model: step.model }, ...(step.effort ? { effort: step.effort } : {}),
      ...(step.thinking ? { thinking: step.thinking } : {}), step: i, utilization });

    if (step.lane === 'claude-plans') {
      // D-243: a subscription token only ever runs the claude binary on an Anthropic model
      if (step.provider !== 'anthropic' || harness !== 'claude') {
        reasons.push(`${where}: not an Anthropic model`);
        continue;
      }
      const plans = input.lanes.claude.filter((c) => CLAUDE_PLAN_LANES.includes(c.lane));
      if (plans.length === 0) reasons.push(`${where}: no plan configured`);
      const states = plans.map((c) => metered(c.lane, c.account, input.windows, step.model, input.now, limit));
      let best: Metered | null = null;
      for (const s of states) {
        if (!s.ok) blocked(s);
        else if (best === null || s.binding > best.binding) best = s; // ties keep the earlier one (config order)
      }
      if (best) return chosen(best.lane, best.account, best.binding);
    } else if (step.lane === 'codex') {
      if (input.lanes.codex.length === 0) reasons.push(`${where}: no account configured`);
      const states: Metered[] = [];
      for (const c of input.lanes.codex) {
        // passed over with no reopening time of its own: the queue time is capped at codexRetryMs (D-307)
        if (input.codexBusy?.includes(c.account)) {
          reasons.push(`codex/${c.account}: sessions_full`);
          passedOver = true;
        } else if (input.codexFreshMs !== undefined && freshness('codex', c.account, input.windows, input.now, input.codexFreshMs) !== 'fresh') {
          reasons.push(`codex/${c.account}: no_fresh_observation`);
          passedOver = true;
        } else states.push(metered('codex', c.account, input.windows, step.model, input.now, limit));
      }
      let best: Metered | null = null;
      for (const s of states) {
        if (!s.ok) blocked(s);
        else if (best === null || s.resetKey < best.resetKey) best = s; // ties keep the earlier one (config order)
      }
      if (best) return chosen(best.lane, best.account, best.binding);
    } else {
      const lane: ApiLane = step.lane;
      const configured = lane === 'claude-api'
        ? input.lanes.claude.find((c) => c.lane === 'claude-api')?.account
        : input.lanes.gemini?.account;
      if (configured === undefined) {
        reasons.push(`${where}: not configured`);
        continue;
      }
      const capped = spendCapReason(budgets[lane], input.spend?.[lane] ?? { dayMicros: 0, monthMicros: 0 });
      if (capped !== null) {
        reasons.push(`${lane}/${configured}: ${capped}`);
        continue;
      }
      return chosen(lane, configured, null);
    }
  }
  if (passedOver && input.codexRetryMs !== undefined) {
    const soon = input.now.getTime() + input.codexRetryMs;
    q.until = q.until === null ? soon : Math.min(q.until, soon);
  }
  return { kind: 'queue', until: q.until === null ? null : new Date(q.until), reasons };
}
