// Policy evaluation (SECURITY.md §9.4): deny by default, deterministic, no LLM, no I/O. Every step is traced so a
// decision can be explained. Any exception thrown while evaluating is a deny.
//
// After D-113 the confidentiality steps (labels, recipients_cleared, containment, processor allowlists) are gone.
// What is left guards *acting*: session validity, halt, registry and schema, the role's capability set, the action's
// own hard denies, limits, and the floors that need a strong confirmation (R3, first message to a new recipient).
// There is no grant path before P3 (§9.7): nothing outside R0 is ever allowed without an approval.

import type { JsonObject } from '../core/hash.js';
import type { ActionSpec, DeriveCtx, Derived, Registry, Tier } from './registry.js';

export type DecisionKind = 'allow' | 'needs_approval' | 'needs_step_up' | 'deny';

export interface TraceStep {
  step: string;
  result: 'pass' | 'fail' | 'skip';
  detail?: string;
}

export interface EvalSession {
  id: string;
  domain: string;
  allowedActions: readonly string[];
  expiresAt: Date;
  closedAt: Date | null;
  revokedAt: Date | null;
}

export interface EvalCtx extends DeriveCtx {
  now: Date;
  halted: boolean;
  /** Inside a proposal, R0 actions wait for the bundle's approval too (§9.5 bundle execution). */
  inProposal: boolean;
  /** At execution time the proposing session may have closed; only revocation still counts (M0 rule). */
  phase: 'propose' | 'execute';
  limitsOk: boolean;
}

export interface Evaluated {
  kind: DecisionKind;
  reason: string;
  trace: TraceStep[];
  spec?: ActionSpec;
  tier?: Tier;
  params?: JsonObject;
  derived?: Derived;
}

/** Action types that keep working while halted (§9.8). None are registered in M0. */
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
    // 0. session
    if (s.revokedAt !== null) return deny('session', 'session_revoked');
    if (ctx.phase === 'propose' && (s.closedAt !== null || s.expiresAt <= ctx.now)) return deny('session', 'session_invalid');
    pass('session');

    // 1. halt
    if (ctx.halted && !HALT_CONTROL.has(a.type)) return deny('halt', 'halted');
    pass('halt');

    // 2. registry and schema (deny by default)
    const spec = registry.get(a.type);
    if (!spec) return deny('registry', 'unknown_action');
    const parsed = spec.schema.safeParse(a.params);
    if (!parsed.success) return deny('schema', 'schema');
    const params = parsed.data;
    pass('registry', `${spec.type}@${spec.version}`);

    // 3. capability: the role profile computed by the gate when it minted the session
    if (!s.allowedActions.includes(spec.type)) return deny('capability', 'not_in_role_profile');
    pass('capability');

    // 4. domain binding: the action executes in the session's domain, never another
    if (ctx.domain !== s.domain) return deny('domain', 'cross_domain');
    const derived = spec.derive(params, ctx);
    pass('derive', `recipients=${derived.recipients.length}`);

    // 7. action-specific hard denies
    const hard = spec.hardDeny?.(params, derived, ctx) ?? null;
    if (hard !== null) return deny('hard_deny', hard);
    pass('hard_deny');

    // 8. rate and budget limits
    if (!ctx.limitsOk) return deny('limits', 'rate_or_budget');
    pass('limits');

    const base = { trace, spec, tier: spec.tier, params, derived };

    // 9. safe internal work, outside a proposal
    if (spec.tier === 'R0' && !ctx.inProposal) {
      trace.push({ step: 'decision', result: 'pass', detail: 'allow:internal' });
      return { kind: 'allow', reason: 'internal', ...base };
    }

    // 10. floors that need a strong confirmation (CLI or app, never Telegram)
    if (spec.tier === 'R3' || derived.newRecipient) {
      const reason = spec.tier === 'R3' ? 'floor:r3' : 'floor:new_recipient';
      trace.push({ step: 'decision', result: 'pass', detail: reason });
      return { kind: 'needs_step_up', reason, ...base };
    }

    // 11. grants: absent until P3. 12. default
    trace.push({ step: 'decision', result: 'pass', detail: 'needs_approval' });
    return { kind: 'needs_approval', reason: 'default', ...base };
  } catch {
    return deny('exception', 'evaluation_error');
  }
}

/** Decision for a whole bundle: any deny denies all; otherwise the strictest member decides. */
export function bundleDecision(kinds: readonly DecisionKind[]): DecisionKind {
  if (kinds.includes('deny')) return 'deny';
  if (kinds.includes('needs_step_up')) return 'needs_step_up';
  if (kinds.includes('needs_approval') || kinds.includes('allow')) return 'needs_approval';
  return 'deny';
}
