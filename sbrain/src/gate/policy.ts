// Policy evaluation (ACTIONS.md §9.5, v2): halt → schema → execute. Deterministic, no LLM, no I/O. Every step is
// traced so a decision can be explained. Any exception thrown while evaluating is a deny.
//
// Spec v2 (D-239, D-241, D-256) withdrew session capabilities, tiers, policy revisions, step-up floors and the
// new-recipient floor. What is left: the session is still live (revocation is the owner's kill switch for a runaway
// tree: plan G7, D-256), halt, the registry and schema, and the action's own availability check (an executor that is not
// configured for this domain can't run: that is reliability, not permission). There are no owner rules yet (D-247),
// so an action that passes is allowed and a proposal executes at once (D-241, D-258); a proposal submitted with
// `ask: true` (the caller chose to ask, or the owner's `ask_actions` setting names one of its types) waits for the
// owner's approval instead (bundleDecision).

import type { JsonObject } from '../core/hash.js';
import type { ActionSpec, DeriveCtx, Derived, Registry } from './registry.js';

export type DecisionKind = 'allow' | 'needs_approval' | 'deny';

export interface TraceStep {
  step: string;
  result: 'pass' | 'fail' | 'skip';
  detail?: string;
}

export interface EvalSession {
  id: string;
  expiresAt: Date;
  closedAt: Date | null;
  revokedAt: Date | null;
}

export interface EvalCtx extends DeriveCtx {
  now: Date;
  halted: boolean;
  /** At execution time the proposing session may have closed; only revocation still counts (M0 rule). */
  phase: 'propose' | 'execute';
}

export interface Evaluated {
  kind: DecisionKind;
  reason: string;
  trace: TraceStep[];
  spec?: ActionSpec;
  params?: JsonObject;
  derived?: Derived;
}

/** Action types that keep working while halted (§9.8). None are registered yet. */
const HALT_CONTROL: ReadonlySet<string> = new Set(['system.resume', 'system.halt', 'system.pause']);

export function evaluate(registry: Registry, s: EvalSession, a: { type: string; params: unknown }, ctx: EvalCtx): Evaluated {
  const trace: TraceStep[] = [];
  const pass = (step: string, detail?: string): void => {
    trace.push(detail === undefined ? { step, result: 'pass' } : { step, result: 'pass', detail });
  };
  const deny = (step: string, reason: string): Evaluated => {
    trace.push({ step, result: 'fail', detail: reason });
    return { kind: 'deny', reason, trace };
  };

  try {
    // 0. session: revoked (the owner's kill switch), or closed / expired when proposing
    if (s.revokedAt !== null) return deny('session', 'session_revoked');
    if (ctx.phase === 'propose' && (s.closedAt !== null || s.expiresAt <= ctx.now)) return deny('session', 'session_invalid');
    pass('session');

    // 1. halt
    if (ctx.halted && !HALT_CONTROL.has(a.type)) return deny('halt', 'halted');
    pass('halt');

    // 2. registry and schema
    const spec = registry.get(a.type);
    if (!spec) return deny('registry', 'unknown_action');
    const parsed = spec.schema.safeParse(a.params);
    if (!parsed.success) return deny('schema', 'schema');
    const params = parsed.data;
    pass('registry', `${spec.type}@${spec.version}`);

    const derived = spec.derive(params, ctx);
    pass('derive', `recipients=${derived.recipients.length}`);

    // 3. availability: an executor not configured for this domain can't run (no queuing what can never execute)
    const unavailable = spec.unavailable?.(params, derived, ctx) ?? null;
    if (unavailable !== null) return deny('available', unavailable);
    pass('available');

    trace.push({ step: 'decision', result: 'pass', detail: 'allow' });
    return { kind: 'allow', reason: 'allow', trace, spec, params, derived };
  } catch {
    return deny('exception', 'evaluation_error');
  }
}

/**
 * Decision for a whole bundle: any deny denies all; otherwise it is allowed (it executes without an approval, D-241),
 * or it waits for the owner's approval when the proposal asks (`ask: true`, D-258).
 */
export function bundleDecision(kinds: readonly DecisionKind[], ask = false): DecisionKind {
  if (kinds.length === 0 || kinds.includes('deny')) return 'deny';
  return ask ? 'needs_approval' : 'allow';
}
