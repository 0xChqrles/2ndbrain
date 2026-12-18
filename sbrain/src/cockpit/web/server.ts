// The web cockpit (M3, issue #44; INTERFACE.md §11.1; D-200 to D-206): a small server-rendered PWA, reached from the
// phone over Tailscale (`tailscale serve` in front of SBRAIN_WEB_HOST:PORT, default 127.0.0.1:8792). No framework,
// no dependency, no client-side rendering:
//
//   /quick            Ask (D-428, D-438, cockpit/web/quick.ts): a project chip and a model, a question typed, pasted or
//                     dictated, or one tap on a latest message, answered by the project's warm session in serve (every
//                     tool, its worktree, its context); its steps in plain words, Copy, Send, a follow-up, Go deeper
//   /                 Inbox: the review cards (send mode review, D-353: Send, Edit, Redo, Drop on each draft of a
//                     message to a person), held and waiting notifications with when they arrive, recent actions
//   /card/<id>        one proposal's card text and status, read-only (no approval cards, D-318)
//   /threads          owner conversations (chat, attach, Remote Control, the cockpit's own); start one with a Lead
//   /thread/<id>      a conversation, readable; reply (a `lead.turn` job in serve), end (→ the recap card); `/done` or
//                     `/new` typed as the reply ends it, `/new` then opens the next one with the same agent (D-339).
//                     Live while a turn runs (D-434, thread.ts): its steps and text over /thread/<id>/live, Stop, and
//                     the cards of the drafts its turns wrote, inline, with Send, Edit, Redo and Drop
//   /knowledge/…      the Knowledge section (issue #103; knowledge/index.ts): explore memory and its evidence, history,
//                     the recall inspector, feedback and corrections, and the conversation (/knowledge/ask, serve's)
//   /controls         status, focus, send mode (D-353), halt and resume (D-322), push on this device, paired devices
//   /pair             one-time pairing (sbrain cockpit pair)
//
// Every page but /pair and the static assets needs a paired device's cookie; every POST also needs the device's form
// token and a same-origin Origin header (the request's Host, or the public URL SBRAIN_COCKPIT_URL, D-413). Agent and sender text is always escaped (html.ts).

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Sql } from '../../core/db.js';
import type { Logger } from '../../core/log.js';
import { MODES } from '../../core/modes.js';
import { isHalted, type GateDeps } from '../../gate/gateway.js';
import { getSendMode, setOwnerSetting, setSendMode } from '../../gate/settings.js';
import { openCards, threadCards, type CardView } from '../../gate/review.js';
import { ownerTap } from '../../orch/review.js';
import { haltAll, resumeAll } from '../../halt/halt.js';
import { effectiveMode, loadAttention } from '../../orch/notifier.js';
import { appThread, endAppThread, openAppThread, postOwnerMessage } from '../../orch/ownerturn.js';
import { listProjects } from '../../orch/projects.js';
import { enqueue } from '../../orch/jobs.js';
import type { TurnLive } from '../../orch/turnlive.js';
import { parseFocus } from '../commands.js';
import { APP_CSS, APP_JS, iconPng, ICONS, MANIFEST, SW_JS } from './assets.js';
import { authenticate, csrfOk, listDevices, pairingCodeLive, readCookie, redeemPairingCode, sessionCookie, type Device } from './auth.js';
import { esc, form, links, md, page, plain, when, type ShellStatus } from './html.js';
import { pushEndpoint } from './push.js';
import { isKnowledgePath, KNOWLEDGE_NOTICES, knowledgeRoute, liveChat, splitChrome, type KnowledgeAskPort } from './knowledge/index.js';
import { answerNow, formAsk, goDeeper, pageTiming, QUICK_MANIFEST, QUICK_NOTICES, quickBody, sendAnswer, streamAsk, warmFor,
  type AnswerView, type QuickWeb } from './quick.js';
import { backTo, liveStream, threadVersion, turnState } from './thread.js';

export interface WebDeps {
  sql: Sql;
  gate: GateDeps;
  now: () => Date;
  log?: Logger;
  haltSentinel: string;
  killAll?: () => number;
  /** The VAPID public key when web push is on (the Controls page offers to enable it). */
  pushPublicKey?: string | null;
  /** The knowledge repository, for the Knowledge section's history and corrections (null: the index only). */
  knowledgeDir?: string | null;
  /** The instance's data directory (the rebuild candidate's status). */
  dataDir?: string | null;
  /** SBRAIN_COCKPIT_URL, the public origin (`sbrain cockpit expose`, D-413): a POST from a page of it is same-origin
   * whatever Host the proxy forwards, and the cookie it pairs is Secure. */
  publicUrl?: string | null;
  /** The owner turns' live views and Stop (orch/turnlive.ts, D-434): serve's; absent in `sbrain cockpit web` alone. */
  turnLive?: TurnLive | null;
  /** Test hook: how often a thread's live stream reads its version (thread.ts LIVE_POLL_MS). */
  livePollMs?: number;
  /** The quick answers (/quick, D-428): serve's warm pool; absent (the standalone cockpit): the page says serve is needed. */
  quick?: QuickWeb | null;
  /** The Knowledge conversation's model calls (serve's; knowledge/conversation.ts). Absent: `sbrain cockpit web` alone, and
   * /knowledge/ask says serve is stopped. */
  knowledgeAsk?: KnowledgeAskPort | null;
}

export const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; "
  + "worker-src 'self'; manifest-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'";

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy': CSP,
  'X-Content-Type-Options': 'nosniff',
  // same-origin, not no-referrer: under no-referrer a browser sends `Origin: null` on the cockpit's own form posts, which
  // the same-origin check refused (D-412). Other sites still receive no referrer.
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A transport bound only (the process holds the body in memory), far above any message the owner types (D-319). */
const MAX_BODY = 32 * 1024 * 1024;

