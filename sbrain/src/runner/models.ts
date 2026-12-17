// The model route table (ARCHITECTURE.md §12.3): system/models.yaml is the one source of truth for which model, effort
// and lane ladder every route uses (D-285; it closes D-147's "until a loader reads this file"). Pure: parse and
// validate, no DB. serve reads `<systemDir>/models.yaml` at start and stops on a file that does not load or lacks a
// route the code runs (loadCheckedModels, D-286); chat, attach and eval read the instance's file; tests, replay and
// the crash harness read the repo's copy (defaultModels), lazily: never at module load. Nothing here feeds a step's system prompt or
// input, so a route's model or effort never changes a cassette key (cassette.ts: route, system, input, schema).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { parseFlowYamlSections } from '../core/modes.js';
import { DEFAULT_SYSTEM_DIR } from './charters.js';

export const PROVIDERS = ['anthropic', 'google', 'openai'] as const;
export type Provider = (typeof PROVIDERS)[number];
/** `--effort` of the Claude CLI and Codex's reasoning effort (D-247: medium is the floor for Claude work). */
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];
/** The Gemini thinking level. */
export const THINKING = ['minimal', 'low', 'medium', 'high', 'xhigh'] as const;
export type Thinking = (typeof THINKING)[number];

/**
 * Ladder entries name lanes (§12.1, plan L1, L6). `claude-plans` is the Claude plan in use, then the other one (D-247:
 * one plan until Anthropic refuses it; which one is the picker's choice); the others are single lanes. `gemini-plan`
 * is the owner's Google AI plan through the Antigravity CLI (D-354).
 */
export const LANE_REFS = ['claude-plans', 'claude-api', 'codex', 'gemini-plan', 'gemini-api'] as const;
export type LaneRef = (typeof LANE_REFS)[number];
/** The vendor whose models a lane runs (D-243: a Claude token only ever reaches Anthropic, through the claude binary). */
export const LANE_VENDOR: Readonly<Record<LaneRef, Provider>> = {
  'claude-plans': 'anthropic', 'claude-api': 'anthropic', codex: 'openai', 'gemini-plan': 'google', 'gemini-api': 'google',
};

export interface ModelRef {
  provider: Provider;
  model: string;
}

export interface LadderStep extends ModelRef {
  lane: LaneRef;
  effort?: Effort;
  thinking?: Thinking;
  /** false: listed but not used (an owner knob in models.yaml; none is off in the repo's file, D-316). */
  enabled: boolean;
}

export interface ModelRoute {
  name: string;
  /** null for a rule-only route (`review`: the other vendor than the author's). */
  primary: ModelRef | null;
  effort?: Effort;
  thinking?: Thinking;
  /** Same-provider model for the one retry after a transient provider error (the Gemini engine). */
  retry?: string;
  rule?: 'other_vendor';
  /** In order, the primary's own lane first (or every candidate of a rule route). */
  ladder: LadderStep[];
}

export interface Models {
  routes: Readonly<Record<string, ModelRoute>>;
}

const MODEL_ID = /^[a-z0-9][a-z0-9.-]*$/;
const ModelRefText = z.string().regex(/^(anthropic|google|openai)\/[a-z0-9][a-z0-9.-]*$/, 'expected <provider>/<model id>');
const LadderEntry = z.union([
  z.enum(LANE_REFS),
  z.object({
    lane: z.enum(LANE_REFS), model: ModelRefText, effort: z.enum(EFFORTS).optional(), thinking: z.enum(THINKING).optional(),
    enabled: z.boolean().optional(),
  }).strict(),
]);
const RouteSchema = z.object({
  primary: ModelRefText.optional(),
  effort: z.enum(EFFORTS).optional(),
  thinking: z.enum(THINKING).optional(),
  retry: ModelRefText.optional(),
  rule: z.literal('other_vendor').optional(),
  ladder: z.array(LadderEntry).min(1),
}).strict();
const FileSchema = z.object({ routes: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,31}$/), RouteSchema) }).strict();

