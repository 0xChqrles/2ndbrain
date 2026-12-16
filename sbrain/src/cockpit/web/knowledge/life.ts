// Knowledge section: the life the memory is about, drawn from the records (INTERFACE.md §11.1, "The memory's own
// shapes", D-416). Three shapes, each a plain link list underneath:
//
//   days     one dot a day for the last 26 weeks: its size is how much was recorded that day, a ring means the
//            journal has a page for it. A day opens its journal page, else that day's records on the timeline.
//   orbit    the people heard from, around the owner: the closer ring is who was heard from most in the last four
//            weeks; a filled dot was heard from in the last two weeks, a hollow one has gone quiet.
//   pulse    one person's records per week, as a row of bars.
//
// Everything is counted in SQL from `events` (never erased ones) through the profiles' stored bindings, in the owner's
// zone. No model call, nothing inferred: a person without a linked account has no record to count and says so.
// Drawings are SVG with attributes only (the CSP forbids inline style); every figure has a text equivalent beside it.

import { localDate, shiftDay } from '../../../orch/day.js';
import { esc } from '../html.js';
import type { KnowledgeDeps } from './context.js';
import { a, href, type State } from './layout.js';

/** Weeks drawn by the days figure and counted by a pulse. */
export const WEEKS = 26;

/** One profile's records: how many, when first and last, and per week over the window (oldest first). */
export interface PersonLife {
  path: string;
  name: string;
  total: number;
  first: Date | null;
  last: Date | null;
  weeks: number[];
  /** Records in the last four weeks. */
  recent: number;
}

export interface Life {
  today: string;
  /** The Monday the window starts on. */
  start: string;
  /** Records per local day inside the window. */
  days: Map<string, number>;
  people: PersonLife[];
}

