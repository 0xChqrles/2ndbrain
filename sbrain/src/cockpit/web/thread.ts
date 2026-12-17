// The live thread page (D-434): what the owner sees while an owner turn runs, without a reload that wipes what they
// type. server.ts renders the page; this module holds its live stream, its version, and its script and styles.
//
//   GET /thread/<id>/live?v=<version>   an SSE stream (cookie auth, like every page). `start` when a turn of the thread
//                                       runs in this process (orch/turnlive.ts: its buffer is replayed first, so a
//                                       reconnect loses nothing), then `tool` (the agent's step in plain words) and
//                                       `text` (each text block as it is written), then `done`. `stale` when the
//                                       thread changed since the page's version (a reply, a message from another
//                                       device, a draft card created or decided, the turn failed, the thread ended):
//                                       the page fetches itself again and swaps its view in place. Either ends the
//                                       stream; the page opens the next one with its new version.
//
// The version is read from the database every second (LIVE_POLL_MS) and the live view looked for every 250 ms: an owner
// turn shows as started within a second of its job starting. Without `sbrain serve` (`sbrain cockpit web` alone) there
// is no live view: the stream says `stale` only, and Stop says why it cannot.
//
// The script keeps what the owner types: the composer and the card edit boxes are kept on the device (localStorage)
// until sent, a swap keeps the boxes' text and which ones are open, and a swap waits while the owner types in the view.
// It posts the thread's forms with fetch, so a lost connection keeps the text and says so. A tab back from the
// background, a reconnected network or a phone unlock fetches the page again and reopens the stream; a hidden tab holds
// none. Without JS the forms post as before and a Reload link stands in for the stream.

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Db } from '../../core/db.js';
import { sha256 } from '../../core/hash.js';
import { threadCardStates } from '../../gate/review.js';
import type { LiveEvent, TurnLive } from '../../orch/turnlive.js';

/** How often an open stream reads the thread's version (a draft card, a reply, a failure). */
export const LIVE_POLL_MS = 1_000;
/** How often an open stream looks for a running turn of the thread (process memory: free). */
const ATTACH_MS = 250;
/** A comment line now and then keeps proxies (tailscale serve) and phones from dropping an idle stream. */
const PING_MS = 15_000;

/**
 * What the thread page shows, as a short string: its messages, whether it ended, whether the last owner message's turn
 * failed, and its draft cards with their states. Read before the page's content, so a change in between makes the next
 * poll see a newer version (one more swap, never a missed one).
 */
export async function threadVersion(sql: Db, threadId: string, memo?: Map<string, boolean>): Promise<string> {
  const [t] = await sql<{ seq: number; closed: boolean; last_id: string | null; last_author: string | null }[]>`
    SELECT coalesce(m.seq, 0) AS seq, t.closed_at IS NOT NULL AS closed, m.id::text AS last_id, m.author AS last_author
    FROM threads t LEFT JOIN LATERAL (SELECT id, seq, author FROM messages WHERE thread_id = t.id ORDER BY seq DESC LIMIT 1) m ON true
    WHERE t.id = ${threadId}`;
  if (!t) return 'gone';
  let failed = false;
  if (t.last_author === 'owner' && t.last_id !== null) {
    // A queued or running turn is found on the pending-key index; only an ended one is looked up among all jobs (no
    // index on job_key alone), once per stream (`memo`): it stays ended until a retry queues a new job, found above.
    const key = `thread:${threadId}:turn:${t.last_id}`;
    const [pending] = await sql`SELECT 1 FROM jobs WHERE job_key = ${key} AND status IN ('queued', 'running')`;
    if (!pending) {
      const known = memo?.get(key);
      if (known !== undefined) failed = known;
      else {
        const [j] = await sql<{ status: string }[]>`SELECT status FROM jobs WHERE job_key = ${key} ORDER BY id DESC LIMIT 1`;
        failed = j?.status === 'failed';
        memo?.set(key, failed);
      }
    } else memo?.delete(key);
  }
  const cards = (await threadCardStates(sql, threadId)).map((c) => `${c.draft_id}=${c.review}`).join(',');
  return `${t.seq}.${t.closed ? 1 : 0}${failed ? 1 : 0}.${sha256(cards).toString('hex').slice(0, 12)}`;
}