export function parseModelRef(text: string): ModelRef {
  const i = text.indexOf('/');
  const provider = text.slice(0, i) as Provider;
  const model = text.slice(i + 1);
  if (i < 0 || !PROVIDERS.includes(provider) || !MODEL_ID.test(model)) throw new Error(`bad model reference ${text}`);
  return { provider, model };
}

/** Effort for Anthropic and OpenAI models, thinking for Google's: the other one is a mistake in the file. */
function checkKnobs(where: string, provider: Provider, effort: Effort | undefined, thinking: Thinking | undefined): void {
  if (provider === 'google') {
    if (effort !== undefined) throw new Error(`${where}: a Google model takes thinking, not effort`);
  } else {
    if (effort === undefined) throw new Error(`${where}: an ${provider} model needs an explicit effort`);
    if (thinking !== undefined) throw new Error(`${where}: thinking is for Google models; use effort`);
  }
}

export function parseModels(text: string): Models {
  const parsed = FileSchema.safeParse(parseFlowYamlSections(text, 'models.yaml'));
  if (!parsed.success) {
    const i = parsed.error.issues[0];
    throw new Error(`models.yaml: ${i?.path.join('.') ?? ''}: ${i?.message ?? 'invalid'}`);
  }
  const routes: Record<string, ModelRoute> = {};
  for (const [name, r] of Object.entries(parsed.data.routes)) {
    const where = `models.yaml: route ${name}`;
    if ((r.primary === undefined) === (r.rule === undefined)) throw new Error(`${where}: give a primary or a rule, not both`);
    const primary = r.primary === undefined ? null : parseModelRef(r.primary);
    if (primary) checkKnobs(where, primary.provider, r.effort, r.thinking);
    else if (r.effort !== undefined || r.thinking !== undefined || r.retry !== undefined) {
      throw new Error(`${where}: a rule route sets effort per ladder entry`);
    }
    const retry = r.retry === undefined ? undefined : parseModelRef(r.retry);
    if (retry && (retry.provider !== primary?.provider || retry.provider !== 'google')) {
      throw new Error(`${where}: retry is a same-provider model of a Google primary`);
    }
    const ladder = r.ladder.map((e, k): LadderStep => {
      const at = `${where} ladder[${k}]`;
      if (typeof e === 'string') {
        if (!primary) throw new Error(`${at}: a rule route names the model on every entry`);
        if (LANE_VENDOR[e] !== primary.provider) throw new Error(`${at}: lane ${e} cannot run ${primary.provider}/${primary.model}`);
        return { lane: e, ...primary, ...(r.effort ? { effort: r.effort } : {}), ...(r.thinking ? { thinking: r.thinking } : {}), enabled: true };
      }
      const ref = parseModelRef(e.model);
      if (LANE_VENDOR[e.lane] !== ref.provider) throw new Error(`${at}: lane ${e.lane} cannot run ${e.model}`);
      checkKnobs(at, ref.provider, e.effort, e.thinking);
      return { lane: e.lane, ...ref, ...(e.effort ? { effort: e.effort } : {}), ...(e.thinking ? { thinking: e.thinking } : {}),
        enabled: e.enabled ?? true };
    });
    if (primary && (ladder[0]?.provider !== primary.provider || ladder[0].model !== primary.model)) {
      throw new Error(`${where}: the ladder starts on the primary's lane`);
    }
    routes[name] = { name, primary, ...(r.effort ? { effort: r.effort } : {}), ...(r.thinking ? { thinking: r.thinking } : {}),
      ...(retry ? { retry: retry.model } : {}), ...(r.rule ? { rule: r.rule } : {}), ladder };
  }
  return { routes };
}

export function modelsPath(systemDir: string = DEFAULT_SYSTEM_DIR): string {
  return join(systemDir, 'models.yaml');
}