/** Outcome notices, chosen by code (`?n=<code>`): never text from the request. */
const NOTICES: Readonly<Record<string, { text: string; kind: 'ok' | 'error' }>> = {
  halted: { text: 'sbrain is halted: nothing runs until you resume it (Controls).', kind: 'error' },
  unknown: { text: 'Unknown card. Nothing changed.', kind: 'error' },
  focus_on: { text: 'Focus on: decisions are held and arrive as one stack at the end.', kind: 'ok' },
  focus_off: { text: 'Focus ended.', kind: 'ok' },
  focus_bad: { text: 'Pick a focus length.', kind: 'error' },
  halt_done: { text: 'Halted. Resume from Controls, /resume in Telegram or sbrain resume --confirm.', kind: 'ok' },
  resumed: { text: 'Resumed: sbrain runs again. Cases the halt paused wait for you (restart or close each).', kind: 'ok' },
  resume_failed: { text: 'The resume did not complete: sbrain is still halted. Run sbrain resume --confirm on the server.', kind: 'error' },
  halt_failed: { text: 'THE HALT SENTINEL WAS NOT WRITTEN. Run sbrain halt on the server.', kind: 'error' },
  sent: { text: 'Sent.', kind: 'ok' },
  ended: { text: 'Conversation ended. The recap card follows.', kind: 'ok' },
  empty: { text: 'Type a message first.', kind: 'error' },
  closed: { text: 'This conversation is closed.', kind: 'error' },
  no_project: { text: 'No such project.', kind: 'error' },
  no_repo: { text: 'That project has no repo to read.', kind: 'error' },
  no_lead: { text: 'That project has no active Lead.', kind: 'error' },
  no_agent: { text: 'That agent is not active.', kind: 'error' },
  retried: { text: 'Asked the Lead again.', kind: 'ok' },
  draft_sent: { text: 'Sent.', kind: 'ok' },
  draft_edited: { text: 'Your text was sent as written.', kind: 'ok' },
  draft_redrafting: { text: 'The Writer is rewriting it: the new card shows up here.', kind: 'ok' },
  draft_dropped: { text: 'Dropped: nothing was sent.', kind: 'ok' },
  draft_halted: { text: 'sbrain is halted: nothing was sent. The card stays; send it after you resume.', kind: 'error' },
  draft_newer: { text: 'A newer message arrived in the conversation: nothing was sent. The Writer rewrites the draft.', kind: 'error' },
  draft_done: { text: 'This card was already decided, or replaced. Nothing changed.', kind: 'error' },
  draft_empty: { text: 'Type the text first.', kind: 'error' },
  draft_failed: { text: 'Not sent. The card stays.', kind: 'error' },
  send_review: { text: 'Send mode: review. Every message to someone else waits on a card for you.', kind: 'ok' },
  send_auto: { text: 'Send mode: auto. Messages to others go out at once; cards already waiting stay.', kind: 'ok' },
  stopping: { text: 'Stopping: the agent stops now. What it already did stays done.', kind: 'ok' },
  not_running: { text: 'Nothing is running in this conversation right now.', kind: 'error' },
  no_live: { text: 'Stop works from sbrain serve: this cockpit runs alone.', kind: 'error' },
};

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** An agent as the owner reads it, the Threads button's words: "runtime · project Lead" for pl:runtime, "main agent". */
export function agentName(id: string): string {
  return id.startsWith('pl:') ? `${id.slice(3)} · project Lead` : id === 'main' ? 'main agent' : id;
}

function hostOf(req: IncomingMessage): string {
  return String(req.headers.host ?? '').toLowerCase();
}

/** Plain http to this host (local development) is the only case without a Secure cookie. */
function isLocal(req: IncomingMessage): boolean {
  const h = hostOf(req).replace(/:\d+$/, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]';
}

/** The request's Origin as a lowercased origin (`https://host[:port]`); null when absent, `null` or not a URL. */
function originOf(req: IncomingMessage): URL | null {
  const origin = req.headers.origin;
  if (typeof origin !== 'string' || origin === 'null') return null;
  try {
    return new URL(origin);
  } catch {
    return null;
  }
}

/** The public origin from SBRAIN_COCKPIT_URL (D-413), lowercased; null when unset or not a URL. */
function publicOriginOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).origin.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * A POST must come from a page of this origin (CSRF, D-201): the Origin header's host equals the Host header, or the
 * Origin is the configured public URL (D-413: the cockpit works whatever Host the proxy in front forwards). A browser
 * that sends `Origin: null` for its own form (a privacy setting, an older referrer policy) is taken at its
 * `Sec-Fetch-Site: same-origin` word, which a page of another site cannot set (D-412).
 */
function sameOrigin(req: IncomingMessage, publicOrigin: string | null): boolean {
  if (req.headers.origin === 'null') return req.headers['sec-fetch-site'] === 'same-origin';
  const o = originOf(req);
  if (o === null) return false;
  return o.host.toLowerCase() === hostOf(req) || (publicOrigin !== null && o.origin.toLowerCase() === publicOrigin);
}

/**
 * The session cookie is Secure unless the request is plain local http (D-201): off localhost, or when it came through
 * https (the proxy's `X-Forwarded-Proto: https`, or an Origin that is the https public URL; D-413).
 */
