// Route → provider and exact model id for the M0 steps. Mirrors system/models.yaml (which nothing parses yet:
// there is no YAML parser in the tree); keep the two in step. Exact ids from the 2026-11-30 live check.

import type { StepAuth, StepEngine, StepResult, StepSpec } from './engine.js';
import { StepError } from './engine.js';

export type Provider = 'anthropic' | 'google';

export interface RouteTarget {
  provider: Provider;
  model: string;
  /** Same-provider model for the single retry after a transient provider error (Gemini engine only). */
  fallback?: string;
}

export const ROUTES: Readonly<Record<string, RouteTarget>> = {
  qreader: { provider: 'anthropic', model: 'claude-haiku-5-5' },
  cos: { provider: 'anthropic', model: 'claude-sonnet-5-5' },
  // Free tier (D-118, D-TBD-runner-2). On 2026-11-30 the free tier answered `gemini-3.5-flash` with 503 "high
  // demand" for long stretches while `-lite` answered in about 1 s.
  writer: { provider: 'google', model: 'gemini-3.5-flash', fallback: 'gemini-3.5-flash-lite' },
};

export function routeTarget(route: string, routes: Readonly<Record<string, RouteTarget>> = ROUTES): RouteTarget {
  const t = routes[route];
  if (!t) throw new StepError('engine', `unknown route: ${route}`);
  return t;
}

/** Dispatches each step to the engine for its route's provider (`claude-cli` for Anthropic, `gemini` for Google). */
export function createRoutedEngine(engines: Partial<Record<Provider, StepEngine>>, routes = ROUTES): StepEngine {
  return {
    name: 'routed',
    async run<O>(spec: StepSpec<O>, auth: StepAuth): Promise<StepResult<O>> {
      const { provider } = routeTarget(spec.route, routes);
      const engine = engines[provider];
      if (!engine) throw new StepError('engine', `no engine for provider ${provider}`);
      return engine.run(spec, auth);
    },
  };
}
