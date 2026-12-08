// Route → provider, exact model id and effort for the steps, as system/models.yaml says (D-285: the file is the one
// source of truth, read by ./models.ts). defaultRoutes() is the repo's copy; serve passes the routes of its own systemDir.

import type { Lane } from '../core/lanes.js';
import type { StepAuth, StepEngine, StepResult, StepSpec } from './engine.js';
import { StepError } from './engine.js';
import { defaultModels, EFFORTS, parseModelRef, type Effort, type Models, type Provider, type Thinking } from './models.js';

export type { Provider } from './models.js';

export interface RouteTarget {
  provider: Provider;
  model: string;
  /** `--effort` for an Anthropic route (D-247: passed explicitly, medium at least). */
  effort?: Effort;
  /** The Gemini thinking level. */
  thinking?: Thinking;
  /** Same-provider model for the single retry after a transient provider error (Gemini engine only). */
  retry?: string;
}

/** The step targets of a route table: every route with a primary (a rule-only route such as `review` has none). */
export function stepRoutes(models: Models): Record<string, RouteTarget> {
  const out: Record<string, RouteTarget> = {};
  for (const r of Object.values(models.routes)) {
    if (!r.primary) continue;
    out[r.name] = { ...r.primary, ...(r.effort ? { effort: r.effort } : {}), ...(r.thinking ? { thinking: r.thinking } : {}),
      ...(r.retry ? { retry: r.retry } : {}) };
  }
  return out;
}

let defaults: Readonly<Record<string, RouteTarget>> | null = null;
/**
 * The repo's step routes, read on first use, never at module load: importing this module (serve does, before it
 * loads `<systemDir>/models.yaml`) must not throw on a bad file, so serve can stop with its own exit 78.
 */
export function defaultRoutes(): Readonly<Record<string, RouteTarget>> {
  defaults ??= stepRoutes(defaultModels());
  return defaults;
}

export function routeTarget(route: string, routes: Readonly<Record<string, RouteTarget>> = defaultRoutes()): RouteTarget {
  const t = routes[route];
  if (!t) throw new StepError('engine', `unknown route: ${route}`);
  return t;
}

/**
 * A measurement override (`sbrain eval --model qreader=claude-sonnet-5-5`): `<route>=[<provider>/]<model>[@<effort>]`.
 * The provider stays the route's (the eval runs one engine per provider), except an Anthropic step route measured on
 * `openai/<model>`: its codex rung on the codex step engine, the lane-quality eval that may enable it (plan W3, D-312).
 * The effort stays the route's unless given. The retry model is dropped: it belongs to the replaced model.
 */
export function overrideRoute(routes: Readonly<Record<string, RouteTarget>>, spec: string): Record<string, RouteTarget> {
  const m = /^([a-z][a-z0-9_]*)=([a-z0-9/.-]+?)(?:@([a-z]+))?$/.exec(spec);
  if (!m) throw new Error(`--model takes <route>=<model>[@<effort>], got ${spec}`);
  const [, name = '', modelText = '', effort] = m;
  const base = routes[name];
  if (!base) throw new Error(`unknown route ${name}`);
  const ref = modelText.includes('/') ? parseModelRef(modelText) : parseModelRef(`${base.provider}/${modelText}`);
  if (ref.provider !== base.provider && !(base.provider === 'anthropic' && ref.provider === 'openai')) {
    throw new Error(`route ${name} runs ${base.provider} models`);
  }
  if (effort !== undefined && (base.provider === 'google' || !(EFFORTS as readonly string[]).includes(effort))) throw new Error(`bad effort ${effort} for route ${name}`);
  const { retry: _retry, ...rest } = base;
  return { ...routes, [name]: { ...rest, provider: ref.provider, model: ref.model, ...(effort ? { effort: effort as Effort } : {}) } };
}

/** Lanes with an engine of their own: a step picked onto one never runs on its provider's default engine. */
export const OWN_ENGINE_LANES: readonly Lane[] = ['gemini-plan'];

/**
 * Dispatches each step by its lane, then by its provider (D-354). A lane with an engine of its own (`gemini-plan`: the
 * agy engine) runs there; otherwise the provider's engine: the pick's ladder step's, else the route's (`claude-cli` for
 * Anthropic, `gemini` for Google, `codex` for OpenAI where one is given: serve with a codex account, an eval measuring
 * a codex rung; plan W3). Without a pick (replay, eval) the provider decides: the caller puts the agy engine under
 * `google` to run the Writer on the plan.
 */
export function createRoutedEngine(engines: Partial<Record<Provider, StepEngine>>, routes?: Readonly<Record<string, RouteTarget>>,
  lanes: Partial<Record<Lane, StepEngine>> = {}): StepEngine {
  return {
    name: 'routed',
    async run<O>(spec: StepSpec<O>, auth: StepAuth): Promise<StepResult<O>> {
      const own = auth.lane === undefined ? undefined : lanes[auth.lane];
      if (own) return own.run(spec, auth);
      if (auth.lane !== undefined && OWN_ENGINE_LANES.includes(auth.lane)) throw new StepError('engine', `no engine for lane ${auth.lane}`);
      // The pick's ladder step may run another provider than the route's primary (the Writer's Opus step, D-293).
      const provider = auth.target?.provider ?? routeTarget(spec.route, routes ?? defaultRoutes()).provider;
      const engine = engines[provider];
      if (!engine) throw new StepError('engine', `no engine for provider ${provider}`);
      return engine.run(spec, auth);
    },
  };
}
