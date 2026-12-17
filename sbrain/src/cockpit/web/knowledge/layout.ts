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

export type SubNav = 'home' | 'ask' | 'people' | 'journal' | 'search' | 'browse' | 'timeline' | 'recall' | 'feedback' | null;

/** Ends the part of a section page that the cockpit's shell takes out of the page (the skip link and the navigation). */
const CHROME_END = '<!--k-chrome-->';

/**
 * A section page's body split for the shell: `nav` (the skip link and the section's navigation, shown under the
 * Knowledge entry) and the rest. The marker is the first thing this code writes, before any stored text.
 */
export function splitChrome(body: string): { nav: string | null; body: string } {
  const at = body.indexOf(CHROME_END);
  return at < 0 ? { nav: null, body } : { nav: body.slice(0, at), body: body.slice(at + CHROME_END.length) };
}

/**
 * The section's own navigation and the global search box (`/` focuses it from anywhere in the section). `search`
 * false: no box (the conversation, whose own field is the page).
 */
export function knowledgeChrome(current: SubNav, state: State, search = true): string {
  const items: [SubNav, string, Record<string, string | null>, string][] = [['home', '/knowledge', {}, 'Overview'],
    ['ask', '/knowledge/ask', {}, 'Conversation'],
    ['people', '/knowledge/browse', { kind: 'person' }, 'People'],
    ['journal', '/knowledge/browse', { kind: 'journal' }, 'Journal'],
    ['timeline', '/knowledge/timeline', {}, 'Timeline'], ['browse', '/knowledge/browse', { kind: null }, 'Library'],
    ['search', '/knowledge/search', {}, 'Search'], ['recall', '/knowledge/recall', {}, 'Recall inspector'],
    ['feedback', '/knowledge/feedback', {}, 'Feedback']];
  const nav = `<nav class="k-nav" aria-label="Knowledge">${items.map(([k, base, params, label]) =>
    a(href(base, params, state), label, current === k ? 'aria-current="page"' : '')).join('')}</nav>`;
  const box = `<form class="k-search" method="get" action="/knowledge/search" role="search">
<label class="k-sr" for="k-q">Search memory</label><input id="k-q" type="search" name="q" value="${esc(state.q ?? '')}"
 placeholder="Search people, projects, decisions, records…" autocomplete="off" data-k-search>${hiddenState(state, ['q', 'offset'])}
<kbd aria-hidden="true">/</kbd><button type="submit">Search</button></form>`;
  return `<a class="k-skip" href="#k-main">Skip to content</a>${nav}${CHROME_END}${search ? box : ''}`;
}

