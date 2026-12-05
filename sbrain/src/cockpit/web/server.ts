// The web cockpit (M3, issue #44; INTERFACE.md §11.1; D-200 to D-206): a small server-rendered PWA, reached from the
// phone over Tailscale (`tailscale serve` in front of SBRAIN_WEB_HOST:PORT, default 127.0.0.1:8792). No framework,
// no dependency, no client-side rendering:
//
//   /                 Inbox: pending cards with their full gate text and Approve / Reject / Not needed, held and
//                     waiting notifications with when they arrive, recent decisions
//   /card/<id>        one card; deciding posts the rendered hash the page showed (approve binds it, D-133)
//   /threads          owner conversations (chat, attach, Remote Control, the cockpit's own); start one with a Lead
//   /thread/<id>      a conversation, readable; reply (a `lead.turn` job in serve), end (→ the recap card)
//   /controls         status, focus, halt, push on this device, paired devices
//   /pair             one-time pairing (sbrain cockpit pair)
//
// Every page but /pair and the static assets needs a paired device's cookie; every POST also needs the device's form
// token and a same-origin Origin header. Approvals go through the gate with channel `web` and the full rendered hash
// (no step-up since D-256: every card is approvable here). Agent and sender text is always escaped (html.ts).

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Sql } from '../../core/db.js';
import type { Logger } from '../../core/log.js';
import { MODES } from '../../core/modes.js';
import { approve, getCard, isHalted, reject, type GateDeps } from '../../gate/gateway.js';
import { setOwnerSetting } from '../../gate/settings.js';
import { haltAll } from '../../halt/halt.js';
import { effectiveMode, loadAttention } from '../../orch/notifier.js';
import { appThread, endAppThread, openAppThread, postOwnerMessage } from '../../orch/ownerturn.js';
import { listProjects } from '../../orch/projects.js';
import { enqueue } from '../../orch/jobs.js';
import { parseFocus } from '../commands.js';
import { APP_CSS, APP_JS, iconPng, MANIFEST, SW_JS } from './assets.js';
import { authenticate, csrfOk, listDevices, pairingCodeLive, readCookie, redeemPairingCode, sessionCookie, type Device } from './auth.js';
import { esc, form, links, md, page, plain, when } from './html.js';
import { allowedEndpoint } from './push.js';

export interface WebDeps {
  sql: Sql;
  gate: GateDeps;
  now: () => Date;
  log?: Logger;
  haltSentinel: string;
  killAll?: () => number;
  /** The VAPID public key when web push is on (the Controls page offers to enable it). */
  pushPublicKey?: string | null;
}

export const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; "
  + "worker-src 'self'; manifest-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'";

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy': CSP,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_BODY = 64 * 1024;

/** Outcome notices, chosen by code (`?n=<code>`): never text from the request. */
const NOTICES: Readonly<Record<string, { text: string; kind: 'ok' | 'error' }>> = {
  approved: { text: 'Approved.', kind: 'ok' },
  rejected: { text: 'Rejected.', kind: 'ok' },
  not_needed: { text: 'Marked not needed.', kind: 'ok' },
  stale_card: { text: 'This card changed since this page was loaded. Nothing changed; read it again.', kind: 'error' },
  card_changed: { text: 'This card no longer matches its actions; it was withdrawn. Nothing was approved.', kind: 'error' },
  halted: { text: 'sbrain is halted: nothing can be approved until sbrain resume --confirm (CLI).', kind: 'error' },
  expired: { text: 'This card expired. Nothing changed.', kind: 'error' },
  too_late: { text: 'Too late to approve: the reply deadline is too close. Nothing changed.', kind: 'error' },
  decided: { text: 'Already decided. Nothing changed.', kind: 'error' },
  unknown: { text: 'Unknown card. Nothing changed.', kind: 'error' },
  focus_on: { text: 'Focus on: decisions are held and arrive as one stack at the end.', kind: 'ok' },
  focus_off: { text: 'Focus ended.', kind: 'ok' },
  focus_bad: { text: 'Pick a focus length.', kind: 'error' },
  halt_done: { text: 'Halted. Resume from the CLI only: sbrain resume --confirm.', kind: 'ok' },
  halt_failed: { text: 'THE HALT SENTINEL WAS NOT WRITTEN. Run sbrain halt on the server.', kind: 'error' },
  sent: { text: 'Sent. The Lead is answering.', kind: 'ok' },
  turn_in_progress: { text: 'The Lead is still answering your last message. Send this once the reply is in.', kind: 'error' },
  ended: { text: 'Conversation ended. The recap card follows.', kind: 'ok' },
  empty: { text: 'Type a message first.', kind: 'error' },
  too_long: { text: 'That message is too long.', kind: 'error' },
  closed: { text: 'This conversation is closed.', kind: 'error' },
  expired_thread: { text: 'This conversation timed out and was ended.', kind: 'error' },
  no_project: { text: 'No such project.', kind: 'error' },
  no_repo: { text: 'That project has no repo to read.', kind: 'error' },
  no_lead: { text: 'That project has no active Lead.', kind: 'error' },
  no_agent: { text: 'That agent is not active.', kind: 'error' },
  retried: { text: 'Asked the Lead again.', kind: 'ok' },
};

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function hostOf(req: IncomingMessage): string {
  return String(req.headers.host ?? '').toLowerCase();
}

