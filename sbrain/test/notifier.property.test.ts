// The notifier's policy (INTERFACE.md §11.3, D-29; src/orch/notifier.ts decide()): table cases for each rule, and
// properties for the guarantees M3 must hold (ROADMAP §15.6): untrusted text can't interrupt; at most the cap of
// interrupts a day; `off` is never broken except by system-critical items and after-hours senders; a focus block
// holds decisions unless their respond_by needs them inside it.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { CAP_BADGE, decide, inQuietHours, nextWindow, qualifiesInterrupt, quietUntil, type OwnerState, type PolicyItem }
  from '../src/orch/notifier.js';
import { parseFocus, parseQuiet, parseWindows } from '../src/cockpit/commands.js';

const NOW = new Date('2026-12-01T09:02:00Z'); // Tue 10:02 Paris
const H = 3_600_000;
const TZ = 'Europe/Paris';
const at = (ms: number): Date => new Date(NOW.getTime() + ms);

const item = (o: Partial<PolicyItem> = {}): PolicyItem => ({ tier: 'decide', systemCritical: false, ownerInitiated: false,
  senderId: 'alex', deadline: null, respondBy: null, due: false, ...o });
const state = (o: Partial<OwnerState> = {}): OwnerState => ({ mode: 'normal', modeEnds: null, interruptSenders: new Set(),
  afterHoursOk: new Set(), interruptsToday: 0, interruptCap: 3, nextWindow: new Date('2026-12-01T12:30:00Z'), windowCount: 0,
  windowCap: 7, ...o });

describe('decide(): the rules', () => {
  it('silent is logged; owner-initiated goes at once, even in off', () => {
    expect(decide(item({ tier: 'silent' }), state(), NOW)).toMatchObject({ tier: 'silent', delivery: 'log' });
    expect(decide(item({ ownerInitiated: true }), state({ mode: 'off', modeEnds: at(10 * H) }), NOW))
      .toMatchObject({ delivery: 'now', reason: 'owner_initiated' });
  });

  it('R3: an urgent-sounding ask from a sender who is not an interrupt sender is a decision at the next window', () => {
    const d = decide(item({ tier: 'interrupt', deadline: at(5 * 60_000) }), state(), NOW);
    expect(d).toMatchObject({ tier: 'decide', delivery: 'window', at: new Date('2026-12-01T12:30:00Z') });
  });

  it('an interrupt sender with a deadline under 4 h interrupts; past the daily cap it becomes a decision with a badge', () => {
    const vip = state({ interruptSenders: new Set(['alex']) });
    expect(decide(item({ tier: 'interrupt', deadline: at(2 * H) }), vip, NOW)).toMatchObject({ tier: 'interrupt', delivery: 'now' });
    expect(decide(item({ tier: 'interrupt', deadline: at(5 * H) }), vip, NOW)).toMatchObject({ tier: 'decide', delivery: 'window' });
    const capped = decide(item({ tier: 'interrupt', deadline: at(2 * H) }), { ...vip, interruptsToday: 3 }, NOW);
    expect(capped).toMatchObject({ tier: 'decide', delivery: 'window', badges: [CAP_BADGE] });
  });

  it('off holds interrupts until it ends, except system-critical items and after-hours senders', () => {
    const off = state({ mode: 'off', modeEnds: at(10 * H), interruptSenders: new Set(['alex', 'sam']), afterHoursOk: new Set(['sam']) });
    expect(decide(item({ tier: 'interrupt', deadline: at(H) }), off, NOW)).toMatchObject({ tier: 'interrupt', delivery: 'held', at: at(10 * H) });
    expect(decide(item({ tier: 'interrupt', deadline: at(H), senderId: 'sam' }), off, NOW)).toMatchObject({ delivery: 'now' });
    expect(decide(item({ tier: 'interrupt', systemCritical: true, senderId: null }), off, NOW)).toMatchObject({ delivery: 'now' });
    // respond_by never breaks `off`
    expect(decide(item({ respondBy: at(30 * 60_000) }), off, NOW)).toMatchObject({ delivery: 'held', at: at(10 * H) });
  });

  it('deep holds decisions to the end of the block; one whose respond_by − 1 h falls inside breaks through then', () => {
    const deep = state({ mode: 'deep', modeEnds: at(2 * H) });
    expect(decide(item(), deep, NOW)).toMatchObject({ delivery: 'held', at: at(2 * H), reason: 'held:deep' });
    expect(decide(item({ respondBy: at(2.5 * H) }), deep, NOW))
      .toMatchObject({ delivery: 'held', at: at(1.5 * H), reason: 'respond_by_breaks_through' });
    expect(decide(item({ respondBy: at(30 * 60_000) }), deep, NOW)).toMatchObject({ delivery: 'now' });
    expect(decide(item({ respondBy: at(4 * H) }), deep, NOW)).toMatchObject({ delivery: 'held', at: at(2 * H) });
  });

  it('a conversation (deep with no known end) holds and re-decides every minute', () => {
    expect(decide(item(), state({ mode: 'deep', modeEnds: null }), NOW)).toMatchObject({ delivery: 'held', at: at(60_000) });
  });

  it('normal: the next window, early when respond_by needs it, collapsed past the window cap, at once when due', () => {
    expect(decide(item({ respondBy: new Date('2026-12-01T12:50:00Z') }), state(), NOW)).toMatchObject({ delivery: 'now', reason: 'respond_by_before_window' });
    expect(decide(item(), state({ windowCount: 7 }), NOW)).toMatchObject({ delivery: 'collapsed', at: new Date('2026-12-01T12:30:00Z') });
    expect(decide(item({ due: true }), state(), NOW)).toMatchObject({ delivery: 'now', reason: 'window_reached' });
    expect(decide(item(), state({ nextWindow: null }), NOW)).toMatchObject({ delivery: 'now', reason: 'no_windows' });
    expect(decide(item({ tier: 'brief' }), state(), NOW)).toMatchObject({ delivery: 'brief' });
  });
});

