// Shared rendering helpers of the Knowledge section (issue #103): the sub-navigation, the search box, links that keep
// the reader's place (query, filters, revision, page) and labels for record states. Everything stored is escaped
// (../html.ts esc); tags are only written here.

import { esc } from '../html.js';

/**
 * The parameters that make up the reader's place and travel with every link of the section: the search and its
 * filters, the selected revision, the page offset and the recall inspector's thread.
 */
export const STATE_KEYS = ['q', 'kind', 'scope', 'source', 'from', 'to', 'status', 'offset', 'rev', 'thread'] as const;
export type StateKey = (typeof STATE_KEYS)[number];
export type State = Partial<Record<StateKey, string>>;

/** The reader's place, read from a request's query string (empty values dropped). */
export function stateOf(url: URL): State {
  const s: State = {};
  for (const k of STATE_KEYS) {
    const v = url.searchParams.get(k);
    if (v !== null && v.trim() !== '') s[k] = v;
  }
  return s;
}

/**
 * A link inside the section: `base` with `params` (null/'' values dropped) and the reader's `state` carried along
 * (`params` win over `state`). The result is NOT escaped: pass it through `esc` when it goes into an attribute.
 */
export function href(base: string, params: Record<string, string | number | null | undefined> = {}, state: State = {}): string {
  const u = new URLSearchParams();
  const seen = new Set<string>();
  for (const [k, v] of Object.entries(params)) {
    seen.add(k);
    if (v !== null && v !== undefined && String(v) !== '') u.set(k, String(v));
  }
  for (const k of STATE_KEYS) {
    const v = state[k];
    if (!seen.has(k) && v !== undefined && v !== '') u.set(k, v);
  }
  const qs = u.toString();
  return qs ? `${base}?${qs}` : base;
}

/** An anchor with an escaped href and an already-safe label. */
export function a(url: string, label: string, attrs = ''): string {
  return `<a href="${esc(url)}"${attrs ? ` ${attrs}` : ''}>${label}</a>`;
}

/** Hidden inputs that carry the state through a GET form (minus the keys the form sets itself). */
export function hiddenState(state: State, except: readonly string[] = []): string {
  return STATE_KEYS.filter((k) => !except.includes(k) && state[k] !== undefined)
    .map((k) => `<input type="hidden" name="${k}" value="${esc(state[k] ?? '')}">`).join('');
}

export type SubNav = 'home' | 'search' | 'browse' | 'timeline' | 'recall' | 'feedback' | null;

/** The section's own navigation and the global search box (`/` focuses it from anywhere in the section). */
export function knowledgeChrome(current: SubNav, state: State): string {
  const items: [SubNav, string, string][] = [['home', '/knowledge', 'Overview'], ['search', '/knowledge/search', 'Search'],
    ['browse', '/knowledge/browse', 'Browse'], ['timeline', '/knowledge/timeline', 'Timeline'],
    ['recall', '/knowledge/recall', 'Recall inspector'], ['feedback', '/knowledge/feedback', 'Feedback']];
  const nav = `<nav class="k-nav" aria-label="Knowledge">${items.map(([k, base, label]) =>
    a(href(base, {}, state), label, current === k ? 'aria-current="page"' : '')).join('')}</nav>`;
  const box = `<form class="k-search" method="get" action="/knowledge/search" role="search">
<label class="k-sr" for="k-q">Search memory</label><input id="k-q" type="search" name="q" value="${esc(state.q ?? '')}"
 placeholder="Search people, projects, decisions, records…" autocomplete="off" data-k-search>${hiddenState(state, ['q', 'offset'])}
<button type="submit">Search</button></form>`;
  return `<a class="k-skip" href="#k-main">Skip to content</a>${nav}${box}`;
}

/** The body of a section page: chrome, then the main column and an optional aside (a citation opened alongside). */
export function knowledgeBody(current: SubNav, state: State, main: string, aside: string | null = null): string {
  return `${knowledgeChrome(current, state)}<div class="k-layout${aside ? ' k-with-aside' : ''}">
<section id="k-main" class="k-main" tabindex="-1">${main}</section>${aside ? `<aside class="k-aside" aria-label="Evidence">${aside}</aside>` : ''}</div>`;
}

