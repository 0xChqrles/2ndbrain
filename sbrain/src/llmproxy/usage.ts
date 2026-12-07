// Pure metering helpers for the llmproxy (ACTIONS.md §9.10 "Metering", spike S02). No I/O.

/** Anthropic usage fields we keep. Counts in message_delta are cumulative, so merging takes the max per field. */
export interface AnthropicUsage {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_5m: number;
  cache_creation_1h: number;
  thinking_tokens: number;
}

export const ZERO_USAGE: AnthropicUsage = {
  input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0,
  cache_creation_5m: 0, cache_creation_1h: 0, thinking_tokens: 0,
};

const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);

export function readUsage(raw: unknown): AnthropicUsage {
  const u = (raw ?? {}) as Record<string, unknown>;
  const cc = (u['cache_creation'] ?? {}) as Record<string, unknown>;
  const det = (u['output_tokens_details'] ?? {}) as Record<string, unknown>;
  return {
    input_tokens: n(u['input_tokens']),
    output_tokens: n(u['output_tokens']),
    cache_creation_input_tokens: n(u['cache_creation_input_tokens']),
    cache_read_input_tokens: n(u['cache_read_input_tokens']),
    cache_creation_5m: n(cc['ephemeral_5m_input_tokens']),
    cache_creation_1h: n(cc['ephemeral_1h_input_tokens']),
    thinking_tokens: n(det['thinking_tokens']),
  };
}

export function mergeUsage(a: AnthropicUsage, b: AnthropicUsage): AnthropicUsage {
  const out = { ...a };
  for (const k of Object.keys(out) as (keyof AnthropicUsage)[]) out[k] = Math.max(a[k], b[k]);
  return out;
}

/**
 * Weighted plan units. How Anthropic counts plan usage isn't published; we weight like API pricing ratios
 * (cache reads at 0.1, cache writes at 1.25 for 5 min and 2 for 1 h) so that a cached prefix doesn't dominate
 * attribution [ASSUMPTION, D-122]. Information only (D-316).
 */
export function weightedTokens(u: AnthropicUsage): number {
  const write5m = u.cache_creation_5m;
  const write1h = u.cache_creation_1h;
  const writeOther = Math.max(0, u.cache_creation_input_tokens - write5m - write1h);
  return Math.ceil(u.input_tokens + u.output_tokens + 0.1 * u.cache_read_input_tokens + 1.25 * (write5m + writeOther) + 2 * write1h);
}

/** Incremental SSE parser: feed decoded text, get usage and the model. Tolerates chunks split anywhere. */
export class SseUsageParser {
  #buf = '';
  usage: AnthropicUsage = { ...ZERO_USAGE };
  model: string | null = null;
  sawMessageDelta = false;
  sawError = false;

  feed(text: string): void {
    this.#buf += text;
    let i: number;
    while ((i = this.#buf.indexOf('\n')) >= 0) {
      const line = this.#buf.slice(0, i).replace(/\r$/, '');
      this.#buf = this.#buf.slice(i + 1);
      if (line.startsWith('data:')) this.#event(line.slice(5).trim());
    }
  }

  /**
   * A non-streaming reply's whole JSON body (a `message` object: Claude Code's fallback after a failed stream): its
   * model and usage, counted as complete when it carries a usage. Anything else (an error, `count_tokens`) adds nothing.
   */
  feedMessage(body: string): void {
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(body) as Record<string, unknown>;
    } catch {
      return;
    }
    if (m === null || typeof m !== 'object' || m['type'] !== 'message' || typeof m['usage'] !== 'object' || m['usage'] === null) return;
    if (typeof m['model'] === 'string') this.model = m['model'];
    this.usage = mergeUsage(this.usage, readUsage(m['usage']));
    this.sawMessageDelta = true;
  }

  #event(data: string): void {
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(data) as Record<string, unknown>;
    } catch {
      return;
    }
    if (ev['type'] === 'message_start') {
      const m = (ev['message'] ?? {}) as Record<string, unknown>;
      if (typeof m['model'] === 'string') this.model = m['model'];
      this.usage = mergeUsage(this.usage, readUsage(m['usage']));
    } else if (ev['type'] === 'message_delta') {
      this.sawMessageDelta = true;
      this.usage = mergeUsage(this.usage, readUsage(ev['usage']));
    } else if (ev['type'] === 'error') {
      this.sawError = true;
    }
  }
}

/** Gemini `usageMetadata` (generateContent). `candidates` excludes thinking; `cached` is part of `prompt`. */
export interface GoogleUsage {
  prompt_tokens: number;
  candidates_tokens: number;
  thoughts_tokens: number;
  cached_tokens: number;
  total_tokens: number;
}

