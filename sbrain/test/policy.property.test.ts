// Property tests for the policy evaluator (SECURITY.md §9.4; AGENTS.md "property tests for the policy evaluator").

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { m0Registry } from '../src/gate/actions.js';
import { bundleDecision, evaluate, type DecisionKind, type EvalCtx, type EvalSession } from '../src/gate/policy.js';

const registry = m0Registry();
const NOW = new Date('2026-12-01T09:00:00Z');

const arbSession = fc.record({
  id: fc.constant('s'),
  domain: fc.constantFrom('synthetic', 'personal'),
  allowedActions: fc.subarray(['chat.send', 'commitment.record', 'repo.merge']),
  expiresAt: fc.date({ min: new Date('2026-11-30T00:00:00Z'), max: new Date('2026-12-02T00:00:00Z'), noInvalidDate: true }),
  closedAt: fc.option(fc.constant(NOW), { nil: null }),
  revokedAt: fc.option(fc.constant(NOW), { nil: null }),
}) satisfies fc.Arbitrary<EvalSession>;

const arbCtx = (domain: fc.Arbitrary<string>) =>
  fc.record({
    now: fc.constant(NOW),
    halted: fc.boolean(),
    inProposal: fc.boolean(),
    phase: fc.constantFrom('propose' as const, 'execute' as const),
    limitsOk: fc.boolean(),
    domain,
    knownRecipients: fc.subarray(['chat:general', 'chat:random']).map((a) => new Set(a)),
  }) satisfies fc.Arbitrary<EvalCtx>;

const arbAction = fc.oneof(
  fc.record({
    type: fc.constant('chat.send'),
    params: fc.record({ channel: fc.constantFrom('general', 'random', 'BAD NAME'), thread_key: fc.constantFrom(null, 't'), text: fc.string({ maxLength: 50 }) }),
  }),
  fc.record({
    type: fc.constant('commitment.record'),
    params: fc.record({ side: fc.constantFrom('me', 'them', 'x'), text: fc.string({ minLength: 1, maxLength: 20 }), due_at: fc.constant(null), thread_key: fc.constant(null) }),
  }),
  fc.record({ type: fc.string({ maxLength: 20 }), params: fc.anything() }),
);

describe('policy evaluator', () => {
  it('never allows anything but R0 outside a proposal, and nothing inside one', () => {
    fc.assert(
      fc.property(arbSession, arbAction, arbCtx(fc.constantFrom('synthetic', 'personal')), (s, a, ctx) => {
        const r = evaluate(registry, s, a, ctx);
        if (r.kind === 'allow') {
          expect(r.tier).toBe('R0');
          expect(ctx.inProposal).toBe(false);
        }
      }),
      { numRuns: 2000 },
    );
  });

  it('denies when halted, revoked, out of limits, unregistered or outside the role', () => {
    fc.assert(
      fc.property(arbSession, arbAction, arbCtx(fc.constantFrom('synthetic', 'personal')), (s, a, ctx) => {
        const r = evaluate(registry, s, a, ctx);
        const mustDeny =
          ctx.halted || s.revokedAt !== null || !ctx.limitsOk || registry.get(a.type) === undefined ||
          !s.allowedActions.includes(a.type) || ctx.domain !== s.domain ||
          (ctx.phase === 'propose' && (s.closedAt !== null || s.expiresAt <= ctx.now));
        if (mustDeny) expect(r.kind).toBe('deny');
        expect(r.trace.length).toBeGreaterThan(0);
      }),
      { numRuns: 2000 },
    );
  });

  it('routes a new recipient to the strong-confirmation floor', () => {
    const s: EvalSession = { id: 's', domain: 'synthetic', allowedActions: ['chat.send'], expiresAt: new Date(NOW.getTime() + 1e6), closedAt: null, revokedAt: null };
    const ctx: EvalCtx = { now: NOW, halted: false, inProposal: true, phase: 'propose', limitsOk: true, domain: 'synthetic', knownRecipients: new Set(['chat:general']) };
    const known = evaluate(registry, s, { type: 'chat.send', params: { channel: 'general', thread_key: null, text: 'hi' } }, ctx);
    const fresh = evaluate(registry, s, { type: 'chat.send', params: { channel: 'random', thread_key: null, text: 'hi' } }, ctx);
    expect([known.kind, fresh.kind]).toEqual(['needs_approval', 'needs_step_up']);
  });

  it('a bundle is denied if any member is, and is never weaker than its strictest member', () => {
    const order: Record<DecisionKind, number> = { allow: 0, needs_approval: 1, needs_step_up: 2, deny: 3 };
    fc.assert(
      fc.property(fc.array(fc.constantFrom<DecisionKind>('allow', 'needs_approval', 'needs_step_up', 'deny'), { minLength: 1, maxLength: 6 }), (kinds) => {
        const b = bundleDecision(kinds);
        expect(b).not.toBe('allow');
        expect(order[b]).toBeGreaterThanOrEqual(Math.max(...kinds.map((k) => order[k])));
      }),
    );
  });

  it('refuses to register money-moving actions', () => {
    expect(() =>
      m0Registry().register({ ...registry.get('chat.send')!, type: 'bank.transfer', tags: ['money'] } as never),
    ).toThrow(/money/);
  });
});
