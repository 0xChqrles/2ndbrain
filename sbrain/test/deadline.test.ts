// deadline.ts (ARCHITECTURE.md §7.6, §13.2 unit row; D-75): the EN/FR phrase fixture, respond_by and the window
// snap, plus properties (determinism; a resolved deadline is never before the message for forward phrases).

import { readFileSync } from 'node:fs';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { normalizePhrase, resolveDeadline, respondBy, snapToPreviousWindow, zonedTime } from '../src/orch/deadline.js';

interface Case {
  phrase: string;
  ref?: string;
  tz?: string;
  expect: string;
  local?: string;
  hourStated?: boolean;
}
const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/deadline/phrases.json', import.meta.url), 'utf8')) as {
  defaults: { ref: string; tz: string };
  cases: Case[];
};

/** Owner-local wall time, computed independently of deadline.ts. */
function localOf(at: Date, timeZone: string): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at).map((x) => [x.type, x.value]));
  return `${p['year']}-${p['month']}-${p['day']} ${p['hour']}:${p['minute']}`;
}

const WINDOWS = ['09:30', '13:30', '17:30'];
const PARIS = 'Europe/Paris';

describe('deadline fixture (EN/FR)', () => {
  it('has at least 100 phrases, both languages, and unparsed cases', () => {
    expect(FIXTURE.cases.length).toBeGreaterThanOrEqual(100);
    expect(FIXTURE.cases.filter((c) => c.expect === 'unparsed').length).toBeGreaterThanOrEqual(10);
  });

  for (const c of FIXTURE.cases) {
    const ref = c.ref ?? FIXTURE.defaults.ref;
    const tz = c.tz ?? FIXTURE.defaults.tz;
    it(`${JSON.stringify(c.phrase)} @ ${ref} ${tz} → ${c.local ?? c.expect}`, () => {
      const d = resolveDeadline(c.phrase, new Date(ref), tz);
      if (c.expect === 'unparsed') {
        expect(d).toEqual({ status: 'unparsed', text: c.phrase });
        return;
      }
      expect(d.status).toBe('resolved');
      if (d.status !== 'resolved') return;
      expect(d.at.toISOString()).toBe(new Date(c.expect).toISOString());
      if (c.local !== undefined) expect(localOf(d.at, tz)).toBe(c.local);
      if (c.hourStated !== undefined) expect(d.hourStated).toBe(c.hourStated);
      expect(d.text).toBe(c.phrase);
    });
  }
});

