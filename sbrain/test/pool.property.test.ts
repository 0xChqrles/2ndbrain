// The lane picker (ARCHITECTURE.md §12.2; plan L4–L7, L10; D-291; src/llmproxy/pool.ts pickLane): table cases for each
// rule on the real route ladders, and properties: owner up to 0.95, event to the reserve, mission pre-flight 0.90; the
// plan in use is the eligible plan with the highest utilization, ties a then b; codex accounts by soonest reset; never a
// Claude plan for another harness; a queue only when nothing in the ladder has headroom, until the earliest reopening;
// deterministic whatever the order of the window rows.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { ClaudeLane, Lane } from '../src/core/lanes.js';
import { CODEX_FRESH_MS, CODEX_RETRY_MS, freshness, pickLane, priorityLimit, type Harness, type PickInput, type PickPriority, type PoolLanes, type PoolWindow } from '../src/llmproxy/pool.js';
import { resolveLaneBudgets } from '../src/llmproxy/prices.js';
import { windowApplies } from '../src/llmproxy/usage.js';
import { defaultModels, modelRoute, type LadderStep } from '../src/runner/models.js';

const NOW = new Date('2026-12-05T12:00:00Z');
const H = 3_600_000;
const at = (ms: number): Date => new Date(NOW.getTime() + ms);
const ladder = (route: string): readonly LadderStep[] => modelRoute(defaultModels(), route).ladder;
const enabled = (l: readonly LadderStep[]): LadderStep[] => l.map((s) => ({ ...s, enabled: true }));

const ALL: PoolLanes = {
  claude: [{ lane: 'claude-a', account: 'a' }, { lane: 'claude-b', account: 'b' }, { lane: 'claude-api', account: 'default' }],
  codex: [{ account: 'main' }, { account: 'alt' }],
  gemini: { account: 'default' },
};
const PLANS: PoolLanes = { claude: ALL.claude.slice(0, 2), codex: [], gemini: null };

const w = (lane: Lane, account: string, window: string, utilization: number | null, o: Partial<PoolWindow> = {}): PoolWindow =>
  ({ lane, account, window, status: 'allowed', utilization, resetsAt: at(48 * H), ...o });
const A = (u: number, o: Partial<PoolWindow> = {}): PoolWindow => w('claude-a', 'a', '7d', u, o);
const B = (u: number, o: Partial<PoolWindow> = {}): PoolWindow => w('claude-b', 'b', '7d', u, o);

const pick = (route: string | readonly LadderStep[], priority: PickPriority, windows: PoolWindow[], o: Partial<PickInput> = {}) =>
  pickLane({ ladder: typeof route === 'string' ? ladder(route) : route, priority, windows, lanes: ALL, now: NOW, ...o });
const laneOf = (p: ReturnType<typeof pickLane>): string => (p.kind === 'lane' ? `${p.lane}/${p.account}` : 'queue');

