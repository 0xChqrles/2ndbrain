// The web cockpit's design system (INTERFACE.md §11.1, "Look"): one stylesheet, no build step, no remote resource and
// no inline style (CSP `default-src 'self'`). The direction is an instrument: a near-black ground, hairlines, short
// labels, corner ticks on panels and one signal colour kept for what is current, live or about to act. The light
// scheme is the same drawing on paper. Fonts are the device's own, in three voices (D-416): the sans for the
// interface, the serif for what is remembered or quoted, the monospace for ids, times and labels. Text is sized for
// reading: a 17px root, no label under 11px.
//
//   tokens      colours, type and spacing, dark by default and light under prefers-color-scheme
//   base        elements: text, links, forms, tables, code
//   shell       the rail (desktop) or the top bar and tab bar (phone), the system state, the page column
//   components  page head, panels, rows, chips, notices, the review card, the transcript, the control panels
//
// The Knowledge section adds its own rules on top (knowledge/layout.ts and each view's module).

/** The navigation icons and the select chevron, served as files so a stylesheet may use them (`img-src 'self'`). */
const svg = (body: string, stroke = '#000'): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="${stroke}" stroke-width="1.6" `
  + `stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;

export const ICONS: Readonly<Record<string, string>> = {
  inbox: svg('<path d="M3.5 13.5 6 5.5h12l2.5 8v4a1.5 1.5 0 0 1-1.5 1.5H5a1.5 1.5 0 0 1-1.5-1.5z"/><path d="M3.5 13.5h4.8l1.2 2.5h5l1.2-2.5h4.8"/>'),
  threads: svg('<path d="M20 11.5a8 8 0 0 1-11.7 7.1L4 20l1.3-4.1A8 8 0 1 1 20 11.5z"/><path d="M9 10.5h6M9 13.5h3.5"/>'),
  knowledge: svg('<circle cx="12" cy="12" r="2.2"/><ellipse cx="12" cy="12" rx="9" ry="3.8"/><ellipse cx="12" cy="12" rx="9" ry="3.8" transform="rotate(60 12 12)"/><ellipse cx="12" cy="12" rx="9" ry="3.8" transform="rotate(120 12 12)"/>'),
  quick: svg('<path d="M13.2 3 5.5 13.4h5.8L10.4 21l8.1-10.6h-5.9z"/>'),
  controls: svg('<path d="M4 7h9M17.5 7H20M4 17h2.5M11 17h9"/><circle cx="15.2" cy="7" r="2.2"/><circle cx="8.8" cy="17" r="2.2"/>'),
  chevron: svg('<path d="m7 10 5 5 5-5"/>', '#8b9093'),
  search: svg('<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/>', '#8b9093'),
};