/** The body of a section page: chrome, then the main column and an optional aside (a citation opened alongside). */
export function knowledgeBody(current: SubNav, state: State, main: string, aside: string | null = null, search = true): string {
  return `${knowledgeChrome(current, state, search)}<div class="k-layout${aside ? ' k-with-aside' : ''}">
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
/* ── the Knowledge section ── */
.sections > a.k-skip { position: absolute; left: -999rem; min-height: 0; padding: .4rem .7rem; counter-increment: none; background: var(--accent);
  color: var(--accent-ink); font: 600 .8rem/1 var(--mono); z-index: 30; }
.sections > a.k-skip::before, .sections > a.k-skip::after { content: none; }
.sections > a.k-skip:focus { left: .75rem; top: .75rem; }
.k-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }

/* its own navigation: a branch under the Knowledge entry on desktop, a strip under the top bar on a phone */
.k-nav { display: flex; flex-direction: column; margin: .3rem 0 .55rem 1.1rem; border-left: 1px solid var(--line-2); }
.k-nav a { position: relative; padding: .4rem .55rem .4rem .95rem; text-decoration: none; color: var(--fg-3); font: 500 .86rem/1.2 var(--sans); }
.k-nav a:hover { color: var(--fg); }
.k-nav a[aria-current="page"] { color: var(--fg); }
.k-nav a[aria-current="page"]::before { content: ""; position: absolute; left: -1px; top: .3rem; bottom: .3rem; width: 1px; background: var(--accent); }
@media (max-width: 63.99rem) {
  .k-nav { position: fixed; z-index: 19; inset: calc(var(--bar) + env(safe-area-inset-top)) 0 auto 0; flex-direction: row; gap: 0; margin: 0; padding: 0 .55rem;
    height: 2.6rem; border: 0; border-bottom: 1px solid var(--line); background: var(--bg); overflow-x: auto; scrollbar-width: none;
    -webkit-overflow-scrolling: touch; }
  .k-nav::-webkit-scrollbar { display: none; }
  .k-nav a { display: flex; align-items: center; padding: 0 .65rem; white-space: nowrap; font: 500 .75rem/1 var(--mono); letter-spacing: .07em;
    text-transform: uppercase; }
  .k-nav a[aria-current="page"]::before { left: .65rem; right: .65rem; top: auto; bottom: -1px; width: auto; height: 1px; }
  body:has(.k-nav) main { padding-top: calc(var(--bar) + env(safe-area-inset-top) + 2.6rem + 1.2rem); }
}

/* the search bar: one field, the key that focuses it, the button */
.k-search { display: flex; align-items: center; gap: .5rem; max-width: 68rem; margin: 0 0 2.2rem; padding: 0 .4rem 0 2.5rem; border: 1px solid var(--line-2);
  background: var(--bg-1) url(/i/search.svg) no-repeat .8rem center / 1.05rem; transition: border-color .12s, box-shadow .12s; }
.k-search:hover { border-color: var(--tick); }
.k-search:focus-within { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }
.k-search input[type=search] { flex: 1; min-width: 0; min-height: 2.9rem; padding: 0; border: 0; background: transparent; font-size: 1rem; box-shadow: none; }
.k-search input[type=search]::-webkit-search-cancel-button { -webkit-appearance: none; appearance: none; }
.k-search button { min-height: 2.1rem; }
.k-search:focus-within kbd { visibility: hidden; }
@media (max-width: 40rem) { .k-search kbd { display: none; } .k-search { margin-bottom: 1.6rem; } }

.k-layout { display: block; } .k-main:focus { outline: none; }
.k-layout:not(.k-with-aside) .k-main { max-width: 68rem; }
.k-aside { position: relative; margin-top: 2rem; padding: 1.05rem 1.15rem 1.2rem; border: 1px solid var(--line-2); background: var(--bg-1); }
.k-aside::before { content: ""; position: absolute; inset: -1px; border: 1px solid var(--accent); pointer-events: none;
  --c: linear-gradient(#000 0 0); --s: 9px 9px no-repeat;
  -webkit-mask: var(--c) top left / var(--s), var(--c) top right / var(--s), var(--c) bottom left / var(--s), var(--c) bottom right / var(--s);
  mask: var(--c) top left / var(--s), var(--c) top right / var(--s), var(--c) bottom left / var(--s), var(--c) bottom right / var(--s); }
.k-aside h2 { margin-top: 1.1rem; } .k-aside h3 { margin-top: 1.25rem; }
.k-aside .k-quote { background: var(--bg-2); }
@media (min-width: 64rem) { .k-layout.k-with-aside { display: grid; grid-template-columns: minmax(0, 3fr) minmax(19rem, 2fr); gap: 2rem; align-items: start; }
  .k-aside { position: sticky; top: 1.5rem; margin-top: 0; max-height: calc(100vh - 3rem); overflow-y: auto; } }

/* state labels */
.k-badge { display: inline-block; margin-right: .4rem; padding: .14rem .4rem; border: 1px solid var(--line-2); border-radius: 2px;
  font: 500 .7rem/1.3 var(--mono); letter-spacing: .07em; text-transform: uppercase; color: var(--fg-2); white-space: nowrap; vertical-align: .1em; }
.k-badge.k-info { color: var(--fg); border-color: var(--tick); }
.k-badge.k-ok { color: var(--ok); border-color: color-mix(in srgb, var(--ok) 40%, transparent); background: var(--ok-soft); }
.k-badge.k-warn { color: var(--warn); border-color: color-mix(in srgb, var(--warn) 40%, transparent); background: var(--warn-soft); }
.k-badge.k-err { color: var(--err); border-color: color-mix(in srgb, var(--err) 45%, transparent); background: var(--err-soft); }
.k-badge.k-muted { color: var(--fg-3); border-color: var(--line-2); }
h1 .k-badge, h2 .k-badge { vertical-align: middle; }

/* lists of entries: one hairline row each; j and k walk the marked links */
.k-list { list-style: none; margin: 0 0 1.2rem; padding: 0; border-top: 1px solid var(--line); }
.k-list > li { padding: .6rem .5rem .62rem .1rem; border-bottom: 1px solid var(--line); overflow-wrap: anywhere; transition: background-color .12s; }
.k-list > li:has(> a[data-k-item]:focus-visible), .k-list > li:has(> a[data-k-item]):hover { background: var(--bg-1); box-shadow: inset 2px 0 0 var(--accent);
  padding-left: .7rem; }
.k-list > li { transition: padding-left .14s var(--ease), background-color .12s; }
.k-list a[data-k-item] { font-weight: 500; text-decoration: none; }
.k-list a[data-k-item]:focus-visible { outline: none; color: var(--accent); }
.k-list a[data-k-item] code { color: inherit; }
h3 + .k-list, h2 + .k-list { margin-top: 0; }
.item .k-list:last-child { margin-bottom: 0; } .item .k-list > li:last-child { border-bottom: 0; }

/* facts: label and value, dotted like a spec sheet */
.k-kv, .k-facts, .k-fb-dl, .k-ri-inputs { display: grid; grid-template-columns: minmax(5.5rem, max-content) minmax(0, 1fr); margin: .8rem 0 1.2rem; font-size: .875rem; }
.k-kv dt, .k-facts dt, .k-fb-dl dt, .k-ri-inputs dt { padding: .42rem 1.2rem .42rem 0; border-bottom: 1px dotted var(--line-2); font: 500 .72rem/1.7 var(--mono);
  letter-spacing: .08em; text-transform: uppercase; color: var(--fg-3); }
.k-kv dd, .k-facts dd, .k-fb-dl dd, .k-ri-inputs dd { margin: 0; padding: .42rem 0; border-bottom: 1px dotted var(--line-2); overflow-wrap: anywhere; min-width: 0; }

/* stored wording, and what is gone */
.k-quote { margin: .6rem 0 1rem; padding: .85rem 1rem; border-left: 2px solid var(--accent); background: var(--bg-1); font-size: 1rem; line-height: 1.55;
  overflow-wrap: anywhere; }
.k-gone { margin: .6rem 0 1rem; padding: .8rem 1rem; border: 1px dashed color-mix(in srgb, var(--err) 55%, transparent); color: var(--err);
  background: repeating-linear-gradient(135deg, transparent 0 9px, var(--err-soft) 9px 10px); font-size: .875rem; }
.k-raw, .k-ri-block, .k-diff, .k-fb-section { margin: .6rem 0 1.2rem; padding: 1rem 1.1rem; border: 1px solid var(--line); background: var(--bg-1);
  font: 400 .86rem/1.6 var(--mono); white-space: pre-wrap; overflow-wrap: anywhere; }
.k-empty { padding: 1.6rem 1.3rem; } .k-empty strong { display: block; margin-bottom: .3rem; font: 600 1rem/1.3 var(--sans); }
.k-empty p { margin: 0; max-width: 46rem; }
.k-main > p.meta { max-width: 56rem; }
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