describe('pickLane: the rules', () => {
  it('owner work runs up to 0.95, event work to the reserve (0.95), a mission pre-flight to 0.90', () => {
    for (const [u, owner, event, mission] of [[0.89, 'a', 'a', 'a'], [0.9, 'a', 'a', 'b'], [0.94, 'a', 'a', 'b'], [0.95, 'b', 'b', 'b']] as const) {
      const ws = [A(u), B(0.1)];
      expect(laneOf(pick('lead', 'owner', ws))).toBe(`claude-${owner}/${owner}`);
      expect(laneOf(pick('qreader', 'event', ws))).toBe(`claude-${event}/${event}`);
      expect(laneOf(pick('mission', 'mission', ws))).toBe(`claude-${mission}/${mission}`);
    }
    expect(priorityLimit('mission', { event: 0.95, owner: 0.95, mission: 0.8 })).toBe(0.8);
    expect(priorityLimit('mission', { event: 0.95, owner: 0.95 })).toBe(0.9);
    // never above the event limit: a running mission is event work at the proxy (D-292)
    const event80 = { event: 0.8, owner: 0.95, mission: 0.9 };
    expect(priorityLimit('mission', event80)).toBe(0.8);
    expect(priorityLimit('mission', { event: 0.8, owner: 0.95 })).toBe(0.8);
    expect(laneOf(pick('mission', 'mission', [A(0.85), B(0.1)], { policy: event80 }))).toBe('claude-b/b');
    expect(laneOf(pick('mission', 'mission', [A(0.79), B(0.1)], { policy: event80 }))).toBe('claude-a/a');
  });

  it('the plan in use is the eligible plan with the highest utilization; ties go to plan A; a never-observed plan is at 0', () => {
    expect(laneOf(pick('qreader', 'event', [A(0.5), B(0.7)]))).toBe('claude-b/b');
    expect(laneOf(pick('qreader', 'event', [A(0.7), B(0.7)]))).toBe('claude-a/a');
    expect(laneOf(pick('qreader', 'event', [A(0.96), B(0.2)]))).toBe('claude-b/b');
    expect(laneOf(pick('qreader', 'event', []))).toBe('claude-a/a');
    expect(laneOf(pick('qreader', 'event', [A(0.01)]))).toBe('claude-a/a'); // A in use; B unobserved stays at 0
    expect(laneOf(pick('qreader', 'event', [B(0.3)]))).toBe('claude-b/b'); // B in use (the owner used it): stay on it
    // the binding window is the fullest live one, of any length
    expect(laneOf(pick('qreader', 'event', [A(0.2), w('claude-a', 'a', '5h', 0.8), B(0.5)]))).toBe('claude-a/a');
    // a status other than allowed blocks the plan whatever its utilization
    expect(laneOf(pick('qreader', 'event', [A(0.1, { status: 'rejected' }), B(0.5)]))).toBe('claude-b/b');
    expect(laneOf(pick('qreader', 'event', [A(0.9, { status: 'allowed_warning' }), B(0.5)]))).toBe('claude-a/a');
    // a window that has already reset is ignored
    expect(laneOf(pick('qreader', 'event', [A(0.99, { resetsAt: at(-1) }), B(0.5)]))).toBe('claude-b/b');
    expect(pick('qreader', 'event', [A(0.4), B(0.2)])).toMatchObject({ kind: 'lane', harness: 'claude', step: 0, utilization: expect.closeTo(0.4),
      model: { provider: 'anthropic', model: 'claude-opus-5-5' }, effort: 'medium' });
  });

  it('a window scoped to a model family limits only that family', () => {
    const ws = [A(0.3), w('claude-a', 'a', '7d_fable', 1, { status: 'rejected' }), B(0.1)];
    expect(laneOf(pick('lead', 'owner', ws))).toBe('claude-a/a'); // Opus
    expect(laneOf(pick('lead_thorough', 'owner', ws))).toBe('claude-b/b'); // Fable
  });

  it('walks the route\'s ladder: lead to claude-api, mission to codex, writer from Gemini to Opus on a plan', () => {
    const spent = [A(0.97), B(0.95)];
    expect(pick('lead', 'owner', spent)).toMatchObject({ kind: 'lane', lane: 'claude-api', account: 'default', harness: 'claude', step: 1, utilization: null });
    // both plans at the reserve, codex at 0.30: the mission runs on codex (plan M2's acceptance case)
    expect(pick('mission', 'mission', [...spent, w('codex', 'main', '7d', 0.3)])).toMatchObject({ kind: 'lane', lane: 'codex', account: 'main',
      harness: 'codex', step: 1, model: { provider: 'openai', model: 'gpt-6.2-sol' }, effort: 'medium' });
    expect(pick('writer', 'event', [])).toMatchObject({ kind: 'lane', lane: 'gemini-api', harness: 'gemini', thinking: 'low' });
    expect(pick('writer', 'event', [], { lanes: PLANS })).toMatchObject({ kind: 'lane', lane: 'claude-a', step: 1,
      model: { model: 'claude-opus-5-5' } });
    // the step routes' codex rung is off (plan W3): they queue
    expect(pick('qreader', 'event', spent)).toMatchObject({ kind: 'queue' });
    expect(laneOf(pick(enabled(ladder('qreader')), 'event', spent))).toBe('codex/main');
  });

  it('orders codex accounts by their weekly reset, soonest first, then config order', () => {
    const ws = [A(1), B(1), w('codex', 'main', '7d', 0.2, { resetsAt: at(72 * H) }), w('codex', 'alt', '7d', 0.6, { resetsAt: at(24 * H) })];
    expect(laneOf(pick('mission', 'mission', ws))).toBe('codex/alt');
    expect(laneOf(pick('mission', 'mission', [...ws.slice(0, 3), w('codex', 'alt', '7d', 0.95, { resetsAt: at(24 * H) })]))).toBe('codex/main');
    expect(laneOf(pick('mission', 'mission', [A(1), B(1)]))).toBe('codex/main'); // neither observed: config order
    // the weekly reset decides even when a 5 h window resets sooner
    expect(laneOf(pick('mission', 'mission', [...ws, w('codex', 'main', '5h', 0.1, { resetsAt: at(H) })]))).toBe('codex/alt');
  });

  it('with codexFreshMs, a codex account needs a fresh reading; a busy account is passed over (D-306)', () => {
    const spent = [A(0.99), B(0.99)];
    const fresh = { observedAt: at(-5 * 60_000) };
    const o = { codexFreshMs: CODEX_FRESH_MS };
    // never read (signed out since serve started), or read before the last 15 min (the sign-in lapsed): not eligible
    expect(pick('mission', 'mission', spent, o)).toEqual({ kind: 'queue', until: at(48 * H), reasons: ['claude-a/a: 7d_99pct',
      'claude-b/b: 7d_99pct', 'codex/main: no_fresh_observation', 'codex/alt: no_fresh_observation'] });
    expect(laneOf(pick('mission', 'mission', [...spent, w('codex', 'main', '7d', 0.3, { observedAt: at(-CODEX_FRESH_MS - 1) }),
      w('codex', 'alt', '7d', 0.8, fresh)], o))).toBe('codex/alt');
    expect(laneOf(pick('mission', 'mission', [...spent, w('codex', 'main', '7d', 0.3, { observedAt: at(-CODEX_FRESH_MS) })], o))).toBe('codex/main');
    // a row without an observation time is never fresh; without the option the D-291 rule holds (never read: at 0)
    expect(laneOf(pick('mission', 'mission', [...spent, w('codex', 'main', '7d', 0.3)], o))).toBe('queue');
    expect(laneOf(pick('mission', 'mission', spent))).toBe('codex/main');
    // the account at its session cap in this process
    const both = [...spent, w('codex', 'main', '7d', 0.3, fresh), w('codex', 'alt', '7d', 0.3, { ...fresh, resetsAt: at(96 * H) })];
    expect(laneOf(pick('mission', 'mission', both, { ...o, codexBusy: ['main'] }))).toBe('codex/alt');
    expect(pick('mission', 'mission', both, { ...o, codexBusy: ['main', 'alt'] })).toMatchObject({ kind: 'queue', until: at(48 * H),
      reasons: expect.arrayContaining(['codex/main: sessions_full', 'codex/alt: sessions_full']) });
    expect(freshness('codex', 'main', both, NOW, CODEX_FRESH_MS)).toBe('fresh');
    expect(freshness('codex', 'gone', both, NOW, CODEX_FRESH_MS)).toBe('none');
  });

  it('with codexRetryMs, a codex account passed over as busy or stale caps the queue time, not a plan\'s reset days away (D-307)', () => {
    const far = { resetsAt: at(72 * H) }; // both plans at the reserve on a weekly window that resets in 3 days
    const spent = [A(0.92, far), B(0.92, far)];
    const o = { codexFreshMs: CODEX_FRESH_MS, codexRetryMs: CODEX_RETRY_MS };
    const lanes: PoolLanes = { ...PLANS, codex: [{ account: 'main' }] };
    const stale = w('codex', 'main', '7d', 0.3, { observedAt: at(-20 * 60_000) }); // a halt or a boot the poller has not caught up with
    expect(pick('mission', 'mission', [...spent, stale], { ...o, lanes })).toEqual({ kind: 'queue', until: at(CODEX_RETRY_MS),
      reasons: ['claude-a/a: 7d_92pct', 'claude-b/b: 7d_92pct', 'codex/main: no_fresh_observation'] });
    const fresh = w('codex', 'main', '7d', 0.3, { observedAt: at(-60_000) });
    expect(pick('mission', 'mission', [...spent, fresh], { ...o, lanes, codexBusy: ['main'] }))
      .toMatchObject({ kind: 'queue', until: at(CODEX_RETRY_MS), reasons: expect.arrayContaining(['codex/main: sessions_full']) });
    // never read at all, nothing else reopening: the retry, not the caller's 15-minute default
    expect(pick('mission', 'mission', [A(0.92, { resetsAt: null }), B(0.92, { resetsAt: null })], { ...o, lanes }))
      .toMatchObject({ kind: 'queue', until: at(CODEX_RETRY_MS) });
    // a plan reopening sooner than the retry keeps its own time; a codex account that is fresh and full keeps its reset
    expect(pick('mission', 'mission', [A(0.92, { resetsAt: at(60_000) }), B(0.92, far), stale], { ...o, lanes }))
      .toMatchObject({ kind: 'queue', until: at(60_000) });
    expect(pick('mission', 'mission', [...spent, { ...fresh, utilization: 0.95, resetsAt: at(96 * H) }], { ...o, lanes }))
      .toMatchObject({ kind: 'queue', until: at(72 * H) });
    // without the option (alert 3's view): the plans' reset, the real first reopening
    expect(pick('mission', 'mission', [...spent, stale], { codexFreshMs: CODEX_FRESH_MS, lanes })).toMatchObject({ kind: 'queue', until: at(72 * H) });
  });

  it('never picks a Claude plan for another harness, nor a plan for a non-Anthropic model', () => {
    expect(laneOf(pick('mission', 'mission', [], { harness: 'codex' }))).toBe('codex/main');
    expect(pick('lead', 'owner', [], { harness: 'codex' })).toMatchObject({ kind: 'queue' });
    expect(pick('review', 'event', [], { harness: 'claude' })).toMatchObject({ kind: 'lane', lane: 'claude-a', step: 1, effort: 'high' });
    const forged: LadderStep[] = [{ lane: 'claude-plans', provider: 'openai', model: 'gpt-6.2-sol', effort: 'high', enabled: true }];
    expect(pick(forged, 'owner', [])).toMatchObject({ kind: 'queue', reasons: ['step 0 claude-plans: not an Anthropic model'] });
  });

  it('keeps the API lanes under the owner\'s caps', () => {
    const spent = [A(0.99), B(0.99)];
    const budgets = resolveLaneBudgets({ 'claude-api': { month: 100 } });
    expect(laneOf(pick('lead', 'owner', spent, { budgets, spend: { 'claude-api': { dayMicros: 9_000_000, monthMicros: 9_000_000 } } })))
      .toBe('claude-api/default');
    expect(pick('lead', 'owner', spent, { budgets, spend: { 'claude-api': { dayMicros: 10_000_000, monthMicros: 10_000_000 } } }))
      .toMatchObject({ kind: 'queue', reasons: expect.arrayContaining(['claude-api/default: spend_cap_day_10usd']) });
    // gemini-api's default cap: $2 a day
    expect(pick('writer', 'event', [], { spend: { 'gemini-api': { dayMicros: 2_000_000, monthMicros: 2_000_000 } } }))
      .toMatchObject({ kind: 'lane', lane: 'claude-a', step: 1 });
    expect(pick('lead', 'owner', spent, { lanes: PLANS })).toMatchObject({ kind: 'queue',
      reasons: expect.arrayContaining(['step 1 claude-api: not configured']) });
  });

  it('queues until the earliest moment a blocked lane reopens (all its blocking windows reset)', () => {
    const ws = [w('claude-a', 'a', '5h', 0.99, { resetsAt: at(2 * H) }), A(0.97, { resetsAt: at(72 * H) }),
      w('claude-b', 'b', '5h', 0.96, { resetsAt: at(4 * H) }), B(0.5, { resetsAt: at(100 * H) })];
    const q = pick('qreader', 'event', ws);
    expect(q).toEqual({ kind: 'queue', until: at(4 * H), reasons: ['claude-a/a: 5h_99pct,7d_97pct', 'claude-b/b: 5h_96pct', 'step 1 codex: disabled'] });
    // a blocking window without a reset time: that lane's reopening is unknown
    expect(pick('qreader', 'event', [A(1, { resetsAt: null }), B(1, { resetsAt: null })])).toMatchObject({ kind: 'queue', until: null });
    expect(pick('qreader', 'event', [], { lanes: { claude: [], codex: [], gemini: null } })).toMatchObject({ kind: 'queue', until: null,
      reasons: ['step 0 claude-plans: no plan configured', 'step 1 codex: disabled'] });
  });
});

