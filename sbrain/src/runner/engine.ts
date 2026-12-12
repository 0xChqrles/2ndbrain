// Step engines (docs/m0-runtime.md "Step runner"; ARCHITECTURE.md §5.1 runtime `step`, D-103). A step is one
// tool-less model call with a JSON-schema output: system prompt + JSON input in, zod-validated object out, with
// one retry when the output doesn't validate. The runner holds no credentials of its own: Anthropic calls run
// through the unmodified `claude` binary against the metering proxy, Gemini calls through the proxy's Google route,
// which holds the key, and OpenAI calls (a codex rung of a step ladder, off until its eval, plan W3) through a codex
// account's own `codex app-server` and ChatGPT login (./codex.ts), and the Writer on the owner's Google AI plan through
// the unmodified Antigravity CLI, which holds its own sign-in (./agy.ts, D-354).

import { z } from 'zod';
import type { Lane } from '../core/lanes.js';
import type { Effort, Provider, Thinking } from './models.js';

/** `judge`: the voice eval's scorer (src/cli/eval/voice.ts, D-351), never run by serve. */
export type StepAgent = 'qreader' | 'writer' | 'recap' | 'judge' | 'curator';

export interface StepSpec<O> {
  agent: StepAgent;
  /** Model route (system/models.yaml, read by ./models.ts): `qreader`, `writer`, `recap`. */
  route: string;
  system: string;
  /** Plain JSON data, shown to the model between <input> markers (renderPrompt). */
  input: unknown;
  output: z.ZodType<O>;
}

export interface StepAuth {
  /** The gate session token; the proxy attributes and meters the call by it (`x-sbrain-session`, D-122). */
  sessionToken: string;
  /**
   * The lane to run on (the pick's, plan L4; llmproxy/picker.ts); absent: the route's provider, on the first configured
   * plan for a Claude route (core/lanes.ts, D-289).
   */
  lane?: Lane;
  /** The pick's account on that lane: the codex account whose CODEX_HOME runs a codex step (plan W3, D-312). */
  account?: string;
  /** The pick's model on that lane (its ladder step, system/models.yaml); absent: the route's primary (D-293). */
  target?: StepTarget;
}

/** A ladder step's model: what runs the step on the picked lane. */
export interface StepTarget {
  provider: Provider;
  model: string;
  effort?: Effort;
  thinking?: Thinking;
}

/** Usage summed over the attempts of one step. Token counts as the provider reports them. */
export interface StepUsage {
  provider: 'anthropic' | 'google' | 'openai' | 'fake';
  model: string | null;
  attempts: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  thinkingTokens: number;
  durationMs: number;
}

export interface StepResult<O> {
  output: O;
  usage?: StepUsage;
}

export interface StepEngine {
  readonly name: string;
  run<O>(spec: StepSpec<O>, auth: StepAuth): Promise<StepResult<O>>;
}

export type StepErrorCode =
  | 'invalid_output' // still invalid after the retry
  | 'timeout'
  | 'killed' // the child died from a signal (halt's killAll, OOM)
  | 'halted' // the metering proxy refused because the system is halted (its own refusal, not a provider's)
  | 'upstream' // the proxy or the provider refused or failed (status in `status`)
  | 'shed' // the lane refused before answering: the proxy's plan or spend refusal, or the provider's usage limit (D-293)
  | 'exhausted' // no lane of the route's ladder has room now; `until`: the earliest reopening, when known (D-293)
  | 'cassette_miss' // replay has no recording for this exact step (D-74: fail closed)
  | 'engine'; // anything else (the binary is missing, unparsable output)

/**
 * How long a tool-less step attempt may show no progress before it is reaped as hung (D-317): no output from the
 * `claude -p` child, no codex notification, no answer from Gemini. Never a cap on a step that is still working where the
 * engine reports progress. `claude -p --output-format json` and Gemini's generateContent report nothing until they
 * answer, so for them it is a 10-minute hang watchdog on the attempt.
 */
export const STEP_IDLE_MS = 10 * 60_000;