// ─────────────────────────────── properties ───────────────────────────────

const people = ['alex', 'sam', 'bob', 'carol'];
const arbItem = fc.record({
  tier: fc.constantFrom('interrupt' as const, 'decide' as const, 'brief' as const, 'silent' as const),
  systemCritical: fc.boolean(),
  ownerInitiated: fc.boolean(),
  senderId: fc.option(fc.constantFrom(...people), { nil: null }),
  deadline: fc.option(fc.integer({ min: -2 * 3600, max: 72 * 3600 }).map((s) => at(s * 1000)), { nil: null }),
  respondBy: fc.option(fc.integer({ min: -3600, max: 72 * 3600 }).map((s) => at(s * 1000)), { nil: null }),
  due: fc.boolean(),
}) satisfies fc.Arbitrary<PolicyItem>;
const arbState = fc.record({
  mode: fc.constantFrom('normal' as const, 'deep' as const, 'meeting' as const, 'off' as const),
  modeEnds: fc.option(fc.integer({ min: 60, max: 48 * 3600 }).map((s) => at(s * 1000)), { nil: null }),
  interruptSenders: fc.subarray(people).map((a) => new Set(a)),
  afterHoursOk: fc.subarray(people).map((a) => new Set(a)),
  interruptsToday: fc.integer({ min: 0, max: 6 }),
  interruptCap: fc.integer({ min: 0, max: 5 }),
  nextWindow: fc.option(fc.integer({ min: 0, max: 24 * 3600 }).map((s) => at(s * 1000)), { nil: null }),
  windowCount: fc.integer({ min: 0, max: 10 }),
  windowCap: fc.integer({ min: 1, max: 8 }),
}) satisfies fc.Arbitrary<OwnerState>;

