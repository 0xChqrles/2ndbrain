// Dollars on the API lanes (ACTIONS.md §9.10; ROADMAP §16 step 4, plan L11; D-290). Pure, no I/O.
//
// The plans are metered in weighted tokens (usage.ts); the Console key (`claude-api`) is billed in dollars, so the
// proxy settles its calls into `ledger.usd_micros` from the response usage and this table, and refuses a call at
// admission once the lane's day or month cap is reached (owner setting `lane_budgets`). The Console's own spend limit
// is the backstop.
//
// Prices in US dollars per million tokens, which is also micro-dollars per token, from Anthropic's pricing page as
// recorded on 2026-11-29 [R:models §1.1]. Cache writes cost 1.25× the input price for the 5-minute TTL and 2× for
// the 1-hour TTL; Haiku 5.5's prices step up above a 100K-token prompt. Thinking tokens are part of `output_tokens`.
// Not modelled [ASSUMPTION: Claude Code uses none of them on our calls]: fast mode, the Batch discount and the
// `inference_geo` multiplier. A table entry goes stale at each price change: update it with the model bump.

import type { AnthropicUsage } from './usage.js';

interface ClaudePrice {
  input: number;
  output: number;
  cacheRead: number;
}

/** Model id prefix → $/MTok. A dated id (`claude-opus-5-5-20261101`) matches its family's prefix. */
const CLAUDE_PRICES: readonly (readonly [string, ClaudePrice])[] = [
  ['claude-fable-5-2', { input: 8, output: 40, cacheRead: 0.2 }],
  ['claude-opus-5-5', { input: 4, output: 20, cacheRead: 0.2 }],
  ['claude-sonnet-5-5', { input: 2, output: 10, cacheRead: 0.1 }],
];
/** Haiku 5.5 [R:models §1.1]: up to a 100K-token prompt, then 5× the price. */
const HAIKU_55 = { prefix: 'claude-haiku-5-5', upTo: 100_000, low: { input: 0.1, output: 0.5, cacheRead: 0.01 },
  high: { input: 0.5, output: 2.5, cacheRead: 0.05 } } as const;
/**
 * A model the table does not know (a new id, an older model) is priced as the most expensive one, Fable 5.2, so a
 * cap can only trip early, never late; the settle logs it so the table gets the new row.
 */
const UNKNOWN_PRICE: ClaudePrice = { input: 8, output: 40, cacheRead: 0.2 };

function priceOf(model: string | null, promptTokens: number): { price: ClaudePrice; known: boolean } {
  if (model !== null) {
    if (model.startsWith(HAIKU_55.prefix)) return { price: promptTokens > HAIKU_55.upTo ? HAIKU_55.high : HAIKU_55.low, known: true };
    const hit = CLAUDE_PRICES.find(([prefix]) => model.startsWith(prefix));
    if (hit) return { price: hit[1], known: true };
  }
  return { price: UNKNOWN_PRICE, known: false };
}

/** What a Claude call cost on the API, in micro-dollars (rounded up), and whether the model was in the table. */
export function claudeUsdMicros(model: string | null, u: AnthropicUsage): { micros: number; known: boolean } {
  const write5m = u.cache_creation_5m;
  const write1h = u.cache_creation_1h;
  // A cache write whose TTL the usage does not split out is billed as the 5-minute one (the API default).
  const writeOther = Math.max(0, u.cache_creation_input_tokens - write5m - write1h);
  const prompt = u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens;
  const { price, known } = priceOf(model, prompt);
  const micros = u.input_tokens * price.input + u.output_tokens * price.output + u.cache_read_input_tokens * price.cacheRead
    + (write5m + writeOther) * price.input * 1.25 + write1h * price.input * 2;
  return { micros: Math.max(0, Math.ceil(micros - 1e-9)), known };
}

/** The lanes billed in dollars, the only keys of `lane_budgets`. */
export const API_LANES = ['claude-api', 'gemini-api'] as const;
export type ApiLane = (typeof API_LANES)[number];

/** A lane's caps in dollars; null: no cap for that period. */
export interface LaneBudget {
  dayUsd: number | null;
  monthUsd: number | null;
}
export type LaneBudgets = Readonly<Record<ApiLane, LaneBudget>>;

/**
 * Without a setting (plan L11): `claude-api` has no cap of ours [ASSUMPTION: the owner sets its month to the plans'
 * included API credit; the Console limit is the backstop]; `gemini-api` $2 a day and $20 a month [ASSUMPTION].
 * A lane whose month is set and whose day is not gets day = month / 10.
 */
const DEFAULT_BUDGETS: LaneBudgets = {
  'claude-api': { dayUsd: null, monthUsd: null },
  'gemini-api': { dayUsd: 2, monthUsd: 20 },
};

const isUsd = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1_000_000;

/**
 * Shape check of the owner setting `lane_budgets`: `{"claude-api": {"day": 10, "month": 100}, "gemini-api": {…}}`,
 * dollars, each period optional, `null` for no cap. Returns an error text, null when well formed.
 */
export function laneBudgetsProblem(v: unknown): string | null {
  const want = 'an object like {"claude-api": {"day": 10, "month": 100}, "gemini-api": {"day": 2, "month": 20}} (dollars; null = no cap)';
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return want;
  for (const [lane, b] of Object.entries(v)) {
    if (!(API_LANES as readonly string[]).includes(lane)) return want;
    if (b === null || typeof b !== 'object' || Array.isArray(b)) return want;
    for (const [k, n] of Object.entries(b as Record<string, unknown>)) {
      if ((k !== 'day' && k !== 'month') || (n !== null && !isUsd(n))) return want;
    }
  }
  return null;
}

/** The caps in force: the setting over the defaults (a malformed setting counts as absent: the writer checks it). */
export function resolveLaneBudgets(setting: unknown): LaneBudgets {
  const valid = laneBudgetsProblem(setting) === null ? (setting as Record<string, Record<string, number | null>>) : {};
  const one = (lane: ApiLane): LaneBudget => {
    const s = valid[lane];
    if (s === undefined) return DEFAULT_BUDGETS[lane];
    const monthUsd = 'month' in s ? (s['month'] ?? null) : DEFAULT_BUDGETS[lane].monthUsd;
    const dayUsd = 'day' in s ? (s['day'] ?? null) : 'month' in s ? (monthUsd === null ? null : monthUsd / 10) : DEFAULT_BUDGETS[lane].dayUsd;
    return { dayUsd, monthUsd };
  };
  return { 'claude-api': one('claude-api'), 'gemini-api': one('gemini-api') };
}

/** Spend so far on a lane, in micro-dollars: this UTC day and this UTC calendar month [ASSUMPTION: the billing period]. */
export interface LaneSpend {
  dayMicros: number;
  monthMicros: number;
}

/** Why a lane may not spend more (`spend_cap_day_<n>usd` / `spend_cap_month_<n>usd`), or null. */
export function spendCapReason(budget: LaneBudget, spent: LaneSpend): string | null {
  if (budget.dayUsd !== null && spent.dayMicros >= budget.dayUsd * 1_000_000) return `spend_cap_day_${budget.dayUsd}usd`;
  if (budget.monthUsd !== null && spent.monthMicros >= budget.monthUsd * 1_000_000) return `spend_cap_month_${budget.monthUsd}usd`;
  return null;
}