// ---- properties ----

const LANES_ALL: readonly { lane: Lane; account: string }[] = [
  { lane: 'claude-a', account: 'a' }, { lane: 'claude-b', account: 'b' }, { lane: 'codex', account: 'main' }, { lane: 'codex', account: 'alt' }];
const ROUTES = ['qreader', 'lead', 'lead_thorough', 'writer', 'mission', 'review'] as const;

const windowArb = fc.record({
  who: fc.constantFrom(...LANES_ALL),
  window: fc.constantFrom('5h', '7d', 'overall', '7d_fable'),
  status: fc.constantFrom<string | null>('allowed', 'allowed', 'allowed_warning', 'rejected', null),
  utilization: fc.option(fc.constantFrom(0, 0.1, 0.5, 0.89, 0.9, 0.94, 0.95, 0.96, 1), { nil: null }),
  resetsAt: fc.option(fc.integer({ min: -2, max: 200 }).map((h) => at(h * H)), { nil: null }),
}).map((r): PoolWindow => ({ lane: r.who.lane, account: r.who.account, window: r.window, status: r.status, utilization: r.utilization, resetsAt: r.resetsAt }));

/** Unique (lane, account, window) rows, as the table's key guarantees. */
const windowsArb = fc.uniqueArray(windowArb, { maxLength: 14, selector: (x) => `${x.lane}/${x.account}/${x.window}` });

