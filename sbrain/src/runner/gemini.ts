// `gemini` step engine (D-118): one non-streaming `generateContent` call per attempt, sent to the metering proxy's
// Google route (`POST <proxy>/google/v1beta/models/<model>:generateContent`, src/llmproxy/proxy.ts). The proxy
// injects the API key and meters the call; the runner never holds the key. Plain `fetch`, no SDK.

import {
  outputJsonSchema, PROXY_HALTED, PROXY_SHED_TYPES, renderPrompt, STEP_IDLE_MS, StepError, validated, ZERO_STEP_USAGE,
  type RawAttempt, type StepAuth, type StepEngine, type StepResult, type StepSpec, type StepUsage,
} from './engine.js';
import { routeTarget, defaultRoutes, type RouteTarget } from './routes.js';

export interface GeminiOptions {
  /** The metering proxy's base URL, e.g. http://127.0.0.1:8790. */
  proxyUrl: string;
  /**
   * A call with no answer for this long is aborted as hung (D-317): generateContent is not streamed, so the answer is
   * its only progress. Default STEP_IDLE_MS (10 min).
   */
  idleMs?: number;
  routes?: Readonly<Record<string, RouteTarget>>;
  /**
   * Gemini 3 thinking level over the route's `thinking` (system/models.yaml). Default `low`: at the model default a
   * three-sentence draft took 30 s and ~1200 thinking tokens in the 2026-11-30 live check.
   */
  thinkingLevel?: 'minimal' | 'low' | 'medium' | 'high';
  /** Pause before the single retry of a transient provider error (429/500/503). Default 2 s. */
  transientRetryMs?: number;
  fetch?: typeof fetch;
}

/** The generateContent request body for one attempt. Exported for tests. */
export function geminiRequest(system: string, prompt: string, schema: Record<string, unknown>, thinkingLevel = 'low'): Record<string, unknown> {
  return {
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { responseMimeType: 'application/json', responseJsonSchema: schema, thinkingConfig: { thinkingLevel } },
  };
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);

/** Reads one generateContent response body into an attempt. Exported for tests. */
export function parseGeminiResponse(body: unknown, model: string, durationMs: number): RawAttempt {
  const b = (body ?? {}) as Record<string, unknown>;
  const meta = (b['usageMetadata'] ?? {}) as Record<string, unknown>;
  const usage: StepUsage = {
    ...ZERO_STEP_USAGE,
    provider: 'google',
    model: typeof b['modelVersion'] === 'string' ? b['modelVersion'] : model,
    attempts: 1,
    inputTokens: num(meta['promptTokenCount']) - num(meta['cachedContentTokenCount']),
    outputTokens: num(meta['candidatesTokenCount']),
    cacheReadTokens: num(meta['cachedContentTokenCount']),
    thinkingTokens: num(meta['thoughtsTokenCount']),
    durationMs,
  };
  const candidates = Array.isArray(b['candidates']) ? (b['candidates'] as Record<string, unknown>[]) : [];
  const first = candidates[0];
  if (!first) return { ok: false, note: 'no candidate returned', usage };
  const finish = first['finishReason'];
  const content = (first['content'] ?? {}) as Record<string, unknown>;
  const parts = Array.isArray(content['parts']) ? (content['parts'] as Record<string, unknown>[]) : [];
  const text = parts.filter((p) => typeof p['text'] === 'string' && p['thought'] !== true).map((p) => p['text'] as string).join('');
  if (finish !== undefined && finish !== 'STOP') return { ok: false, note: `generation stopped (${String(finish)})`, usage };
  try {
    return { ok: true, value: JSON.parse(text) as unknown, usage };
  } catch {
    return { ok: false, note: 'the answer was not valid JSON', usage };
  }
}

