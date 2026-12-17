// The Knowledge section's figures (D-416): the pure parts of cockpit/web/knowledge/life.ts. The SQL is exercised by
// knowledge.explore.test.ts through the overview, the people list and a profile.
import { describe, expect, it } from 'vitest';
import { ago, byCloseness, daysFigure, longDay, monogram, orbitFigure, pulse, WEEKS, windowStart, type Life,
  type PersonLife } from '../src/cockpit/web/knowledge/life.js';

const person = (name: string, over: Partial<PersonLife> = {}): PersonLife => ({ path: `people/${name.toLowerCase()}.md`, name, total: 0,
  first: null, last: null, weeks: new Array<number>(WEEKS).fill(0), recent: 0, ...over });

describe('knowledge life figures', () => {
  it('the window is whole weeks, Monday first, ending with the week of today', () => {
    expect(windowStart('2026-12-15')).toBe('2026-06-22');
    expect(windowStart('2026-12-14')).toBe('2026-06-22');
    expect(windowStart('2026-12-20')).toBe('2026-06-22');
    expect(windowStart('2026-12-21')).toBe('2026-06-29');
    expect(longDay('2026-12-08')).toBe('Tuesday 8 December 2026');
  });

  it('distances are said in the owner\'s days', () => {
    const tz = 'Europe/Paris';
    expect(ago(null, '2026-12-15', tz)).toBe('no record');
    expect(ago(new Date('2026-12-15T08:00:00Z'), '2026-12-15', tz)).toBe('today');
    expect(ago(new Date('2026-12-14T23:30:00Z'), '2026-12-15', tz)).toBe('today'); // 00:30 on the 15th in Paris
    expect(ago(new Date('2026-12-14T10:00:00Z'), '2026-12-15', tz)).toBe('yesterday');
    expect(ago(new Date('2026-12-08T10:00:00Z'), '2026-12-15', tz)).toBe('7 days ago');
    expect(ago(new Date('2026-11-10T10:00:00Z'), '2026-12-15', tz)).toBe('5 weeks ago');
    expect(ago(new Date('2024-11-10T10:00:00Z'), '2026-12-15', tz)).toBe('2 years ago');
  });

  it('monograms come from the first and last words, in any script', () => {
    expect(monogram('Lina Park')).toBe('LP');
    expect(monogram('Jean-Luc de la Tour')).toBe('JT');
    expect(monogram('Noa')).toBe('N');
    expect(monogram('Élodie Œuvrard')).toBe('ÉŒ');
    expect(monogram('<b>')).toBe('B');
  });

  it('people are ordered by what was heard lately, then by recency, volume and name', () => {
    const order = byCloseness([person('Old', { total: 90, last: new Date('2025-01-01T00:00:00Z') }),
      person('Recent', { total: 3, recent: 3, last: new Date('2026-12-10T00:00:00Z') }),
      person('Quiet', { total: 3, last: new Date('2026-10-10T00:00:00Z') }), person('Bee'), person('Ada')]).map((p) => p.name);
    expect(order).toEqual(['Recent', 'Quiet', 'Old', 'Ada', 'Bee']);
  });

  it('the figures escape names, link only what exists and carry no inline style', () => {
    const life: Life = { today: '2026-12-15', start: windowStart('2026-12-15'), days: new Map([['2026-12-08', 4], ['2026-12-09', 1]]), people: [] };
    const days = daysFigure(life, new Map([['2026-12-08', 'journal/2026/2026-12-08.md']]), { q: 'a&b' });
    expect(days).toContain('/knowledge/doc?path=journal%2F2026%2F2026-12-08.md');
    expect(days).toContain('/knowledge/timeline?from=2026-12-09&amp;to=2026-12-09');
    expect(days).toContain('q=a%26b');
    expect(days).toContain('Tuesday 8 December 2026: 4 records, a journal page');
    expect(days.match(/<a /g)?.length).toBe(2);
    expect(days).not.toContain('2026-12-16');
    const orbit = orbitFigure([person('A <i>', { total: 2, recent: 2, last: new Date('2026-12-14T00:00:00Z') }), person('Nobody')], '2026-12-15', 'UTC', {});
    expect(orbit).toContain('A &lt;i&gt;');
    expect(orbit).not.toContain('Nobody');
    expect(orbitFigure([person('Nobody')], '2026-12-15', 'UTC', {})).toBe('');
    const bars = pulse([0, 0, 3, 1]);
    expect(bars.match(/<rect /g)?.length).toBe(4);
    for (const html of [days, orbit, bars]) expect(html).not.toMatch(/\sstyle=|<style|\son[a-z]+=/i);
  });
});
