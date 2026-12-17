// The web cockpit against a live database (M3, issue #44; D-200 to D-206). Zero-tolerance here: only a paired,
// unrevoked device acts; every POST needs the device's form token and a same-origin Origin; an approval binds the
// exact rendered hash the page showed and is single-use (no step-up since D-256: every card is approvable here); agent
// and sender text never becomes markup; pages carry the CSP and load no inline script.

import { execFileSync } from 'node:child_process';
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
import { runWebCli, startCockpitWeb } from '../src/cockpit/web/cli.js';
import { startWeb } from '../src/cockpit/web/index.js';
import { loadInstanceConfig, systemDirPath } from '../src/core/config.js';
import { loadModeCard } from '../src/core/modes.js';
import { ensureKnowledgeRepo } from '../src/harness/knowledge.js';
import { m0Registry } from '../src/gate/actions.js';
import { openSession, propose, type GateDeps } from '../src/gate/gateway.js';
import { drainJobs } from '../src/orch/jobs.js';
import { effectiveMode, loadAttention } from '../src/orch/notifier.js';
import { leadTurnStage } from '../src/orch/ownerturn.js';
import type { OwnerTurnInput, OwnerTurnPort } from '../src/orch/ports.js';
import { loadWorld, seedWorld } from '../src/orch/world.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';
import { drafting, storeDraft } from './support/drafts.js';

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
    origin?: string | null; host?: string; headers?: Record<string, string>; port?: number } = {}): Promise<Res> {
    const body = o.form ? new URLSearchParams(o.form).toString() : o.json !== undefined ? JSON.stringify(o.json) : null;
    const headers: Record<string, string> = { ...(o.headers ?? {}) };
    if (o.host) headers['Host'] = o.host;
    if (o.cookie ?? cookie) headers['Cookie'] = `sb_dev=${o.cookie ?? cookie}`;
    if (method === 'POST' && o.origin !== null) headers['Origin'] = o.origin ?? origin();
    if (body !== null) headers['Content-Type'] = o.form ? 'application/x-www-form-urlencoded' : 'application/json';
    return new Promise((resolve, reject) => {
      const r = request({ host: '127.0.0.1', port: o.port ?? port, path, method, headers }, (res) => {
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
    const s = await openSession(db.sql, gate, { agentId: 'main', domain: 'synthetic', originChannel: 'event' });
    const p = await propose(db.sql, gate, { sessionId: s.id, what, why: 'Direct question', recommend: 'Reply yes',
      actions: await drafting(db.sql, s.id, [{ type: 'chat.send', params: { channel, thread_key: null, text } }]) });
    if (!p.ok) throw new Error(`propose failed: ${p.reason}`);
    return p.proposalId;
  }
  const status = async (id: string) => (await db.sql<{ status: string }[]>`SELECT status FROM proposals WHERE id = ${id}`)[0]?.status;

  beforeAll(async () => {
    db = await freshDb();
    await seedWorld(db.sql, await loadWorld(DEFAULT_WORLD_DIR));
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
    await db.drop();
    rmSync(tmp, { recursive: true, force: true });
  });

  it('every page carries the CSP and the security headers, and no inline script or style', async () => {
    for (const path of ['/', '/threads', '/knowledge', '/controls', '/app.js', '/sw.js', '/manifest.webmanifest', '/icon-192.png']) {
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

  it('a browser form post with Origin: null passes on Sec-Fetch-Site: same-origin; pages send no referrer to other sites (D-412)', async () => {
    const page = await call('GET', '/pair?code=' + 'x'.repeat(43), { cookie: '' });
    expect(page.headers['referrer-policy']).toBe('same-origin');
    expect(page.body).toContain('<meta name="referrer" content="same-origin">');
    const { code } = await createPairingCode(db.sql, now);
    const r = await call('POST', '/pair', { cookie: '', form: { code, name: 'browser' }, origin: 'null',
      headers: { 'Sec-Fetch-Site': 'same-origin' } });
    expect(r.status).toBe(303);
  });

  it('behind a proxy that forwards Host 127.0.0.1: a POST from the public URL passes only when it is configured; its cookie is Secure (D-413)', async () => {
    const PUBLIC = 'https://box.example.ts.net';
    const local = `127.0.0.1:${port}`;
    // Without SBRAIN_COCKPIT_URL the main server knows no public origin: refused.
    const { code: c0 } = await createPairingCode(db.sql, now);
    expect((await call('POST', '/pair', { cookie: '', form: { code: c0, name: 'x' }, host: local, origin: PUBLIC })).status).toBe(403);
    // `X-Forwarded-Proto: https` from the proxy: the cookie is Secure even on a loopback Host.
    const fwd = await call('POST', '/pair', { cookie: '', form: { code: c0, name: 'fwd' }, host: local,
      headers: { 'X-Forwarded-Proto': 'https' } });
    expect(fwd.status).toBe(303);
    expect(String(fwd.headers['set-cookie'])).toMatch(/; Secure$/);
    const pub = createWebServer({ sql: db.sql, gate, now: () => now, haltSentinel: sentinel, killAll: () => 0, publicUrl: `${PUBLIC}/` });
    await new Promise<void>((r) => pub.listen(0, '127.0.0.1', () => r()));
    const pport = (pub.address() as AddressInfo).port;
    try {
      const plocal = `127.0.0.1:${pport}`;
      const { code } = await createPairingCode(db.sql, now);
      expect((await call('POST', '/pair', { cookie: '', form: { code, name: 'x' }, host: plocal, origin: 'https://evil.example',
        port: pport })).status).toBe(403);
      expect((await call('POST', '/pair', { cookie: '', form: { code, name: 'x' }, host: plocal, origin: 'http://box.example.ts.net',
        port: pport })).status).toBe(403); // not the public origin: the scheme differs
      const ok = await call('POST', '/pair', { cookie: '', form: { code, name: 'tailnet' }, host: plocal, origin: PUBLIC, port: pport });
      expect(ok.status).toBe(303);
      const sc = String(ok.headers['set-cookie']);
      expect(sc).toMatch(/; Secure$/);
      const dev = /sb_dev=([A-Za-z0-9_-]{43})/.exec(sc)?.[1] ?? '';
      const [d] = await db.sql<{ csrf_token: string }[]>`SELECT csrf_token FROM web_devices WHERE name = 'tailnet'`;
      // Every form of the paired device passes the same way, the Knowledge section's included.
      // (An unknown project: the form is processed and answered, and nothing changes for the tests that follow.)
      expect((await call('POST', '/threads', { cookie: dev, form: { project: 'no-such-project', mode: 'quick', _csrf: d?.csrf_token ?? '' },
        host: plocal, origin: PUBLIC, port: pport })).headers['location']).toBe('/threads?n=no_project');
      const kn = await call('POST', '/knowledge/feedback', { cookie: dev, form: { _csrf: d?.csrf_token ?? '' }, host: plocal,
        origin: PUBLIC, port: pport });
      expect(kn.status).not.toBe(403);
      expect(kn.status).toBeLessThan(500);
      expect((await call('POST', '/knowledge/feedback', { cookie: dev, form: { _csrf: d?.csrf_token ?? '' }, host: plocal,
        origin: 'https://evil.example', port: pport })).status).toBe(403);
      // The Host-equals-Origin rule still holds next to it (tailscale serve forwards the tailnet name as Host).
      const { code: c2 } = await createPairingCode(db.sql, now);
      expect((await call('POST', '/pair', { cookie: '', form: { code: c2, name: 'ts' }, host: 'box.example.ts.net', origin: PUBLIC,
        port: pport })).status).toBe(303);
    } finally {
      await new Promise<void>((r) => pub.close(() => r()));
    }
  });

  it('pairing: a GET never redeems; a code works once, for 10 minutes; the cookie is HttpOnly, SameSite=Strict, Secure off localhost', async () => {
    expect((await call('GET', '/', { cookie: 'x'.repeat(43) })).status).toBe(401);
    const { code } = await createPairingCode(db.sql, now);
    for (let i = 0; i < 2; i++) expect((await call('GET', `/pair?code=${code}`, { cookie: '' })).body).toMatch(/Pair this device/);
    expect((await call('POST', '/pair', { cookie: '', form: { code, name: 'x' }, origin: null })).status).toBe(403); // no Origin
    expect((await call('POST', '/pair', { cookie: '', form: { code, name: 'x' }, origin: 'https://evil.example' })).status).toBe(403);
    // `Origin: null` (D-412): refused unless the browser itself says the form is this site's.
    expect((await call('POST', '/pair', { cookie: '', form: { code, name: 'x' }, origin: 'null' })).status).toBe(403);
    expect((await call('POST', '/pair', { cookie: '', form: { code, name: 'x' }, origin: 'null',
      headers: { 'Sec-Fetch-Site': 'cross-site' } })).status).toBe(403);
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
    expect((await db.sql`SELECT 1 FROM audit_log WHERE actor = 'owner:web' AND event = 'owner_settings.set'`).length).toBe(1);
    expect((await call('POST', '/controls/focus', { form: { focus: 'off', _csrf: csrf } })).headers['location']).toBe('/controls?n=focus_off');
    // A revoked device is out at once, on every page.
    await revokeDevice(db.sql, (await db.sql<{ id: string }[]>`SELECT id FROM web_devices WHERE name = 'tablet'`)[0]!.id, now);
    expect((await call('GET', '/', { cookie: other.cookie })).status).toBe(401);
    expect((await call('POST', '/controls/focus', { cookie: other.cookie, form: { focus: '2h', _csrf: o?.csrf_token ?? '' } })).status).toBe(403);
  });

  it('a card page is read-only: its text and status, no buttons and no decide route (no approval cards, D-318)', async () => {
    const id = await newCard('Yes, merged this morning.');
    const html = (await call('GET', `/card/${id}`)).body;
    expect(html).toContain('Yes, merged this morning.');
    expect(html).toContain('Card · approved');
    expect(html).not.toMatch(/value="approve"|name="hash"/);
    expect((await call('GET', '/')).body).toContain(`/card/${id}`);
    const r = await call('POST', `/card/${id}/decide`, { form: { action: 'approve', hash: 'abababab', _csrf: csrf } });
    expect(r.status).toBe(404);
    expect(await status(id)).toBe('approved');
  });

  it('card and thread text is escaped so it shows as written; Lead markdown keeps its subset; links are links', async () => {
    const id = await newCard('<script>alert(1)</script> <img src=x onerror=alert(2)> "quoted" & done', 'general',
      'What <b>bold</b> & co');
    const page = (await call('GET', `/card/${id}`)).body;
    expect(page).toContain('&lt;script&gt;alert(1)&lt;/script&gt; &lt;img src=x onerror=alert(2)&gt; &quot;quoted&quot; &amp; done');
    expect(page).not.toContain('<script>alert');
    expect(page).not.toContain('<img src=x');
    expect(page).not.toContain('<b>bold</b>');
    expect((await call('GET', '/')).body).not.toContain('<b>bold</b>');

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
    // A second message while the turn is pending (another tab or device) is queued, never refused (D-317): the newer
    // message's turn answers both.
    expect((await call('POST', `/thread/${threadId}/reply`, { form: { text: 'And the weighted one?', _csrf: csrf } })).headers['location'])
      .toBe(`/thread/${threadId}?n=sent`);
    const waiting = await call('GET', `/thread/${threadId}`);
    // Waiting: the live view says so; no meta refresh wipes what the owner types (D-434: the page's script follows the turn).
    expect(waiting.body).toMatch(/<section class="turn" id="turn" data-agent="runtime · project Lead">/);
    expect(waiting.body).toContain('Sent. runtime · project Lead starts in a moment.');
    expect(waiting.body).not.toMatch(/http-equiv="refresh"/);

    const handlers = { 'lead.turn': async (j: { payload: Record<string, unknown> }) => {
      await leadTurnStage({ sql: db.sql, gate, ownerTurn: port }, String(j.payload['thread_id']), String(j.payload['message_id']));
    } };
    expect(await drainJobs(db.sql, { handlers })).toBe(2);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ agentId: 'pl:runtime', domain: 'synthetic', message: 'And the weighted one?',
      history: [{ author: 'owner', text: 'Can we plug a new strategy in?' }], redo: null });
    expect(calls[1]?.redo).toMatch(/quick mode: 200 words; the limit is 120/);
    expect(calls[0]?.sessionToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(replied).toEqual([threadId]);
    // The turn's own session is closed; the presence session stays open while the thread is.
    expect(await db.sql`SELECT origin_channel, priority, closed_at IS NULL AS open FROM sessions
                       WHERE origin_channel = 'web' ORDER BY created_at, id`).toEqual([
      { origin_channel: 'web', priority: 'owner', open: true }, { origin_channel: 'web', priority: 'owner', open: false }]);
    const view = (await call('GET', `/thread/${threadId}`)).body;
    expect(view).toContain('<code>scheduler/strategy.ts</code>');
    expect(view).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(view).toMatch(/<section class="turn" id="turn" data-agent="runtime · project Lead" hidden>/);
    // A re-run of the job changes nothing.
    const [m] = await db.sql<{ id: string }[]>`SELECT id FROM messages WHERE thread_id = ${threadId} AND author = 'owner'`;
    await leadTurnStage({ sql: db.sql, gate, ownerTurn: port }, threadId, m!.id);
    expect(calls).toHaveLength(2);
    expect(await db.sql`SELECT author FROM messages WHERE thread_id = ${threadId} ORDER BY seq`)
      .toEqual([{ author: 'owner' }, { author: 'owner' }, { author: 'agent' }]);

    expect((await call('POST', `/thread/${threadId}/end`, { form: { _csrf: csrf } })).headers['location']).toBe(`/thread/${threadId}?n=ended`);
    expect(await db.sql`SELECT task FROM jobs WHERE job_key = ${`thread:${threadId}:close`}`).toEqual([{ task: 'thread.close' }]);
    expect(await effectiveMode(db.sql, await loadAttention(db.sql, 'Europe/Paris'), now)).toMatchObject({ mode: 'normal' });
    expect((await call('POST', `/thread/${threadId}/reply`, { form: { text: 'one more', _csrf: csrf } })).headers['location'])
      .toBe(`/thread/${threadId}?n=closed`);
    expect((await call('GET', '/threads')).body).toContain(`/thread/${threadId}`);
  });

  it('review cards (D-353): the inbox shows each waiting draft, escaped; Send sends once; the send mode switches', async () => {
    const s = await openSession(db.sql, gate, { agentId: 'main', domain: 'synthetic', originChannel: 'event' });
    const text = 'Sure <b>Thursday</b> & "10:00"';
    const id = await storeDraft(db.sql, s.id, text, { conversation: 'sim:runtime', threadKey: 'sim:runtime' });
    await db.sql`UPDATE message_drafts SET review = 'waiting' WHERE id = ${id}`;
    const inbox = (await call('GET', '/')).body;
    expect(inbox).toContain('Drafts to review');
    expect(inbox).toContain('Sure &lt;b&gt;Thursday&lt;/b&gt; &amp; &quot;10:00&quot;');
    expect(inbox).toContain(`action="/draft/${id}/send"`);
    expect(inbox).toContain(`action="/draft/${id}/edit"`);
    // A POST without the form token changes nothing; with it, one send, and a second tap nothing more.
    expect((await call('POST', `/draft/${id}/send`, { form: { _csrf: 'nope' } })).status).toBe(403);
    const r = await call('POST', `/draft/${id}/send`, { form: { _csrf: csrf } });
    expect(r).toMatchObject({ status: 303, headers: { location: '/?n=draft_sent' } });
    expect((await call('POST', `/draft/${id}/send`, { form: { _csrf: csrf } })).headers['location']).toBe('/?n=draft_done');
    expect(await db.sql`SELECT params->>'text' AS text FROM actions WHERE params->>'draft_id' = ${id}`).toEqual([{ text }]);
    expect((await call('GET', '/')).body).not.toContain(`/draft/${id}/send`);
    // The send mode, from Controls.
    expect((await call('GET', '/controls')).body).toContain('Send mode');
    expect((await call('POST', '/controls/send', { form: { _csrf: csrf, mode: 'review' } })).headers['location']).toBe('/controls?n=send_review');
    expect(await db.sql`SELECT value FROM owner_settings WHERE key = 'send_mode'`).toEqual([{ value: 'review' }]);
    await db.sql`UPDATE owner_settings SET value = '"auto"' WHERE key = 'send_mode'`; // the world's, for the tests below
  });

  it('push enrolment: any push endpoint, with the device token; revoking the device drops it', async () => {
    const sub = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: `B${'A'.repeat(86)}`, auth: 'A'.repeat(22) } };
    expect((await call('POST', '/push/subscribe', { json: sub })).status).toBe(403);
    expect((await call('POST', '/push/subscribe', { json: { ...sub, endpoint: 'not a url' }, headers: { 'X-CSRF': csrf } })).status).toBe(400);
    expect((await call('POST', '/push/subscribe', { json: { ...sub, keys: { ...sub.keys, auth: 'no spaces!' } }, headers: { 'X-CSRF': csrf } })).status).toBe(400);
    expect((await call('POST', '/push/subscribe', { json: sub, headers: { 'X-CSRF': csrf } })).status).toBe(204);
    expect((await call('POST', '/push/subscribe', { json: sub, headers: { 'X-CSRF': csrf } })).status).toBe(204); // idempotent
    expect(await db.sql`SELECT device_id FROM web_push_subscriptions`).toEqual([{ device_id: deviceId }]);
    expect((await call('GET', '/controls')).body).toContain('data-key="BKEY"');
  });

  it('fan-out: Telegram first, then push; without Telegram a push is the delivery; nothing for a skipped one', async () => {
    const sent: { endpoint: string; msg: PushMessage }[] = [];
    let outcome: 'sent' | 'gone' | 'failed' = 'sent';
    const push: PushSender = { async send(s: PushSubscriptionKeys, msg) { sent.push({ endpoint: s.endpoint, msg }); return outcome; } };
    const [n] = await db.sql<{ id: string }[]>`
      INSERT INTO notifications (kind, tier, delivery, deliver_at, body)
      VALUES ('agent', 'interrupt', 'now', ${now}, ${db.sql.json({ what: 'main: Alex asks if the fix shipped' })}) RETURNING id`;
    const nt = { id: n!.id, proposalId: null, kind: 'agent' as const, tier: 'interrupt' as const };
    // No Telegram: the push is the delivery and is recorded.
    expect(await webPushNotifier({ sql: db.sql, telegram: null, push, now: () => now }).deliver(nt)).toEqual({ status: 'sent' });
    expect(sent.map((s) => s.msg)).toEqual([{ title: 'sbrain', body: 'main: Alex asks if the fix shipped', url: '/', tag: n!.id }]);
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

  it('sbrain cockpit web: the web cockpit alone, with the instance\'s knowledge repository and the owner\'s time zone', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sbrain-web-alone-'));
    const knowledge = join(root, 'knowledge');
    expect(ensureKnowledgeRepo(knowledge).error).toBeNull();
    const head = execFileSync('git', ['-C', knowledge, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const cfg = loadInstanceConfig({ SBRAIN_ENV: 'dev', SBRAIN_DATA_DIR: join(root, 'data'), SBRAIN_KNOWLEDGE_DIR: knowledge });
    const jobs = async () => (await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM jobs`)[0]?.n;
    const before = await jobs();
    // SBRAIN_WEB=off turns serve's web module off; the command asks for the web cockpit itself, so it still listens.
    const w = await startCockpitWeb({ sql: db.sql, cfg, env: { SBRAIN_WEB: 'off', SBRAIN_WEB_PORT: '0', SBRAIN_WEB_PUSH: 'off',
      SBRAIN_HALT_SENTINEL: sentinel } });
    try {
      expect(w.push).toBeNull();
      const get = (path: string) => fetch(`${w.url}${path}`, { headers: { Cookie: `sb_dev=${cookie}` } });
      const k = await get('/knowledge');
      expect(k.status).toBe(200);
      expect(k.headers.get('content-security-policy')).toBe(CSP);
      expect(await k.text()).toContain('aria-current="page">Knowledge</a>');
      // The history reads the configured repository (the one serve would use), not the index alone.
      const h = await get('/knowledge/history?path=MEMORY.md');
      expect(h.status).toBe(200);
      expect(await h.text()).toContain(head.slice(0, 8));
      expect((await get('/')).status).toBe(200);
      expect(await jobs()).toBe(before);
    } finally {
      await w.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('sbrain cockpit pair | devices | revoke', async () => {
    const out: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(`ERR ${l}`) };
    expect(await runWebCli(['pair'], db.sql, io, { SBRAIN_COCKPIT_URL: 'https://box.tail1234.ts.net' }, () => now)).toBe(0);
    expect(out[0]).toMatch(/^https:\/\/box\.tail1234\.ts\.net\/pair\?code=[A-Za-z0-9_-]{43}$/);
    expect(out).toHaveLength(2);
    out.length = 0;
    // Unset: the local link, and the one command that puts the cockpit on the tailnet (D-413).
    expect(await runWebCli(['pair'], db.sql, io, {}, () => now)).toBe(0);
    expect(out[0]).toMatch(/^http:\/\/localhost:8792\/pair\?code=[A-Za-z0-9_-]{43}$/);
    expect(out[2]).toContain('`sudo sbrain cockpit expose` publishes the cockpit on your tailnet');
    out.length = 0;
    expect(await runWebCli(['devices'], db.sql, io, {}, () => now)).toBe(0);
    expect(out.some((l) => l.includes('phone'))).toBe(true);
    expect(await runWebCli(['revoke', 'nope'], db.sql, io, {}, () => now)).toBe(64);
    expect(await runWebCli(['revoke', deviceId], db.sql, io, {}, () => now)).toBe(0);
    expect((await call('GET', '/')).status).toBe(401);
  });
});