function secureRequest(req: IncomingMessage, publicOrigin: string | null): boolean {
  if (!isLocal(req)) return true;
  const proto = req.headers['x-forwarded-proto'];
  if (typeof proto === 'string' && proto.split(',')[0]?.trim().toLowerCase() === 'https') return true;
  const o = originOf(req);
  return o !== null && o.protocol === 'https:' && publicOrigin !== null && o.origin.toLowerCase() === publicOrigin;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    const b = c as Buffer;
    n += b.length;
    if (n > MAX_BODY) throw new HttpError(413, 'too large');
    chunks.push(b);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function send(res: ServerResponse, status: number, body: string | Buffer, type: string, extra: Record<string, string> = {}): void {
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': type, 'Cache-Control': 'no-store', ...extra });
  res.end(body);
}

const html = (res: ServerResponse, status: number, body: string, extra: Record<string, string> = {}): void =>
  send(res, status, body, 'text/html; charset=utf-8', extra);

const redirect = (res: ServerResponse, to: string, extra: Record<string, string> = {}): void => {
  res.writeHead(303, { ...SECURITY_HEADERS, Location: to, 'Cache-Control': 'no-store', ...extra });
  res.end();
};

const withNotice = (path: string, code: string): string => `${path}${path.includes('?') ? '&' : '?'}n=${encodeURIComponent(code)}`;

export function createWebServer(deps: WebDeps): Server {
  const icons = new Map<string, Buffer>([['/icon-192.png', iconPng(192)], ['/icon-512.png', iconPng(512)],
    ['/apple-touch-icon.png', iconPng(180)]]);
  const log = deps.log;
  const publicOrigin = publicOriginOf(deps.publicUrl);
  const ask = deps.knowledgeAsk ? liveChat({ sql: deps.sql, knowledgeDir: deps.knowledgeDir ?? null, port: deps.knowledgeAsk,
    haltSentinel: deps.haltSentinel, now: deps.now, timeZone: deps.gate.timeZone }) : null;

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://cockpit.invalid');
    const path = url.pathname;
    const method = req.method ?? 'GET';

    // ── static, no auth ──
    if (method === 'GET') {
      if (path === '/app.css') return send(res, 200, APP_CSS, 'text/css; charset=utf-8', { 'Cache-Control': 'max-age=3600' });
      if (path === '/app.js') return send(res, 200, APP_JS, 'text/javascript; charset=utf-8', { 'Cache-Control': 'max-age=3600' });
      if (path === '/sw.js') return send(res, 200, SW_JS, 'text/javascript; charset=utf-8', { 'Service-Worker-Allowed': '/' });
      if (path === '/manifest.webmanifest') return send(res, 200, MANIFEST, 'application/manifest+json');
      if (path === '/quick.webmanifest') return send(res, 200, QUICK_MANIFEST, 'application/manifest+json');
      const icon = icons.get(path);
      if (icon) return send(res, 200, icon, 'image/png', { 'Cache-Control': 'max-age=86400' });
      const glyph = /^\/i\/([a-z]+)\.svg$/.exec(path)?.[1];
      if (glyph && Object.hasOwn(ICONS, glyph)) return send(res, 200, ICONS[glyph] ?? '', 'image/svg+xml', { 'Cache-Control': 'max-age=86400' });
      if (path === '/healthz') return send(res, 200, 'ok\n', 'text/plain; charset=utf-8');
    }
    if (method === 'POST' && !sameOrigin(req, publicOrigin)) throw new HttpError(403, 'cross-origin request refused');

    // ── pairing ──
    if (path === '/pair') return pair(req, res, url, method);

    const device = await authenticate(deps.sql, readCookie(req.headers.cookie), deps.now());
    if (!device) {
      if (method !== 'GET') throw new HttpError(403, 'not paired');
      return html(res, 401, page('Not paired', '<p class="eyebrow">Not paired</p><h1>This device <span>is not paired</span></h1>'
        + '<p class="lede">On the server, run <code>sbrain cockpit pair</code> and open the link it prints on this device.</p>'));
    }
    if (method === 'POST') {
      if (path.startsWith('/push/')) return pushRoute(req, res, path, device);
      if (path.startsWith('/quick/') && String(req.headers['content-type'] ?? '').startsWith('application/json')) {
        return quickJson(req, res, path, device);
      }
      const body = new URLSearchParams(await readBody(req));
      if (!csrfOk(device, body.get('_csrf'))) throw new HttpError(403, 'bad form token');
      if (isKnowledgePath(path)) return knowledge(res, url, 'POST', body, device);
      return post(res, path, body, device);
    }
    if (method !== 'GET') throw new HttpError(405, 'method not allowed');
    if (isKnowledgePath(path)) return knowledge(res, url, 'GET', null, device);
    const notice = NOTICES[url.searchParams.get('n') ?? ''] ?? QUICK_NOTICES[url.searchParams.get('n') ?? ''] ?? null;
    if (path === '/quick') return quickPage(res, device, url, notice, null);
    if (path === '/') return html(res, 200, await inboxPage(device, notice));
    let m = /^\/card\/([0-9a-f-]{36})$/.exec(path);
    if (m && UUID.test(m[1] ?? '')) return html(res, 200, await cardPage(device, m[1] ?? '', notice));
    if (path === '/threads') return html(res, 200, await threadsPage(device, notice));
    m = /^\/thread\/([0-9a-f-]{36})$/.exec(path);
    if (m && UUID.test(m[1] ?? '')) return threadPage(res, device, m[1] ?? '', notice);
    m = /^\/thread\/([0-9a-f-]{36})\/live$/.exec(path);
    if (m && UUID.test(m[1] ?? '')) {
      const id = m[1] ?? '';
      if (!(await appThread(deps.sql, id, deps.now()))) throw new HttpError(404, 'not found');
      return liveStream({ sql: deps.sql, live: deps.turnLive, headers: SECURITY_HEADERS, ...(deps.livePollMs ? { pollMs: deps.livePollMs } : {}) },
        req, res, id, url.searchParams.get('v'));
    }
    if (path === '/controls') return html(res, 200, await controlsPage(device, notice));
    throw new HttpError(404, 'not found');
  }

  // ─────────────────────────────── knowledge (issue #103) ───────────────────────────────

  async function knowledge(res: ServerResponse, url: URL, method: 'GET' | 'POST', body: URLSearchParams | null, device: Device)
    : Promise<void> {
    const code = url.searchParams.get('n') ?? '';
    const notice = KNOWLEDGE_NOTICES[code] ?? NOTICES[code] ?? null;
    const f = await frame();
    const r = await knowledgeRoute({ sql: deps.sql, gate: deps.gate, now: deps.now, knowledgeDir: deps.knowledgeDir ?? null,
      dataDir: deps.dataDir ?? null, ask, ...(log ? { log } : {}) },
    { method, path: url.pathname, url, body, csrf: device.csrf, deviceId: device.id, timeZone: f.tz, notice });
    if (r.kind === 'redirect') return redirect(res, r.to);
    // The section's own navigation goes into the shell, under its entry; the rest is the page.
    const c = splitChrome(r.body);
    return html(res, r.status ?? 200, page(r.title, c.body, { csrf: device.csrf, nav: 'knowledge', notice, wide: true, status: f.status,
      subnav: c.nav, refreshSec: r.refreshSec ?? null }));
  }

  // ─────────────────────────────── pairing ───────────────────────────────

  async function pair(req: IncomingMessage, res: ServerResponse, url: URL, method: string): Promise<void> {
    if (method === 'GET') {
      const code = url.searchParams.get('code') ?? '';
      const live = await pairingCodeLive(deps.sql, code, deps.now());
      if (!live) return html(res, 400, page('Pairing', '<p class="eyebrow">Pairing</p><h1>This pairing link <span>is not valid</span></h1>'
        + '<p class="lede">It was used, or it expired (10 minutes). Run <code>sbrain cockpit pair</code> again.</p>'));
      return html(res, 200, page('Pair this device', `<p class="eyebrow">Pairing</p><h1>Pair this device <span>with sbrain</span></h1>
<p class="lede">Anyone holding this device can then use this cockpit: talk to the agents, focus, halt.</p>
<form method="post" action="/pair"><input type="hidden" name="code" value="${esc(code)}">
<label class="label" for="pair-name">Name for this device</label>
<div class="field"><input id="pair-name" type="text" name="name" value="phone" maxlength="80"><button class="primary" type="submit">Pair</button></div></form>`));
    }
    if (method !== 'POST') throw new HttpError(405, 'method not allowed');
    const body = new URLSearchParams(await readBody(req));
    const r = await redeemPairingCode(deps.sql, body.get('code') ?? '', body.get('name') ?? 'device', deps.now());
    if (!r) return html(res, 400, page('Pairing', '<p class="eyebrow">Pairing</p><h1>This pairing link <span>is not valid</span></h1>'
      + '<p class="lede">Run <code>sbrain cockpit pair</code> again.</p>'));
    log?.info('web device paired', { device: r.device.id });
    return redirect(res, '/', { 'Set-Cookie': sessionCookie(r.cookieToken, secureRequest(req, publicOrigin)) });
  }

  // ─────────────────────────────── push enrolment ───────────────────────────────

  async function pushRoute(req: IncomingMessage, res: ServerResponse, path: string, device: Device): Promise<void> {
    const header = req.headers['x-csrf'];
    if (!csrfOk(device, typeof header === 'string' ? header : null)) throw new HttpError(403, 'bad form token');
    let sub: { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
    try {
      sub = JSON.parse(await readBody(req)) as typeof sub;
    } catch {
      throw new HttpError(400, 'bad json');
    }
    const endpoint = typeof sub.endpoint === 'string' ? sub.endpoint : '';
    if (path === '/push/unsubscribe') {
      await deps.sql`DELETE FROM web_push_subscriptions WHERE endpoint = ${endpoint} AND device_id = ${device.id}`;
      return send(res, 204, '', 'text/plain');
    }
    if (path !== '/push/subscribe') throw new HttpError(404, 'not found');
    const p256dh = typeof sub.keys?.p256dh === 'string' ? sub.keys.p256dh : '';
    const auth = typeof sub.keys?.auth === 'string' ? sub.keys.auth : '';
    // Keys must be base64url (encryption decodes them); the endpoint any http(s) URL (no host allowlist, D-323).
    if (!pushEndpoint(endpoint) || !/^[A-Za-z0-9_-]+=*$/.test(p256dh) || !/^[A-Za-z0-9_-]+=*$/.test(auth)) {
      throw new HttpError(400, 'not a push subscription');
    }
    await deps.sql`
      INSERT INTO web_push_subscriptions (device_id, endpoint, p256dh, auth) VALUES (${device.id}, ${endpoint}, ${p256dh}, ${auth})
      ON CONFLICT (endpoint) DO UPDATE SET device_id = EXCLUDED.device_id, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth, failures = 0`;
    log?.info('web push subscribed', { device: device.id });
    return send(res, 204, '', 'text/plain');
  }

  // ─────────────────────────────── quick answers (D-428) ───────────────────────────────

  const quickDeps = () => ({ sql: deps.sql, gate: deps.gate, now: deps.now, quick: deps.quick ?? null, ...(log ? { log } : {}) });

  /** The script's JSON posts (X-CSRF, like push): the streamed ask, the warm-up, the page's timing and Send. */
  async function quickJson(req: IncomingMessage, res: ServerResponse, path: string, device: Device): Promise<void> {
    const header = req.headers['x-csrf'];
    if (!csrfOk(device, typeof header === 'string' ? header : null)) throw new HttpError(403, 'bad form token');
    let body: unknown;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      throw new HttpError(400, 'bad json');
    }
    if (path === '/quick/ask') return streamAsk(quickDeps(), res, SECURITY_HEADERS, body);
    if (path === '/quick/warm') return send(res, 200, JSON.stringify(await warmFor(quickDeps(), body)), 'application/json; charset=utf-8');
    if (path === '/quick/timing') return send(res, 200, JSON.stringify(await pageTiming(quickDeps(), body)), 'application/json; charset=utf-8');
    if (path === '/quick/send') {
      const id = (body as { answer_id?: unknown } | null)?.answer_id;
      const r = await sendAnswer(quickDeps(), typeof id === 'string' ? id : '');
      return send(res, 200, JSON.stringify({ ok: r.ok, text: r.text }), 'application/json; charset=utf-8');
    }
    throw new HttpError(404, 'not found');
  }

  async function quickPage(res: ServerResponse, device: Device, url: URL | null, notice: Notice, answer: AnswerView | null)
    : Promise<void> {
    const f = await frame();
    const q = url?.searchParams;
    const body = await quickBody(quickDeps(), { csrf: device.csrf, tz: f.tz, halted: f.status.halted, q: q?.get('q') ?? '',
      project: q?.get('p') ?? null, model: q?.get('m') ?? null, go: q?.get('go') === '1', offset: Number(q?.get('offset') ?? 0) || 0, answer });
    return html(res, 200, page('Ask', body, { csrf: device.csrf, nav: 'quick', notice, status: f.status,
      manifest: { href: '/quick.webmanifest', title: 'Ask' } }));
  }

  // ─────────────────────────────── actions ───────────────────────────────

  async function post(res: ServerResponse, path: string, body: URLSearchParams, device: Device): Promise<void> {
    // /quick without a script: the whole answer on the page; Send and Go deeper as plain forms.
    if (path === '/quick') return quickPage(res, device, null, null, await answerNow(quickDeps(), formAsk(body)));
    if (path === '/quick/send') return redirect(res, withNotice('/quick', (await sendAnswer(quickDeps(), body.get('answer_id') ?? '')).code));
    if (path === '/quick/deeper') {
      const r = await goDeeper(quickDeps(), body);
      // halted, no_project, no_repo, no_lead, no_agent: the cockpit's own notices; anything else, the page's.
      return redirect(res, r.ok ? `/thread/${r.threadId}` : withNotice('/quick', NOTICES[r.reason] ? r.reason : 'quick_deeper_failed'));
    }
    let m: RegExpExecArray | null;
    m = /^\/draft\/([0-9a-f-]{36})\/(send|edit|redo|drop)$/.exec(path);
    if (m && UUID.test(m[1] ?? '')) {
      // A review card (D-353): the same gate path as a Telegram tap; the edit box's text is sent exactly as typed.
      const action = m[2] as 'send' | 'edit' | 'redo' | 'drop';
      const r = await ownerTap({ sql: deps.sql, gate: deps.gate, now: deps.now }, { draftId: m[1] ?? '', action, via: 'web',
        ...(action === 'edit' || action === 'redo' ? { text: body.get('text') ?? '' } : {}) });
      log?.info('review tap from the web cockpit', { device: device.id, action, ok: r.ok, reason: r.ok ? null : r.reason });
      const code = r.ok ? `draft_${r.outcome}` : r.reason === 'halted' ? 'draft_halted' : r.reason === 'newer_inbound' ? 'draft_newer'
        : r.reason === 'empty' ? 'draft_empty' : r.reason.startsWith('state:') || r.reason === 'unknown' ? 'draft_done' : 'draft_failed';
      // A card shown on its thread's page brings the owner back there (`back`: only a thread path, else the inbox).
      return redirect(res, withNotice(backTo(body.get('back')), code));
    }
    if (path === '/controls/send') {
      const mode = body.get('mode');
      if (mode !== 'review' && mode !== 'auto') throw new HttpError(400, 'review or auto');
      await setSendMode(deps.sql, mode, 'web');
      return redirect(res, withNotice('/controls', `send_${mode}`));
    }
    if (path === '/threads') {
      // `agent`: `main` or `pl:<project>` (the form's select); `project`: a project name (older pages).
      const agent = body.get('agent');
      const r = await openAppThread(deps.sql, deps.gate, { ...(agent ? { agentId: agent } : { projectName: body.get('project') ?? '' }),
        mode: body.get('mode') ?? '' });
      return r.ok ? redirect(res, `/thread/${r.threadId}`) : redirect(res, withNotice('/threads', r.reason === 'halted' ? 'halted' : r.reason));
    }
    m = /^\/thread\/([0-9a-f-]{36})\/(reply|end|retry|stop)$/.exec(path);
    if (m && UUID.test(m[1] ?? '')) {
      const id = m[1] ?? '';
      if (m[2] === 'reply') {
        // `/done` or `/new` typed as the message (D-339): the conversation ends (its recap card follows); `/new` opens the
        // next one with the same agent, a fresh session from a new pack.
        const typed = (body.get('text') ?? '').trim();
        // `/send review|auto` typed as the message switches the send mode (D-353), like /send in Telegram.
        const send = /^\/send\s+(review|auto)$/i.exec(typed);
        if (send) {
          const mode = (send[1] ?? '').toLowerCase() as 'review' | 'auto';
          await setSendMode(deps.sql, mode, 'web');
          return redirect(res, withNotice(`/thread/${id}`, `send_${mode}`));
        }
        if (typed === '/done' || typed === '/new') {
          const t = await appThread(deps.sql, id, deps.now());
          if (t?.surface === 'app' && t.closed_at === null) await endAppThread(deps.sql, id);
          if (typed === '/done' || !t) return redirect(res, withNotice(`/thread/${id}`, 'ended'));
          const n = await openAppThread(deps.sql, deps.gate, { agentId: t.agent_id, mode: body.get('mode') ?? t.mode });
          return n.ok ? redirect(res, `/thread/${n.threadId}`) : redirect(res, withNotice('/threads', n.reason === 'halted' ? 'halted' : n.reason));
        }
        const r = await postOwnerMessage(deps.sql, id, { text: body.get('text') ?? '', mode: body.get('mode'), now: deps.now() });
        return redirect(res, withNotice(`/thread/${id}`, r.ok ? 'sent' : r.reason));
      }
      if (m[2] === 'retry') return redirect(res, withNotice(`/thread/${id}`, await retryTurn(id)));
      if (m[2] === 'stop') {
        // The owner's Stop (D-434): aborts the running turn's session; leadTurnStage stores the Stopped reply, and the
        // job ends done, never retried.
        if (!deps.turnLive) return redirect(res, withNotice(`/thread/${id}`, 'no_live'));
        const stopped = deps.turnLive.stop(id);
        log?.info('owner turn stop from the web cockpit', { device: device.id, thread: id, running: stopped });
        return redirect(res, withNotice(`/thread/${id}`, stopped ? 'stopping' : 'not_running'));
      }
      const t = await appThread(deps.sql, id, deps.now());
      if (t?.surface === 'app' && t.closed_at === null) await endAppThread(deps.sql, id);
      return redirect(res, withNotice(`/thread/${id}`, 'ended'));
    }
    if (path === '/controls/focus') {
      const a = await loadAttention(deps.sql, deps.gate.timeZone);
      const c = parseFocus(body.get('focus') ?? '', deps.now(), a.timeZone);
      if (c.kind === 'error') return redirect(res, withNotice('/controls', 'focus_bad'));
      const r = await setOwnerSetting(deps.sql, { key: 'mode', value: c.kind === 'focus_off' ? 'normal' : { mode: 'deep', until: c.until.toISOString() },
        actor: 'owner:web', channel: 'web' });
      return redirect(res, withNotice('/controls', !r.ok ? 'focus_bad' : c.kind === 'focus_off' ? 'focus_off' : 'focus_on'));
    }
    if (path === '/controls/halt') {
      const r = await haltAll({ sentinel: deps.haltSentinel, sql: deps.sql, ...(deps.killAll ? { killAll: deps.killAll } : {}) },
        { actor: 'owner:web', reason: (body.get('reason') ?? '').slice(0, 200) || null });
      log?.warn('halt from the web cockpit', { device: device.id, sentinel: r.sentinel, flag: r.flag, revoked: r.revokedApprovals });
      return redirect(res, withNotice('/controls', r.sentinel === 'written' ? 'halt_done' : 'halt_failed'));
    }
    if (path === '/controls/resume') {
      // The same path as `sbrain resume --confirm` (D-322): the DB flag first, the sentinel last.
      const r = await resumeAll({ sentinel: deps.haltSentinel, sql: deps.sql }, { actor: 'owner:web', reason: null });
      log?.warn('resume from the web cockpit', { device: device.id, flag: r.flag, sentinel: r.sentinel, errors: r.errors.join(',') });
      return redirect(res, withNotice('/controls', r.flag === 'cleared' && r.sentinel === 'cleared' ? 'resumed' : 'resume_failed'));
    }
    throw new HttpError(404, 'not found');
  }

  /** Asks the Lead again for the last owner message of a cockpit thread whose turn failed. */
  async function retryTurn(threadId: string): Promise<string> {
    const t = await appThread(deps.sql, threadId, deps.now());
    if (!t || t.surface !== 'app' || t.closed_at !== null) return 'closed';
    const [last] = await deps.sql<{ id: string; author: string }[]>`
      SELECT id, author FROM messages WHERE thread_id = ${threadId} ORDER BY seq DESC LIMIT 1`;
    if (!last || last.author !== 'owner') return 'closed';
    await enqueue(deps.sql, 'lead.turn', { thread_id: threadId, message_id: last.id }, { jobKey: `thread:${threadId}:turn:${last.id}`, maxAttempts: 2 });
    return 'retried';
  }

  // ─────────────────────────────── pages ───────────────────────────────

  type Notice = { text: string; kind: 'ok' | 'error' } | null;

  /** What every page's shell shows (html.ts ShellStatus) and the owner's time zone: read once per request. */
  async function frame(): Promise<{ tz: string; status: ShellStatus; attention: Awaited<ReturnType<typeof loadAttention>>;
    mode: Awaited<ReturnType<typeof effectiveMode>> }> {
    const attention = await loadAttention(deps.sql, deps.gate.timeZone);
    const mode = await effectiveMode(deps.sql, attention, deps.now());
    const [c] = await deps.sql<{ held: number; waiting: number; drafts: number }[]>`
      SELECT (SELECT count(*)::int FROM notifications WHERE delivered_at IS NULL AND delivery = 'held') AS held,
             (SELECT count(*)::int FROM notifications WHERE delivered_at IS NULL AND delivery = 'window') AS waiting,
             (SELECT count(*)::int FROM message_drafts WHERE review IN ('waiting', 'redrafting')) AS drafts`;
    const halted = await isHalted(deps.sql, deps.gate);
    return { tz: attention.timeZone, attention, mode,
      status: { halted, mode: mode.mode, held: c?.held ?? 0, waiting: c?.waiting ?? 0, drafts: c?.drafts ?? 0 } };
  }

  const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

  /** "Monday 14 December" in the owner's zone: the inbox's date line. */
  const dayLine = (at: Date, timeZone: string): string =>
    new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'long', day: 'numeric', month: 'long' }).format(at);

  async function inboxPage(device: Device, notice: Notice): Promise<string> {
    const f = await frame();
    const tz = f.tz;
    const waiting = await deps.sql<{ kind: string; delivery: string; deliver_at: Date | null; what: string | null }[]>`
      SELECT kind, delivery, deliver_at, body->>'what' AS what FROM notifications
      WHERE delivered_at IS NULL AND proposal_id IS NULL AND delivery IN ('held', 'window') ORDER BY deliver_at`;
    const recent = await deps.sql<{ id: string; what: string; status: string; created_at: Date }[]>`
      SELECT id, what, status, created_at FROM proposals ORDER BY created_at DESC LIMIT 10`;
    const cards = await openCards(deps.sql);
    const empty = waiting.length === 0 && recent.length === 0 && cards.length === 0;
    const lead = cards.length > 0 ? `${plural(cards.length, 'draft')} to review` : waiting.length > 0 ? `${waiting.length} held for later`
      : 'all clear';
    const tone = (status: string): string => (/^(approved|executed|done|sent)$/.test(status) ? ' ok'
      : /^(rejected|failed|denied|cancelled|expired)$/.test(status) ? ' err' : '');
    return page('Inbox', `${f.status.halted ? '<p class="notice error">HALTED: nothing runs until you resume it (Controls).</p>' : ''}
<div class="ph"><p class="eyebrow">${esc(dayLine(deps.now(), tz))}</p><h1>Inbox <span>${esc(lead)}</span></h1></div>
${empty ? '<div class="item empty"><strong>Nothing new.</strong>Drafts to review, held notifications and recent actions show up here.</div>' : ''}
${cards.length > 0 ? `<h2>Drafts to review <span class="n">${cards.length}</span></h2>${cards.map((c) => reviewCard(c, device.csrf)).join('\n')}` : ''}
${waiting.length > 0 ? `<h2>Held and waiting <span class="meta">${waiting.length}</span></h2><ul class="rows">${waiting.map((w) => `<li><span class="row-k"><b>${
    w.delivery === 'window' ? 'Window' : 'Held'}</b> · ${esc(w.kind)}</span><span class="row-v">${w.what ? plain(w.what) : ''}</span><span class="row-m">${esc(
    w.delivery === 'window' ? `at the ${when(w.deliver_at, tz)} window` : `held until ${when(w.deliver_at, tz)}`)}</span></li>`).join('')}</ul>` : ''}
${recent.length > 0 ? `<h2>Recent actions <span class="meta">${recent.length}</span></h2><ul class="rows">${recent.map((r) => `<li><span class="row-k"><span class="chip${
    tone(r.status)}">${esc(r.status)}</span></span><span class="row-v"><a href="/card/${r.id}">${esc(r.what)}</a></span><span class="row-m">${
    esc(when(r.created_at, tz))}</span></li>`).join('')}</ul>` : ''}`,
    { csrf: device.csrf, nav: 'inbox', notice, status: f.status });
  }

  /**
   * A review card (D-353): who it is for, what it answers, the Writer's text, and Send, Edit, Redo, Drop. `back`: the
   * thread page it is shown on (D-434), where each action returns; a decided card there is one quiet line of what went.
   */
  function reviewCard(c: CardView, csrf: string, back: string | null = null): string {
    const where = c.conversation_title ?? c.conversation; // the raw key only when the conversation has no name
    const head = `<div class="draft-head"><div class="draft-to"><span class="label">Draft for</span>${esc(c.recipient ?? 'someone')}</div>
<div class="meta">${c.answering === null ? 'a new message' : 'a reply'} in ${esc(where)}${c.version > 1 ? ` · v${c.version}` : ''} · by ${esc(agentName(c.agent_id))}${
  c.domain === 'synthetic' ? ' · synthetic world' : ''}</div></div>`;
    const why = c.reason === 'redo' ? '<p class="draft-why"><span class="chip hot">Rewritten with your feedback</span></p>'
      : c.reason === 'newer_inbound' ? '<p class="draft-why"><span class="chip warn">A newer message arrived: rewritten against it</span></p>' : '';
    const answering = c.answering === null ? '' : `<blockquote class="quoted"><span class="label">Answering ${esc(c.answering.author ?? 'them')}</span>${
      plain(c.answering.text ?? '')}</blockquote>`;
    const id = `card-${c.draft_id}`;
    if (c.review === 'sent' || c.review === 'edited' || c.review === 'dropped') {
      const what = c.review === 'dropped' ? 'Dropped, for' : c.review === 'edited' ? 'Sent in your words to' : 'Sent to';
      return `<article class="item draft done" id="${id}"><div class="draft-head"><div class="draft-to"><span class="label">${what}</span>${
        esc(c.recipient ?? 'someone')}</div><div class="meta">${esc(where)}</div></div><div class="draft-body"><pre class="card">${
        esc(c.review === 'edited' ? c.final_text ?? c.text : c.text)}</pre></div></article>`;
    }
    if (c.review !== 'waiting') {
      return `<article class="item draft" id="${id}">${head}<div class="draft-body">${answering}<p class="writing"><i class="orb"></i>The Writer is rewriting this draft…</p></div></article>`;
    }
    const base = `/draft/${c.draft_id}`;
    const ret = back === null ? '' : `<input type="hidden" name="back" value="${esc(back)}">`;
    return `<article class="item draft" id="${id}">${head}<div class="draft-body">${why}${answering}<pre class="card">${esc(c.text)}</pre></div>
<div class="draft-actions">${form(`${base}/send`, csrf, `${ret}<button class="primary" type="submit">Send</button>`)}${
  form(`${base}/drop`, csrf, `${ret}<button class="danger" type="submit">Drop</button>`)}
<details class="more" name="d-${c.draft_id}"><summary>Edit the text</summary>${form(`${base}/edit`, csrf, `${ret}<textarea name="text" required data-grow data-keep="edit:${c.draft_id}" aria-label="Your text">${esc(c.text)}</textarea>
<div class="buttons"><button type="submit">Send my text</button></div>`)}</details>
<details class="more" name="d-${c.draft_id}"><summary>Ask for a rewrite</summary>${form(`${base}/redo`, csrf, `${ret}<textarea name="text" required data-grow data-keep="redo:${c.draft_id}" placeholder="What to change" aria-label="What to change"></textarea>
<div class="buttons"><button type="submit">Redo</button></div>`)}</details></div></article>`;
  }

  async function cardPage(device: Device, id: string, notice: Notice): Promise<string> {
    const f = await frame();
    const [p] = await deps.sql<{ status: string; card_text: string; created_at: Date }[]>`
      SELECT status, card_text, created_at FROM proposals WHERE id = ${id}`;
    if (!p) throw new HttpError(404, 'not found');
    return page(`Card · ${p.status}`, `<div class="ph"><p class="eyebrow"><a href="/">Inbox</a> / ${esc(when(p.created_at, f.tz))}</p>
<h1>Card <span>${esc(p.status)}</span></h1></div><div class="item"><pre class="card">${links(esc(p.card_text))}</pre></div>`,
    { csrf: device.csrf, nav: 'inbox', notice, status: f.status });
  }

  async function threadsPage(device: Device, notice: Notice): Promise<string> {
    // A cockpit conversation whose presence session was closed or revoked is ended (its recap card follows).
    const stale = await deps.sql<{ id: string }[]>`
      SELECT t.id FROM threads t JOIN sessions s ON s.id = t.session_id
      WHERE t.surface = 'app' AND t.closed_at IS NULL AND (s.closed_at IS NOT NULL OR s.revoked_at IS NOT NULL)`;
    for (const s of stale) await endAppThread(deps.sql, s.id);
    const f = await frame();
    const tz = f.tz;
    const threads = await deps.sql<{ id: string; agent_id: string; surface: string; mode: string; opened_at: Date; closed_at: Date | null;
      n: number; last: string | null }[]>`
      SELECT t.id, t.agent_id, t.surface, t.mode, t.opened_at, t.closed_at,
             (SELECT count(*)::int FROM messages m WHERE m.thread_id = t.id) AS n,
             (SELECT left(m.text, 160) FROM messages m WHERE m.thread_id = t.id ORDER BY m.seq DESC LIMIT 1) AS last
      FROM threads t ORDER BY (t.closed_at IS NULL) DESC, t.opened_at DESC LIMIT 50`;
    const projects = (await listProjects(deps.sql)).filter((p) => p.repo !== null);
    // Who the owner talks to: the main agent, then the projects' Leads. The curator, missions and the reviewer run on
    // their own and are never a conversation.
    const agents = await deps.sql<{ id: string }[]>`SELECT id FROM agents WHERE status = 'active' AND id = 'main'`;
    const choices = [...agents.map((x) => x.id), ...projects.map((x) => `pl:${x.name}`)];
    // One tap per agent opens its conversation (D-434: two taps from any page, Threads then the project); the mode can be
    // changed here first, or in the conversation.
    const start = choices.length === 0 ? '<p class="meta">No agent to talk to yet (sbrain project add).</p>'
      : form('/threads', device.csrf, `<span class="label">New conversation</span><div class="starts">${choices.map((id) =>
        `<button type="submit" name="agent" value="${esc(id)}">${id.startsWith('pl:') ? `${esc(id.slice(3))}<small>project Lead</small>`
          : `${esc(id)}<small>main agent</small>`}</button>`).join('')}</div>
<div class="start-mode"><span class="label">Mode</span><select name="mode" aria-label="Mode">${MODES.map((m) =>
  `<option${m === 'discuss' ? ' selected' : ''}>${m}</option>`).join('')}</select></div>`);
    const open = threads.filter((t) => t.closed_at === null).length;
    return page('Threads', `<div class="ph"><p class="eyebrow">Threads</p><h1>Conversations <span>${open} open</span></h1></div>
<div class="item">${start}</div>
${threads.length === 0 ? '<div class="item empty"><strong>No conversation yet.</strong>Pick an agent above and say what you need.</div>'
    : `<ul class="threads">${threads.map((t) => `<li${t.closed_at ? '' : ' class="open"'}><i class="dot"></i><a href="/thread/${t.id}">${esc(agentName(t.agent_id))}</a>
<span class="row-m">${t.closed_at ? `ended ${esc(when(t.closed_at, tz))}` : `open since ${esc(when(t.opened_at, tz))}`}</span>
<span class="t-meta">${t.surface === 'app' ? '' : `${esc(t.surface)} · `}${esc(t.mode)} · ${plural(t.n, 'turn')}</span>${t.last ? `<span class="t-last">${esc(t.last)}</span>` : ''}</li>`).join('\n')}</ul>`}`,
    { csrf: device.csrf, nav: 'threads', notice, status: f.status });
  }

  async function threadPage(res: ServerResponse, device: Device, id: string, notice: Notice): Promise<void> {
    const t = await appThread(deps.sql, id, deps.now());
    if (!t) throw new HttpError(404, 'not found');
    const who = agentName(t.agent_id);
    // Read before the content: a change while the page is built makes the live stream see a newer version (thread.ts).
    const version = await threadVersion(deps.sql, id);
    const f = await frame();
    const tz = f.tz;
    const msgs = await deps.sql<{ id: string; seq: number; author: 'owner' | 'agent'; text: string; mode: string | null; at: Date }[]>`
      SELECT id, seq, author, text, mode, at FROM messages WHERE thread_id = ${id} ORDER BY seq`;
    const cards = await threadCards(deps.sql, id);
    const last = msgs.at(-1);
    const live = turnState(deps.turnLive, id);
    let failed = '';
    let pending = live.running;
    if (!live.running && t.surface === 'app' && t.closed_at === null && last?.author === 'owner') {
      const [job] = await deps.sql<{ status: string; last_error: string | null }[]>`
        SELECT status, last_error FROM jobs WHERE job_key = ${`thread:${id}:turn:${last.id}`} ORDER BY id DESC LIMIT 1`;
      if (job?.status === 'failed') {
        failed = `<p class="notice error">${esc(who)} did not answer (${esc((job.last_error ?? 'error').slice(0, 120))}).</p>
${form(`/thread/${id}/retry`, device.csrf, '<button type="submit">Ask again</button>')}`;
      } else pending = true;
    }
    const open = t.surface === 'app' && t.closed_at === null;
    const keep = `thread:${id}`;
    const reply = open ? form(`/thread/${id}/reply`, device.csrf, `<textarea name="text" required data-grow data-keep="${keep}" placeholder="Message ${esc(who)}…" aria-label="Your message"></textarea>
<div class="buttons"><select name="mode" aria-label="Mode">${MODES.map((m) => `<option${m === t.mode ? ' selected' : ''}>${m}</option>`).join('')}</select>
<span class="hint">⌘ Enter to send</span><button class="primary" type="submit">Send</button></div><p class="net" data-net role="status"></p>`, 'reply') : '';
    const end = open ? form(`/thread/${id}/end`, device.csrf, '<button class="quiet" type="submit">End the conversation</button>') : '';
    // The turn's live view (D-434, thread.ts): hidden until a turn is queued or runs; the script fills in its steps and
    // text, and a Reload link stands in for it without JS. Stop only where serve runs the turns.
    const state = live.running ? (live.stopping ? 'Stopping…' : `${who} is working`) : `Sent. ${who} starts in a moment.`;
    const stop = deps.turnLive ? `<form method="post" action="/thread/${id}/stop" class="stop" data-stop${live.running && !live.stopping ? '' : ' hidden'}>
<input type="hidden" name="_csrf" value="${esc(device.csrf)}"><button class="danger" type="submit">Stop</button></form>` : '';
    const turn = `<section class="turn" id="turn" data-agent="${esc(who)}"${pending ? '' : ' hidden'}>
<p class="writing" role="status"><i class="orb"></i><span data-turn-state>${esc(state)}</span><span class="meta" data-count></span><a class="reload" href="/thread/${id}">Reload</a></p>
<ol class="steps" data-steps aria-label="Steps"></ol><div class="turn-text" data-text></div>${stop}</section>`;
    // Each draft card after the reply of the turn that wrote it; those of a turn still running after the last message.
    const back = `/thread/${id}`;
    const seqOf = new Map(msgs.map((m) => [m.id, m.seq]));
    let rest = cards;
    const shown: string[] = [];
    for (const m of msgs) {
      shown.push(`<div class="msg ${m.author}"><div class="who"><b>${m.author === 'owner' ? 'You' : esc(who)}</b> · ${esc(when(m.at, tz))}${
        m.mode ? ` · ${esc(m.mode)}` : ''}</div><div class="body">${m.author === 'agent' ? md(m.text) : `<p>${plain(m.text)}</p>`}</div></div>`);
      if (m.author !== 'agent') continue;
      const due = rest.filter((c) => (seqOf.get(c.message_id) ?? Infinity) < m.seq);
      rest = rest.filter((c) => !due.includes(c));
      for (const c of due) shown.push(reviewCard(c, device.csrf, back));
    }
    for (const c of rest) shown.push(reviewCard(c, device.csrf, back));
    const body = `<div class="talk"><div id="thread-view" data-v="${esc(version)}"><div class="talk-head"><div><p class="eyebrow"><a href="/threads">Threads</a> / ${t.surface === 'app' ? '' : `${esc(t.surface)} · `}${esc(t.mode)}${
      t.closed_at ? ` · ended ${esc(when(t.closed_at, tz))}` : ' · <b>open</b>'}</p><h1>${esc(who)}</h1></div>${end}</div>
${shown.join('\n')}
${msgs.length === 0 && open ? `<div class="item empty"><strong>Say what you need.</strong>${esc(who)} answers here; end the conversation to get its recap.</div>` : ''}
${failed}${turn}</div>${reply}<div data-end></div></div>`;
    // The turn's own line says "Sent. … starts in a moment.": the redirect's "Sent" notice would say it twice.
    const shownNotice = notice === NOTICES['sent'] && pending ? null : notice;
    html(res, 200, page(who, body, { csrf: device.csrf, nav: 'threads', notice: shownNotice, status: f.status }));
  }

  async function controlsPage(device: Device, notice: Notice): Promise<string> {
    const f = await frame();
    const a = f.attention;
    const mode = f.mode;
    const halted = f.status.halted;
    const devices = await listDevices(deps.sql);
    const sendMode = await getSendMode(deps.sql);
    const focusOn = mode.mode === 'deep' && mode.source === 'setting';
    const modeNote = `${mode.modeEnds ? `until ${esc(when(mode.modeEnds, a.timeZone))}` : 'no end set'}${
      mode.source === 'none' ? '' : ` (${esc(mode.source.replace('_', ' '))})`}`;
    const system = `<section class="item panel"><p class="label">System <span>01</span></p>
<p class="readout ${halted ? 'err' : 'ok'}">${halted ? 'HALTED' : 'Running'}</p>
<p class="meta">mode ${esc(mode.mode)}${mode.mode === 'normal' && mode.source === 'none' ? '' : ` ${modeNote}`}</p>
<p class="meta foot">${f.status.held} held · ${f.status.waiting} waiting for a window · ${plural(f.status.drafts, 'draft')} to review</p></section>`;
    const focus = `<section class="item panel"><p class="label">Focus <span>02</span></p>
<p class="readout${focusOn ? ' warn' : ''}">${focusOn ? 'On' : 'Off'}</p>
<p class="meta">${focusOn ? `Decisions are held ${modeNote} and arrive as one stack.` : 'Hold decisions for a while; they arrive as one stack at the end.'}</p>
${form('/controls/focus', device.csrf, `<div class="seg" role="group" aria-label="Focus length">${['30m', '1h', '2h', '4h']
    .map((d) => `<button type="submit" name="focus" value="${d}">${d}</button>`).join('')}</div>`)}${
  focusOn ? form('/controls/focus', device.csrf, '<input type="hidden" name="focus" value="off"><button type="submit">End focus</button>') : ''}</section>`;
    const send = `<section class="item panel"><p class="label">Send mode <span>03</span></p>
<p class="readout">${esc(sendMode)}</p>
<p class="meta">${sendMode === 'review' ? 'Review: every message to someone else waits on a card in the inbox.'
    : 'Auto: messages to others go out as soon as the agent sends them.'}</p>
${form('/controls/send', device.csrf, `<div class="seg" role="group" aria-label="Send mode">${(['review', 'auto'] as const).map((m) =>
    `<button type="submit" name="mode" value="${m}" aria-pressed="${m === sendMode}">${m}</button>`).join('')}</div>`)}</section>`;
    const push = `<section class="item panel"><p class="label">Notifications <span>04</span></p>
<p class="readout">Push</p>
${deps.pushPublicKey ? `<p class="meta">Web push to this device: on an iPhone, add the cockpit to the home screen first.</p>
<p class="meta" id="push-state" role="status"></p>
<div class="foot"><button id="enable-push" type="button" data-key="${esc(deps.pushPublicKey)}">Notify this device</button></div>`
    : '<p class="meta">Web push is off on this server.</p>'}</section>`;
    const halt = halted ? `<section class="item panel danger"><p class="label">Halt <span>05</span></p>
<p class="readout err">HALTED.</p><p class="meta">Nothing runs. Cases the halt paused wait for you after the resume.</p>
<form method="post" action="/controls/resume" data-confirm="Resume sbrain? Work starts again.">
<input type="hidden" name="_csrf" value="${esc(device.csrf)}"><button class="primary" type="submit">Resume</button></form></section>`
      : `<section class="item panel danger"><p class="label">Halt <span>05</span></p>
<p class="readout">Armed</p><p class="meta">Stops everything within a second. Queued actions not yet executed are cancelled.</p>
<form method="post" action="/controls/halt" data-confirm="Halt sbrain now? Queued actions not yet executed are cancelled.">
<input type="hidden" name="_csrf" value="${esc(device.csrf)}"><div class="field"><input type="text" name="reason" maxlength="200" placeholder="reason (optional)" aria-label="Reason">
<button class="danger" type="submit">Halt</button></div></form></section>`;
    return page('Controls', `<div class="ph"><p class="eyebrow">Controls</p><h1>Controls <span>${halted ? 'halted' : `running, mode ${esc(mode.mode)}`}</span></h1></div>
<div class="panels">${system}${focus}${send}${push}${halt}
<section class="item panel wide"><p class="label">Paired devices <span>${devices.length}</span></p>
<ul class="rows">${devices.map((d) => `<li><span class="row-k">${d.revoked_at ? '<span class="chip err">revoked</span>' : d.id === device.id
    ? '<span class="chip ok">this one</span>' : '<span class="chip">paired</span>'}</span><span class="row-v">${esc(d.name)}${d.id === device.id ? ' (this one)' : ''}</span>
<span class="row-m">paired ${esc(when(d.created_at, a.timeZone))}${d.revoked_at ? ' · revoked' : ''} · push ${d.push}</span></li>`).join('')}</ul>
<p class="meta">Revoke a device from the server: <code>sbrain cockpit revoke &lt;id&gt;</code>.</p></section></div>`,
    { csrf: device.csrf, nav: 'controls', notice, status: f.status });
  }

  return createServer((req, res) => {
    route(req, res).catch((err: unknown) => {
      const status = err instanceof HttpError ? err.status
        : typeof (err as { status?: unknown } | null)?.status === 'number' ? (err as { status: number }).status : 500;
      if (status === 500) log?.error('web request failed', { error: err instanceof Error ? err.name : 'Error' });
      if (res.headersSent) { res.end(); return; }
      html(res, status, page('Error', `<p class="eyebrow">Error <b>${status}</b></p><h1>${status >= 500 ? 'Something failed'
        : esc(err instanceof Error ? err.message : 'error')}</h1><p class="lede"><a href="/">Back to the inbox</a></p>`));
    });
  });
}