const lanesArb = fc.record({
  a: fc.boolean(), b: fc.boolean(), api: fc.boolean(), main: fc.boolean(), alt: fc.boolean(), gemini: fc.boolean(),
}).map((c): PoolLanes => ({
  claude: [...(c.a ? [{ lane: 'claude-a' as const, account: 'a' }] : []), ...(c.b ? [{ lane: 'claude-b' as const, account: 'b' }] : []),
    ...(c.api ? [{ lane: 'claude-api' as const, account: 'default' }] : [])],
  codex: [...(c.main ? [{ account: 'main' }] : []), ...(c.alt ? [{ account: 'alt' }] : [])],
  gemini: c.gemini ? { account: 'default' } : null,
}));

/** `SBRAIN_PLAN_SHED` overrides: any mission value, event at most owner (otherwise owner work would stop first). */
const policyArb = fc.option(fc.record({
  owner: fc.constantFrom(0.8, 0.9, 0.95, 1),
  event: fc.constantFrom(0.5, 0.8, 0.9, 0.95, 1),
  mission: fc.option(fc.constantFrom(0.7, 0.85, 0.9, 0.99), { nil: undefined }),
}).map(({ owner, event, mission }) => ({ owner, event: Math.min(event, owner), ...(mission === undefined ? {} : { mission }) })), { nil: undefined });