describe('decide(): properties', () => {
  it('untrusted text can\'t interrupt: an interrupt needs a rule on structured facts, under the day\'s cap', () => {
    fc.assert(fc.property(arbItem, arbState, (i, s) => {
      const d = decide(i, s, NOW);
      if (d.tier === 'interrupt') {
        expect(i.tier).toBe('interrupt');
        expect(qualifiesInterrupt(i, s, NOW)).not.toBeNull();
        expect(s.interruptsToday < s.interruptCap || d.delivery !== 'now').toBe(true);
      }
    }), { numRuns: 2000 });
  });

  it('at most the cap: once it is reached, nothing is pushed as an interrupt', () => {
    fc.assert(fc.property(arbItem, arbState, (i, s) => {
      const d = decide(i, { ...s, interruptsToday: s.interruptCap }, NOW);
      expect(d.tier === 'interrupt' && d.delivery === 'now').toBe(false);
    }), { numRuns: 2000 });
  });

  it('off is broken only by the owner\'s own action, system-critical items and after-hours senders\' interrupts', () => {
    fc.assert(fc.property(arbItem, arbState, (i, s0) => {
      const s = { ...s0, mode: 'off' as const };
      const d = decide(i, s, NOW);
      if (d.delivery === 'now') {
        const allowed = i.ownerInitiated || (d.tier === 'interrupt' && (i.systemCritical || (i.senderId !== null && s.afterHoursOk.has(i.senderId))));
        expect(allowed).toBe(true);
      }
    }), { numRuns: 2000 });
  });

  it('deep and meeting hold decisions unless their respond_by − 1 h is due', () => {
    fc.assert(fc.property(arbItem, arbState, fc.constantFrom('deep' as const, 'meeting' as const), (i, s0, mode) => {
      const s = { ...s0, mode };
      const d = decide(i, s, NOW);
      if (d.tier === 'decide' && d.delivery === 'now' && !i.ownerInitiated) {
        expect(i.respondBy).not.toBeNull();
        expect(i.respondBy!.getTime() - H).toBeLessThanOrEqual(NOW.getTime());
      }
    }), { numRuns: 2000 });
  });

  it('timed deliveries are in the future; immediate ones are now; brief and silent are never pushed', () => {
    fc.assert(fc.property(arbItem, arbState, (i, s) => {
      const d = decide(i, s, NOW);
      if (d.delivery === 'window' || d.delivery === 'held' || d.delivery === 'collapsed') expect(d.at.getTime()).toBeGreaterThan(NOW.getTime() - 1);
      if (d.delivery === 'now') expect(d.at).toEqual(NOW);
      if (i.tier === 'silent') expect(d.delivery).toBe('log');
      if (i.tier === 'brief' && !i.ownerInitiated) expect(d.delivery).toBe('brief');
    }), { numRuns: 2000 });
  });
});

// ─────────────────────────────── schedules ───────────────────────────────

