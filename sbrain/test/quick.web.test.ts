// The /quick page and its routes (D-428) against a live database, with a fake pool (no model is called), and once
// with the real pool on a fake warm process for Send. Zero-tolerance here: a GET never asks the model; only a paired
// device asks, with its X-CSRF token and a same-origin Origin; halted or no serve answers at once and calls no pool;
// sender and model text never becomes markup; the cockpit's own Telegram chats are never listed; nothing is sent
// without the Send tap, and a second tap sends nothing. Synthetic data only. Runs only with SBRAIN_TEST_DATABASE_URL.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPairingCode } from '../src/cockpit/web/auth.js';
import { answeredBy, QUICK_JS, QUICK_MANIFEST, type LaneState, type QuickWeb } from '../src/cockpit/web/quick.js';
import { CSP, createWebServer } from '../src/cockpit/web/server.js';
import { sha256 } from '../src/core/hash.js';
import { gateRegistry } from '../src/gate/actions.js';
import { openSession, type GateDeps } from '../src/gate/gateway.js';
import type { LanePicker } from '../src/llmproxy/picker.js';
import { addProject } from '../src/orch/projects.js';
import { createQuickPool, DEFAULT_QUESTION, type QuickAnswer, type QuickAsk, type QuickKey, type QuickPool, type WarmSpawn } from '../src/orch/quick.js';
import { cockpitConversations } from '../src/serve.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

interface Res { status: number; headers: Record<string, string | string[] | undefined>; body: string }

const ANSWER_ID = '0193e7a0-0000-7000-8000-000000000001';

describe('the cockpit\'s own Telegram chats (serve)', () => {
  it('are the bot chat, a group cockpit chat and the forum', () => {
    expect(cockpitConversations(null)).toEqual([]);
    expect(cockpitConversations({ api: {} as never, ownerId: 7, ownerChatId: 7, botId: 555, forumChatId: -1009 }))
      .toEqual(['telegram:555', 'telegram:-1009']);
    expect(cockpitConversations({ api: {} as never, ownerId: 7, ownerChatId: -42 })).toEqual(['telegram:-42']);
  });
});