/** Plain http to this host (local development) is the only case without a Secure cookie. */
function isLocal(req: IncomingMessage): boolean {
  const h = hostOf(req).replace(/:\d+$/, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]';
}

/** A POST must come from a page of this origin (CSRF, D-201): the Origin header's host equals the Host header. */
function sameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (typeof origin !== 'string') return false;
  try {
    return new URL(origin).host.toLowerCase() === hostOf(req);
  } catch {
    return false;
  }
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
      const icon = icons.get(path);
      if (icon) return send(res, 200, icon, 'image/png', { 'Cache-Control': 'max-age=86400' });
      if (path === '/healthz') return send(res, 200, 'ok\n', 'text/plain; charset=utf-8');
    }
    if (method === 'POST' && !sameOrigin(req)) throw new HttpError(403, 'cross-origin request refused');

    // ── pairing ──
    if (path === '/pair') return pair(req, res, url, method);

    const device = await authenticate(deps.sql, readCookie(req.headers.cookie), deps.now());
    if (!device) {
      if (method !== 'GET') throw new HttpError(403, 'not paired');
      return html(res, 401, page('Not paired', '<h1>This device is not paired</h1><p>On the server, run '
        + '<code>sbrain cockpit pair</code> and open the link it prints on this device.</p>'));
    }
    if (method === 'POST') {
      if (path.startsWith('/push/')) return pushRoute(req, res, path, device);
      const body = new URLSearchParams(await readBody(req));
      if (!csrfOk(device, body.get('_csrf'))) throw new HttpError(403, 'bad form token');
      return post(res, path, body, device);
    }
    if (method !== 'GET') throw new HttpError(405, 'method not allowed');
    const notice = NOTICES[url.searchParams.get('n') ?? ''] ?? null;
    if (path === '/') return html(res, 200, await inboxPage(device, notice));
    let m = /^\/card\/([0-9a-f-]{36})$/.exec(path);
    if (m && UUID.test(m[1] ?? '')) return html(res, 200, await cardPage(device, m[1] ?? '', notice));
    if (path === '/threads') return html(res, 200, await threadsPage(device, notice));
    m = /^\/thread\/([0-9a-f-]{36})$/.exec(path);
    if (m && UUID.test(m[1] ?? '')) return threadPage(res, device, m[1] ?? '', notice);
    if (path === '/controls') return html(res, 200, await controlsPage(device, notice));
    throw new HttpError(404, 'not found');
  }

  // ─────────────────────────────── pairing ───────────────────────────────

  async function pair(req: IncomingMessage, res: ServerResponse, url: URL, method: string): Promise<void> {
    if (method === 'GET') {
      const code = url.searchParams.get('code') ?? '';
      const live = await pairingCodeLive(deps.sql, code, deps.now());
      if (!live) return html(res, 400, page('Pairing', '<h1>This pairing link is not valid</h1><p>It was used, or it expired '
        + '(10 minutes). Run <code>sbrain cockpit pair</code> again.</p>'));
      return html(res, 200, page('Pair this device', `<h1>Pair this device with sbrain</h1>
<form method="post" action="/pair"><input type="hidden" name="code" value="${esc(code)}">
<p><label>Name for this device <input type="text" name="name" value="phone" maxlength="80"></label></p>
<div class="buttons"><button class="primary" type="submit">Pair</button></div></form>
<p class="meta">Anyone holding this device can then approve cards, except those that need the CLI.</p>`));
    }
    if (method !== 'POST') throw new HttpError(405, 'method not allowed');
    const body = new URLSearchParams(await readBody(req));
    const r = await redeemPairingCode(deps.sql, body.get('code') ?? '', body.get('name') ?? 'device', deps.now());
    if (!r) return html(res, 400, page('Pairing', '<h1>This pairing link is not valid</h1><p>Run <code>sbrain cockpit pair</code> again.</p>'));
    log?.info('web device paired', { device: r.device.id });
    return redirect(res, '/', { 'Set-Cookie': sessionCookie(r.cookieToken, !isLocal(req)) });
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
    if (!allowedEndpoint(endpoint) || !/^[A-Za-z0-9_-]{80,100}$/.test(p256dh) || !/^[A-Za-z0-9_-]{16,30}$/.test(auth)) {
      throw new HttpError(400, 'not a push subscription this server posts to');
    }
    await deps.sql`
      INSERT INTO web_push_subscriptions (device_id, endpoint, p256dh, auth) VALUES (${device.id}, ${endpoint}, ${p256dh}, ${auth})
      ON CONFLICT (endpoint) DO UPDATE SET device_id = EXCLUDED.device_id, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth, failures = 0`;
    log?.info('web push subscribed', { device: device.id });
    return send(res, 204, '', 'text/plain');
  }

  // ─────────────────────────────── actions ───────────────────────────────

  async function post(res: ServerResponse, path: string, body: URLSearchParams, device: Device): Promise<void> {
    let m = /^\/card\/([0-9a-f-]{36})\/decide$/.exec(path);
    if (m && UUID.test(m[1] ?? '')) return redirect(res, withNotice(`/card/${m[1]}`, await decide(m[1] ?? '', body, device)));
    if (path === '/threads') {
      // `agent`: `cos` or `pl:<project>` (the form's select); `project`: a project name (older pages).
      const agent = body.get('agent');
      const r = await openAppThread(deps.sql, deps.gate, { ...(agent ? { agentId: agent } : { projectName: body.get('project') ?? '' }),
        mode: body.get('mode') ?? '' });
      return r.ok ? redirect(res, `/thread/${r.threadId}`) : redirect(res, withNotice('/threads', r.reason === 'halted' ? 'halted' : r.reason));
    }
    m = /^\/thread\/([0-9a-f-]{36})\/(reply|end|retry)$/.exec(path);
    if (m && UUID.test(m[1] ?? '')) {
      const id = m[1] ?? '';
      if (m[2] === 'reply') {
        const r = await postOwnerMessage(deps.sql, id, { text: body.get('text') ?? '', mode: body.get('mode'), now: deps.now() });
        return redirect(res, withNotice(`/thread/${id}`, r.ok ? 'sent' : r.reason === 'expired' ? 'expired_thread' : r.reason));
      }
      if (m[2] === 'retry') return redirect(res, withNotice(`/thread/${id}`, await retryTurn(id)));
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
    throw new HttpError(404, 'not found');
  }

  /** Approve / reject / not needed, bound to the full rendered hash the page showed. */
  async function decide(proposalId: string, body: URLSearchParams, device: Device): Promise<string> {
    const action = body.get('action');
    const hash = (body.get('hash') ?? '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(hash)) return 'stale_card';
    if (action === 'approve') {
      const r = await approve(deps.sql, deps.gate, { proposalId, renderedHash: hash, channel: 'web', channelRef: `device:${device.id}` });
      log?.info('web approve', { proposal: proposalId, ok: r.ok, reason: r.ok ? null : r.reason });
      if (r.ok) return 'approved';
      return r.reason.startsWith('status:') ? 'decided' : NOTICES[r.reason] ? r.reason : 'unknown';
    }
    if (action !== 'reject' && action !== 'not_needed') return 'unknown';
    // gate.reject is keyed by proposal only, so the hash is checked here: a stale page changes nothing.
    const card = await getCard(deps.sql, deps.gate, proposalId);
    if (!card) return 'unknown';
    if (card.renderedHash !== hash) return 'stale_card';
    const done = await reject(deps.sql, deps.gate, { proposalId, channel: 'web', notNeeded: action === 'not_needed' });
    log?.info('web reject', { proposal: proposalId, notNeeded: action === 'not_needed', ok: done });
    return done ? (action === 'not_needed' ? 'not_needed' : 'rejected') : 'decided';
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

  interface PendingCard {
    id: string; what: string; respond_by: Date | null; created_at: Date; domain: string; tier: string | null;
    delivery: string | null; deliver_at: Date | null; delivered_at: Date | null; badges: string[] | null;
  }

  async function pendingCards(): Promise<PendingCard[]> {
    return deps.sql<PendingCard[]>`
      SELECT p.id, p.what, p.respond_by, p.created_at, s.domain, n.tier, n.delivery, n.deliver_at, n.delivered_at, n.badges
      FROM proposals p JOIN sessions s ON s.id = p.session_id
      LEFT JOIN notifications n ON n.proposal_id = p.id AND n.kind = 'proposal'
      WHERE p.status = 'pending' ORDER BY p.respond_by NULLS LAST, p.created_at`;
  }

  function deliveryLine(c: { delivery: string | null; deliver_at: Date | null; delivered_at: Date | null }, tz: string): string {
    if (c.delivered_at) return `sent to Telegram ${when(c.delivered_at, tz)}`;
    if (c.delivery === 'window') return `arrives at the ${when(c.deliver_at, tz)} window`;
    if (c.delivery === 'held') return `held until ${when(c.deliver_at, tz)}`;
    if (c.delivery === 'collapsed') return 'over the window cap: only here';
    return c.delivery ? `delivery: ${c.delivery}` : 'not notified yet';
  }

  async function cardBlock(c: PendingCard, device: Device, tz: string, full: boolean): Promise<string> {
    const card = await getCard(deps.sql, deps.gate, c.id);
    if (!card) return '';
    const label = c.domain === 'synthetic' ? '<p class="meta">[synthetic world] made-up people and messages, nothing real is sent.</p>' : '';
    const badges = (c.badges ?? []).map((b) => `[${esc(b)}]`).join(' ');
    const hidden = `<input type="hidden" name="hash" value="${esc(card.renderedHash)}">`;
    const approveBtn = '<button class="primary" name="action" value="approve" type="submit">Approve</button>';
    return `<div class="item">${label}
<div class="meta">${c.respond_by ? `respond by ${esc(when(c.respond_by, tz))} · ` : ''}${esc(deliveryLine(c, tz))}${badges ? ` · ${badges}` : ''}</div>
<pre class="card">${links(esc(card.text))}</pre>
${form(`/card/${c.id}/decide`, device.csrf, `${hidden}<div class="buttons">${approveBtn}
<button name="action" value="reject" type="submit">Reject</button>
<button name="action" value="not_needed" type="submit">Not needed</button></div>`)}
${full ? '' : `<a href="/card/${c.id}">Open</a>`}</div>`;
  }

  async function inboxPage(device: Device, notice: { text: string; kind: 'ok' | 'error' } | null): Promise<string> {
    const tz = (await loadAttention(deps.sql, deps.gate.timeZone)).timeZone;
    const cards = await pendingCards();
    const blocks = (await Promise.all(cards.map((c) => cardBlock(c, device, tz, false)))).join('\n');
    const waiting = await deps.sql<{ kind: string; delivery: string; deliver_at: Date | null; what: string | null }[]>`
      SELECT kind, delivery, deliver_at, body->>'what' AS what FROM notifications
      WHERE delivered_at IS NULL AND proposal_id IS NULL AND delivery IN ('held', 'window', 'collapsed') ORDER BY deliver_at`;
    const recent = await deps.sql<{ id: string; what: string; status: string; decided_at: Date | null }[]>`
      SELECT id, what, status, decided_at FROM proposals WHERE status <> 'pending' ORDER BY coalesce(decided_at, created_at) DESC LIMIT 10`;
    const halted = await isHalted(deps.sql, deps.gate);
    return page('Inbox', `${halted ? '<p class="notice error">HALTED: nothing can be approved until sbrain resume --confirm (CLI).</p>' : ''}
<h1>Decisions (${cards.length})</h1>
${blocks || '<p class="meta">Nothing waits for you.</p>'}
${waiting.length > 0 ? `<h2>Held and waiting</h2>${waiting.map((w) => `<div class="item"><div class="meta">${esc(w.kind)} · ${esc(
    w.delivery === 'window' ? `at the ${when(w.deliver_at, tz)} window` : w.delivery === 'held' ? `held until ${when(w.deliver_at, tz)}` : 'over the cap')}</div>${
    w.what ? plain(w.what) : ''}</div>`).join('')}` : ''}
${recent.length > 0 ? `<h2>Recent decisions</h2>${recent.map((r) => `<div class="item"><a href="/card/${r.id}">${esc(r.what)}</a>
<div class="meta">${esc(r.status)}${r.decided_at ? ` · ${esc(when(r.decided_at, tz))}` : ''}</div></div>`).join('')}` : ''}`,
    { csrf: device.csrf, nav: 'inbox', notice });
  }

  async function cardPage(device: Device, id: string, notice: { text: string; kind: 'ok' | 'error' } | null): Promise<string> {
    const tz = (await loadAttention(deps.sql, deps.gate.timeZone)).timeZone;
    const [pending] = (await pendingCards()).filter((c) => c.id === id);
    if (pending) return page('Card', `<h1>Card</h1>${await cardBlock(pending, device, tz, true)}`, { csrf: device.csrf, nav: 'inbox', notice });
    const [p] = await deps.sql<{ status: string; decided_at: Date | null }[]>`SELECT status, decided_at FROM proposals WHERE id = ${id}`;
    const card = p ? await getCard(deps.sql, deps.gate, id) : null;
    if (!p || !card) throw new HttpError(404, 'not found');
    const approvals = await deps.sql<{ channel: string; decided_at: Date }[]>`
      SELECT channel, decided_at FROM approvals WHERE proposal_id = ${id} ORDER BY decided_at`;
    return page('Card', `<h1>Card · ${esc(p.status)}</h1><div class="item"><pre class="card">${links(esc(card.text))}</pre>
<div class="meta">${approvals.map((a) => `approved via ${esc(a.channel)} ${esc(when(a.decided_at, tz))}`).join(' · ')
    || (p.decided_at ? `decided ${esc(when(p.decided_at, tz))}` : '')}</div></div>`, { csrf: device.csrf, nav: 'inbox', notice });
  }

  async function threadsPage(device: Device, notice: { text: string; kind: 'ok' | 'error' } | null): Promise<string> {
    const now = deps.now();
    // A cockpit conversation whose presence session ran out is ended (its recap card follows).
    const stale = await deps.sql<{ id: string }[]>`
      SELECT t.id FROM threads t JOIN sessions s ON s.id = t.session_id
      WHERE t.surface = 'app' AND t.closed_at IS NULL AND (s.closed_at IS NOT NULL OR s.revoked_at IS NOT NULL OR s.expires_at <= ${now})`;
    for (const s of stale) await endAppThread(deps.sql, s.id);
    const tz = (await loadAttention(deps.sql, deps.gate.timeZone)).timeZone;
    const threads = await deps.sql<{ id: string; agent_id: string; surface: string; mode: string; opened_at: Date; closed_at: Date | null;
      n: number; last: string | null }[]>`
      SELECT t.id, t.agent_id, t.surface, t.mode, t.opened_at, t.closed_at,
             (SELECT count(*)::int FROM messages m WHERE m.thread_id = t.id) AS n,
             (SELECT left(m.text, 160) FROM messages m WHERE m.thread_id = t.id ORDER BY m.seq DESC LIMIT 1) AS last
      FROM threads t ORDER BY (t.closed_at IS NULL) DESC, t.opened_at DESC LIMIT 50`;
    const projects = (await listProjects(deps.sql)).filter((p) => p.repo !== null);
    // The CoS (and any other agent without a repository) first, then each project's Lead (D-277).
    const agents = await deps.sql<{ id: string }[]>`
      SELECT id FROM agents WHERE status = 'active' AND runtime = 'agent' AND id NOT LIKE 'pl:%' ORDER BY id <> 'cos', id`;
    const choices = [...agents.map((a) => a.id), ...projects.map((p) => `pl:${p.name}`)];
    const start = choices.length === 0 ? '<p class="meta">No agent to talk to yet (sbrain project add).</p>'
      : form('/threads', device.csrf, `<div class="buttons"><select name="agent">${choices.map((id) =>
        `<option value="${esc(id)}">${esc(id)}</option>`).join('')}</select>
<select name="mode">${MODES.map((m) => `<option${m === 'discuss' ? ' selected' : ''}>${m}</option>`).join('')}</select>
<button class="primary" type="submit">Talk</button></div>`);
    return page('Threads', `<h1>Conversations</h1>${start}
${threads.map((t) => `<div class="item"><a href="/thread/${t.id}">${esc(t.agent_id)}</a>
<div class="meta">${esc(t.surface)} · ${esc(t.mode)} · ${t.n} turn${t.n === 1 ? '' : 's'} · ${t.closed_at ? `ended ${esc(when(t.closed_at, tz))}`
    : `open since ${esc(when(t.opened_at, tz))}`}</div>${t.last ? `<div>${plain(t.last)}</div>` : ''}</div>`).join('\n')
    || '<p class="meta">No conversation yet.</p>'}`, { csrf: device.csrf, nav: 'threads', notice });
  }

  async function threadPage(res: ServerResponse, device: Device, id: string, notice: { text: string; kind: 'ok' | 'error' } | null): Promise<void> {
    const t = await appThread(deps.sql, id, deps.now());
    if (!t) throw new HttpError(404, 'not found');
    const tz = (await loadAttention(deps.sql, deps.gate.timeZone)).timeZone;
    const msgs = await deps.sql<{ id: string; seq: number; author: 'owner' | 'agent'; text: string; mode: string | null; at: Date }[]>`
      SELECT id, seq, author, text, mode, at FROM messages WHERE thread_id = ${id} ORDER BY seq`;
    const last = msgs.at(-1);
    let state = '';
    let waiting = false;
    if (t.surface === 'app' && t.closed_at === null && last?.author === 'owner') {
      const [job] = await deps.sql<{ status: string; last_error: string | null }[]>`
        SELECT status, last_error FROM jobs WHERE job_key = ${`thread:${id}:turn:${last.id}`} ORDER BY id DESC LIMIT 1`;
      if (job?.status === 'failed') {
        state = `<p class="notice error">${esc(t.agent_id)} did not answer (${esc((job.last_error ?? 'error').slice(0, 120))}).</p>
${form(`/thread/${id}/retry`, device.csrf, '<button type="submit">Ask again</button>')}`;
      } else {
        waiting = true;
        state = `<p class="meta">${esc(t.agent_id)} is answering… (this page reloads)</p>`;
      }
    }
    const open = t.surface === 'app' && t.closed_at === null;
    const reply = open ? `${form(`/thread/${id}/reply`, device.csrf, `<textarea name="text" maxlength="8000" required></textarea>
<div class="buttons"><select name="mode">${MODES.map((m) => `<option${m === t.mode ? ' selected' : ''}>${m}</option>`).join('')}</select>
<button class="primary" type="submit"${waiting ? ' disabled' : ''}>Send</button></div>`)}
${form(`/thread/${id}/end`, device.csrf, '<button type="submit">End the conversation</button>', '')}` : '';
    const body = `<h1>${esc(t.agent_id)} <span class="meta">${esc(t.surface)} · ${esc(t.mode)}${t.closed_at ? ` · ended ${esc(when(t.closed_at, tz))}` : ''}</span></h1>
${msgs.map((m) => `<div class="msg ${m.author}"><div class="who">${m.author === 'owner' ? 'You' : esc(t.agent_id)} · ${esc(when(m.at, tz))}${
    m.mode ? ` · ${esc(m.mode)}` : ''}</div>${m.author === 'agent' ? md(m.text) : `<p>${plain(m.text)}</p>`}</div>`).join('\n')}
${state}${reply}`;
    html(res, 200, page(t.agent_id, body, { csrf: device.csrf, nav: 'threads', notice, refreshSec: waiting ? 4 : null }));
  }

  async function controlsPage(device: Device, notice: { text: string; kind: 'ok' | 'error' } | null): Promise<string> {
    const now = deps.now();
    const a = await loadAttention(deps.sql, deps.gate.timeZone);
    const mode = await effectiveMode(deps.sql, a, now);
    const [c] = await deps.sql<{ pending: number; held: number; waiting: number }[]>`
      SELECT (SELECT count(*)::int FROM proposals WHERE status = 'pending') AS pending,
             (SELECT count(*)::int FROM notifications WHERE delivered_at IS NULL AND delivery = 'held') AS held,
             (SELECT count(*)::int FROM notifications WHERE delivered_at IS NULL AND delivery = 'window') AS waiting`;
    const halted = await isHalted(deps.sql, deps.gate);
    const devices = await listDevices(deps.sql);
    const focus = form('/controls/focus', device.csrf, `<div class="buttons"><select name="focus">${['30m', '1h', '2h', '4h']
      .map((d) => `<option${d === '2h' ? ' selected' : ''}>${d}</option>`).join('')}</select>
<button type="submit">Focus</button></div>`) + (mode.mode === 'deep' && mode.source === 'setting'
      ? form('/controls/focus', device.csrf, '<input type="hidden" name="focus" value="off"><button type="submit">End focus</button>') : '');
    const halt = halted ? '<p class="notice error">HALTED. Resume from the CLI: sbrain resume --confirm.</p>'
      : `<form method="post" action="/controls/halt" data-confirm="Halt sbrain now? Approvals not yet executed are revoked.">
<input type="hidden" name="_csrf" value="${esc(device.csrf)}"><input type="text" name="reason" maxlength="200" placeholder="reason (optional)">
<div class="buttons"><button class="danger" type="submit">Halt</button></div></form>`;
    const push = deps.pushPublicKey
      ? `<button id="enable-push" type="button" data-key="${esc(deps.pushPublicKey)}">Notify this device</button> <span id="push-state" class="meta"></span>`
      : '<p class="meta">Web push is off on this server.</p>';
    return page('Controls', `<h1>Controls</h1>
<div class="item"><div>${halted ? 'HALTED' : 'Running'} · mode ${esc(mode.mode)}${mode.modeEnds ? ` until ${esc(when(mode.modeEnds, a.timeZone))}` : ''}${
  mode.source === 'none' ? '' : ` (${esc(mode.source.replace('_', ' '))})`}</div>
<div class="meta">${c?.pending ?? 0} pending card(s) · ${c?.held ?? 0} held · ${c?.waiting ?? 0} waiting for a window</div></div>
<h2>Focus</h2>${focus}
<h2>Notifications</h2>${push}
<h2>Halt</h2>${halt}
<h2>Paired devices</h2>${devices.map((d) => `<div class="item">${esc(d.name)}${d.id === device.id ? ' (this one)' : ''}
<div class="meta">paired ${esc(when(d.created_at, a.timeZone))}${d.revoked_at ? ' · revoked' : ''} · push ${d.push}</div></div>`).join('')}
<p class="meta">Revoke a device from the server: <code>sbrain cockpit revoke &lt;id&gt;</code>.</p>`, { csrf: device.csrf, nav: 'controls', notice });
  }

  return createServer((req, res) => {
    route(req, res).catch((err: unknown) => {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) log?.error('web request failed', { error: err instanceof Error ? err.name : 'Error' });
      if (res.headersSent) { res.end(); return; }
      html(res, status, page('Error', `<h1>${status === 500 ? 'Something failed' : esc(err instanceof Error ? err.message : 'error')}</h1>`
        + '<p><a href="/">Back to the inbox</a></p>'));
    });
  });
}