export function loadModels(systemDir: string = DEFAULT_SYSTEM_DIR): Models {
  return parseModels(readFileSync(modelsPath(systemDir), 'utf8'));
}

let defaults: Models | null = null;
/** The repo's system/models.yaml, read once on first use (tests, replay, the crash harness; serve passes its own). */
export function defaultModels(): Models {
  defaults ??= loadModels();
  return defaults;
}

export function modelRoute(models: Models, name: string): ModelRoute {
  const r = models.routes[name];
  if (!r) throw new Error(`models.yaml has no route ${name}`);
  return r;
}

/** A route that must run an Anthropic model through the claude binary: its model and explicit effort. */
export function claudeRoute(models: Models, name: string): { model: string; effort: Effort } {
  const r = modelRoute(models, name);
  if (r.primary?.provider !== 'anthropic' || r.effort === undefined) throw new Error(`route ${name} is not an Anthropic route with an effort`);
  return { model: r.primary.model, effort: r.effort };
}

/** The routes the agent sessions run by name (harness/claude.ts modelFor: quick and thorough). */
export const SESSION_ROUTES = ['lead', 'lead_thorough'] as const;
/** The knowledge curator's route (orch/curator.ts CURATOR_PICK, D-346). */
export const CURATOR_ROUTE_NAME = 'curator';
/** The routes the built steps run by name (runner/steps/*: the Q-reader, the recap, the Writer). */
export const STEP_ROUTES = ['qreader', 'recap', 'writer'] as const;
/**
 * The step routes whose ladder has a codex rung (§12.3, plan L6, W3): enabled (D-316: no quality gate keeps a lane
 * unused); test/codex.step.test.ts holds the repo's file to that.
 */
export const CODEX_STEP_ROUTES = ['qreader', 'recap', 'bulk'] as const;
/** The route missions are picked on by name (orch/missions.ts MISSION_ROUTE, D-305). */
export const MISSION_ROUTE_NAME = 'mission';
/** The cross-vendor review's route (orch/missions.ts REVIEW_ROUTE, D-309): rule other_vendor, a codex and a Claude rung. */
export const REVIEW_ROUTE_NAME = 'review';

export interface RouteNeeds {
  /** The session routes must be Anthropic routes with an effort (they run the claude binary). */
  sessions?: boolean;
  /** The providers that have a step engine (serve: anthropic and google); each step route's primary needs one. */
  stepEngines?: readonly Provider[];
  /**
   * The models the codex step engine runs (serve: CODEX_MODELS): an enabled codex rung on a step route (`qreader`,
   * `recap`, `bulk`; plan W3, D-312) must name one and give an effort, so a rung turned on in the file cannot fail every
   * step it is picked for.
   */
  stepCodexModels?: readonly string[];
  /**
   * Missions run (serve): route `mission` must be an Anthropic route with an effort (its claude-plans rung runs the
   * claude binary), and each enabled codex rung must name a model the codex driver runs (D-307). Route `review` (the
   * cross-vendor review, D-309) needs an enabled codex rung on such a model and an enabled claude-plans rung.
   */
  missions?: { codexModels: readonly string[] };
  /** The knowledge curator runs (serve, D-346): route `curator` must be an Anthropic route with an effort (the claude binary). */
  curator?: boolean;
  /** Initial and monthly synthesis runs as a Codex session on the retrospective route. */
  retrospective?: { codexModels: readonly string[] };
}

/**
 * What a route table lacks for the code that runs it (D-286): a file can be well formed and still miss a route the
 * code names, or point one at a provider nothing runs. Empty when it is usable.
 */