export function readGoogleUsage(raw: unknown): GoogleUsage {
  const u = (raw ?? {}) as Record<string, unknown>;
  return {
    prompt_tokens: n(u['promptTokenCount']),
    candidates_tokens: n(u['candidatesTokenCount']),
    thoughts_tokens: n(u['thoughtsTokenCount']),
    cached_tokens: n(u['cachedContentTokenCount']),
    total_tokens: n(u['totalTokenCount']),
  };
}

/** Ledger units for a Gemini call, weighted like the Anthropic ones: cached prompt tokens count 0.1 [ASSUMPTION]. */
export function googleWeightedTokens(u: GoogleUsage): number {
  const cached = Math.min(u.cached_tokens, u.prompt_tokens);
  return Math.ceil(u.prompt_tokens - cached + 0.1 * cached + u.candidates_tokens + u.thoughts_tokens);
}

export interface PlanWindow {
  window: string; // '5h' | '7d' | 'overall' | a model-scoped window such as '7d_opus' [UNVERIFIED name]
  status: string | null;
  utilization: number | null;
  resetsAt: Date | null;
  representative: boolean;
}

/**
 * `unified-<name>-…` keys that are not windows (S02: `unified-overage-status`, `unified-fallback-percentage`): the
 * widened window pattern would otherwise read them as one.
 */
const NOT_WINDOWS = new Set(['overage', 'fallback']);
/** A window name as it appears in the headers: `5h`, `7d`, and (widened, D-290) a model-scoped one like `7d_opus`. */
const WINDOW_KEY = /^anthropic-ratelimit-unified-([a-z0-9_]{1,32})-(status|utilization|reset)$/;

/** The representative claim's name in window terms: `seven_day` → `7d`, `five_hour` → `5h`, `seven_day_opus` → `7d_opus`. */
function claimWindow(claim: string | null): string | null {
  if (claim === null) return null;
  return claim.replace(/^seven_day(?=$|_)/, '7d').replace(/^five_hour(?=$|_)/, '5h');
}

/** Reads `anthropic-ratelimit-unified-*` response headers (S02) into one entry per window. */
export function parsePlanHeaders(headers: Readonly<Record<string, string | string[] | undefined>>): PlanWindow[] {
  const get = (k: string): string | null => {
    const v = headers[k];
    return typeof v === 'string' ? v : Array.isArray(v) ? (v[0] ?? null) : null;
  };
  const prefix = 'anthropic-ratelimit-unified-';
  const names = new Set<string>();
  for (const k of Object.keys(headers)) {
    const m = WINDOW_KEY.exec(k.toLowerCase());
    if (m?.[1] && !NOT_WINDOWS.has(m[1])) names.add(m[1]);
  }
  const repWindow = claimWindow(get(`${prefix}representative-claim`));
  const num = (v: string | null): number | null => (v !== null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
  const date = (v: string | null): Date | null => (num(v) === null ? null : new Date((num(v) ?? 0) * 1000));
  const out: PlanWindow[] = [...names].sort().map((w) => ({
    window: w,
    status: get(`${prefix}${w}-status`),
    utilization: num(get(`${prefix}${w}-utilization`)),
    resetsAt: date(get(`${prefix}${w}-reset`)),
    representative: repWindow === w,
  }));
  const overall = get(`${prefix}status`);
  if (overall !== null) {
    out.push({ window: 'overall', status: overall, utilization: null, resetsAt: date(get(`${prefix}reset`)), representative: false });
  }
  return out;
}

/** Model families a window name may be scoped to (the part after `_`). */
const MODEL_FAMILIES = ['fable', 'opus', 'sonnet', 'haiku'] as const;

/**
 * Whether a window limits calls to `model`. `5h`, `7d`, `overall` and any name we cannot read limit every model; a
 * window scoped to a model family (`7d_fable`) limits only that family's models, so a full Fable window never sheds an
 * Opus call [UNVERIFIED: whether Anthropic sends such a window, and its name]. Without a model (unknown), every window
 * applies.
 */
export function windowApplies(window: string, model: string | null | undefined): boolean {
  const family = windowFamily(window);
  if (family === null || model === null || model === undefined) return true;
  return model.includes(family);
}

/** The model family a window is scoped to (`7d_opus` → `opus`), null for a window that limits every model. */
export function windowFamily(window: string): string | null {
  return MODEL_FAMILIES.find((f) => window.endsWith(`_${f}`)) ?? null;
}

/**
 * Why a call on these windows is refused, or null: only a window whose status Anthropic reports as refusing (anything
 * but `allowed` / `allowed_warning`). sbrain sets no reserve of its own below the vendor's limit (D-316, superseding
 * D-122/D-207's thresholds). `model`: the call's, for model-scoped windows.
 */
export function shedReason(windows: readonly PlanWindow[], model?: string | null): string | null {
  for (const w of windows) {
    if (!windowApplies(w.window, model)) continue;
    if (w.status !== null && w.status !== 'allowed' && w.status !== 'allowed_warning') return `plan_${w.window}_${w.status}`;
  }
  return null;
}