describe('quiet hours and windows (owner-local, DST-safe)', () => {
  it('property: the end of an off span is not quiet, and every minute before it is', () => {
    const arbQ = fc.record({ start: fc.integer({ min: 0, max: 23 }), end: fc.integer({ min: 0, max: 23 }), weekends: fc.boolean() })
      .filter((x) => x.start !== x.end)
      .map((x) => ({ start: `${String(x.start).padStart(2, '0')}:00`, end: `${String(x.end).padStart(2, '0')}:00`, weekends: x.weekends }));
    fc.assert(fc.property(arbQ, fc.integer({ min: 0, max: 14 * 24 * 4 }), (qq, quarter) => {
      const t = new Date(Date.parse('2026-11-30T00:00:00Z') + quarter * 15 * 60_000);
      const end = quietUntil(t, qq, TZ);
      if (!inQuietHours(t, qq, TZ)) { expect(end).toBeNull(); return; }
      expect(end).not.toBeNull();
      expect(inQuietHours(end!, qq, TZ)).toBe(false);
      for (let x = t.getTime(); x < end!.getTime(); x += 15 * 60_000) expect(inQuietHours(new Date(x), qq, TZ)).toBe(true);
    }), { numRuns: 300 });
  });

  const q = { start: '19:00', end: '08:00', weekends: true };
  it('a weekday evening is off until the next morning; Friday evening until Monday morning', () => {
    expect(inQuietHours(new Date('2026-12-01T09:02:00Z'), q, TZ)).toBe(false); // Tue 10:02
    expect(quietUntil(new Date('2026-12-01T19:30:00Z'), q, TZ)).toEqual(new Date('2026-12-02T07:00:00Z')); // Tue 20:30 → Wed 08:00
    expect(quietUntil(new Date('2026-12-04T19:30:00Z'), q, TZ)).toEqual(new Date('2026-12-07T07:00:00Z')); // Fri 20:30 → Mon 08:00
    expect(quietUntil(new Date('2026-12-06T10:00:00Z'), q, TZ)).toEqual(new Date('2026-12-07T07:00:00Z')); // Sun → Mon 08:00
    expect(quietUntil(new Date('2026-12-01T09:02:00Z'), q, TZ)).toBeNull();
    // a daytime span with weekends: Sunday ends at Monday 00:00, not at Monday's span end (14:00)
    expect(quietUntil(new Date('2026-12-06T14:00:00Z'), { start: '12:00', end: '14:00', weekends: true }, TZ))
      .toEqual(new Date('2026-12-06T23:00:00Z'));
  });
  it('across the spring DST switch the end is still 08:00 local', () => {
    expect(quietUntil(new Date('2027-03-27T22:00:00Z'), { start: '22:00', end: '08:00' }, TZ)).toEqual(new Date('2027-03-28T06:00:00Z'));
  });
  it('the next window is the first at or after now, the next day after the last one', () => {
    const w = ['09:30', '13:30', '17:30'];
    expect(nextWindow(new Date('2026-12-01T09:02:00Z'), w, TZ)).toEqual(new Date('2026-12-01T12:30:00Z'));
    expect(nextWindow(new Date('2026-12-01T12:30:00Z'), w, TZ)).toEqual(new Date('2026-12-01T12:30:00Z'));
    expect(nextWindow(new Date('2026-12-01T17:00:00Z'), w, TZ)).toEqual(new Date('2026-12-02T08:30:00Z'));
    expect(nextWindow(NOW, [], TZ)).toBeNull();
  });
});

describe('attention commands', () => {
  it('/focus takes a duration, an end time or off, with no upper bound (D-319)', () => {
    expect(parseFocus('2h', NOW, TZ)).toEqual({ kind: 'focus', until: at(2 * H) });
    expect(parseFocus('', NOW, TZ)).toEqual({ kind: 'focus', until: at(2 * H) });
    expect(parseFocus('1h30m', NOW, TZ)).toEqual({ kind: 'focus', until: at(1.5 * H) });
    expect(parseFocus('until 15:30', NOW, TZ)).toEqual({ kind: 'focus', until: new Date('2026-12-01T14:30:00Z') });
    expect(parseFocus('until 09:00', NOW, TZ)).toEqual({ kind: 'focus', until: new Date('2026-12-02T08:00:00Z') }); // tomorrow
    expect(parseFocus('off', NOW, TZ)).toEqual({ kind: 'focus_off' });
    expect(parseFocus('13h', NOW, TZ)).toEqual({ kind: 'focus', until: at(13 * H) });
    expect(parseFocus('48h', NOW, TZ)).toEqual({ kind: 'focus', until: at(48 * H) });
    expect(parseFocus('soon', NOW, TZ)).toMatchObject({ kind: 'error' });
  });
  it('/quiet and /windows', () => {
    expect(parseQuiet('19:00-08:00 weekends')).toEqual({ kind: 'quiet', value: { start: '19:00', end: '08:00', weekends: true } });
    expect(parseQuiet('weekends')).toEqual({ kind: 'quiet', value: { weekends: true } });
    expect(parseQuiet('off')).toEqual({ kind: 'quiet', value: null });
    expect(parseQuiet('25:00-08:00')).toMatchObject({ kind: 'error' });
    expect(parseQuiet('19:00-08:00 22:00-23:00')).toMatchObject({ kind: 'error' });
    expect(parseQuiet('19:00-08:00 sometimes')).toMatchObject({ kind: 'error' });
    expect(parseWindows('17:30, 09:30,13:30')).toEqual({ kind: 'windows', value: ['09:30', '13:30', '17:30'] });
    expect(parseWindows('9:30')).toMatchObject({ kind: 'error' });
  });
});