export const DESIGN_CSS = `
/* ── tokens ── */
:root { color-scheme: dark;
  --bg: #08090a; --bg-1: #0d0f10; --bg-2: #131617; --bg-3: #1b1f21; --dot: #15181a;
  --line: #1c2022; --line-2: #2a2f32; --tick: #5b6268;
  --fg: #f1f0ea; --fg-2: #bcbfbd; --fg-3: #8d9396;
  --accent: #ff5b1f; --accent-ink: #0a0a0a; --accent-soft: rgba(255, 91, 31, .13);
  --ok: #52dcc6; --ok-soft: rgba(82, 220, 198, .11); --warn: #e7d24b; --warn-soft: rgba(231, 210, 75, .1);
  --err: #ff4560; --err-soft: rgba(255, 69, 96, .11);
  --sans: -apple-system, BlinkMacSystemFont, "SF Pro Text", Inter, "Helvetica Neue", "Segoe UI", system-ui, sans-serif;
  --serif: ui-serif, "New York", "Iowan Old Style", "Palatino Linotype", Charter, Georgia, serif;
  --mono: ui-monospace, "SF Mono", "JetBrains Mono", "Geist Mono", Menlo, Consolas, monospace;
  --rail: 15rem; --bar: 3.25rem; --tabs: 3.75rem; --pad: 1.15rem; --ease: cubic-bezier(.2, .7, .2, 1); }
@media (prefers-color-scheme: light) { :root { color-scheme: light;
  --bg: #f3f2ed; --bg-1: #faf9f5; --bg-2: #ecebe5; --bg-3: #e2e0d8; --dot: #e3e1d9;
  --line: #dddbd2; --line-2: #c9c6bb; --tick: #77746b;
  --fg: #141413; --fg-2: #4a4843; --fg-3: #716e66;
  --accent: #e2430a; --accent-ink: #fffdf8; --accent-soft: rgba(226, 67, 10, .09);
  --ok: #08806c; --ok-soft: rgba(8, 128, 108, .09); --warn: #8f6f00; --warn-soft: rgba(143, 111, 0, .09);
  --err: #c81d3c; --err-soft: rgba(200, 29, 60, .08); } }

/* ── base ── */
*, *::before, *::after { box-sizing: border-box; }
html { font-size: 106.25%; -webkit-text-size-adjust: 100%; text-size-adjust: 100%; scroll-padding-top: 5rem; }
body { margin: 0; min-height: 100vh; min-height: 100dvh; background: var(--bg); color: var(--fg);
  font: 400 .9375rem/1.6 var(--sans); -webkit-font-smoothing: antialiased; text-rendering: optimizeLegibility;
  font-feature-settings: "ss01", "cv11"; -webkit-tap-highlight-color: transparent; }
::selection { background: var(--accent); color: var(--accent-ink); }
h1, h2, h3, h4, p, ul, ol, dl, figure, blockquote, pre { margin: 0; }
h1 { font: 600 1.85rem/1.08 var(--sans); letter-spacing: -.028em; margin: 0 0 .9rem; text-wrap: balance; overflow-wrap: anywhere; }
h1 .meta, h1 > span { font: inherit; letter-spacing: inherit; color: var(--fg-3); }
h2 { display: flex; align-items: center; gap: .7rem; margin: 2.6rem 0 1rem; font: 600 .8rem/1.3 var(--sans);
  letter-spacing: .08em; text-transform: uppercase; color: var(--fg); }
h2::after { content: ""; flex: 1; min-width: 1.5rem; height: 1px; background: var(--line); }
h2 .meta, h2 .n { font: 400 .86rem/1.3 var(--sans); letter-spacing: 0; color: var(--fg-3); text-transform: none; }
h2 .n { color: var(--accent); }
h3 { margin: 1.5rem 0 .5rem; font: 600 .86rem/1.3 var(--sans); color: var(--fg-2); letter-spacing: 0; }
h3 .meta { font-weight: 400; }
p { margin: 0 0 .7rem; } p:last-child { margin-bottom: 0; }
a { color: inherit; text-decoration: underline; text-decoration-color: var(--tick); text-decoration-thickness: 1px;
  text-underline-offset: .2em; transition: color .12s, text-decoration-color .12s; }
a:hover { color: var(--accent); text-decoration-color: currentColor; }
strong, b { font-weight: 600; }
code, kbd, pre, samp { font-family: var(--mono); }
code { font-size: .86em; color: var(--fg-2); overflow-wrap: anywhere; }
kbd { display: inline-block; min-width: 1.35rem; padding: .05rem .3rem; border: 1px solid var(--line-2); border-bottom-width: 2px;
  border-radius: 3px; background: var(--bg-2); color: var(--fg-2); font-size: .78rem; line-height: 1.3; text-align: center; }
pre { font-size: .86rem; line-height: 1.55; white-space: pre-wrap; overflow-wrap: anywhere; }
hr { border: 0; border-top: 1px solid var(--line); margin: 1.5rem 0; }
:focus { outline: none; }
:focus-visible { outline: 1px solid var(--accent); outline-offset: 2px; }
.meta { color: var(--fg-3); font-size: .86rem; line-height: 1.5; }
.meta a { color: var(--fg-2); } .meta a:hover { color: var(--accent); }
.meta code { color: inherit; }

/* forms */
form { margin: 0; } form.inline { display: inline; }
button, select, input[type=text], input[type=search], input[type=date], textarea { font: inherit; color: var(--fg); margin: 0;
  border: 1px solid var(--line-2); border-radius: 3px; background: var(--bg-1); min-height: 2.5rem; padding: .45rem .75rem;
  transition: border-color .12s, background-color .12s, color .12s, box-shadow .12s; }
input[type=text], input[type=search], input[type=date], textarea, select { -webkit-appearance: none; appearance: none; max-width: 100%; }
input::placeholder, textarea::placeholder { color: var(--fg-3); opacity: 1; }
input:hover, textarea:hover, select:hover { border-color: var(--tick); }
input:focus-visible, textarea:focus-visible, select:focus-visible { outline: none; border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--accent-soft); }
textarea { display: block; width: 100%; min-height: 6.5rem; padding: .7rem .8rem; line-height: 1.5; resize: vertical; }
select { padding-right: 2rem; background-image: url(/i/chevron.svg); background-repeat: no-repeat; background-position: right .45rem center;
  background-size: 1.1rem; cursor: pointer; font: 500 .82rem/1.2 var(--mono); }
input[type=date] { font: 500 .82rem/1.2 var(--mono); min-height: 2.1rem; padding: .3rem .5rem; }
input[type=radio], input[type=checkbox] { accent-color: var(--accent); margin: 0 .35rem 0 0; }
label { font-size: .86rem; color: var(--fg-2); }
button { display: inline-flex; align-items: center; justify-content: center; gap: .45rem; cursor: pointer; background: var(--bg-2);
  font: 500 .82rem/1 var(--mono); letter-spacing: .02em; white-space: nowrap; user-select: none; -webkit-user-select: none; }
button:hover { border-color: var(--tick); background: var(--bg-3); }
button:active { transform: translateY(1px); }
button.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); font-weight: 600; }
button.primary:hover { filter: brightness(1.08); }
button.danger { color: var(--err); border-color: color-mix(in srgb, var(--err) 45%, transparent); background: transparent; }
button.danger:hover { background: var(--err-soft); border-color: var(--err); }
button.quiet { background: transparent; border-color: transparent; color: var(--fg-3); padding-inline: .4rem; }
button.quiet:hover { color: var(--fg); background: var(--bg-2); }
button[aria-pressed=true] { border-color: var(--accent); color: var(--accent); background: var(--accent-soft); }
.buttons { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; margin-top: .75rem; }
p.buttons a { display: inline-flex; align-items: center; min-height: 2.25rem; padding: 0 .75rem; border: 1px solid var(--line-2);
  border-radius: 3px; background: var(--bg-2); font: 500 .82rem/1 var(--mono); text-decoration: none; }
p.buttons a:hover { border-color: var(--tick); color: var(--fg); background: var(--bg-3); }

/* tables */
table { width: 100%; border-collapse: collapse; font-size: .875rem; }
th { text-align: left; padding: .5rem .75rem .5rem 0; border-bottom: 1px solid var(--line-2); font: 500 .75rem/1.3 var(--mono);
  letter-spacing: .08em; text-transform: uppercase; color: var(--fg-3); white-space: nowrap; }
td { padding: .6rem .75rem .6rem 0; border-bottom: 1px solid var(--line); vertical-align: top; }
tbody tr:hover td { background: var(--bg-1); }

/* ── shell ── */
.rail { position: fixed; inset: 0 auto 0 0; z-index: 20; width: var(--rail); display: flex; flex-direction: column;
  padding: 1.35rem .85rem 1rem; border-right: 1px solid var(--line); background: var(--bg); overflow-y: auto; }
.brand { display: flex; align-items: center; gap: .65rem; padding: 0 .55rem; margin: 0 0 1.75rem; text-decoration: none;
  font: 600 .95rem/1 var(--sans); letter-spacing: -.01em; color: var(--fg); }
.brand:hover { color: var(--fg); }
.mark { position: relative; flex: none; width: 1.15rem; height: 1.15rem; border: 1.5px solid currentColor; border-radius: 50%; }
.mark::before { content: ""; position: absolute; inset: 0; margin: auto; width: .3rem; height: .3rem; border-radius: 50%; background: var(--accent); }
.mark::after { content: ""; position: absolute; left: 50%; top: -.26rem; width: .32rem; height: .32rem; margin-left: -.16rem; border-radius: 50%;
  background: var(--bg); border: 1.5px solid currentColor; transform-origin: 50% .835rem; animation: orbit 14s linear infinite; }
@keyframes orbit { to { transform: rotate(360deg); } }
.sections { display: flex; flex-direction: column; gap: 1px; counter-reset: nav; }
.sections > a { counter-increment: nav; position: relative; display: flex; align-items: center; gap: .7rem; min-height: 2.35rem;
  padding: 0 .55rem; border-radius: 3px; text-decoration: none; color: var(--fg-2); font: 500 .875rem/1 var(--sans); }
.sections > a::before { content: ""; flex: none; width: 1.15rem; height: 1.15rem; background: currentColor;
  -webkit-mask: var(--icon) center / contain no-repeat; mask: var(--icon) center / contain no-repeat; }
.sections > a[href="/"] { --icon: url(/i/inbox.svg); } .sections > a[href="/threads"] { --icon: url(/i/threads.svg); }
.sections > a[href="/knowledge"] { --icon: url(/i/knowledge.svg); } .sections > a[href="/controls"] { --icon: url(/i/controls.svg); }
.sections > a::after { content: "0" counter(nav); margin-left: auto; font: 500 .7rem/1 var(--mono); letter-spacing: .06em; color: var(--fg-3); }
.sections > a[data-n]::after { content: attr(data-n); min-width: 1.2rem; padding: .22rem .3rem; border-radius: 2px; background: var(--accent);
  color: var(--accent-ink); font-weight: 700; text-align: center; letter-spacing: 0; }
.sections > a:hover { color: var(--fg); background: var(--bg-2); }
.sections > a[aria-current="page"] { color: var(--fg); background: var(--bg-2); }
.sections > a[aria-current="page"]::before { color: var(--accent); background: var(--accent); }
.sys { margin-top: auto; display: grid; grid-template-columns: auto 1fr; align-items: center; gap: .3rem .6rem; padding: .85rem .55rem 0;
  border-top: 1px solid var(--line); text-decoration: none; font: 500 .75rem/1.3 var(--mono); letter-spacing: .07em;
  text-transform: uppercase; color: var(--fg-3); }
.sys:hover { color: var(--fg-2); }
.sys b { color: var(--fg); font-weight: 600; }
.sys .led { grid-row: 1; }
.sys-state { color: var(--fg); }
.sys-row { grid-column: 1 / -1; display: flex; justify-content: space-between; gap: .5rem; }
.led { display: inline-block; flex: none; width: .5rem; height: .5rem; border-radius: 50%; background: var(--ok);
  box-shadow: 0 0 0 3px var(--ok-soft); animation: pulse 2.6s ease-in-out infinite; }
@keyframes pulse { 50% { box-shadow: 0 0 0 6px transparent; } }
[data-state="halted"] .led, .led.err { background: var(--err); box-shadow: 0 0 0 3px var(--err-soft); animation: blink 1s steps(2, jump-none) infinite; }
[data-state="halted"] .sys-state { color: var(--err); }
[data-state="focus"] .led, .led.warn { background: var(--warn); box-shadow: 0 0 0 3px var(--warn-soft); animation: none; }
@keyframes blink { 50% { opacity: .25; } }
body[data-state="halted"] .mark::after { animation: none; border-color: var(--err); }
body[data-state="halted"] .mark::before { background: var(--err); }

main { margin-left: var(--rail); padding: 2.6rem 3.25rem 5rem; max-width: calc(var(--rail) + 54rem);
  min-height: 100vh; min-height: 100dvh; }
main.wide { max-width: none; }
main > * { max-width: 100%; }
body.bare main { margin: 0 auto; max-width: 30rem; padding: 18vh 1.5rem 4rem; }
body.bare h1 { font-size: 1.6rem; }
body.bare .brand { padding: 0; margin-bottom: 2.5rem; }

@media (max-width: 63.99rem) {
  .rail { inset: 0 0 auto 0; width: auto; height: calc(var(--bar) + env(safe-area-inset-top)); flex-direction: row; align-items: center;
    padding: env(safe-area-inset-top) 1rem 0; border-right: 0; border-bottom: 1px solid var(--line); overflow: visible; }
  .brand { margin: 0; padding: 0; }
  .sections { position: fixed; inset: auto 0 0 0; z-index: 20; flex-direction: row; gap: 0; height: calc(var(--tabs) + env(safe-area-inset-bottom));
    padding: 0 .4rem env(safe-area-inset-bottom); background: var(--bg); border-top: 1px solid var(--line); }
  .sections > a { flex: 1; flex-direction: column; justify-content: center; gap: .32rem; min-height: 0; padding: 0; border-radius: 0;
    font: 500 .7rem/1 var(--mono); letter-spacing: .07em; text-transform: uppercase; color: var(--fg-3); }
  .sections > a::before { width: 1.35rem; height: 1.35rem; }
  .sections > a::after { display: none; }
  .sections > a[data-n]::after { display: block; position: absolute; top: .45rem; left: calc(50% + .45rem); margin: 0; font-size: .69rem; }
  .sections > a:hover, .sections > a[aria-current="page"] { background: transparent; }
  .sections > a[aria-current="page"] { color: var(--fg); box-shadow: inset 0 1px 0 var(--accent); }
  .sys { margin: 0 0 0 auto; padding: 0; border: 0; display: flex; gap: .5rem; }
  .sys-row { display: none; }
  main, main.wide { margin: 0; max-width: none; padding: calc(var(--bar) + env(safe-area-inset-top) + 1.4rem) var(--pad)
    calc(var(--tabs) + env(safe-area-inset-bottom) + 2.5rem); }
  h1 { font-size: 1.55rem; }
  html { scroll-padding-top: 7.5rem; }
}

/* ── components ── */
.eyebrow, .label { display: block; margin: 0 0 .55rem; font: 500 .75rem/1.3 var(--mono); letter-spacing: .09em; text-transform: uppercase;
  color: var(--fg-3); }
.eyebrow b { color: var(--accent); font-weight: 500; }
.lede { max-width: 44rem; color: var(--fg-2); font-size: 1rem; line-height: 1.5; margin: -.25rem 0 1.25rem; }
.ph { margin: 0 0 1.6rem; }
.ph h1 { margin-bottom: .55rem; }
.ph-row { display: flex; align-items: flex-end; justify-content: space-between; gap: 1rem; flex-wrap: wrap; }

/* a panel: a hairline frame with corner ticks */
.item { position: relative; margin: 0 0 .85rem; padding: 1.05rem 1.15rem; border: 1px solid var(--line); background: var(--bg-1); }
.item::before { content: ""; position: absolute; inset: -1px; border: 1px solid var(--tick); pointer-events: none;
  --c: linear-gradient(#000 0 0); --s: 7px 7px no-repeat;
  -webkit-mask: var(--c) top left / var(--s), var(--c) top right / var(--s), var(--c) bottom left / var(--s), var(--c) bottom right / var(--s);
  mask: var(--c) top left / var(--s), var(--c) top right / var(--s), var(--c) bottom left / var(--s), var(--c) bottom right / var(--s); }
.item > h2:first-child, .item > h3:first-child { margin-top: 0; }
.item > a:first-child { font-weight: 600; text-decoration: none; }

/* rows: a list where each line is one thing */
.rows { list-style: none; margin: 0 0 1rem; padding: 0; border-top: 1px solid var(--line); }
.rows > li { display: grid; grid-template-columns: 8.5rem minmax(0, 1fr) auto; gap: .2rem 1rem; align-items: baseline; padding: .7rem 0;
  border-bottom: 1px solid var(--line); }
.row-k { font: 500 .75rem/1.5 var(--mono); letter-spacing: .06em; text-transform: uppercase; color: var(--fg-3); }
.row-k b { color: var(--fg-2); font-weight: 500; }
.row-v { min-width: 0; overflow-wrap: anywhere; }
.row-v a { text-decoration: none; } .row-v a:hover { text-decoration: underline; }
.row-m { font: 500 .75rem/1.5 var(--mono); letter-spacing: .04em; color: var(--fg-3); white-space: nowrap; text-align: right; }
@media (max-width: 40rem) { .rows > li { grid-template-columns: minmax(0, 1fr); } .rows .row-m { text-align: left; white-space: normal; } }

/* chips */
.chip { display: inline-flex; align-items: center; gap: .35rem; padding: .16rem .42rem; border: 1px solid var(--line-2); border-radius: 2px;
  font: 500 .7rem/1.3 var(--mono); letter-spacing: .07em; text-transform: uppercase; color: var(--fg-2); white-space: nowrap; vertical-align: middle; }
.chip.ok { color: var(--ok); border-color: color-mix(in srgb, var(--ok) 40%, transparent); background: var(--ok-soft); }
.chip.warn { color: var(--warn); border-color: color-mix(in srgb, var(--warn) 40%, transparent); background: var(--warn-soft); }
.chip.err { color: var(--err); border-color: color-mix(in srgb, var(--err) 45%, transparent); background: var(--err-soft); }
.chip.hot { color: var(--accent); border-color: color-mix(in srgb, var(--accent) 45%, transparent); background: var(--accent-soft); }

/* notices */
.notice { display: flex; align-items: baseline; gap: .7rem; margin: 0 0 1.4rem; padding: .7rem .9rem; border: 1px solid var(--line-2);
  border-left-width: 2px; background: var(--bg-1); font-size: .875rem; }
.notice::before { content: "OK"; flex: none; font: 600 .7rem/1.6 var(--mono); letter-spacing: .1em; }
.notice.ok { border-left-color: var(--ok); } .notice.ok::before { color: var(--ok); }
.notice.error { border-left-color: var(--err); background: var(--err-soft); } .notice.error::before { content: "ERR"; color: var(--err); }
.empty { padding: 2.2rem 1.15rem; text-align: center; color: var(--fg-3); }
.empty strong { display: block; color: var(--fg-2); font-weight: 500; margin-bottom: .2rem; }

/* stat readouts */
.stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(8.5rem, 1fr)); gap: 0; margin: 0 0 1.5rem; border: 1px solid var(--line);
  background: var(--bg-1); }
.stat { padding: .85rem 1rem .9rem; border-right: 1px solid var(--line); min-width: 0; }
.stat:last-child { border-right: 0; }
.stat dt { font: 500 .7rem/1.3 var(--mono); letter-spacing: .09em; text-transform: uppercase; color: var(--fg-3); margin: 0 0 .5rem; }
.stat dd { margin: 0; font: 400 1.7rem/1 var(--mono); letter-spacing: -.04em; font-variant-numeric: tabular-nums; }
.stat dd small { display: block; margin-top: .45rem; font: 400 .78rem/1.35 var(--sans); letter-spacing: 0; color: var(--fg-3); }
.stat dd small a { color: var(--fg-2); }
.stat dd.hot { color: var(--accent); }
@media (max-width: 40rem) { .stats { grid-template-columns: 1fr 1fr; } .stat { border-bottom: 1px solid var(--line); }
  .stat:nth-child(2n) { border-right: 0; } .stat:nth-last-child(-n+2):nth-child(odd), .stat:last-child { border-bottom: 0; } }

/* the review card (a draft waiting for the owner) */
.draft { padding: 0; }
.draft-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: .3rem .9rem; padding: .85rem 1.15rem; border-bottom: 1px solid var(--line); }
.draft-to { font: 600 1.05rem/1.2 var(--sans); letter-spacing: -.01em; }
.draft-to .label { display: inline; margin: 0 .5rem 0 0; }
.draft-head .meta { margin-left: auto; font: 500 .75rem/1.5 var(--mono); letter-spacing: .03em; }
.draft-body { padding: 1rem 1.15rem 1.1rem; }
.draft-why { margin: 0 0 .8rem; }
.quoted { margin: 0 0 1rem; padding: .1rem 0 .1rem .85rem; border-left: 1px solid var(--line-2); color: var(--fg-2); font-size: .875rem; }
.quoted .label { margin-bottom: .25rem; }
pre.card { font: 400 1rem/1.55 var(--sans); white-space: pre-wrap; overflow-wrap: anywhere; color: var(--fg); }
.draft-actions { display: flex; flex-wrap: wrap; gap: .5rem; align-items: flex-start; padding: .8rem 1.15rem; border-top: 1px solid var(--line);
  background: var(--bg); }
.draft-actions button { min-width: 5.25rem; }
details.more { order: 1; }
details.more[open] { order: 2; flex: 1 0 100%; }
details.more > summary { display: inline-flex; align-items: center; min-height: 2.5rem; padding: 0 .75rem; border: 1px solid transparent;
  border-radius: 3px; font: 500 .82rem/1 var(--mono); letter-spacing: .02em; color: var(--fg-2); cursor: pointer; list-style: none;
  user-select: none; -webkit-user-select: none; }
details.more > summary::-webkit-details-marker { display: none; }
details.more > summary::before { content: "+"; margin-right: .45rem; color: var(--fg-3); }
details.more[open] > summary::before { content: "\\2212"; color: inherit; }
details.more > summary:hover { color: var(--fg); background: var(--bg-2); }
details.more[open] > summary { color: var(--accent); border-color: color-mix(in srgb, var(--accent) 40%, transparent); background: var(--accent-soft); }
details.more > form { padding-top: .6rem; }
.draft-actions > form { order: 0; }
.writing { display: flex; align-items: center; gap: .7rem; color: var(--fg-2); font-size: .875rem; }
.orb { flex: none; width: 1.05rem; height: 1.05rem; border: 2px dotted var(--accent); border-radius: 50%; animation: orbit 3.2s linear infinite; }

/* conversations */
.composer { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; }
.composer .label { margin: 0 .4rem 0 0; }
@media (max-width: 40rem) { .composer .label { flex-basis: 100%; } .composer select { flex: 1; } }
.threads { list-style: none; margin: 0; padding: 0; border-top: 1px solid var(--line); }
.threads > li { position: relative; display: grid; grid-template-columns: auto minmax(0, 1fr) auto; gap: .15rem .85rem; align-items: baseline;
  padding: .85rem .6rem .9rem .2rem; border-bottom: 1px solid var(--line); transition: background-color .12s; }
.threads > li:hover { background: var(--bg-1); }
.threads .dot { align-self: center; width: .45rem; height: .45rem; border-radius: 50%; border: 1px solid var(--tick); }
.threads .open .dot { background: var(--ok); border-color: var(--ok); box-shadow: 0 0 0 3px var(--ok-soft); }
.threads a { font-weight: 600; text-decoration: none; }
.threads a::after { content: ""; position: absolute; inset: 0; }
.threads .row-m { grid-column: 3; }
.threads .t-meta { grid-column: 2 / -1; font: 500 .75rem/1.5 var(--mono); letter-spacing: .04em; color: var(--fg-3); text-transform: uppercase; }
.threads .t-last { grid-column: 2 / -1; color: var(--fg-2); font-size: .875rem; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;
  overflow: hidden; }

.talk { max-width: 46rem; }
.talk-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 1rem; margin: 0 0 1.5rem; padding-bottom: 1rem;
  border-bottom: 1px solid var(--line); }
.talk-head h1 { margin: 0; }
.msg { margin: 0 0 1.6rem; }
.msg .who { display: flex; align-items: center; gap: .55rem; margin: 0 0 .45rem; font: 500 .75rem/1.3 var(--mono); letter-spacing: .08em;
  text-transform: uppercase; color: var(--fg-3); }
.msg .who b { color: var(--fg); font-weight: 600; }
.msg.agent .who::before { content: ""; width: .4rem; height: .4rem; border-radius: 50%; background: var(--accent); }
.msg.owner { margin-left: auto; max-width: 88%; width: fit-content; }
.msg.owner .who { justify-content: flex-end; }
.msg.owner .body { padding: .7rem .95rem; border: 1px solid var(--line-2); background: var(--bg-2); border-radius: 3px 3px 0 3px; }
.msg .body { font-size: 1rem; line-height: 1.62; overflow-wrap: anywhere; }
.msg .body p { margin: 0 0 .75rem; } .msg .body p:last-child { margin: 0; }
.msg .body ul, .msg .body ol { margin: 0 0 .75rem; padding-left: 1.25rem; } .msg .body li { margin: .2rem 0; }
.msg .body li::marker { color: var(--fg-3); }
.msg .body pre { margin: 0 0 .75rem; padding: .75rem .9rem; border: 1px solid var(--line); background: var(--bg-1); overflow-x: auto; white-space: pre; }
.msg .body pre code { color: var(--fg); font-size: inherit; }
.msg .body code { padding: .08rem .3rem; border: 1px solid var(--line); border-radius: 2px; background: var(--bg-1); color: var(--fg); }
.msg .body pre code { padding: 0; border: 0; background: none; }
.reply { position: sticky; bottom: 1rem; z-index: 5; margin-top: 2rem; padding: .6rem; border: 1px solid var(--line-2); background: var(--bg-1);
  box-shadow: 0 -1.5rem 2rem .5rem var(--bg); }
.reply textarea { min-height: 3.4rem; max-height: 40vh; border: 0; background: transparent; padding: .45rem .5rem; font-size: 1rem; box-shadow: none; }
.reply textarea:focus-visible { box-shadow: none; }
.reply:focus-within { border-color: var(--accent); }
.reply .buttons { margin-top: .35rem; }
.reply .hint { margin-left: auto; font: 500 .7rem/1 var(--mono); letter-spacing: .06em; color: var(--fg-3); text-transform: uppercase; }
@media (max-width: 63.99rem) { .reply { bottom: calc(var(--tabs) + env(safe-area-inset-bottom) + .6rem); } .reply .hint { display: none; } }

/* controls: an instrument panel */
.panels { display: grid; grid-template-columns: repeat(auto-fill, minmax(19rem, 1fr)); gap: .85rem; align-items: stretch; }
.panel { display: flex; flex-direction: column; margin: 0; min-height: 11rem; }
.panel > .label { display: flex; justify-content: space-between; gap: .5rem; margin-bottom: 1rem; }
.panel > .label span { color: var(--fg-3); }
.panel .readout { font: 400 1.7rem/1.05 var(--mono); letter-spacing: -.04em; margin: 0 0 .4rem; text-transform: uppercase; }
.panel .readout.err { color: var(--err); } .panel .readout.ok { color: var(--ok); } .panel .readout.warn { color: var(--warn); }
.panel .meta { margin: 0 0 .9rem; }
.panel form, .panel .foot { margin-top: auto; }
.panel form + form { margin-top: .5rem; }
.panel.wide { grid-column: 1 / -1; min-height: 0; }
.panel.danger { background-image: repeating-linear-gradient(135deg, transparent 0 9px, var(--err-soft) 9px 10px); }
.seg { display: flex; }
.seg button { flex: 1; border-radius: 0; margin-left: -1px; min-width: 0; padding-inline: .4rem; }
.seg button:first-child { border-radius: 3px 0 0 3px; margin-left: 0; } .seg button:last-child { border-radius: 0 3px 3px 0; }
.seg button:hover, .seg button[aria-pressed=true] { position: relative; z-index: 1; }
.field { display: flex; gap: .5rem; } .field input { flex: 1; min-width: 0; }

@media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation: none !important; transition: none !important; } }
@media (prefers-reduced-motion: no-preference) { @view-transition { navigation: auto; }
  ::view-transition-old(root), ::view-transition-new(root) { animation-duration: .14s; } }

@media (max-width: 40rem) { h2 { flex-wrap: wrap; row-gap: .25rem; } h2::after { min-width: 0; } }
/* ── legibility (D-416): sentences are set in the text face at a readable size; the monospace is kept for labels, ids and times ── */
.row-m, .draft-head .meta, .threads .t-meta, .threads .row-m { font: 400 .86rem/1.5 var(--sans); letter-spacing: 0; text-transform: none; color: var(--fg-3); }
.row-v, .msg .body, .draft-body { font-size: 1rem; }
.lede { color: var(--fg-2); font-size: 1.06rem; }
.eyebrow, .label { color: var(--fg-2); letter-spacing: .07em; }
`;
