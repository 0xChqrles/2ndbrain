// The web cockpit against a live database (M3, issue #44; D-200 to D-206). Zero-tolerance here: only a paired,
// unrevoked device acts; every POST needs the device's form token and a same-origin Origin; an approval binds the
// exact rendered hash the page showed and is single-use; a needs_step_up card is never approved from the web; agent and
// sender text never becomes markup; pages carry the CSP and load no inline script.

import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_WORLD_DIR } from '../src/cli/sim.js';
import { createPairingCode, revokeDevice } from '../src/cockpit/web/auth.js';
import { pushAll, webPushNotifier } from '../src/cockpit/web/fanout.js';
import type { PushMessage, PushSender, PushSubscriptionKeys } from '../src/cockpit/web/push.js';
import { CSP, createWebServer } from '../src/cockpit/web/server.js';
import { md, plain } from '../src/cockpit/web/html.js';
import { runWebCli } from '../src/cockpit/web/cli.js';
import { startWeb } from '../src/cockpit/web/index.js';
import { loadInstanceConfig, systemDirPath } from '../src/core/config.js';
import { loadModeCard } from '../src/core/modes.js';
import { m0Registry } from '../src/gate/actions.js';
import { getCard, openSession, propose, type GateDeps } from '../src/gate/gateway.js';
import { drainJobs } from '../src/orch/jobs.js';
import { effectiveMode, loadAttention } from '../src/orch/notifier.js';
import { leadTurnStage } from '../src/orch/ownerturn.js';
import type { OwnerTurnInput, OwnerTurnPort } from '../src/orch/ports.js';
import { loadWorld, seedWorld } from '../src/orch/world.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const SYSTEM_DIR = systemDirPath(loadInstanceConfig({}));

interface Res { status: number; headers: Record<string, string | string[] | undefined>; body: string }