export function routeProblems(models: Models, need: RouteNeeds): string[] {
  const out: string[] = [];
  if (need.sessions) {
    for (const name of SESSION_ROUTES) {
      if (!models.routes[name]) {
        out.push(`no route ${name}`);
        continue;
      }
      try {
        claudeRoute(models, name);
      } catch (err) {
        out.push(err instanceof Error ? err.message : String(err));
      }
    }
  }
  if (need.curator) {
    if (!models.routes[CURATOR_ROUTE_NAME]) out.push(`no route ${CURATOR_ROUTE_NAME}`);
    else {
      try {
        claudeRoute(models, CURATOR_ROUTE_NAME);
      } catch (err) {
        out.push(err instanceof Error ? err.message : String(err));
      }
    }
  }
  if (need.retrospective) {
    const ladder = models.routes['retrospective']?.ladder.filter((s) => s.enabled && s.lane === 'codex') ?? [];
    if (!ladder.length) out.push('route retrospective: no enabled codex rung');
    for (const step of ladder) {
      if (!need.retrospective.codexModels.includes(step.model)) out.push('route retrospective: unsupported model ' + step.model);
    }
  }
  if (need.stepEngines) {
    for (const name of STEP_ROUTES) {
      const r = models.routes[name];
      if (!r) out.push(`no route ${name}`);
      else if (!r.primary) out.push(`route ${name} runs a step: it needs a primary, not a rule`);
      else if (!need.stepEngines.includes(r.primary.provider)) out.push(`route ${name}: no step engine runs ${r.primary.provider} models`);
    }
  }
  if (need.stepCodexModels) {
    for (const name of CODEX_STEP_ROUTES) {
      for (const s of models.routes[name]?.ladder ?? []) {
        if (s.enabled && s.lane === 'codex' && !need.stepCodexModels.includes(s.model)) {
          out.push(`route ${name}: the codex step engine does not run ${s.model} (${need.stepCodexModels.join(', ')})`);
        }
      }
    }
  }
  if (need.missions) {
    const name = MISSION_ROUTE_NAME;
    const r = models.routes[name];
    if (!r) out.push(`no route ${name}`);
    else {
      try {
        claudeRoute(models, name);
      } catch (err) {
        out.push(err instanceof Error ? err.message : String(err));
      }
      for (const s of r.ladder) {
        if (s.enabled && s.lane === 'codex' && !need.missions.codexModels.includes(s.model)) {
          out.push(`route ${name}: the codex driver does not run ${s.model} (${need.missions.codexModels.join(', ')})`);
        }
      }
    }
    const review = models.routes[REVIEW_ROUTE_NAME];
    if (!review) out.push(`no route ${REVIEW_ROUTE_NAME}`);
    else {
      const codex = review.ladder.filter((s) => s.enabled && s.lane === 'codex');
      if (codex.length === 0) out.push(`route ${REVIEW_ROUTE_NAME}: no enabled codex rung (it reviews Claude's missions)`);
      for (const s of codex) {
        if (!need.missions.codexModels.includes(s.model)) {
          out.push(`route ${REVIEW_ROUTE_NAME}: the codex driver does not run ${s.model} (${need.missions.codexModels.join(', ')})`);
        }
      }
      if (!review.ladder.some((s) => s.enabled && s.lane === 'claude-plans')) {
        out.push(`route ${REVIEW_ROUTE_NAME}: no enabled claude-plans rung (it reviews Codex's missions)`);
      }
    }
  }
  return out;
}

/**
 * Loads `<systemDir>/models.yaml` and checks it has what the caller runs (serve, chat, attach): every failure is one
 * Error whose message starts with `models.yaml`, so the caller logs it and exits 78.
 */
export function loadCheckedModels(systemDir: string, need: RouteNeeds): Models {
  let models: Models;
  try {
    models = loadModels(systemDir);
  } catch (err) {
    const m = err instanceof Error ? err.message : String(err);
    throw new Error(m.startsWith('models.yaml') ? m : `models.yaml: ${m}`);
  }
  const problems = routeProblems(models, need);
  if (problems.length > 0) throw new Error(`models.yaml: ${problems.join('; ')}`);
  return models;
}