/** Whether a turn of the thread runs in this process now, and whether the owner stopped it. */
export function turnState(live: TurnLive | null | undefined, threadId: string): { running: boolean; stopping: boolean } {
  if (!live) return { running: false, stopping: false };
  const unsub = live.subscribe(threadId, () => {});
  unsub?.();
  return { running: unsub !== null, stopping: live.stopped(threadId) };
}

/** The `/thread/<id>/live` stream (see the header). The caller checked the device and that the thread exists. */
export function liveStream(o: { sql: Db; live: TurnLive | null | undefined; headers: Readonly<Record<string, string>>; pollMs?: number },
  req: IncomingMessage, res: ServerResponse, threadId: string, since: string | null): void {
  res.writeHead(200, { ...o.headers, 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store',
    'X-Accel-Buffering': 'no' });
  let ended = false;
  let unsub: (() => void) | null = null;
  const timers: NodeJS.Timeout[] = [];
  const finish = (): void => {
    if (ended) return;
    ended = true;
    unsub?.();
    for (const t of timers) clearInterval(t);
    res.end();
  };
  const write = (event: string, data: unknown): void => {
    if (!ended) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  req.on('close', finish);
  res.on('close', finish);
  res.write('retry: 2000\n\n');

  const onEvent = (e: LiveEvent): void => {
    if (e.kind === 'done') {
      write('done', { stopped: e.stopped });
      finish();
    } else if (e.kind === 'tool') write('tool', { label: e.label });
    else write('text', { text: e.text });
  };
  // subscribe() replays the buffer synchronously: held until it says a turn runs, so `start` comes first.
  const attach = (): void => {
    if (ended || unsub !== null || !o.live) return;
    const early: LiveEvent[] = [];
    let ready = false;
    const u = o.live.subscribe(threadId, (e) => { if (ready) onEvent(e); else early.push(e); });
    if (u === null) return;
    unsub = u;
    write('start', { stopping: o.live.stopped(threadId) });
    ready = true;
    for (const e of early) onEvent(e);
  };
  let base = since;
  let checking = false;
  const memo = new Map<string, boolean>();
  const check = async (): Promise<void> => {
    if (ended || checking) return;
    checking = true;
    try {
      const v = await threadVersion(o.sql, threadId, memo);
      if (base === null) base = v;
      else if (v !== base) {
        write('stale', { v });
        finish();
      }
    } catch {
      // the database is away for a moment: the next poll tries again; the live view does not need it
    } finally {
      checking = false;
    }
  };
  attach();
  void check();
  if (ended) return;
  if (o.live) timers.push(setInterval(attach, ATTACH_MS));
  timers.push(setInterval(() => { void check(); }, o.pollMs ?? LIVE_POLL_MS));
  timers.push(setInterval(() => { if (!ended) res.write(': ping\n\n'); }, PING_MS));
}

/** A `back` field of a draft action: only a thread page of this cockpit, else the inbox. */
export function backTo(value: string | null): string {
  const m = /^\/thread\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(value ?? '');
  return m ? `/thread/${m[1]}` : '/';
}

export const THREAD_CSS = `
/* ── the live thread (D-434) ── */
html.js .reload { display: none; }
.turn { margin: 0 0 1.6rem; padding: .9rem 1rem 1rem; border: 1px solid var(--line); border-left: 2px solid var(--accent); background: var(--bg-1); }
.turn[hidden] { display: none; }
.turn .writing { font-size: 1rem; color: var(--fg); }
.turn .writing .meta { font-size: .86rem; }
.turn.ended .orb { animation: none; border-style: solid; }
.steps { list-style: none; margin: .7rem 0 0; padding: 0; }
.steps:empty { display: none; }
.steps li { position: relative; padding: .2rem 0 .2rem 1.1rem; color: var(--fg-3); font-size: .94rem; line-height: 1.45; overflow-wrap: anywhere; }
.steps li::before { content: ""; position: absolute; left: .3rem; top: .72rem; width: .32rem; height: .32rem; border-radius: 50%; background: var(--line-2); }
.steps li:last-child { color: var(--fg); }
.steps li:last-child::before { background: var(--accent); }
.steps li:not(:nth-last-child(-n+4)) { display: none; }
.turn-text { margin-top: .8rem; font: 400 1rem/1.62 var(--serif); color: var(--fg-2); white-space: pre-wrap; overflow-wrap: anywhere; }
.turn-text:empty { display: none; }
.turn-text p { margin: 0 0 .7rem; } .turn-text p:last-child { margin: 0; }
.turn .stop { margin-top: .85rem; }
.turn .stop[hidden] { display: none; }
.turn .stop button, .reload { min-height: 2.75rem; }
.reload { display: inline-flex; align-items: center; padding: 0 .9rem; margin-left: auto; border: 1px solid var(--line-2); border-radius: 3px;
  font: 500 .82rem/1 var(--mono); text-decoration: none; }
.draft.done .draft-body { padding-bottom: .9rem; }
.draft.done pre.card { color: var(--fg-2); }
.draft.done .draft-to .label { color: var(--fg-3); }
.talk .draft { margin: 0 0 1.6rem; }
.net { margin: .4rem .5rem 0; color: var(--err); font-size: .875rem; }
.net:empty { display: none; }
.starts { display: grid; grid-template-columns: repeat(auto-fill, minmax(10rem, 1fr)); gap: .5rem; margin: 0 0 .9rem; }
.starts button { flex-direction: column; align-items: flex-start; justify-content: center; gap: .3rem; min-height: 3.5rem; padding: .6rem .85rem;
  white-space: normal; text-align: left; font: 600 1.05rem/1.2 var(--sans); letter-spacing: -.01em; }
.starts button small { font: 400 .8rem/1.2 var(--sans); color: var(--fg-3); letter-spacing: 0; }
.start-mode { display: flex; align-items: center; gap: .6rem; }
.start-mode .label { margin: 0; }
@media (max-width: 40rem) { .starts { grid-template-columns: 1fr 1fr; } }
`;

export const THREAD_JS = `(function () {
  'use strict';
  document.documentElement.classList.add('js');
  // What the owner types is kept on this device until it is sent: a reload, an evicted tab or a lost connection.
  function keyOf(t) { var k = t && t.getAttribute && t.getAttribute('data-keep'); return k ? 'sbrain:typed:' + k : null; }
  function store(k, v) { try { if (v) localStorage.setItem(k, v); else localStorage.removeItem(k); } catch (x) {} }
  function stored(k) { try { return localStorage.getItem(k); } catch (x) { return null; } }
  function fit(t) { if (typeof grow === 'function' && t.hasAttribute('data-grow')) grow(t); }
  function restore(root) {
    Array.prototype.forEach.call(root.querySelectorAll('textarea[data-keep]'), function (t) {
      var v = stored(keyOf(t)); if (v && v !== t.value) { t.value = v; fit(t); var d = t.closest('details'); if (d) d.open = true; }
    });
  }
  document.addEventListener('input', function (e) { var k = keyOf(e.target); if (k) store(k, e.target.value === e.target.defaultValue ? '' : e.target.value); });
  restore(document);
  // A card's Edit or Redo box opened at the end of the thread: scrolled up out from under the sticky composer, so the
  // next tap lands in the box and not in the message to the agent.
  document.addEventListener('toggle', function (e) {
    var d = e.target;
    if (!d || !d.open || !d.closest || !d.closest('.talk .draft')) return;
    var f = d.querySelector('form'), c = document.querySelector('form.reply');
    if (!f) return;
    setTimeout(function () {
      var limit = c ? c.getBoundingClientRect().top : window.innerHeight;
      var over = f.getBoundingClientRect().bottom - limit + 12;
      if (over > 0) window.scrollBy(0, over);
    }, 0);
  }, true);

  var view = document.getElementById('thread-view');
  if (!view || !window.fetch || !window.EventSource) return;
  var path = location.pathname, es = null, busy = false, again = false, held = null, fails = 0, timer = null;
  function box() { return document.getElementById('turn'); }
  function part(n) { var b = box(); return b ? b.querySelector('[data-' + n + ']') : null; }
  function say(t) { var s = part('turn-state'); if (s) s.textContent = t; }
  function net(t) { var n = document.querySelector('[data-net]'); if (n) n.textContent = t || ''; }
  function nearEnd() { return window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 160; }
  // To the page's very end, not [data-end]'s: the composer is sticky, and lining up the marker leaves it over the turn.
  function follow(was) { if (was) window.scrollTo(0, document.documentElement.scrollHeight); }
  function count() { var s = part('steps'), c = part('count'); if (s && c) c.textContent = s.children.length > 4 ? s.children.length + ' steps' : ''; }

  function onStart(d) {
    var b = box(); if (!b) return;
    var was = nearEnd();
    b.hidden = false; b.classList.remove('ended');
    part('steps').textContent = ''; part('text').textContent = ''; count();
    say(d && d.stopping ? 'Stopping…' : b.getAttribute('data-agent') + ' is working');
    var st = part('stop'); if (st) st.hidden = !!(d && d.stopping);
    follow(was);
  }
  function onTool(d) {
    var s = part('steps'); if (!s) return; var was = nearEnd();
    var li = document.createElement('li'); li.textContent = d.label; s.appendChild(li); count(); follow(was);
  }
  function onText(d) {
    var t = part('text'); if (!t) return; var was = nearEnd();
    var p = document.createElement('p'); p.textContent = d.text; t.appendChild(p); follow(was);
  }
  function close() { if (es) { es.close(); es = null; } }
  function connect() {
    close(); clearTimeout(timer);
    if (document.visibilityState === 'hidden') return; // back in view, refresh() reconnects
    // A page held back while the owner types in a card already counts: its version, not the one shown.
    var v = (held || document).getElementById('thread-view');
    es = new EventSource(path + '/live?v=' + encodeURIComponent(v ? v.getAttribute('data-v') || '' : ''));
    function on(n, f) { es.addEventListener(n, function (e) { var d = {}; try { d = JSON.parse(e.data); } catch (x) {} f(d); }); }
    on('start', onStart); on('tool', onTool); on('text', onText);
    on('done', function (d) { var b = box(); if (b) b.classList.add('ended'); say(d.stopped ? 'Stopped' : 'Done'); close(); refresh(); });
    on('stale', function () { close(); refresh(); });
    es.onopen = function () { fails = 0; net(''); };
    es.onerror = function () {
      if (!es || es.readyState !== 2) return; // the browser reconnects on its own
      close(); fails++; timer = setTimeout(refresh, Math.min(30000, 1000 * Math.pow(2, fails)));
    };
  }

  // The page fetched again and its view swapped in place: the boxes keep their text and which ones are open.
  function apply(doc) {
    var fresh = doc.getElementById('thread-view');
    if (!fresh) { location.reload(); return; }
    var cur = document.getElementById('thread-view');
    var a = document.activeElement;
    if (a && a.tagName === 'TEXTAREA' && cur.contains(a)) { held = doc; return; } // the owner is typing in a card: after
    held = null;
    var typed = {}, open = {};
    Array.prototype.forEach.call(cur.querySelectorAll('form'), function (f) {
      var k = f.getAttribute('action'), t = f.querySelector('textarea'), d = f.closest('details');
      if (t && t.value !== t.defaultValue) typed[k] = t.value;
      if (d && d.open) open[k] = true;
    });
    var was = nearEnd();
    var node = document.importNode(fresh, true);
    cur.parentNode.replaceChild(node, cur);
    Array.prototype.forEach.call(node.querySelectorAll('form'), function (f) {
      var k = f.getAttribute('action'), t = f.querySelector('textarea'), d = f.closest('details');
      if (t && Object.prototype.hasOwnProperty.call(typed, k)) t.value = typed[k];
      if (d && open[k]) d.open = true;
    });
    restore(node);
    Array.prototype.forEach.call(node.querySelectorAll('textarea[data-grow]'), fit);
    var main = document.getElementById('main'), old = main && main.querySelector(':scope > .notice'), n = doc.querySelector('#main > .notice');
    if (old) old.remove();
    if (main && n) main.insertBefore(document.importNode(n, true), main.firstChild);
    if (!doc.querySelector('form.reply')) { var c = document.querySelector('form.reply'); if (c) c.remove(); }
    follow(was);
  }
  document.addEventListener('focusout', function () { if (held) setTimeout(function () { if (held) apply(held); }, 0); });
  function parse(t) { return new DOMParser().parseFromString(t, 'text/html'); }

  function refresh() {
    if (busy) { again = true; return; }
    busy = true;
    fetch(path, { credentials: 'same-origin', cache: 'no-store' }).then(function (r) {
      if (!r.ok) throw new Error('status ' + r.status);
      return r.text();
    }).then(function (t) { apply(parse(t)); fails = 0; net(''); connect(); }, function () {
      fails++; net('No connection: this page catches up when it is back.');
      timer = setTimeout(refresh, Math.min(30000, 1000 * Math.pow(2, fails)));
    }).then(function () { busy = false; if (again) { again = false; refresh(); } });
  }

  // The thread's forms (reply, Stop, End, the cards' Send, Edit, Redo, Drop) post with fetch: the answer is the page.
  // The outcomes after which the text was used (sent, or the card decided): only then is it cleared.
  var SENT = { sent: 1, ended: 1, send_review: 1, send_auto: 1, draft_sent: 1, draft_edited: 1, draft_redrafting: 1, draft_dropped: 1,
    draft_done: 1 };
  document.addEventListener('submit', function (e) {
    var f = e.target;
    if (e.defaultPrevented || !f || f.method !== 'post' || !(f.closest('#thread-view') || f.classList.contains('reply'))) return;
    e.preventDefault();
    var body = new URLSearchParams(new FormData(f));
    if (e.submitter && e.submitter.name) body.append(e.submitter.name, e.submitter.value);
    var buttons = f.querySelectorAll('button');
    Array.prototype.forEach.call(buttons, function (b) { b.disabled = true; });
    fetch(f.action, { method: 'POST', body: body, credentials: 'same-origin' }).then(function (r) {
      if (!r.ok) throw new Error('status ' + r.status);
      var u = new URL(r.url), code = u.searchParams.get('n') || '';
      if (u.pathname !== path || SENT[code]) {
        Array.prototype.forEach.call(f.querySelectorAll('textarea[data-keep]'), function (t) { store(keyOf(t), ''); });
      }
      if (u.pathname !== path) { location.assign(r.url); return; }
      return r.text().then(function (t) {
        if (f.classList.contains('reply') && SENT[code]) { var ta = f.querySelector('textarea'); if (ta) { ta.value = ''; fit(ta); } }
        if (history.replaceState) history.replaceState(null, '', path);
        net(''); apply(parse(t)); connect();
      });
    }).catch(function (err) {
      net(String(err && err.message || '').indexOf('status') === 0 ? 'Not done (' + err.message + '). Your text is kept.'
        : 'Not sent: no connection. Your text is kept; send it again.');
    }).then(function () { Array.prototype.forEach.call(buttons, function (b) { b.disabled = false; }); });
  });

  // A hidden tab holds no stream (a phone drops it anyway); back in view, the page catches up, then follows again.
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') refresh(); else { close(); clearTimeout(timer); }
  });
  window.addEventListener('online', refresh);
  window.addEventListener('pageshow', function (e) { if (e.persisted) refresh(); });
  if (location.search && history.replaceState) history.replaceState(null, '', path);
  if (!location.hash) follow(true);
  connect();
})();
`;