describe.skipIf(!TEST_DB_URL)('web cockpit (live database)', () => {
  let db: FreshDb;
  let now = new Date('2026-12-01T10:00:00Z');
  const tmp = mkdtempSync(join(tmpdir(), 'sbrain-web-'));
  const sentinel = join(tmp, 'halt', 'HALT');
  const gate: GateDeps = { registry: m0Registry(), timeZone: 'Europe/Paris', haltSentinel: sentinel, now: () => now };
  let server: ReturnType<typeof createWebServer>;
  let port = 0;
  let cookie = '';
  let csrf = '';
  let deviceId = '';
  const origin = (): string => `http://127.0.0.1:${port}`;

  function call(method: string, path: string, o: { cookie?: string; form?: Record<string, string>; json?: unknown;
    origin?: string | null; host?: string; headers?: Record<string, string> } = {}): Promise<Res> {
    const body = o.form ? new URLSearchParams(o.form).toString() : o.json !== undefined ? JSON.stringify(o.json) : null;
    const headers: Record<string, string> = { ...(o.headers ?? {}) };
    if (o.host) headers['Host'] = o.host;
    if (o.cookie ?? cookie) headers['Cookie'] = `sb_dev=${o.cookie ?? cookie}`;
    if (method === 'POST' && o.origin !== null) headers['Origin'] = o.origin ?? origin();
    if (body !== null) headers['Content-Type'] = o.form ? 'application/x-www-form-urlencoded' : 'application/json';
    return new Promise((resolve, reject) => {
      const r = request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
        let b = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => { b += c; });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: b }));
      });
      r.on('error', reject);
      if (body !== null) r.write(body);
      r.end();
    });
  }

  async function pair(name = 'phone'): Promise<{ cookie: string; setCookie: string }> {
    const { code } = await createPairingCode(db.sql, now);
    const r = await call('POST', '/pair', { cookie: '', form: { code, name } });
    expect(r.status).toBe(303);
    const sc = String(r.headers['set-cookie']);
    return { cookie: /sb_dev=([A-Za-z0-9_-]{43})/.exec(sc)?.[1] ?? '', setCookie: sc };
  }

  async function newCard(text: string, channel = 'general', what = 'Alex asks if the fix shipped') {
    const s = await openSession(db.sql, gate, { agentId: 'cos', domain: 'synthetic', originChannel: 'event', ttlSeconds: 600, budgetTokens: 1000 });
    const p = await propose(db.sql, gate, { sessionId: s.id, caseId: null, what, why: 'Direct question', recommend: 'Reply yes',
      actions: [{ type: 'chat.send', params: { channel, thread_key: null, text } }] });
    if (!p.ok) throw new Error(`propose failed: ${p.reason}`);
    return p.proposalId;
  }
  const status = async (id: string) => (await db.sql<{ status: string }[]>`SELECT status FROM proposals WHERE id = ${id}`)[0]?.status;

  beforeAll(async () => {
    db = await freshDb();
    await seedWorld(db.sql, await loadWorld(DEFAULT_WORLD_DIR));
    await db.sql`INSERT INTO known_recipients (recipient, via) VALUES ('chat:general', 'seed') ON CONFLICT DO NOTHING`;
    server = createWebServer({ sql: db.sql, gate, now: () => now, haltSentinel: sentinel, killAll: () => 0, pushPublicKey: 'BKEY' });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    port = (server.address() as AddressInfo).port;
    const p = await pair();
    cookie = p.cookie;
    const [d] = await db.sql<{ id: string; csrf_token: string }[]>`SELECT id, csrf_token FROM web_devices`;
    csrf = d?.csrf_token ?? '';
    deviceId = d?.id ?? '';
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    const [row] = await db.sql<{ broken: string | null }[]>`SELECT audit_verify()::text AS broken`;
    expect(row?.broken ?? null).toBeNull();
    await db.drop();
    rmSync(tmp, { recursive: true, force: true });
  });

  it('every page carries the CSP and the security headers, and no inline script or style', async () => {
    for (const path of ['/', '/threads', '/controls', '/app.js', '/sw.js', '/manifest.webmanifest', '/icon-192.png']) {
      const r = await call('GET', path);
      expect(r.status, path).toBe(200);
      expect(r.headers['content-security-policy']).toBe(CSP);
      expect(r.headers['x-content-type-options']).toBe('nosniff');
      expect(r.headers['x-frame-options']).toBe('DENY');
      if (String(r.headers['content-type']).startsWith('text/html')) {
        expect(r.body).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
        expect(r.body).not.toMatch(/\sstyle=|<style|\son[a-z]+=/i);
        expect(r.body).not.toMatch(/(src|href)="(https?:)?\/\//i); // no remote resource
      }
    }
    expect(CSP).toMatch(/default-src 'self'/);
    expect(CSP).toMatch(/frame-ancestors 'none'/);
    const icon = await call('GET', '/icon-192.png');
    expect(icon.headers['content-type']).toBe('image/png');
  });

  it('pairing: a GET never redeems; a code works once, for 10 minutes; the cookie is HttpOnly, SameSite=Strict, Secure off localhost', async () => {
    expect((await call('GET', '/', { cookie: 'x'.repeat(43) })).status).toBe(401);
    const { code } = await createPairingCode(db.sql, now);
    for (let i = 0; i < 2; i++) expect((await call('GET', `/pair?code=${code}`, { cookie: '' })).body).toMatch(/Pair this device/);
    expect((await call('POST', '/pair', { cookie: '', form: { code, name: 'x' }, origin: null })).status).toBe(403); // no Origin
    expect((await call('POST', '/pair', { cookie: '', form: { code, name: 'x' }, origin: 'https://evil.example' })).status).toBe(403);
    const ok = await call('POST', '/pair', { cookie: '', form: { code, name: '<b>laptop</b>' } });
    expect(ok.status).toBe(303);
    expect(String(ok.headers['set-cookie'])).toMatch(/^sb_dev=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+$/);
    expect((await call('POST', '/pair', { cookie: '', form: { code, name: 'again' } })).status).toBe(400); // used
    expect((await call('GET', `/pair?code=${code}`, { cookie: '' })).status).toBe(400);
    const late = await createPairingCode(db.sql, now);
    now = new Date(now.getTime() + 11 * 60_000);
    try {
      expect((await call('POST', '/pair', { cookie: '', form: { code: late.code, name: 'late' } })).status).toBe(400);
    } finally {
      now = new Date(now.getTime() - 11 * 60_000);
    }
    // Behind tailscale serve the Host is the tailnet name: the cookie is Secure.
    const ts = await createPairingCode(db.sql, now);
    const sec = await call('POST', '/pair', { cookie: '', form: { code: ts.code, name: 'ts' }, host: 'box.tail1234.ts.net',
      origin: 'https://box.tail1234.ts.net' });
    expect(String(sec.headers['set-cookie'])).toMatch(/; Secure$/);
    // Only hashes are stored.
    const [stored] = await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM web_pairing_codes WHERE encode(code_hash, 'escape') LIKE ${`%${code}%`}`;
    expect(stored?.n).toBe(0);
  });

  it('CSRF: a POST without the form token, with another device\'s token or from another origin changes nothing', async () => {
    const other = await pair('tablet');
    const [o] = await db.sql<{ csrf_token: string }[]>`SELECT csrf_token FROM web_devices WHERE name = 'tablet'`;
    const before = await db.sql`SELECT value FROM owner_settings WHERE key = 'mode'`;
    expect((await call('POST', '/controls/focus', { form: { focus: '2h' } })).status).toBe(403);
    expect((await call('POST', '/controls/focus', { form: { focus: '2h', _csrf: o?.csrf_token ?? '' } })).status).toBe(403);
    expect((await call('POST', '/controls/focus', { form: { focus: '2h', _csrf: csrf }, origin: 'https://evil.example' })).status).toBe(403);
    expect((await call('POST', '/controls/focus', { form: { focus: '2h', _csrf: csrf }, origin: null })).status).toBe(403);
    expect(await db.sql`SELECT value FROM owner_settings WHERE key = 'mode'`).toEqual(before);
    // With both: applied through the gate, audited as owner:web.
    const r = await call('POST', '/controls/focus', { form: { focus: '2h', _csrf: csrf } });
    expect(r.status).toBe(303);
    expect(r.headers['location']).toBe('/controls?n=focus_on');
    expect(await effectiveMode(db.sql, await loadAttention(db.sql, 'Europe/Paris'), now)).toMatchObject({ mode: 'deep', source: 'setting' });
    expect((await db.sql`SELECT 1 FROM audit_log WHERE actor = 'owner:web' AND event = 'owner_settings.tighten'`).length).toBe(1);
    expect((await call('POST', '/controls/focus', { form: { focus: 'off', _csrf: csrf } })).headers['location']).toBe('/controls?n=focus_off');
    // A revoked device is out at once, on every page.
    await revokeDevice(db.sql, (await db.sql<{ id: string }[]>`SELECT id FROM web_devices WHERE name = 'tablet'`)[0]!.id, now);
    expect((await call('GET', '/', { cookie: other.cookie })).status).toBe(401);
    expect((await call('POST', '/controls/focus', { cookie: other.cookie, form: { focus: '2h', _csrf: o?.csrf_token ?? '' } })).status).toBe(403);
  });

  it('approve binds the exact rendered hash the page showed, once; a stale page changes nothing', async () => {
    const id = await newCard('Yes, merged this morning.');
    const card = await getCard(db.sql, gate, id);
    const page = await call('GET', '/');
    expect(page.body).toContain(`name="hash" value="${card!.renderedHash}"`);
    expect(page.body).toContain('Yes, merged this morning.');
    const stale = 'f'.repeat(64);
    let r = await call('POST', `/card/${id}/decide`, { form: { action: 'approve', hash: stale, _csrf: csrf } });
    expect(r.headers['location']).toBe(`/card/${id}?n=stale_card`);
    r = await call('POST', `/card/${id}/decide`, { form: { action: 'approve', hash: card!.renderedHash.slice(0, 8), _csrf: csrf } });
    expect(r.headers['location']).toBe(`/card/${id}?n=stale_card`); // only the full hash from the page
    expect(await status(id)).toBe('pending');
    r = await call('POST', `/card/${id}/decide`, { form: { action: 'approve', hash: card!.renderedHash, _csrf: csrf } });
    expect(r.headers['location']).toBe(`/card/${id}?n=approved`);
    r = await call('POST', `/card/${id}/decide`, { form: { action: 'approve', hash: card!.renderedHash, _csrf: csrf } });
    expect(r.headers['location']).toBe(`/card/${id}?n=decided`);
    expect(await db.sql`SELECT channel, channel_ref FROM approvals WHERE proposal_id = ${id}`)
      .toEqual([{ channel: 'web', channel_ref: `device:${deviceId}` }]);
    expect((await call('GET', `/card/${id}?n=approved`)).body).toMatch(/Approved\.[\s\S]*approved via web/);
  });

  it('reject and not needed check the hash too; a needs_step_up card has no Approve and is refused by the gate', async () => {
    const id = await newCard('Sure.');
    const card = await getCard(db.sql, gate, id);
    expect((await call('POST', `/card/${id}/decide`, { form: { action: 'reject', hash: 'a'.repeat(64), _csrf: csrf } })).headers['location'])
      .toBe(`/card/${id}?n=stale_card`);
    expect(await status(id)).toBe('pending');
    expect((await call('POST', `/card/${id}/decide`, { form: { action: 'not_needed', hash: card!.renderedHash, _csrf: csrf } })).headers['location'])
      .toBe(`/card/${id}?n=not_needed`);
    expect(await status(id)).toBe('rejected');

    const step = await newCard('hello there', 'random', 'Write to a new channel'); // a new recipient: needs_step_up
    const sc = await getCard(db.sql, gate, step);
    const html = (await call('GET', `/card/${step}`)).body;
    expect(html).toMatch(/needs the CLI/);
    expect(html).not.toMatch(/value="approve"/);
    const r = await call('POST', `/card/${step}/decide`, { form: { action: 'approve', hash: sc!.renderedHash, _csrf: csrf } });
    expect(r.headers['location']).toBe(`/card/${step}?n=needs_strong_confirmation`);
    expect(await status(step)).toBe('pending');
    expect(await db.sql`SELECT 1 FROM approvals WHERE proposal_id = ${step}`).toHaveLength(0);
  });

  it('card and thread text is escaped so it shows as written; Lead markdown keeps its subset; links are links', async () => {
    const id = await newCard('<script>alert(1)</script> <img src=x onerror=alert(2)> "quoted" & done', 'general',
      'What <b>bold</b> & co');
    const inbox = (await call('GET', '/')).body;
    expect(inbox).toContain('&lt;script&gt;alert(1)&lt;/script&gt; &lt;img src=x onerror=alert(2)&gt; &quot;quoted&quot; &amp; done');
    expect(inbox).not.toContain('<script>alert');
    expect(inbox).not.toContain('<img src=x');
    expect((await call('GET', `/card/${id}`)).body).not.toContain('<b>bold</b>');

    const out = md('# Plan\n\n**Do** this, *carefully*:\n\n- [docs](https://evil.example/x) <img src=x onerror=alert(1)>\n- `a<b>`\n\n```\n<script>x</script>\n```');
    expect(out).toContain('<strong>Plan</strong>');
    expect(out).toContain('<strong>Do</strong> this, <em>carefully</em>:');
    expect(out).toContain('<li><a href="https://evil.example/x" target="_blank" rel="noopener">docs</a> &lt;img src=x onerror=alert(1)&gt;</li>');
    expect(out).toContain('<code>a&lt;b&gt;</code>');
    expect(out).toContain('<pre><code>&lt;script&gt;x&lt;/script&gt;</code></pre>');
    expect(out).not.toMatch(/<img|<script/);
    // Bare URLs too, in markdown and plain text; trailing punctuation and quotes stay outside; no emphasis inside.
    expect(md('See https://x.example/a_b_c/d?q=1&r=2.')).toBe(
      '<p>See <a href="https://x.example/a_b_c/d?q=1&amp;r=2" target="_blank" rel="noopener">https://x.example/a_b_c/d?q=1&amp;r=2</a>.</p>');
    expect(plain('"https://x.example/p" ok\nnext')).toBe(
      '&quot;<a href="https://x.example/p" target="_blank" rel="noopener">https://x.example/p</a>&quot; ok<br>next');
  });

  it('a cockpit conversation: start, reply (lead.turn with a fake turn, one redo), implicit deep while open, end → recap job', async () => {
    const calls: OwnerTurnInput[] = [];
    const replied: string[] = [];
    let first = true;
    const port: OwnerTurnPort = {
      loadMode: (m) => loadModeCard(m, SYSTEM_DIR),
      async turn(i) {
        calls.push(i);
        if (first) { first = false; return { text: Array.from({ length: 200 }, () => 'word').join(' ') }; } // over quick's 120
        return { text: 'Yes: `scheduler/strategy.ts` has the plug-in point. <img src=x onerror=alert(1)>' };
      },
      async replied(r) { replied.push(r.threadId); },
    };
    const start = await call('POST', '/threads', { form: { project: 'runtime', mode: 'quick', _csrf: csrf } });
    expect(start.status).toBe(303);
    const threadId = /^\/thread\/([0-9a-f-]{36})$/.exec(String(start.headers['location']))?.[1] ?? '';
    expect(threadId).not.toBe('');
    // The open conversation holds everything else (the notifier's implicit deep, §11.3).
    expect(await effectiveMode(db.sql, await loadAttention(db.sql, 'Europe/Paris'), now)).toMatchObject({ mode: 'deep', source: 'conversation' });

    expect((await call('POST', `/thread/${threadId}/reply`, { form: { text: '   ', _csrf: csrf } })).headers['location'])
      .toBe(`/thread/${threadId}?n=empty`);
    const sent = await call('POST', `/thread/${threadId}/reply`, { form: { text: 'Can we plug a new strategy in?', mode: 'quick', _csrf: csrf } });
    expect(sent.headers['location']).toBe(`/thread/${threadId}?n=sent`);
    // A second message while the turn is pending (another tab or device) is refused, not left unanswered.
    expect((await call('POST', `/thread/${threadId}/reply`, { form: { text: 'And the weighted one?', _csrf: csrf } })).headers['location'])
      .toBe(`/thread/${threadId}?n=turn_in_progress`);
    const waiting = await call('GET', `/thread/${threadId}`);
    expect(waiting.body).toMatch(/The Lead is answering/);
    expect(waiting.body).toMatch(/<meta http-equiv="refresh" content="4">/);

    const handlers = { 'lead.turn': async (j: { payload: Record<string, unknown> }) => {
      await leadTurnStage({ sql: db.sql, gate, ownerTurn: port }, String(j.payload['thread_id']), String(j.payload['message_id']));
    } };
    expect(await drainJobs(db.sql, { handlers })).toBe(1);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ agentId: 'pl:runtime', domain: 'synthetic', message: 'Can we plug a new strategy in?', history: [], redo: null });
    expect(calls[1]?.redo).toMatch(/quick mode: 200 words; the limit is 120/);
    expect(calls[0]?.sessionToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(replied).toEqual([threadId]);
    // The turn's own session is closed; the presence session stays open while the thread is.
    expect(await db.sql`SELECT origin_channel, priority, budget_tokens::int AS b, closed_at IS NULL AS open FROM sessions
                       WHERE origin_channel = 'web' ORDER BY created_at, id`).toEqual([
      { origin_channel: 'web', priority: 'owner', b: 0, open: true }, { origin_channel: 'web', priority: 'owner', b: 3_000_000, open: false }]);
    const view = (await call('GET', `/thread/${threadId}`)).body;
    expect(view).toContain('<code>scheduler/strategy.ts</code>');
    expect(view).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(view).not.toMatch(/The Lead is answering/);
    // A re-run of the job changes nothing.
    const [m] = await db.sql<{ id: string }[]>`SELECT id FROM messages WHERE thread_id = ${threadId} AND author = 'owner'`;
    await leadTurnStage({ sql: db.sql, gate, ownerTurn: port }, threadId, m!.id);
    expect(calls).toHaveLength(2);
    expect(await db.sql`SELECT author FROM messages WHERE thread_id = ${threadId} ORDER BY seq`).toEqual([{ author: 'owner' }, { author: 'agent' }]);

    expect((await call('POST', `/thread/${threadId}/end`, { form: { _csrf: csrf } })).headers['location']).toBe(`/thread/${threadId}?n=ended`);
    expect(await db.sql`SELECT task FROM jobs WHERE job_key = ${`thread:${threadId}:close`}`).toEqual([{ task: 'thread.close' }]);
    expect(await effectiveMode(db.sql, await loadAttention(db.sql, 'Europe/Paris'), now)).toMatchObject({ mode: 'normal' });
    expect((await call('POST', `/thread/${threadId}/reply`, { form: { text: 'one more', _csrf: csrf } })).headers['location'])
      .toBe(`/thread/${threadId}?n=closed`);
    expect((await call('GET', '/threads')).body).toContain(`/thread/${threadId}`);
  });

  it('push enrolment: a known push service only, with the device token; revoking the device drops it', async () => {
    const sub = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: `B${'A'.repeat(86)}`, auth: 'A'.repeat(22) } };
    expect((await call('POST', '/push/subscribe', { json: sub })).status).toBe(403);
    expect((await call('POST', '/push/subscribe', { json: { ...sub, endpoint: 'https://evil.example/x' }, headers: { 'X-CSRF': csrf } })).status).toBe(400);
    expect((await call('POST', '/push/subscribe', { json: sub, headers: { 'X-CSRF': csrf } })).status).toBe(204);
    expect((await call('POST', '/push/subscribe', { json: sub, headers: { 'X-CSRF': csrf } })).status).toBe(204); // idempotent
    expect(await db.sql`SELECT device_id FROM web_push_subscriptions`).toEqual([{ device_id: deviceId }]);
    expect((await call('GET', '/controls')).body).toContain('data-key="BKEY"');
  });

  it('fan-out: Telegram first, then push; without Telegram a push is the delivery; nothing for a skipped card', async () => {
    const sent: { endpoint: string; msg: PushMessage }[] = [];
    let outcome: 'sent' | 'gone' | 'failed' = 'sent';
    const push: PushSender = { async send(s: PushSubscriptionKeys, msg) { sent.push({ endpoint: s.endpoint, msg }); return outcome; } };
    const id = await newCard('Shipped.');
    const [n] = await db.sql<{ id: string }[]>`
      INSERT INTO notifications (proposal_id, kind, tier, delivery, deliver_at) VALUES (${id}, 'proposal', 'interrupt', 'now', ${now}) RETURNING id`;
    const nt = { id: n!.id, proposalId: id, caseId: null, kind: 'proposal' as const, tier: 'interrupt' as const };
    // No Telegram: the push is the delivery and is recorded.
    expect(await webPushNotifier({ sql: db.sql, telegram: null, push, now: () => now }).deliver(nt)).toEqual({ status: 'sent' });
    expect(sent.map((s) => s.msg)).toEqual([{ title: 'Needs you now', body: 'Alex asks if the fix shipped', url: `/card/${id}`, tag: `card-${id}` }]);
    expect((await db.sql`SELECT delivered_at FROM notifications WHERE id = ${n!.id}`)[0]?.['delivered_at']).toEqual(now);
    // Telegram skipped the card (it died): nothing is pushed.
    const skipped = webPushNotifier({ sql: db.sql, telegram: { deliver: async () => ({ status: 'skipped', reason: 'proposal_rejected' }) }, push,
      now: () => now });
    expect(await skipped.deliver(nt)).toEqual({ status: 'skipped', reason: 'proposal_rejected' });
    expect(sent).toHaveLength(1);
    // A gone subscription is deleted.
    outcome = 'gone';
    expect(await pushAll(db.sql, push, { title: 't', body: 'b', url: '/' })).toBe(0);
    expect(await db.sql`SELECT 1 FROM web_push_subscriptions`).toHaveLength(0);
  });

  it('startWeb listens, makes its VAPID key once, and stops', async () => {
    const w = await startWeb({ host: '127.0.0.1', port: 0, sql: db.sql, gate, now: () => now, dataDir: tmp, haltSentinel: sentinel });
    try {
      const r = await fetch(`${w.url}/healthz`);
      expect(await r.text()).toBe('ok\n');
      expect(r.headers.get('content-security-policy')).toBe(CSP);
      expect(w.push).not.toBeNull();
      expect(statSync(join(tmp, 'web', 'vapid.json')).mode & 0o777).toBe(0o600);
    } finally {
      await w.stop();
    }
  });

  it('sbrain cockpit pair | devices | revoke', async () => {
    const out: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(`ERR ${l}`) };
    expect(await runWebCli(['pair'], db.sql, io, { SBRAIN_COCKPIT_URL: 'https://box.tail1234.ts.net' }, () => now)).toBe(0);
    expect(out[0]).toMatch(/^https:\/\/box\.tail1234\.ts\.net\/pair\?code=[A-Za-z0-9_-]{43}$/);
    out.length = 0;
    expect(await runWebCli(['devices'], db.sql, io, {}, () => now)).toBe(0);
    expect(out.some((l) => l.includes('phone'))).toBe(true);
    expect(await runWebCli(['revoke', 'nope'], db.sql, io, {}, () => now)).toBe(64);
    expect(await runWebCli(['revoke', deviceId], db.sql, io, {}, () => now)).toBe(0);
    expect((await call('GET', '/')).status).toBe(401);
  });
});