export function createGeminiEngine(opts: GeminiOptions): StepEngine {
  const doFetch = opts.fetch ?? fetch;
  const idleMs = opts.idleMs ?? STEP_IDLE_MS;
  const base = opts.proxyUrl.replace(/\/$/, '');
  return {
    name: 'gemini',
    async run<O>(spec: StepSpec<O>, auth: StepAuth): Promise<StepResult<O>> {
      const route = routeTarget(spec.route, opts.routes ?? defaultRoutes());
      // The pick's ladder step (auth.target) over the route's primary (D-293); the retry model is the primary's only.
      const target = auth.target === undefined ? route
        : { ...auth.target, ...(auth.target.model === route.model && route.retry ? { retry: route.retry } : {}) };
      if (target.provider !== 'google') throw new StepError('engine', `route ${spec.route} is not a Google route`);
      for (const m of [target.model, target.retry ?? target.model]) {
        if (!/^[a-z0-9][a-z0-9.-]*$/.test(m)) throw new StepError('engine', 'invalid model id');
      }
      const schema = outputJsonSchema(spec.output);
      const once = async (model: string, note: string | null): Promise<RawAttempt> => {
        const started = Date.now();
        let res: Response;
        try {
          res = await doFetch(`${base}/google/v1beta/models/${model}:generateContent`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-sbrain-session': auth.sessionToken },
            body: JSON.stringify(geminiRequest(spec.system, renderPrompt(spec.input, note), schema, opts.thinkingLevel ?? target.thinking ?? 'low')),
            signal: AbortSignal.timeout(idleMs),
          });
        } catch (e) {
          if (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')) throw new StepError('timeout', 'gemini: timed out');
          throw new StepError('upstream', 'gemini: proxy unreachable');
        }
        let body: unknown;
        try {
          body = await res.json();
        } catch {
          throw new StepError('upstream', `gemini: HTTP ${res.status}, unreadable body`, res.status);
        }
        if (!res.ok) {
          const err = ((body ?? {}) as Record<string, unknown>)['error'] as Record<string, unknown> | undefined;
          if (err?.['message'] === PROXY_HALTED) throw new StepError('halted', 'gemini: halted', res.status);
          // The lane is refused (D-293): a proxy refusal by its error type (the proxy caps no spend, D-316).
          if (typeof err?.['type'] === 'string' && PROXY_SHED_TYPES.includes(err['type'])) {
            throw new StepError('shed', `gemini: lane refused (HTTP ${res.status})`, res.status);
          }
          const kind = typeof err?.['status'] === 'string' ? err['status'] : typeof err?.['type'] === 'string' ? err['type'] : 'error';
          throw new StepError('upstream', `gemini: HTTP ${res.status} ${kind}`, res.status);
        }
        return parseGeminiResponse(body, model, Date.now() - started);
      };
      return validated(spec, async (note) => {
        try {
          return await once(target.model, note);
        } catch (e) {
          // Google's own 500/503 ("high demand") and 429 (free-tier rate) are often transient: one retry, on the
          // route's retry model when it has one (no pause), else on the same model after a pause. A timeout is
          // retried only when there is a retry model.
          const transient = e instanceof StepError && ((e.code === 'upstream' && (e.status === 429 || e.status === 500 || e.status === 503))
            || (e.code === 'timeout' && target.retry !== undefined));
          if (!transient) throw e;
          if (target.retry === undefined) await new Promise((r) => setTimeout(r, opts.transientRetryMs ?? 2_000));
          try {
            return await once(target.retry ?? target.model, note);
          } catch (again) {
            // A second 429 (RESOURCE_EXHAUSTED: Google's rate or quota) is the lane refusing, not a failure (D-293 (3)):
            // `shed`: the lane refused (with the Writer's one-rung ladder, D-333, the call fails as `exhausted`).
            if (again instanceof StepError && again.code === 'upstream' && again.status === 429) {
              throw new StepError('shed', `gemini: lane refused (HTTP 429, ${again.message.replace(/^gemini: HTTP 429 /, '')})`, 429);
            }
            throw again;
          }
        }
      });
    },
  };
}