describe('deadline properties', () => {
  const phrases = FIXTURE.cases.map((c) => c.phrase);
  const forward = FIXTURE.cases.filter((c) => c.expect !== 'unparsed' && c.ref === undefined && c.tz === undefined
    && !/^(today|aujourd'hui)$/i.test(c.phrase) && !/2026/.test(c.phrase)).map((c) => c.phrase);

  it('is deterministic and never throws on arbitrary text', () => {
    fc.assert(fc.property(fc.string({ maxLength: 120 }), fc.integer({ min: 1_700_000_000_000, max: 1_900_000_000_000 }), (s, t) => {
      const a = resolveDeadline(s, new Date(t), PARIS);
      const b = resolveDeadline(s, new Date(t), PARIS);
      expect(a).toEqual(b);
    }), { numRuns: 500 });
  });

  it('a resolved forward phrase is after the reference, whatever the reference instant', () => {
    fc.assert(fc.property(fc.constantFrom(...forward), fc.integer({ min: 1_780_000_000_000, max: 1_850_000_000_000 }), (p, t) => {
      const ref = new Date(t);
      const d = resolveDeadline(p, ref, PARIS);
      if (d.status === 'resolved') expect(d.at.getTime()).toBeGreaterThan(ref.getTime());
    }), { numRuns: 400 });
  });

  it('case and accents do not matter', () => {
    for (const p of phrases) {
      const ref = new Date(FIXTURE.defaults.ref);
      expect(resolveDeadline(p.toUpperCase(), ref, PARIS).status).toBe(resolveDeadline(p, ref, PARIS).status);
    }
    expect(normalizePhrase('Après-Demain, à 10h')).toBe("apres-demain a 10h");
  });

  it('zonedTime pushes a DST-gap time forward and keeps the first of an overlap', () => {
    // 2027-03-28 02:30 does not exist in Paris (02:00 → 03:00).
    expect(zonedTime({ y: 2027, m: 3, d: 28 }, 2, 30, PARIS).toISOString()).toBe('2027-03-28T01:30:00.000Z');
    // 2026-10-25 02:30 happens twice; the first is CEST (UTC+2).
    expect(zonedTime({ y: 2026, m: 10, d: 25 }, 2, 30, PARIS).toISOString()).toBe('2026-10-25T00:30:00.000Z');
  });
});

describe('respond_by (§7.6, F07)', () => {
  it('main flow: Tue 10:02 → Fri 18:00 gives Wed 17:30', () => {
    const occurred = new Date('2026-12-01T09:02:00Z');
    const deadline = new Date('2026-12-04T17:00:00Z');
    expect(respondBy(deadline, occurred, WINDOWS, PARIS)?.toISOString()).toBe('2026-12-02T16:30:00.000Z');
  });

  it('caps the lead time at 48 h for far deadlines', () => {
    // Deadline Fri 18 Dec 18:00, 17 days out → 48 h before = Wed 16 Dec 18:00 → snapped to 17:30.
    const r = respondBy(new Date('2026-12-18T17:00:00Z'), new Date('2026-12-01T09:02:00Z'), WINDOWS, PARIS);
    expect(r?.toISOString()).toBe('2026-12-16T16:30:00.000Z');
  });

  it('a same-day deadline whose window is before the message keeps the unsnapped midpoint', () => {
    // Message 10:02, deadline 12:00: midpoint 11:01, previous window 09:30 is before the message.
    const r = respondBy(new Date('2026-12-01T11:00:00Z'), new Date('2026-12-01T09:02:00Z'), WINDOWS, PARIS);
    expect(r?.toISOString()).toBe('2026-12-01T10:01:00.000Z');
  });

  it('a deadline at or before the message binds nothing', () => {
    const t = new Date('2026-12-01T09:02:00Z');
    expect(respondBy(t, t, WINDOWS, PARIS)).toBeNull();
  });

  it('snaps to the latest window at or before the instant, across days', () => {
    expect(snapToPreviousWindow(new Date('2026-12-03T01:01:00Z'), WINDOWS, PARIS)?.toISOString()).toBe('2026-12-02T16:30:00.000Z');
    expect(snapToPreviousWindow(new Date('2026-12-03T12:30:00Z'), WINDOWS, PARIS)?.toISOString()).toBe('2026-12-03T12:30:00.000Z');
    expect(snapToPreviousWindow(new Date('2026-12-03T12:29:59Z'), WINDOWS, PARIS)?.toISOString()).toBe('2026-12-03T08:30:00.000Z');
    expect(snapToPreviousWindow(new Date('2026-12-03T12:00:00Z'), [], PARIS)).toBeNull();
  });

  it('respond_by is never after the deadline and never before the message', () => {
    fc.assert(fc.property(fc.integer({ min: 1_780_000_000_000, max: 1_850_000_000_000 }), fc.integer({ min: 60_000, max: 30 * 86_400_000 }),
      (t, span) => {
        const occurred = new Date(t);
        const deadline = new Date(t + span);
        const r = respondBy(deadline, occurred, WINDOWS, PARIS);
        expect(r).not.toBeNull();
        expect(r!.getTime()).toBeLessThanOrEqual(deadline.getTime());
        expect(r!.getTime()).toBeGreaterThanOrEqual(occurred.getTime());
      }), { numRuns: 300 });
  });
});
