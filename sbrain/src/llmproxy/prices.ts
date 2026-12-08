// Dollars on the API lanes (ACTIONS.md §9.10; ROADMAP §16 step 4, plan L11; D-290). Pure, no I/O.
//
// The plans are metered in weighted tokens (usage.ts); the Console key (`claude-api`) is billed in dollars, so the
// proxy settles its calls into `ledger.usd_micros` from the response usage and this table. Information only: sbrain
// caps no spend (D-316); the Console's and Cloud Billing's own limits are the owner's.
//
// Prices in US dollars per million tokens, which is also micro-dollars per token, from Anthropic's pricing page as
// recorded on 2026-11-29 [R:models §1.1]. Cache writes cost 1.25× the input price for the 5-minute TTL and 2× for
// the 1-hour TTL; Haiku 5.5's prices step up above a 100K-token prompt. Thinking tokens are part of `output_tokens`.
// Not modelled [ASSUMPTION: Claude Code uses none of them on our calls]: fast mode, the Batch discount and the
// `inference_geo` multiplier. A table entry goes stale at each price change: update it with the model bump.

import type { AnthropicUsage, GoogleUsage } from './usage.js';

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
 * A model the table does not know (a new id, an older model) is priced as the most expensive one, Fable 5.2, so the
 * spend shown is never low; the settle logs it so the table gets the new row.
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

/**
 * Gemini list prices ($/MTok: input, output, cached input) from Google's pricing page as recorded on 2026-11-29, Carbon
 * and Argon at their 2026-12-01 prices [R:models §1.3]. Longest prefix first, so `gemini-3.5-flash-lite` is not read as
 * a 3.5 Flash. Not modelled [ASSUMPTION]: long-context tiers, cache storage, the Batch discount, the free tier (a
 * free-tier key is counted at list price). Gemini 3.8 Flash doubles on 2027-01-01.
 */
const GEMINI_PRICES: readonly (readonly [string, ClaudePrice])[] = ([
  ['gemini-4-carbon', { input: 4, output: 20, cacheRead: 0.2 }],
  ['gemini-4-argon', { input: 4, output: 20, cacheRead: 0.2 }],
  ['gemini-4-neon', { input: 3, output: 15, cacheRead: 0.15 }],
  ['gemini-4-hydrogen', { input: 1.5, output: 7.5, cacheRead: 0.075 }],
  ['gemini-3.8-flash', { input: 0.75, output: 3.75, cacheRead: 0.075 }],
  ['gemini-3.5-flash-lite', { input: 0.3, output: 2.5, cacheRead: 0.03 }],
  ['gemini-3.1-flash-lite', { input: 0.25, output: 1.5, cacheRead: 0.025 }],
] as const).slice().sort((x, y) => y[0].length - x[0].length);
/** A Gemini model not in the table is priced as the dearest one, Carbon. */
const GEMINI_UNKNOWN: ClaudePrice = { input: 4, output: 20, cacheRead: 0.2 };

/**
 * What a Gemini call cost, in micro-dollars (rounded up), from its `usageMetadata`: uncached prompt at the input price,
 * cached prompt at the cache price, candidates and thinking at the output price (Google bills thinking as output
 * [ASSUMPTION]), and whether the model was in the table.
 */
export function geminiUsdMicros(model: string | null, u: GoogleUsage): { micros: number; known: boolean } {
  const hit = model === null ? undefined : GEMINI_PRICES.find(([prefix]) => model.startsWith(prefix));
  const price = hit?.[1] ?? GEMINI_UNKNOWN;
  const cached = Math.min(u.cached_tokens, u.prompt_tokens);
  const micros = (u.prompt_tokens - cached) * price.input + cached * price.cacheRead + (u.candidates_tokens + u.thoughts_tokens) * price.output;
  return { micros: Math.max(0, Math.ceil(micros - 1e-9)), known: hit !== undefined };
}

/**
 * Context windows in tokens, by model id prefix (D-345): the denominator of an owner thread's rollover ratio
 * (orch/rollover.ts). 200K for every Claude family we run [ASSUMPTION: the standard window, no 1M beta header on our
 * calls]; a model not in the table counts as 200K too. Information for a quality trigger, never a limit on a call.
 */
const CONTEXT_WINDOWS: readonly (readonly [string, number])[] = [
  ['claude-fable-5-2', 200_000],
  ['claude-opus-5-5', 200_000],
  ['claude-sonnet-5-5', 200_000],
  ['claude-haiku-5-5', 200_000],
];
export const DEFAULT_CONTEXT_WINDOW = 200_000;

/** The context window of a model (its id or a dated id of its family), in tokens. */
export function contextWindow(model: string | null): number {
  const hit = model === null ? undefined : CONTEXT_WINDOWS.find(([prefix]) => model.startsWith(prefix));
  return hit?.[1] ?? DEFAULT_CONTEXT_WINDOW;
}

/** The lanes billed in dollars. */
export const API_LANES = ['claude-api', 'gemini-api'] as const;
export type ApiLane = (typeof API_LANES)[number];

/** Spend so far on a lane, in micro-dollars: this UTC day and this UTC calendar month [ASSUMPTION: the billing period]. */
export interface LaneSpend {
  dayMicros: number;
  monthMicros: number;
}