export class StepError extends Error {
  override readonly name = 'StepError';
  readonly code: StepErrorCode;
  readonly status: number | null;
  /** `exhausted`: when the first lane of the ladder reopens; null when nothing says. */
  readonly until: Date | null;
  constructor(code: StepErrorCode, message: string, status: number | null = null, until: Date | null = null) {
    super(message);
    this.code = code;
    this.status = status;
    this.until = until;
  }
}

/** The proxy's refusal that means "the vendor refuses this lane now" (llmproxy/proxy.ts; no cap of sbrain's, D-316). */
export const PROXY_SHED_TYPES: readonly string[] = ['sbrain_plan_shed'];

/** The metering proxy's halt refusal message (src/llmproxy/proxy.ts), as opposed to a provider's own 503. */
export const PROXY_HALTED = 'sbrain: halted';

/** Errors that must stop the caller instead of degrading to a fallback. */
export function isStop(e: unknown): boolean {
  return e instanceof StepError && (e.code === 'halted' || e.code === 'killed' || e.code === 'cassette_miss');
}

/** The JSON Schema sent to the model (no `$schema` key: neither provider needs it). */
export function outputJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const js = z.toJSONSchema(schema, { io: 'output' }) as Record<string, unknown>;
  delete js['$schema'];
  return js;
}

/** The user turn: the input as JSON between markers, plus the validation note on a retry. */
export function renderPrompt(input: unknown, retryNote: string | null): string {
  // Preserve the logical input (and its stable-id traversal) for cassettes. On the wire the
  // conversation prefix precedes the changing item, including its UUID and timestamp.
  if (input && typeof input === 'object' && 'candidates' in input && 'event' in input
    && input.event && typeof input.event === 'object' && 'thread' in input.event) {
    const { thread, ...item } = input.event;
    input = { candidates: input.candidates, event: { thread, ...item } };
  }
  const parts = [
    'The input is the JSON document between <input> and </input>.',
    '<input>',
    JSON.stringify(input, null, 1),
    '</input>',
  ];
  if (retryNote !== null) parts.push('', `Your previous answer was rejected: ${retryNote}. Answer again, following the schema exactly.`);
  return parts.join('\n');
}

/** Zod issues as a short note: paths and messages only (zod messages carry no input values). */
export function describeIssues(err: z.ZodError): string {
  return err.issues.slice(0, 8).map((i) => `${i.path.length ? i.path.join('.') : '(root)'}: ${i.message}`).join('; ');
}

export const ZERO_STEP_USAGE: Omit<StepUsage, 'provider' | 'model'> = {
  attempts: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, thinkingTokens: 0, durationMs: 0,
};

export function addUsage(a: StepUsage, b: StepUsage): StepUsage {
  return {
    provider: b.provider,
    model: b.model ?? a.model,
    attempts: a.attempts + b.attempts,
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    thinkingTokens: a.thinkingTokens + b.thinkingTokens,
    durationMs: a.durationMs + b.durationMs,
  };
}

/** One raw model answer: the parsed JSON (or a parse failure note) and that attempt's usage. */
export type RawAttempt = { usage: StepUsage } & ({ ok: true; value: unknown } | { ok: false; note: string });

/**
 * Runs `attempt` and validates its answer with the spec's schema; on an invalid answer, runs it once more with a
 * note naming what failed. Engine errors (timeout, upstream, killed) are not retried here.
 */
export async function validated<O>(spec: StepSpec<O>, attempt: (retryNote: string | null) => Promise<RawAttempt>): Promise<StepResult<O>> {
  let usage: StepUsage | null = null;
  let note: string | null = null;
  for (let i = 0; i < 2; i++) {
    const raw = await attempt(note);
    usage = usage === null ? raw.usage : addUsage(usage, raw.usage);
    if (raw.ok) {
      const parsed = spec.output.safeParse(raw.value);
      if (parsed.success) return { output: parsed.data, usage };
      note = describeIssues(parsed.error);
    } else {
      note = raw.note;
    }
  }
  throw new StepError('invalid_output', `${spec.agent}: output invalid after retry (${note ?? 'unknown'})`);
}