/** A badge (state labels: synthesized, claim, original, unsupported, erased, candidate, …). Label is code text. */
export function badge(label: string, tone: 'info' | 'ok' | 'warn' | 'err' | 'muted' = 'info'): string {
  return `<span class="k-badge k-${tone}">${esc(label)}</span>`;
}

/** "about N tokens" for a text: an estimate (4 characters per token), always labelled as one. */
export function tokenEstimate(text: string): string {
  const n = Math.ceil(text.length / 4);
  return `≈${n.toLocaleString('en-US')} tokens (estimate)`;
}

/** A date in the owner's zone, `YYYY-MM-DD HH:MM` (stable, language-neutral). */
export function stamp(at: Date | string | null, timeZone: string): string {
  if (at === null) return '';
  const d = typeof at === 'string' ? new Date(at) : at;
  if (Number.isNaN(d.getTime())) return '';
  const p = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit',
    minute: '2-digit', hourCycle: 'h23' }).formatToParts(d);
  const g = (t: string): string => p.find((x) => x.type === t)?.value ?? '';
  return `${g('year')}-${g('month')}-${g('day')} ${g('hour')}:${g('minute')}`;
}

/** An empty-state block with a pointer to what to do next (code text). */
export function emptyState(title: string, hint: string): string {
  return `<div class="item k-empty"><strong>${esc(title)}</strong><p class="meta">${hint}</p></div>`;
}

/** The section's base stylesheet (layout, navigation, badges); each module adds its own CSS. */
export const BASE_CSS = `
main.wide { max-width: 80rem; }
.k-skip { position: absolute; left: -999px; } .k-skip:focus { left: 1rem; top: .5rem; z-index: 2; background: var(--card); padding: .3rem .6rem; }
.k-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
.k-nav { display: flex; gap: .8rem; flex-wrap: wrap; margin: 0 0 .6rem; font-size: .95rem; }
.k-nav a { color: var(--muted); text-decoration: none; } .k-nav a[aria-current="page"] { color: var(--fg); font-weight: 600; }
.k-search { display: flex; gap: .5rem; margin: 0 0 1rem; } .k-search input[type=search] { flex: 1; min-width: 0; font: inherit;
  border-radius: 8px; border: 1px solid var(--line); background: var(--card); color: var(--fg); padding: .5rem .8rem; }
.k-layout { display: block; } .k-main:focus { outline: none; }
@media (min-width: 60rem) { .k-layout.k-with-aside { display: grid; grid-template-columns: minmax(0, 3fr) minmax(0, 2fr); gap: 1.2rem; }
  .k-aside { position: sticky; top: 4rem; align-self: start; max-height: calc(100vh - 5rem); overflow-y: auto; } }
.k-aside { border-top: 1px solid var(--line); margin-top: 1rem; padding-top: .6rem; }
@media (min-width: 60rem) { .k-aside { border-top: 0; margin-top: 0; padding-top: 0; } }
.k-badge { display: inline-block; font-size: .75rem; line-height: 1.2; padding: .1rem .4rem; border-radius: 999px; border: 1px solid var(--line);
  color: var(--muted); margin-right: .3rem; vertical-align: middle; }
.k-badge.k-ok { border-color: var(--ok); color: var(--ok); } .k-badge.k-err { border-color: var(--err); color: var(--err); }
.k-badge.k-warn { border-color: #b7791f; color: #b7791f; } .k-badge.k-info { border-color: var(--accent); color: var(--accent); }
.k-empty p { margin: .3rem 0 0; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
`;

/**
 * The section's base script: `/` focuses the search box; `j`/`k` move between result links marked `data-k-item`, and
 * Enter follows the focused one (native). Nothing is rendered from content.
 */
export const BASE_JS = `
document.addEventListener('keydown', function (e) {
  var t = e.target, typing = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
  if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === '/') { var s = document.querySelector('[data-k-search]'); if (s) { e.preventDefault(); s.focus(); s.select(); } return; }
  if (e.key !== 'j' && e.key !== 'k') return;
  var items = Array.prototype.slice.call(document.querySelectorAll('[data-k-item]'));
  if (!items.length) return;
  var i = items.indexOf(document.activeElement);
  i = e.key === 'j' ? Math.min(items.length - 1, i + 1) : Math.max(0, i < 0 ? 0 : i - 1);
  e.preventDefault(); items[i].focus();
});
`;