describe.skipIf(!TEST_DB_URL)('/quick (live database)', () => {
  let db: FreshDb;
  const tmp = mkdtempSync(join(tmpdir(), 'sbrain-quickweb-'));
  const sentinel = join(tmp, 'halt', 'HALT');
  const gate: GateDeps = { registry: gateRegistry(), timeZone: 'UTC', haltSentinel: sentinel, now: () => new Date() };
  const servers: ReturnType<typeof createWebServer>[] = [];
  let port = 0;
  let alonePort = 0;
  let cookie = '';
  let csrf = '';
  let sam = '';
  let n = 0;
  const T0 = Date.now() - 3_600_000;

  /** The pool the server holds: each test sets what it answers; `calls` records every ask. */
  let calls: QuickAsk[] = [];
  let impl: (q: QuickAsk, onDelta: (s: string) => void, onStep?: (s: { text: string }) => void) => Promise<QuickAnswer>;
  let lane: LaneState = { open: true };
  let prepared: Partial<QuickKey>[] = [];
  const pool: QuickPool = { ask: (q, d, s) => { calls.push(q); return impl(q, d, s); }, start: async () => {}, close: async () => {},
    prepare: async (k) => { prepared.push(k); }, last: async () => ({ project: null, model: 'opus' }) };
  const quick: QuickWeb = { pool, exclude: ['telegram:555'], lane: async () => lane };
  const streams = (q: QuickAsk, onDelta: (s: string) => void): Promise<QuickAnswer> => {
    for (const w of ['Yes, ', 'it shipped ', '<b>today</b>.']) onDelta(w);
    return Promise.resolve({ ok: true, answerId: ANSWER_ID, text: 'Yes, it shipped <b>today</b>.', canSend: q.eventId !== undefined,
      project: q.project ?? null, model: q.model ?? 'opus' });
  };

  function call(method: string, path: string, o: { cookie?: string; form?: Record<string, string>; json?: unknown;
    origin?: string | null; headers?: Record<string, string>; port?: number } = {}): Promise<Res> {
    const p = o.port ?? port;
    const body = o.form ? new URLSearchParams(o.form).toString() : o.json !== undefined ? JSON.stringify(o.json) : null;
    const headers: Record<string, string> = { ...(o.headers ?? {}) };
    if (o.cookie ?? cookie) headers['Cookie'] = `sb_dev=${o.cookie ?? cookie}`;
    if (method === 'POST' && o.origin !== null) headers['Origin'] = o.origin ?? `http://127.0.0.1:${p}`;
    if (body !== null) headers['Content-Type'] = o.form ? 'application/x-www-form-urlencoded' : 'application/json';
    return new Promise((resolve, reject) => {
      const r = request({ host: '127.0.0.1', port: p, path, method, headers }, (res) => {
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
  const ask = (json: unknown, o: { port?: number; csrf?: string | null } = {}) => call('POST', '/quick/ask', { json, ...(o.port ? { port: o.port } : {}),
    headers: o.csrf === null ? {} : { 'X-CSRF': o.csrf ?? csrf } });
  /** An event stream's events, in order. */
  const events = (body: string): { event: string; data: Record<string, unknown> }[] => body.split('\n\n').filter((b) => b.trim() !== '')
    .map((b) => ({ event: /^event: (.*)$/m.exec(b)?.[1] ?? '', data: JSON.parse(/^data: (.*)$/m.exec(b)?.[1] ?? '{}') as Record<string, unknown> }));

  const message = async (o: { source: string; conv: string; type: string; text: string; who?: string | null; mention?: boolean }) => {
    n++;
    const [e] = await db.sql<{ id: string }[]>`
      INSERT INTO events (source_id, domain, direction, object_key, object_version, occurred_at, thread_key, author_id, text,
                          content_hash, origin)
      VALUES (${o.source}, 'work', 'in', ${`${o.conv}:${n}`}, 1, ${new Date(T0 + n * 1000)}, ${o.conv}, ${o.who === null ? null : sam},
              ${o.text}, ${sha256(`w-${n}`)}, 'external')
      RETURNING id::text`;
    await db.sql`INSERT INTO event_stages (event_id, stage, result) VALUES (${e?.id ?? null}, 'normalize',
      ${db.sql.json({ kind: 'message', conversation: { key: o.conv, type: o.type, title: null }, author: null,
        mentions_owner: o.mention ?? false, badges: [], forwarded: null, attachments: [], invalidated: [] })})`;
    return e?.id ?? '';
  };

  const listen = async (s: ReturnType<typeof createWebServer>): Promise<number> => {
    servers.push(s);
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
    return (s.address() as AddressInfo).port;
  };

  beforeAll(async () => {
    db = await freshDb();
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('main', 'main', 'agent', '{"workdir": "knowledge"}', ${'0'.repeat(64)})`;
    await db.sql`INSERT INTO sources (id, connector, account_ref, domain, directions, status, authorized_by) VALUES
      ('slack-work', 'slack', 'T01', 'work', ARRAY['in', 'out'], 'active', 'owner'),
      ('telegram-perso', 'telegram_user', 'me', 'work', ARRAY['in', 'out'], 'active', 'owner')`;
    const [p] = await db.sql<{ id: string }[]>`INSERT INTO entities (kind, name) VALUES ('person', 'Sam <i>R</i>') RETURNING id::text`;
    sam = p?.id ?? '';
    await addProject(db.sql, { name: 'parser-demo', repo: 'example-org/parser-demo', domain: 'work', defaultBranch: 'main',
      url: 'https://github.com/example-org/parser-demo', template: { file: 'pl-template.md', sha: '0'.repeat(64) } });
    port = await listen(createWebServer({ sql: db.sql, gate, now: () => new Date(), haltSentinel: sentinel, killAll: () => 0, quick }));
    alonePort = await listen(createWebServer({ sql: db.sql, gate, now: () => new Date(), haltSentinel: sentinel, killAll: () => 0 }));
    const { code } = await createPairingCode(db.sql, new Date());
    const r = await call('POST', '/pair', { cookie: '', form: { code, name: 'phone' } });
    cookie = /sb_dev=([A-Za-z0-9_-]{43})/.exec(String(r.headers['set-cookie']))?.[1] ?? '';
    const [d] = await db.sql<{ csrf_token: string }[]>`SELECT csrf_token FROM web_devices`;
    csrf = d?.csrf_token ?? '';
  });
  afterAll(async () => {
    for (const s of servers) await new Promise<void>((r) => s.close(() => r()));
    await db.drop();
    rmSync(tmp, { recursive: true, force: true });
  });
  beforeEach(() => {
    calls = [];
    impl = streams;
    lane = { open: true };
    rmSync(join(tmp, 'halt'), { recursive: true, force: true });
  });

  it('refuses an unpaired device, a cross-origin post and a post without the token, and asks nothing', async () => {
    expect((await call('GET', '/quick', { cookie: 'x'.repeat(43) })).status).toBe(401);
    expect((await call('POST', '/quick/ask', { cookie: 'x'.repeat(43), json: { q: 'hi' }, headers: { 'X-CSRF': csrf } })).status).toBe(403);
    expect((await call('POST', '/quick/ask', { json: { q: 'hi' }, origin: 'https://evil.example', headers: { 'X-CSRF': csrf } })).status).toBe(403);
    expect((await ask({ q: 'hi' }, { csrf: null })).status).toBe(403);
    expect((await ask({ q: 'hi' }, { csrf: 'wrong' })).status).toBe(403);
    expect((await call('POST', '/quick', { form: { q: 'hi' } })).status).toBe(403); // the form without its token
    expect(calls).toEqual([]);
  });

  it('streams the deltas in order, then done with the answer', async () => {
    const ev = await message({ source: 'slack-work', conv: 'slack:T01:D01', type: 'im', text: 'Did it ship?' });
    const r = await ask({ event_id: ev, project: 'parser-demo' });
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toMatch(/^text\/event-stream/);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['content-security-policy']).toBe(CSP);
    const got = events(r.body);
    expect(got.map((e) => e.event)).toEqual(['delta', 'delta', 'delta', 'done']);
    expect(got.slice(0, 3).map((e) => e.data['t'])).toEqual(['Yes, ', 'it shipped ', '<b>today</b>.']);
    expect(got[3]?.data).toMatchObject({ answer_id: ANSWER_ID, text: 'Yes, it shipped <b>today</b>.', can_send: true });
    // Who answered, shown with it; the page's follow-up goes to the chip and model selected when it is asked.
    expect(got[3]?.data).toMatchObject({ by: 'Opus 5.5 · parser-demo', project: 'parser-demo' });
    expect(answeredBy({ project: null, model: 'fable' })).toBe('Fable 5.2 · Everything');
    expect(QUICK_JS).toContain("project: chip(), model: model() }, who.textContent");
    expect(QUICK_JS).toContain("by.textContent = d.by ? 'Answered by ' + d.by : ''");
    expect(typeof got[3]?.data['first_ms']).toBe('number');
    expect(calls).toEqual([{ eventId: ev, project: 'parser-demo', model: 'opus' }]);
    // A typed question, the chip "everything", and a follow-up on an answer.
    await ask({ q: '  Is the deploy frozen?  ', project: '' });
    await ask({ follow_up: ANSWER_ID, q: 'shorter', project: 'Not a chip!' });
    expect(calls.slice(1)).toEqual([{ text: 'Is the deploy frozen?', project: null, model: 'opus' },
      { followUpOf: ANSWER_ID, text: 'shorter', project: null, model: 'opus' }]);
    // The model chosen, the tap's own id; an unknown model is Opus, never another one.
    const tap = '0193e7a0-0000-7000-8000-0000000000ab';
    await ask({ q: 'Which model?', model: 'fable', ask_id: tap });
    await ask({ q: 'And this one?', model: 'claude-haiku' });
    expect(calls.slice(3)).toEqual([{ text: 'Which model?', project: null, model: 'fable', askId: tap },
      { text: 'And this one?', project: null, model: 'opus' }]);
  });

  it('streams the tool steps in plain words between the deltas, and the page timing reaches the run', async () => {
    impl = async (_q, onDelta, onStep) => {
      onDelta('The fix merged; checking the deploy.');
      onStep?.({ text: 'Reading deploy/README.md' });
      onStep?.({ text: 'Searching the memory: deploy <b>' });
      onDelta('It is deployed.');
      return { ok: true, answerId: ANSWER_ID, text: 'It is deployed.', canSend: false, project: null, model: 'opus' as const };
    };
    const got = events((await ask({ q: 'Is it deployed?' })).body);
    expect(got.map((e) => e.event)).toEqual(['delta', 'step', 'step', 'delta', 'done']);
    expect(got[1]?.data).toEqual({ t: 'Reading deploy/README.md' });
    expect(got[2]?.data).toEqual({ t: 'Searching the memory: deploy <b>' }); // JSON: the script writes it with textContent
    // The no-script ask renders the steps, escaped.
    const page = await call('POST', '/quick', { form: { _csrf: csrf, q: 'Is it deployed?' } });
    expect(page.body).toContain('<li>Searching the memory: deploy &lt;b&gt;</li>');
    // The page's timing: an unknown answer changes nothing; a quick run gets ms.page.
    const timing = (json: unknown) => call('POST', '/quick/timing', { json, headers: { 'X-CSRF': csrf } });
    expect(JSON.parse((await timing({ answer_id: ANSWER_ID, tap_first_ms: 1800, tap_done_ms: 4200 })).body)).toEqual({ ok: false });
    expect(JSON.parse((await timing({ answer_id: 'nope' })).body)).toEqual({ ok: false });
    const s = await openSession(db.sql, gate, { agentId: 'main', domain: 'synthetic', originChannel: 'event' });
    const [run] = await db.sql<{ id: string }[]>`
      INSERT INTO runs (session_id, agent_id, runtime, trigger_kind, trigger_ref, tree_id, prompt_bundle_sha, context_manifest, status,
                        output, started_at)
      VALUES (${s.id}, 'main', 'step', 'quick', uuidv7(), ${s.treeId}, ${'0'.repeat(64)}, ${db.sql.json({ ms: { total: 4100 } })}, 'ok',
              ${db.sql.json({ text: 'x' })}, now())
      RETURNING id::text`;
    expect(JSON.parse((await timing({ answer_id: run?.id, tap_first_ms: 1834.6, tap_done_ms: 4210 })).body)).toEqual({ ok: true });
    const [m] = await db.sql<{ ms: unknown }[]>`SELECT context_manifest->'ms' AS ms FROM runs WHERE id = ${run?.id ?? ''}`;
    expect(m?.ms).toEqual({ total: 4100, page: { tap_first: 1835, tap_done: 4210 } });
    // The page shows the median of what it measured.
    expect((await call('GET', '/quick')).body).toContain('Tap to first words: 1.8\u00a0s median, over the last 1 answer.');
    await db.sql`DELETE FROM runs WHERE id = ${run?.id ?? ''}`;
  });

  it('warms the selected project and model only on the script\'s post, never on a GET', async () => {
    prepared = [];
    await call('GET', '/quick?p=parser-demo&m=fable');
    expect(prepared).toEqual([]);
    const warm = (json: unknown, o: { csrf?: string } = {}) => call('POST', '/quick/warm', { json, headers: { 'X-CSRF': o.csrf ?? csrf } });
    expect(JSON.parse((await warm({ project: 'parser-demo', model: 'fable' })).body)).toEqual({ ok: true });
    expect(JSON.parse((await warm({ project: '', model: 'sonnet' })).body)).toEqual({ ok: true });
    expect((await warm({ project: 'parser-demo' }, { csrf: 'wrong' })).status).toBe(403);
    expect(prepared).toEqual([{ project: 'parser-demo', model: 'fable' }, { project: null, model: 'opus' }]);
    // Without serve, nothing to warm.
    expect(JSON.parse((await call('POST', '/quick/warm', { port: alonePort, json: {}, headers: { 'X-CSRF': csrf } })).body)).toEqual({ ok: false });
  });

  it('the chips come first with the selected project checked, then the model, then the field', async () => {
    const r = (await call('GET', '/quick?p=parser-demo&m=fable')).body;
    const chips = r.indexOf('class="q-chips"');
    const models = r.indexOf('class="q-models"');
    const field = r.indexOf('id="q-field"');
    expect(chips).toBeGreaterThan(-1);
    expect(models).toBeGreaterThan(chips);
    expect(field).toBeGreaterThan(models);
    expect(r).toContain('<input type="radio" name="project" value="parser-demo" checked>');
    expect(r).toContain('<input type="radio" name="model" value="fable" checked><span>Fable 5.2</span>');
    expect(r).toContain('<input type="radio" name="model" value="opus"><span>Opus 5.5</span>');
    expect(r).not.toMatch(/sonnet|haiku/i);
    // Without ?p=, the last one used (the fake pool's: Everything on Opus).
    const plain = (await call('GET', '/quick')).body;
    expect(plain).toContain('<input type="radio" name="project" value="" checked>');
    expect(plain).toContain('<input type="radio" name="model" value="opus" checked>');
  });

  it('a GET never asks: ?q= prefills the field, escaped, and ?go=1 only marks the form for the script', async () => {
    const r = await call('GET', `/quick?q=${encodeURIComponent('<script>alert(1)</script> when?')}&go=1`);
    expect(r.status).toBe(200);
    expect(r.body).toContain('&lt;script&gt;alert(1)&lt;/script&gt; when?</textarea>');
    expect(r.body).not.toContain('<script>alert');
    expect(r.body).toMatch(/<form method="post" action="\/quick" class="q-ask" id="q-ask" data-go="1">/);
    expect((await call('GET', '/quick?q=hello')).body).not.toContain('data-go');
    expect(calls).toEqual([]);
    // The page's own manifest opens the home-screen icon on /quick; Ask is the first section.
    expect(r.body).toContain('<link rel="manifest" href="/quick.webmanifest">');
    expect(r.body).toContain('<meta name="apple-mobile-web-app-title" content="Ask">');
    expect(r.body).toMatch(/<nav class="sections"[^>]*><a href="\/quick" aria-current="page">Ask<\/a><a href="\/"/);
    const m = await call('GET', '/quick.webmanifest', { cookie: '' });
    expect(m.status).toBe(200);
    expect(JSON.parse(m.body)).toMatchObject({ start_url: '/quick', display: 'standalone' });
    expect(m.body).toBe(QUICK_MANIFEST);
    // Every other page keeps the cockpit's manifest, and lists Ask too.
    const inbox = await call('GET', '/');
    expect(inbox.body).toContain('<link rel="manifest" href="/manifest.webmanifest">');
    expect(inbox.body).toContain('<a href="/quick">Ask</a>');
    // No inline script or style, no remote resource (the CSP).
    expect(r.headers['content-security-policy']).toBe(CSP);
    expect(r.body).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
    expect(r.body).not.toMatch(/\sstyle=|<style|\son[a-z]+=/i);
  });

  it('lists what asks the owner first, escaped, and never the cockpit\'s own Telegram chats', async () => {
    const dm = await message({ source: 'telegram-perso', conv: 'telegram:42', type: 'user', text: 'Call me <img src=x onerror=alert(1)>?' });
    const group = await message({ source: 'telegram-perso', conv: 'telegram:-100', type: 'supergroup', text: 'lunch anyone' });
    const bot = await message({ source: 'telegram-perso', conv: 'telegram:555', type: 'user', text: 'A card from the cockpit bot', who: null });
    const r = await call('GET', '/quick');
    expect(r.body).toContain('Call me &lt;img src=x onerror=alert(1)&gt;?');
    expect(r.body).not.toContain('<img src=x');
    expect(r.body).toContain('Sam &lt;i&gt;R&lt;/i&gt;');
    expect(r.body).not.toContain('A card from the cockpit bot');
    expect(r.body).toContain(`value="${dm}"`);
    expect(r.body).toContain(`value="${group}"`);
    expect(r.body).not.toContain(`value="${bot}"`);
    // "Asking you" comes before "Latest", the DM in the first, the group message in the second.
    const asking = r.body.indexOf('<h2>Asking you');
    const latest = r.body.indexOf('<h2>Latest');
    expect(asking).toBeGreaterThan(-1);
    expect(latest).toBeGreaterThan(asking);
    expect(r.body.indexOf(`value="${dm}"`)).toBeLessThan(latest);
    expect(r.body.indexOf(`value="${group}"`)).toBeGreaterThan(latest);
    expect(calls).toEqual([]);
  });

  it('halted: the page says so, an ask answers halted at once and calls no pool', async () => {
    mkdirSync(join(tmp, 'halt'), { recursive: true });
    writeFileSync(sentinel, 'halt');
    expect((await call('GET', '/quick?q=still%20here')).body).toMatch(/sbrain is halted: nothing ran[^<]*Your question stays in the field/);
    const got = events((await ask({ q: 'Is it frozen?' })).body);
    expect(got).toEqual([{ event: 'error', data: { reason: 'halted', text: expect.stringContaining('sbrain is halted') } }]);
    const page = await call('POST', '/quick', { form: { _csrf: csrf, q: 'Is it frozen?' } });
    expect(page.status).toBe(200);
    expect(page.body).toContain('Is it frozen?</textarea>'); // the question stays
    expect(page.body).toMatch(/class="notice error q-state" role="status">sbrain is halted/);
    expect(page.body).toContain('<p class="label q-for">Not answered</p>');
    expect(calls).toEqual([]);
  });

  it('without serve (the standalone cockpit): says nothing can answer, keeps the question, asks nothing', async () => {
    const r = await call('GET', '/quick?q=keep%20me', { port: alonePort });
    expect(r.status).toBe(200);
    expect(r.body).toMatch(/sbrain serve is not running/);
    expect(r.body).toContain('keep me</textarea>');
    expect(events((await ask({ q: 'keep me' }, { port: alonePort })).body)).toEqual([{ event: 'error',
      data: { reason: 'no_serve', text: expect.stringContaining('sbrain serve is not running') } }]);
    const page = await call('POST', '/quick', { port: alonePort, form: { _csrf: csrf, q: 'keep me' } });
    expect(page.body).toContain('keep me</textarea>');
    expect(page.body).toMatch(/q-state" role="status">Nothing can answer here/);
  });

  it('no lane open: the page says so before the owner asks; a refused ask keeps the question', async () => {
    lane = { open: false, until: null };
    expect((await call('GET', '/quick')).body).toMatch(/No Claude lane is open: Anthropic refuses every configured Claude lane/);
    impl = async () => ({ ok: false, reason: 'no_lane', text: 'Anthropic refuses every configured Claude lane right now.' });
    expect(events((await ask({ q: 'Price?' })).body)).toEqual([{ event: 'error', data: { reason: 'no_lane',
      text: 'Anthropic refuses every configured Claude lane right now.' } }]);
    const page = await call('POST', '/quick', { form: { _csrf: csrf, q: 'Price?' } });
    expect(page.body).toContain('Price?</textarea>');
    expect(page.body).toContain('Anthropic refuses every configured Claude lane right now.');
  });

  it('without a script: the form waits for the whole answer and renders it escaped, with Send only where it can go', async () => {
    const ev = await message({ source: 'slack-work', conv: 'slack:T01:D02', type: 'im', text: 'Ship?' });
    const tapped = await call('POST', '/quick', { form: { _csrf: csrf, event_id: ev, project: '' } });
    expect(tapped.status).toBe(200);
    expect(tapped.body).toContain('<div class="q-text">Yes, it shipped &lt;b&gt;today&lt;/b&gt;.</div>');
    expect(tapped.body).toContain('Reply to Sam &lt;i&gt;R&lt;/i&gt; · Slack DM');
    expect(tapped.body).toMatch(/first words \d+\.\d\u00a0s · whole answer \d+\.\d\u00a0s/);
    expect(tapped.body).toMatch(/<form method="post" action="\/quick\/send" class="q-send">/);
    expect(tapped.body).toContain(`name="answer_id" value="${ANSWER_ID}"`);
    const typed = await call('POST', '/quick', { form: { _csrf: csrf, q: 'Asked in person' } });
    expect(typed.body).toMatch(/<form method="post" action="\/quick\/send" class="q-send off">/); // no one to send it to
    expect(typed.body).toContain('Asked in person</textarea>');
    expect(calls).toEqual([{ eventId: ev, project: null, model: 'opus' }, { text: 'Asked in person', project: null, model: 'opus' }]);
  });

  it('a listed message is a button of the Ask form: a tap carries what was typed, also without a script', async () => {
    const ev = await message({ source: 'slack-work', conv: 'slack:T01:D03', type: 'im', text: 'Can you join on Friday?' });
    const list = (await call('GET', '/quick')).body;
    expect(list).toContain(`<button type="submit" form="q-ask" name="event_id" value="${ev}" class="q-row"`);
    expect(list).toContain('What you typed above goes with it.');
    // The form the browser posts on that tap: the field's text, the chip and the tapped message's id.
    const tapped = await call('POST', '/quick', { form: { _csrf: csrf, q: 'say no politely, we are not ready', project: '', event_id: ev } });
    expect(tapped.status).toBe(200);
    expect(calls).toEqual([{ eventId: ev, text: 'say no politely, we are not ready', project: null, model: 'opus' }]);
    expect(tapped.body).toContain('Reply to Sam &lt;i&gt;R&lt;/i&gt; · Slack DM');
  });

  it('Send: a JSON tap and a form tap on an unknown answer send nothing and say why', async () => {
    const r = await call('POST', '/quick/send', { json: { answer_id: ANSWER_ID }, headers: { 'X-CSRF': csrf } });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ ok: false, text: 'That answer is not stored any more. Ask again.' });
    expect((await call('POST', '/quick/send', { json: { answer_id: ANSWER_ID } })).status).toBe(403); // no X-CSRF
    const f = await call('POST', '/quick/send', { form: { _csrf: csrf, answer_id: 'nope' } });
    expect(f.status).toBe(303);
    expect(f.headers['location']).toBe('/quick?n=quick_unknown');
    expect((await call('GET', '/quick?n=quick_unknown')).body).toContain('That answer is not stored any more.');
    expect(await db.sql`SELECT 1 FROM message_drafts`).toEqual([]);
  });

  it('Send on a real answer goes out once; the second tap sends nothing (the real pool, a fake warm process)', async () => {
    const picker: LanePicker = { pool: {} as LanePicker['pool'], async pick() {
      return { kind: 'lane', lane: 'claude-a', account: 'claude-a', harness: 'claude', model: { provider: 'anthropic', model: 'claude-opus-5-5' },
        effort: 'medium', step: 0, utilization: 0 };
    } };
    const spawn: WarmSpawn = async () => ({ alive: true, async close() {}, async turn(_t, onDelta) {
      onDelta('Merged it this morning.');
      return { text: 'Merged it this morning.', usage: { model: 'claude-opus-5-5', inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 } };
    } });
    const real = createQuickPool({ sql: db.sql, gate, picker, spawn, knowledgeDir: null, warmUp: false });
    impl = (q, d) => real.ask(q, d);
    try {
      const conv = 'slack:T01:D03';
      const ev = await message({ source: 'slack-work', conv, type: 'im', text: 'Did you merge the fix?' });
      const done = events((await ask({ event_id: ev })).body).find((e) => e.event === 'done')?.data;
      expect(done).toMatchObject({ text: 'Merged it this morning.', can_send: true });
      // Nothing is queued before the tap.
      expect(await db.sql`SELECT 1 FROM actions WHERE params->>'conversation' = ${conv}`).toEqual([]);
      const send = () => call('POST', '/quick/send', { json: { answer_id: done?.['answer_id'] }, headers: { 'X-CSRF': csrf } });
      expect(JSON.parse((await send()).body)).toEqual({ ok: true, text: 'Sent.' });
      expect(JSON.parse((await send()).body)).toEqual({ ok: false, text: 'This answer was already sent, or decided. Nothing changed.' });
      const acts = await db.sql<{ type: string; text: string }[]>`
        SELECT type, params->>'text' AS text FROM actions WHERE params->>'conversation' = ${conv}`;
      expect(acts).toEqual([{ type: 'slack.message.reply', text: 'Merged it this morning.' }]);
      // No push and no card for it: no notification row at all.
      expect(await db.sql`SELECT 1 FROM notifications`).toEqual([]);
    } finally {
      await real.close();
    }
  });

  it('Go deeper opens the Lead\'s conversation with the question, the message and the answer', async () => {
    const ev = await message({ source: 'slack-work', conv: 'slack:T01:D04', type: 'im', text: 'Can we move the launch?' });
    const s = await openSession(db.sql, gate, { agentId: 'main', domain: 'work', originChannel: 'event', priority: 'owner' });
    const [run] = await db.sql<{ id: string }[]>`
      INSERT INTO runs (session_id, agent_id, runtime, trigger_kind, trigger_ref, tree_id, prompt_bundle_sha, context_manifest, status, output)
      VALUES (${s.id}, 'main', 'step', 'quick', uuidv7(), ${s.treeId}, ${'0'.repeat(64)},
              ${db.sql.json({ event_id: ev, question: DEFAULT_QUESTION, follow_up: null })}, 'ok', ${db.sql.json({ text: 'Not this week.' })})
      RETURNING id::text`;
    const r = await call('POST', '/quick/deeper', { form: { _csrf: csrf, answer_id: run?.id ?? '', project: '' } });
    expect(r.status).toBe(303);
    const thread = /^\/thread\/([0-9a-f-]{36})$/.exec(String(r.headers['location']))?.[1];
    expect(thread).toBeDefined();
    const [m] = await db.sql<{ text: string; agent_id: string }[]>`
      SELECT m.text, t.agent_id FROM messages m JOIN threads t ON t.id = m.thread_id WHERE m.thread_id = ${thread ?? null} ORDER BY m.seq`;
    expect(m?.agent_id).toBe('main');
    expect(m?.text).toMatch(/^Help me answer this message\.\n\nThe message \(Sam <i>R<\/i>, Slack DM, .+\):\n> Can we move the launch\?\n\nThe quick answer was:\n> Not this week\.$/);
    const [job] = await db.sql<{ task: string }[]>`SELECT task FROM jobs WHERE payload->>'thread_id' = ${thread ?? null}`;
    expect(job?.task).toBe('lead.turn');
    expect(calls).toEqual([]);
  });

  it('the script reads the stream with textContent only and asks on ?go=1 once', async () => {
    const js = (await call('GET', '/app.js', { cookie: '' })).body;
    const quickJs = js.slice(js.indexOf("document.querySelector('form.q-ask')"));
    expect(quickJs).toContain("fetch('/quick/ask'");
    expect(quickJs).not.toMatch(/innerHTML|insertAdjacentHTML|document\.write/);
    expect(quickJs).toContain("history.replaceState(null, '', location.pathname)");
  });
});