const inputArb = fc.record({
  route: fc.constantFrom(...ROUTES),
  policy: policyArb,
  enableAll: fc.boolean(),
  priority: fc.constantFrom<PickPriority>('owner', 'event', 'mission'),
  windows: windowsArb,
  lanes: lanesArb,
  harness: fc.option(fc.constantFrom<Harness>('claude', 'codex', 'gemini'), { nil: undefined }),
  apiSpentUsd: fc.constantFrom(0, 5, 50),
}).map(({ route, enableAll, apiSpentUsd, harness, policy, ...r }): PickInput => ({
  ...r, ...(harness ? { harness } : {}), ...(policy ? { policy } : {}), ladder: enableAll ? enabled(ladder(route)) : ladder(route), now: NOW,
  budgets: resolveLaneBudgets({ 'claude-api': { day: 10 } }),
  spend: { 'claude-api': { dayMicros: apiSpentUsd * 1e6, monthMicros: apiSpentUsd * 1e6 } },
}));

/** The test's own reading of "eligible": every live window that limits the model is allowed and under the limit. */
function eligible(i: PickInput, lane: Lane, account: string, model: string): boolean {
  const limit = priorityLimit(i.priority, i.policy);
  return i.windows.filter((x) => x.lane === lane && x.account === account && (x.resetsAt === null || x.resetsAt > i.now)
    && windowApplies(x.window, model))
    .every((x) => (x.status === null || x.status === 'allowed' || x.status === 'allowed_warning') && (x.utilization === null || x.utilization < limit));
}
function binding(i: PickInput, lane: Lane, account: string, model: string): number {
  return i.windows.filter((x) => x.lane === lane && x.account === account && (x.resetsAt === null || x.resetsAt > i.now)
    && windowApplies(x.window, model)).reduce((m, x) => Math.max(m, x.utilization ?? 0), 0);
}
const plansOf = (i: PickInput): { lane: ClaudeLane; account: string }[] => i.lanes.claude.filter((c) => c.lane !== 'claude-api');