const dayNumber = (day: string): number => Math.floor(new Date(`${day}T00:00:00Z`).getTime() / 86_400_000);
/** 0 for Monday … 6 for Sunday. */
const weekday = (day: string): number => (new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7;

/** The Monday that starts the window of `WEEKS` weeks ending with the week of `today`. */
export function windowStart(today: string): string {
  return shiftDay(today, -weekday(today) - 7 * (WEEKS - 1));
}

/**
 * Counts the window's records per day, and per profile through its bindings (`bindings`: profile path → every entity
 * id that reaches it, merges already followed by the caller).
 */
export async function loadLife(deps: KnowledgeDeps, timeZone: string, profiles: readonly { path: string; name: string; ids: readonly string[] }[]): Promise<Life> {
  const sql = deps.sql;
  const today = localDate(deps.now(), timeZone);
  const start = windowStart(today);
  const dayRows = await sql<{ day: string; n: number }[]>`
    SELECT to_char(occurred_at AT TIME ZONE ${timeZone}, 'YYYY-MM-DD') AS day, count(*)::int AS n FROM events
    WHERE erased_at IS NULL AND occurred_at >= (${start}::date::timestamp AT TIME ZONE ${timeZone}) GROUP BY 1`;
  const days = new Map(dayRows.map((r) => [r.day, r.n]));
  const owner = new Map<string, number>();
  profiles.forEach((p, i) => { for (const id of p.ids) if (!owner.has(id)) owner.set(id, i); });
  const ids = [...owner.keys()];
  const people: PersonLife[] = profiles.map((p) => ({ path: p.path, name: p.name, total: 0, first: null, last: null,
    weeks: new Array<number>(WEEKS).fill(0), recent: 0 }));
  if (ids.length > 0) {
    const totals = await sql<{ id: string; n: number; first: Date; last: Date }[]>`
      SELECT author_id::text AS id, count(*)::int AS n, min(occurred_at) AS first, max(occurred_at) AS last FROM events
      WHERE erased_at IS NULL AND author_id = ANY(${ids}::uuid[]) GROUP BY 1`;
    for (const r of totals) {
      const p = people[owner.get(r.id) ?? -1];
      if (!p) continue;
      p.total += r.n;
      if (!p.first || r.first < p.first) p.first = r.first;
      if (!p.last || r.last > p.last) p.last = r.last;
    }
    const perDay = await sql<{ id: string; day: string; n: number }[]>`
      SELECT author_id::text AS id, to_char(occurred_at AT TIME ZONE ${timeZone}, 'YYYY-MM-DD') AS day, count(*)::int AS n FROM events
      WHERE erased_at IS NULL AND author_id = ANY(${ids}::uuid[])
        AND occurred_at >= (${start}::date::timestamp AT TIME ZONE ${timeZone}) GROUP BY 1, 2`;
    const first = dayNumber(start);
    for (const r of perDay) {
      const p = people[owner.get(r.id) ?? -1];
      const w = Math.floor((dayNumber(r.day) - first) / 7);
      if (!p || w < 0 || w >= WEEKS) continue;
      p.weeks[w] = (p.weeks[w] ?? 0) + r.n;
      if (w >= WEEKS - 4) p.recent += r.n;
    }
  }
  return { today, start, days, people };
}

/** People in the order of the orbit: most heard from lately, then most recently, then most overall, then by name. */
export function byCloseness(people: readonly PersonLife[]): PersonLife[] {
  return [...people].sort((x, y) => y.recent - x.recent || (y.last?.getTime() ?? 0) - (x.last?.getTime() ?? 0)
    || y.total - x.total || (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
}

/** "today", "3 days ago", "5 weeks ago", "2 years ago": the distance between two local days. */
export function ago(at: Date | null, today: string, timeZone: string): string {
  if (!at) return 'no record';
  const d = dayNumber(today) - dayNumber(localDate(at, timeZone));
  if (d <= 0) return 'today';
  if (d === 1) return 'yesterday';
  if (d < 14) return `${d} days ago`;
  if (d < 70) return `${Math.floor(d / 7)} weeks ago`;
  if (d < 730) return `${Math.floor(d / 30.44)} months ago`;
  return `${Math.floor(d / 365.25)} years ago`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October',
  'November', 'December'];

/** "Tuesday 8 December 2026" for a `YYYY-MM-DD` day. */
export function longDay(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  return `${WEEKDAYS[weekday(day)] ?? ''} ${d ?? ''} ${MONTHS_LONG[(m ?? 1) - 1] ?? ''} ${y ?? ''}`;
}

/** The first letters of a name's first and last words, for a monogram. */
export function monogram(name: string): string {
  const words = name.replace(/[^\p{L}\p{N}\s-]/gu, ' ').trim().split(/\s+/).filter(Boolean);
  const first = [...(words[0] ?? '?')][0] ?? '?';
  const last = words.length > 1 ? [...(words[words.length - 1] ?? '')][0] ?? '' : '';
  return (first + last).toUpperCase();
}

/** A step from 0 (nothing) to 4 for a count against the largest one, on a log scale so a quiet day still shows. */
function level(n: number, max: number): number {
  if (n <= 0 || max <= 0) return 0;
  return 1 + Math.min(3, Math.floor((3 * Math.log(1 + n)) / Math.log(1 + max) + 1e-9));
}

/**
 * The days figure: a column a week, Monday at the top. `journal` maps a day to its journal page's path. A day with a
 * page opens it; a day with records only opens them on the timeline; an empty day is not a link.
 */
export function daysFigure(life: Life, journal: ReadonlyMap<string, string>, state: State): string {
  const CELL = 21;
  const LEFT = 30;
  const TOP = 22;
  const R = [1.4, 3.1, 4.6, 6.1, 7.6];
  const max = Math.max(0, ...life.days.values());
  const out: string[] = [];
  let lastMonth = -1;
  let records = 0;
  let pages = 0;
  for (let w = 0; w < WEEKS; w++) {
    const monday = shiftDay(life.start, 7 * w);
    const month = Number(monday.slice(5, 7)) - 1;
    if (month !== lastMonth) {
      out.push(`<text class="k-d-month" x="${LEFT + w * CELL + CELL / 2}" y="12">${MONTHS[month] ?? ''}</text>`);
      lastMonth = month;
    }
    for (let d = 0; d < 7; d++) {
      const day = shiftDay(monday, d);
      if (day > life.today) continue;
      const n = life.days.get(day) ?? 0;
      const page = journal.get(day) ?? null;
      records += n;
      if (page) pages++;
      const cx = LEFT + w * CELL + CELL / 2;
      const cy = TOP + d * CELL + CELL / 2;
      const lv = level(n, max);
      const label = `${longDay(day)}: ${n === 0 ? 'no record' : `${n} record${n === 1 ? '' : 's'}`}${page ? ', a journal page' : ''}`;
      const dot = `${page ? `<circle class="k-d-page" cx="${cx}" cy="${cy}" r="${(R[lv] ?? 1.4) + 2.6}"/>` : ''}<circle class="k-d-dot k-l${lv}${
        day === life.today ? ' k-d-today' : ''}" cx="${cx}" cy="${cy}" r="${R[lv] ?? 1.4}"/>`;
      const url = page ? href('/knowledge/doc', { path: page, cite: null, rev: null }, state)
        : n > 0 ? href('/knowledge/timeline', { path: null, from: day, to: day, offset: null }, state) : null;
      out.push(url ? `<a href="${esc(url)}" class="k-d-link"><title>${esc(label)}</title><rect class="k-d-hit" x="${cx - CELL / 2}" y="${
        cy - CELL / 2}" width="${CELL}" height="${CELL}"/>${dot}</a>` : `<g><title>${esc(label)}</title>${dot}</g>`);
    }
  }
  const rows = ['Mon', '', 'Wed', '', 'Fri', '', 'Sun'].map((t, i) => (t
    ? `<text class="k-d-row" x="0" y="${TOP + i * CELL + CELL / 2 + 3.5}">${t}</text>` : '')).join('');
  const width = LEFT + WEEKS * CELL + 4;
  const height = TOP + 7 * CELL + 4;
  return `<figure class="k-days"><div class="k-days-scroll"><svg viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img"
 aria-label="The last ${WEEKS} weeks, a dot a day: ${records} record${records === 1 ? '' : 's'}, ${pages} journal page${pages === 1 ? '' : 's'}">${rows}${out.join('')}</svg></div>
<figcaption><span class="k-key k-key-dot">records that day</span><span class="k-key k-key-page">a journal page</span>
<span>${records} record${records === 1 ? '' : 's'} and ${pages} journal page${pages === 1 ? '' : 's'} in ${WEEKS} weeks</span></figcaption></figure>`;
}

/** One person's records per week over the window, as bars; the last four weeks are the brighter ones. */
export function pulse(weeks: readonly number[]): string {
  const max = Math.max(0, ...weeks);
  const W = 4;
  const H = 22;
  const bars = weeks.map((n, i) => {
    const h = n === 0 ? 1.5 : Math.max(3, Math.round((H * Math.log(1 + n)) / Math.log(1 + max)));
    return `<rect class="${n === 0 ? 'k-p-0' : i >= weeks.length - 4 ? 'k-p-new' : 'k-p-old'}" x="${i * W}" y="${H - h}" width="${W - 1.4}" height="${h}"/>`;
  }).join('');
  const total = weeks.reduce((s, n) => s + n, 0);
  return `<svg class="k-pulse" viewBox="0 0 ${weeks.length * W} ${H}" width="${weeks.length * W}" height="${H}" role="img"
 aria-label="${total} record${total === 1 ? '' : 's'} in the last ${weeks.length} weeks">${bars}</svg>`;
}

/**
 * The orbit: the owner at the centre, up to twelve people on two rings, in the order of `byCloseness`. People with no
 * record are left to the list. A name opens the profile.
 */
export function orbitFigure(people: readonly PersonLife[], today: string, timeZone: string, state: State): string {
  const heard = byCloseness(people).filter((p) => p.total > 0).slice(0, 12);
  if (heard.length === 0) return '';
  const CX = 320;
  const CY = 215;
  const rings: [number, number, PersonLife[]][] = [[128, 86, heard.slice(0, Math.min(4, heard.length))], [262, 172, heard.slice(4)]];
  const max = Math.max(...heard.map((p) => p.total));
  const nodes: string[] = [];
  rings.forEach(([rx, ry, list], ring) => {
    list.forEach((p, i) => {
      const turn = (i + (ring === 0 ? 0.5 : 0.25)) / Math.max(list.length, ring === 0 ? 2 : 3);
      const angle = -Math.PI / 2 + turn * 2 * Math.PI;
      const x = Math.round(CX + rx * Math.cos(angle));
      const y = Math.round(CY + ry * Math.sin(angle));
      const r = [0, 4.5, 6, 7.5, 9][level(p.total, max)] ?? 6;
      const quiet = !p.last || dayNumber(today) - dayNumber(localDate(p.last, timeZone)) > 14;
      const below = y >= CY - 4;
      nodes.push(`<a href="${esc(href('/knowledge/doc', { path: p.path, cite: null, rev: null }, state))}" class="k-o-link"><title>${
        esc(`${p.name}: ${p.total} record${p.total === 1 ? '' : 's'}, last heard ${ago(p.last, today, timeZone)}`)}</title>
<circle class="k-o-node${quiet ? ' k-o-quiet' : ''}" cx="${x}" cy="${y}" r="${r}"/>
<text class="k-o-name" x="${x}" y="${below ? y + r + 17 : y - r - 9}">${esc(p.name)}</text></a>`);
    });
  });
  return `<figure class="k-orbit${heard.length > 4 ? '' : ' k-orbit-near'}"><svg viewBox="${heard.length > 4 ? '0 0 640 430' : '130 85 380 265'}" role="img" aria-label="The people heard from, around you: the closer ring was heard from most in the last four weeks">
<g aria-hidden="true"><ellipse class="k-o-ring" cx="${CX}" cy="${CY}" rx="128" ry="86"/>${heard.length > 4
    ? `<ellipse class="k-o-ring k-o-far" cx="${CX}" cy="${CY}" rx="262" ry="172"/>` : ''}
<circle class="k-o-halo" cx="${CX}" cy="${CY}" r="17"/><circle class="k-o-you" cx="${CX}" cy="${CY}" r="6.5"/>
<text class="k-o-me" x="${CX}" y="${CY + 36}">You</text></g>${nodes.join('')}</svg>
<figcaption><span class="k-key k-key-near">heard from in the last two weeks</span><span class="k-key k-key-quiet">gone quiet</span>
<span>closer means more in the last four weeks</span></figcaption></figure>`;
}

/** One row of the people list: monogram, name, what the profile says first, the pulse and when they were last heard. */
export function personRow(p: PersonLife, blurb: string | null, tags: string, today: string, timeZone: string, state: State): string {
  return `<li><span class="k-mono" aria-hidden="true">${esc(monogram(p.name))}</span>
<span class="k-who">${a(href('/knowledge/doc', { path: p.path, cite: null, rev: null }, state), esc(p.name), 'data-k-item')}${tags ? ` ${tags}` : ''}
${blurb ? `<span class="k-blurb">${esc(blurb)}</span>` : ''}</span>
${p.total > 0 ? pulse(p.weeks) : '<span class="k-pulse-none"></span>'}
<span class="k-heard">${p.total > 0 ? `${esc(ago(p.last, today, timeZone))}<small>${p.total} record${p.total === 1 ? '' : 's'}</small>`
    : 'no record<small>mentions only</small>'}</span></li>`;
}

export const LIFE_CSS = `
/* ── the life the memory is about: days, orbit, pulse ── */
.k-days { margin: 0 0 1.2rem; }
.k-days-scroll { overflow-x: auto; scrollbar-width: none; padding: .2rem 0 .5rem; }
@media (max-width: 63.99rem) { .k-days-scroll { direction: rtl; } }
.k-days-scroll::-webkit-scrollbar { display: none; }
.k-days svg { direction: ltr; display: block; flex: none; max-width: none; height: auto; }
@media (min-width: 64rem) { .k-days svg { width: 100%; max-width: 50rem; } }
.k-d-month, .k-d-row { fill: var(--fg-3); font: 500 11px var(--sans); }
.k-d-month { text-anchor: middle; }
.k-d-dot { fill: var(--fg); } .k-d-dot.k-l0 { fill: var(--tick); opacity: .55; }
.k-d-dot.k-l1 { opacity: .55; } .k-d-dot.k-l2 { opacity: .75; } .k-d-dot.k-l3 { opacity: .9; }
.k-d-today { fill: var(--accent); opacity: 1; }
.k-d-page { fill: none; stroke: var(--accent); stroke-width: 1.2; }
.k-d-hit { fill: transparent; }
.k-d-link:hover .k-d-dot, .k-d-link:focus-visible .k-d-dot { fill: var(--accent); opacity: 1; }
.k-d-link:hover .k-d-hit, .k-d-link:focus-visible .k-d-hit { fill: var(--accent-soft); }
.k-d-link:focus-visible { outline: none; }
.k-days figcaption, .k-orbit figcaption { display: flex; flex-wrap: wrap; gap: .3rem 1.2rem; margin-top: .4rem; font-size: .82rem; color: var(--fg-3); }
.k-key { display: inline-flex; align-items: center; gap: .45rem; }
.k-key::before { content: ""; width: .6rem; height: .6rem; border-radius: 50%; background: var(--fg); }
.k-key-page::before { background: transparent; box-shadow: 0 0 0 1.2px var(--accent); width: .55rem; height: .55rem; }
.k-key-quiet::before { background: transparent; box-shadow: inset 0 0 0 1.4px var(--fg-2); }

.k-orbit { margin: 0; }
.k-orbit svg { display: block; width: 100%; height: auto; }
.k-o-ring { fill: none; stroke: var(--line-2); stroke-width: 1; }
.k-o-far { stroke-dasharray: 1.5 6; stroke-linecap: round; stroke: var(--tick); }
.k-o-you { fill: var(--accent); } .k-o-halo { fill: var(--accent-soft); stroke: var(--accent); stroke-width: 1; }
.k-o-me { fill: var(--fg-2); font: 600 12px var(--sans); text-anchor: middle; }
.k-o-node { fill: var(--fg); stroke: var(--bg); stroke-width: 3; paint-order: stroke; }
.k-o-quiet { fill: var(--bg); stroke: var(--fg-2); stroke-width: 1.5; paint-order: normal; }
.k-o-name { fill: var(--fg); font: 500 13px var(--sans); text-anchor: middle; paint-order: stroke; stroke: var(--bg); stroke-width: 5px; stroke-linejoin: round; }
.k-o-link { text-decoration: none; }
.k-o-link:hover .k-o-name, .k-o-link:focus-visible .k-o-name { fill: var(--accent); }
.k-o-link:hover .k-o-node, .k-o-link:focus-visible .k-o-node { fill: var(--accent); stroke: var(--accent-soft); stroke-width: 9; paint-order: stroke; }
.k-o-link:focus-visible { outline: none; }
@media (max-width: 40rem) { .k-orbit { display: none; } }

.k-people { list-style: none; margin: 0; padding: 0; border-top: 1px solid var(--line); }
.k-people > li { position: relative; display: grid; grid-template-columns: auto minmax(0, 1fr) auto 6.2rem; gap: .2rem .9rem; align-items: center;
  padding: .7rem .4rem; border-bottom: 1px solid var(--line); transition: background-color .12s; }
.k-people > li:hover, .k-people > li:has(a:focus-visible) { background: var(--bg-1); box-shadow: inset 2px 0 0 var(--accent); }
.k-mono { display: grid; place-items: center; width: 2.3rem; height: 2.3rem; border: 1px solid var(--line-2); border-radius: 50%; background: var(--bg-1);
  font: 600 .78rem/1 var(--sans); letter-spacing: .03em; color: var(--fg-2); }
.k-who { min-width: 0; }
.k-who > a { font-weight: 600; font-size: 1rem; text-decoration: none; }
.k-who > a::after { content: ""; position: absolute; inset: 0; }
.k-who > a:focus-visible { outline: none; color: var(--accent); }
.k-who .k-badge { position: relative; margin-left: .35rem; }
.k-blurb { display: block; color: var(--fg-2); font-size: .9rem; line-height: 1.4; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.k-pulse { display: block; flex: none; } .k-pulse-none { width: 104px; }
.k-p-0 { fill: var(--line-2); } .k-p-old { fill: var(--fg-3); } .k-p-new { fill: var(--accent); }
.k-heard { text-align: right; font-size: .86rem; color: var(--fg); white-space: nowrap; }
.k-heard small { display: block; font-size: .78rem; color: var(--fg-3); }
@media (max-width: 40rem) { .k-people > li { grid-template-columns: auto minmax(0, 1fr) auto; } .k-pulse, .k-pulse-none { display: none; } }
`;