const RUNS = { numRuns: 1500, seed: 20261205 };

describe('pickLane: properties', () => {
  it('is deterministic, whatever the order of the window rows', () => {
    fc.assert(fc.property(inputArb, fc.infiniteStream(fc.nat()), (i, rnd) => {
      const shuffled = [...i.windows].map((x) => [rnd.next().value, x] as const).sort((p, q) => p[0] - q[0]).map(([, x]) => x);
      expect(pickLane({ ...i, windows: shuffled })).toEqual(pickLane(i));
    }), RUNS);
  });

  it('with codexFreshMs and codexBusy: a codex pick is fresh with a free slot, else as if the other accounts were not there (D-306); codexRetryMs caps the wait (D-307)', () => {
    const ages = fc.array(fc.option(fc.integer({ min: 0, max: 40 }), { nil: null }), { minLength: 14, maxLength: 14 });
    fc.assert(fc.property(inputArb, ages, fc.subarray(['main', 'alt']), (i, age, busy) => {
      const windows = i.windows.map((x, k) => ({ ...x, observedAt: age[k] == null ? null : at(-(age[k] as number) * 60_000) }));
      const p = pickLane({ ...i, windows, codexFreshMs: CODEX_FRESH_MS, codexBusy: busy });
      const ok = (a: string): boolean => !busy.includes(a) && freshness('codex', a, windows, NOW, CODEX_FRESH_MS) === 'fresh';
      if (p.kind === 'lane' && p.lane === 'codex') expect(ok(p.account)).toBe(true);
      const plain = pickLane({ ...i, windows, lanes: { ...i.lanes, codex: i.lanes.codex.filter((c) => ok(c.account)) } });
      expect(laneOf(p)).toBe(laneOf(plain));
      if (p.kind === 'queue' && plain.kind === 'queue') expect(p.until).toEqual(plain.until);
      // with the retry: the same lane; a queue waits at most CODEX_RETRY_MS when the codex rung passed an account over
      const r = pickLane({ ...i, windows, codexFreshMs: CODEX_FRESH_MS, codexBusy: busy, codexRetryMs: CODEX_RETRY_MS });
      expect(laneOf(r)).toBe(laneOf(p));
      if (r.kind === 'queue' && plain.kind === 'queue') {
        const codexRung = i.ladder.some((s) => s.enabled && s.lane === 'codex' && (i.harness === undefined || i.harness === 'codex'));
        const skipped = codexRung && i.lanes.codex.some((c) => !ok(c.account));
        const soon = NOW.getTime() + CODEX_RETRY_MS;
        const want = skipped ? Math.min(plain.until?.getTime() ?? Infinity, soon) : plain.until?.getTime() ?? null;
        expect(r.until?.getTime() ?? null).toBe(want);
      }
    }), RUNS);
  });

  it('never picks a Claude plan for a harness other than claude, nor a plan above the priority\'s limit', () => {
    fc.assert(fc.property(inputArb, (i) => {
      const p = pickLane(i);
      if (p.kind !== 'lane') return;
      if (p.lane === 'claude-a' || p.lane === 'claude-b') {
        expect(p.harness).toBe('claude');
        expect(p.model.provider).toBe('anthropic');
        expect(i.harness === undefined || i.harness === 'claude').toBe(true);
        expect(eligible(i, p.lane, p.account, p.model.model)).toBe(true);
      }
      if (p.lane === 'codex') expect(eligible(i, p.lane, p.account, p.model.model)).toBe(true);
      if (i.harness !== undefined) expect(p.harness).toBe(i.harness);
      const step = i.ladder[p.step];
      expect(step?.enabled).toBe(true);
      expect(p.model).toEqual({ provider: step?.provider, model: step?.model });
    }), RUNS);
  });

  it('the plan in use: no eligible plan is fuller, and on a tie it is the first in config order', () => {
    fc.assert(fc.property(inputArb, (i) => {
      const p = pickLane(i);
      if (p.kind !== 'lane' || (p.lane !== 'claude-a' && p.lane !== 'claude-b')) return;
      const mine = binding(i, p.lane, p.account, p.model.model);
      expect(p.utilization).toBeCloseTo(mine);
      const order = plansOf(i).map((c) => c.lane);
      for (const o of plansOf(i)) {
        if (o.lane === p.lane || !eligible(i, o.lane, o.account, p.model.model)) continue;
        const theirs = binding(i, o.lane, o.account, p.model.model);
        expect(theirs <= mine).toBe(true);
        if (theirs === mine) expect(order.indexOf(p.lane)).toBeLessThan(order.indexOf(o.lane));
      }
    }), RUNS);
  });

  it('takes a later ladder step only when every earlier one has no eligible lane', () => {
    fc.assert(fc.property(inputArb, (i) => {
      const p = pickLane(i);
      const upTo = p.kind === 'lane' ? p.step : i.ladder.length;
      for (const s of i.ladder.slice(0, upTo)) {
        if (!s.enabled) continue;
        if (s.lane === 'claude-plans' && (i.harness === undefined || i.harness === 'claude')) {
          for (const c of plansOf(i)) expect(eligible(i, c.lane, c.account, s.model)).toBe(false);
        }
        if (s.lane === 'codex' && (i.harness === undefined || i.harness === 'codex')) {
          for (const c of i.lanes.codex) expect(eligible(i, 'codex', c.account, s.model)).toBe(false);
        }
      }
    }), RUNS);
  });

  it('orders eligible codex accounts by their weekly (else soonest) reset', () => {
    const resetKey = (i: PickInput, account: string, model: string): number => {
      const live = i.windows.filter((x) => x.lane === 'codex' && x.account === account && (x.resetsAt === null || x.resetsAt > i.now)
        && windowApplies(x.window, model));
      const weekly = live.find((x) => x.window === '7d')?.resetsAt;
      return weekly ? weekly.getTime() : Math.min(Infinity, ...live.flatMap((x) => (x.resetsAt ? [x.resetsAt.getTime()] : [])));
    };
    fc.assert(fc.property(inputArb, (i) => {
      const p = pickLane(i);
      if (p.kind !== 'lane' || p.lane !== 'codex') return;
      for (const c of i.lanes.codex) {
        if (c.account !== p.account && eligible(i, 'codex', c.account, p.model.model)) {
          expect(resetKey(i, c.account, p.model.model) >= resetKey(i, p.account, p.model.model)).toBe(true);
        }
      }
    }), RUNS);
  });

  it('queues until a moment in the future, and a higher priority never queues where a lower one runs', () => {
    fc.assert(fc.property(inputArb, (i) => {
      const p = pickLane(i);
      if (p.kind === 'queue' && p.until !== null) expect(p.until.getTime()).toBeGreaterThan(NOW.getTime());
      const by = (priority: PickPriority) => pickLane({ ...i, priority }).kind;
      if (by('mission') === 'lane') expect(by('event')).toBe('lane');
      if (by('event') === 'lane') expect(by('owner')).toBe('lane');
    }), RUNS);
  });
});
