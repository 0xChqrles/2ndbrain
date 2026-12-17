// The live thread page (D-434; cockpit/web/thread.ts) against a live database. A running owner turn reaches the page
// over /thread/<id>/live: `start`, then its steps and text, a late or reconnecting page gets the buffer again, then
// `done` once the reply is stored. Stop needs the form token and the same origin and stops the turn: the owner gets the
// Stopped reply. A change to the thread (a draft card created or decided, a message) makes the stream say `stale`. The
// cards of the thread's own turns show inline with their four actions, and an action returns to the thread only through
// a valid `back`. The page has no meta refresh that would wipe what the owner types, and a conversation opens in one
// tap from Threads.

import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_WORLD_DIR } from '../src/cli/sim.js';
import { createPairingCode } from '../src/cockpit/web/auth.js';
import { createWebServer } from '../src/cockpit/web/server.js';
import { backTo, threadVersion } from '../src/cockpit/web/thread.js';
import { loadInstanceConfig, systemDirPath } from '../src/core/config.js';
import { sha256 } from '../src/core/hash.js';
import { loadModeCard } from '../src/core/modes.js';
import { m0Registry } from '../src/gate/actions.js';
import { draftIdOf } from '../src/gate/drafts.js';
import { openSession, type GateDeps } from '../src/gate/gateway.js';
import { threadCards } from '../src/gate/review.js';
import { leadTurnStage, STOPPED_REPLY } from '../src/orch/ownerturn.js';
import { postCards } from '../src/orch/review.js';
import type { OwnerTurnInput, OwnerTurnPort } from '../src/orch/ports.js';
import { createTurnLive } from '../src/orch/turnlive.js';
import { loadWorld, seedWorld } from '../src/orch/world.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const SYSTEM_DIR = systemDirPath(loadInstanceConfig({}));

interface Res { status: number; headers: Record<string, string | string[] | undefined>; body: string }
interface Sse { status: Promise<number>; events: { event: string; data: Record<string, unknown> }[];
  until(event: string, ms?: number): Promise<Record<string, unknown>>; ended: Promise<void>; close(): void }

describe.skipIf(!TEST_DB_URL)('live thread page (live database)', () => {
  let db: FreshDb;
  const now = new Date('2026-12-01T10:00:00Z');
  const tmp = mkdtempSync(join(tmpdir(), 'sbrain-web-live-'));
  const sentinel = join(tmp, 'HALT');
  const gate: GateDeps = { registry: m0Registry(), timeZone: 'Europe/Paris', haltSentinel: sentinel, now: () => now };
  const turnLive = createTurnLive();
  let server: ReturnType<typeof createWebServer>;
  let alone: ReturnType<typeof createWebServer>;
  let port = 0;
  let alonePort = 0;
  let cookie = '';
  let csrf = '';
  const origin = (p = port): string => `http://127.0.0.1:${p}`;

  function call(method: string, path: string, o: { cookie?: string; form?: Record<string, string>; origin?: string | null; port?: number } = {})
    : Promise<Res> {
    const body = o.form ? new URLSearchParams(o.form).toString() : null;
    const headers: Record<string, string> = {};
    const c = o.cookie ?? cookie;
    if (c) headers['Cookie'] = `sb_dev=${c}`;
    if (method === 'POST' && o.origin !== null) headers['Origin'] = o.origin ?? origin(o.port ?? port);
    if (body !== null) headers['Content-Type'] = 'application/x-www-form-urlencoded';
    return new Promise((resolve, reject) => {
      const r = request({ host: '127.0.0.1', port: o.port ?? port, path, method, headers }, (res) => {
        let b = '';
        res.setEncoding('utf8');
        res.on('data', (x: string) => { b += x; });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: b }));
      });
      r.on('error', reject);
      if (body !== null) r.write(body);
      r.end();
    });
  }

  /** An EventSource stand-in: the stream's events as they come. */
  function sse(path: string, c = cookie): Sse {
    const events: Sse['events'] = [];
    const waiters: (() => void)[] = [];
    let done!: () => void;
    const ended = new Promise<void>((r) => { done = r; });
    let statusOf!: (n: number) => void;
    const status = new Promise<number>((r) => { statusOf = r; });
    const req = request({ host: '127.0.0.1', port, path, method: 'GET', headers: c ? { Cookie: `sb_dev=${c}` } : {} }, (res) => {
      statusOf(res.statusCode ?? 0);
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (x: string) => {
        buf += x;
        let i: number;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const ev = /^event: (.*)$/m.exec(block)?.[1];
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (ev && data) events.push({ event: ev, data: JSON.parse(data) as Record<string, unknown> });
          for (const w of waiters.splice(0)) w();
        }
      });
      res.on('end', () => { done(); for (const w of waiters.splice(0)) w(); });
    });
    req.on('error', () => done());
    req.end();
    return {
      status, events, ended,
      async until(event, ms = 5_000) {
        const t0 = Date.now();
        for (;;) {
          const hit = events.find((e) => e.event === event);
          if (hit) return hit.data;
          if (Date.now() - t0 > ms) throw new Error(`no ${event} event; got ${events.map((e) => e.event).join(',')}`);
          await new Promise<void>((r) => { waiters.push(r); setTimeout(r, 50); });
        }
      },
      close: () => req.destroy(),
    };
  }

  const versionOf = (page: string): string => /id="thread-view" data-v="([^"]+)"/.exec(page)?.[1] ?? '';

  async function openThread(): Promise<string> {
    // One tap from Threads: the agent's own button posts the form (mode defaults to discuss).
    const r = await call('POST', '/threads', { form: { _csrf: csrf, agent: 'pl:runtime', mode: 'discuss' } });
    const id = /^\/thread\/([0-9a-f-]{36})$/.exec(String(r.headers['location']))?.[1];
    if (!id) throw new Error(`no thread: ${String(r.headers['location'])}`);
    return id;
  }

  async function say(threadId: string, text: string): Promise<string> {
    const r = await call('POST', `/thread/${threadId}/reply`, { form: { _csrf: csrf, text } });
    expect(r.headers['location']).toBe(`/thread/${threadId}?n=sent`);
    const [m] = await db.sql<{ id: string }[]>`SELECT id FROM messages WHERE thread_id = ${threadId} ORDER BY seq DESC LIMIT 1`;
    return m!.id;
  }

  /** A waiting card written by the thread's turn on `messageId` (its activation, gate/activation.ts). */
  async function threadDraft(messageId: string, text: string, agentId = 'pl:runtime'): Promise<string> {
    const s = await openSession(db.sql, gate, { agentId, domain: 'synthetic', originChannel: 'event' });
    const activation = `run:${agentId}:message:${messageId}`;
    const slot = `test:${sha256(text).toString('hex')}`;
    const id = draftIdOf(agentId, activation, slot, 1);
    await db.sql`
      INSERT INTO message_drafts (id, session_id, agent_id, activation, slot, version, conversation, thread_key, brief, text, text_hash, review)
      VALUES (${id}, ${s.id}, ${agentId}, ${activation}, ${slot}, 1, 'sim:runtime', 'sim:runtime', 'test', ${text}, ${sha256(text)}, 'waiting')`;
    return id;
  }

  /** An owner-turn port whose turn reports a step and a text, then waits for `release` or the owner's Stop. */
  function heldPort(): { port: OwnerTurnPort; release(): void; calls: OwnerTurnInput[] } {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const calls: OwnerTurnInput[] = [];
    return {
      calls, release: () => release(),
      port: {
        loadMode: (m) => loadModeCard(m, SYSTEM_DIR), live: turnLive,
        async turn(i) {
          calls.push(i);
          i.onEvent?.({ kind: 'tool', label: 'Read notes/plan.md' });
          i.onEvent?.({ kind: 'text', text: 'Looking at the <plan>.' });
          await new Promise<void>((resolve, reject) => {
            void held.then(resolve);
            i.signal?.addEventListener('abort', () => reject(new Error('killed')));
          });
          return { text: 'The plan is **fine**.' };
        },
      },
    };
  }

  beforeAll(async () => {
    db = await freshDb();
    await seedWorld(db.sql, await loadWorld(DEFAULT_WORLD_DIR));
    server = createWebServer({ sql: db.sql, gate, now: () => now, haltSentinel: sentinel, killAll: () => 0, turnLive, livePollMs: 100 });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    port = (server.address() as AddressInfo).port;
    alone = createWebServer({ sql: db.sql, gate, now: () => now, haltSentinel: sentinel, livePollMs: 100 });
    await new Promise<void>((r) => alone.listen(0, '127.0.0.1', () => r()));
    alonePort = (alone.address() as AddressInfo).port;
    const { code } = await createPairingCode(db.sql, now);
    const r = await call('POST', '/pair', { cookie: '', form: { code, name: 'phone' } });
    cookie = /sb_dev=([A-Za-z0-9_-]{43})/.exec(String(r.headers['set-cookie']))?.[1] ?? '';
    const [d] = await db.sql<{ csrf_token: string }[]>`SELECT csrf_token FROM web_devices`;
    csrf = d?.csrf_token ?? '';
  });
  afterAll(async () => {
    server.closeAllConnections();
    alone.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await new Promise<void>((r) => alone.close(() => r()));
    await db.drop();
    rmSync(tmp, { recursive: true, force: true });
  });

  it('a card the owner\'s thread turn wrote is shown inline and logged, never pushed; any other card is pushed', async () => {
    const id = await openThread();
    const msg = await say(id, 'Answer Alex on the release thread.');
    const inline = await threadDraft(msg, 'The release is Friday.');
    const elsewhere = await threadDraft(msg, 'Unrelated card.', 'main'); // main's activation names no thread of main
    const delivered: string[] = [];
    await postCards({ sql: db.sql, now: () => now, gate,
      steps: { notifier: { deliver: async (n: { id: string }) => { delivered.push(n.id); return { status: 'sent' as const }; } } } as never });
    const rows = await db.sql<{ key: string; tier: string; delivery: string; delivered_at: Date | null; id: string }[]>`
      SELECT dedup_key AS key, tier, delivery, delivered_at, id::text FROM notifications WHERE dedup_key IN (${`send:${inline}`}, ${`send:${elsewhere}`})`;
    const of = (k: string) => rows.find((r) => r.key === k);
    expect(of(`send:${inline}`)).toMatchObject({ tier: 'silent', delivery: 'log', delivered_at: null });
    expect(of(`send:${elsewhere}`)).toMatchObject({ tier: 'decide', delivery: 'now' });
    expect(delivered).toEqual([of(`send:${elsewhere}`)?.id]);
    expect((await call('GET', `/thread/${id}`)).body).toContain(`id="card-${inline}"`);
    await db.sql`UPDATE message_drafts SET review = 'dropped' WHERE id IN (${inline}, ${elsewhere})`;
  });

  it('Threads opens a conversation in one tap per agent; the thread page has no meta refresh and keeps what is typed', async () => {
    const threads = (await call('GET', '/threads')).body;
    expect(threads).toMatch(/<button type="submit" name="agent" value="pl:runtime">runtime<small>/);
    expect(threads).toMatch(/<button type="submit" name="agent" value="main">/);
    const id = await openThread();
    await say(id, 'What does the plan say?');
    const page = (await call('GET', `/thread/${id}`)).body;
    expect(page).not.toMatch(/http-equiv="refresh"/);
    expect(page).toContain(`data-keep="thread:${id}"`);
    expect(page).toMatch(/<section class="turn" id="turn" data-agent="runtime · project Lead">/); // queued: shown, not hidden
    expect(page).toContain('Sent. runtime · project Lead starts in a moment.');
    expect(page).toContain(`<a class="reload" href="/thread/${id}">Reload</a>`); // without JS
    expect(page).toMatch(/action="\/thread\/[0-9a-f-]{36}\/stop" class="stop" data-stop hidden/); // nothing runs yet
    expect(versionOf(page)).toBe(await threadVersion(db.sql, id));
    const js = (await call('GET', '/app.js')).body;
    expect(js).toContain("new EventSource(path + '/live?v='");
  });

  it('/live needs a paired device; Stop needs the form token and the same origin', async () => {
    const id = await openThread();
    const anon = sse(`/thread/${id}/live`, '');
    expect(await anon.status).toBe(401);
    anon.close();
    expect((await call('GET', '/thread/00000000-0000-4000-8000-000000000000/live')).status).toBe(404);
    expect((await call('POST', `/thread/${id}/stop`, { form: {} })).status).toBe(403);
    expect((await call('POST', `/thread/${id}/stop`, { form: { _csrf: 'nope' } })).status).toBe(403);
    expect((await call('POST', `/thread/${id}/stop`, { form: { _csrf: csrf }, origin: 'https://evil.example' })).status).toBe(403);
    expect((await call('POST', `/thread/${id}/stop`, { form: { _csrf: csrf }, origin: null })).status).toBe(403);
    expect((await call('POST', `/thread/${id}/stop`, { form: { _csrf: csrf } })).headers['location']).toBe(`/thread/${id}?n=not_running`);
    // `sbrain cockpit web` alone runs no turns: Stop says so.
    expect((await call('POST', `/thread/${id}/stop`, { form: { _csrf: csrf }, port: alonePort })).headers['location'])
      .toBe(`/thread/${id}?n=no_live`);
  });

  it('a running turn streams start, its step and its text; a late page gets them again; done follows the stored reply', async () => {
    const id = await openThread();
    const messageId = await say(id, 'What does the plan say?');
    const v = versionOf((await call('GET', `/thread/${id}`)).body);
    const a = sse(`/thread/${id}/live?v=${encodeURIComponent(v)}`);
    expect(await a.status).toBe(200);
    const h = heldPort();
    const turn = leadTurnStage({ sql: db.sql, gate, ownerTurn: h.port }, id, messageId);
    await a.until('text');
    expect(a.events.map((e) => e.event)).toEqual(['start', 'tool', 'text']);
    expect(a.events[1]?.data).toEqual({ label: 'Read notes/plan.md' });
    expect(a.events[2]?.data).toEqual({ text: 'Looking at the <plan>.' }); // data, never markup: the script sets textContent
    // A tab back from the background (a reconnect) gets the buffer again, after its own start.
    const b = sse(`/thread/${id}/live?v=${encodeURIComponent(v)}`);
    await b.until('text');
    expect(b.events.map((e) => e.event)).toEqual(['start', 'tool', 'text']);
    // The page drawn now shows the turn running, with its Stop.
    const running = (await call('GET', `/thread/${id}`)).body;
    expect(running).toContain('runtime · project Lead is working');
    expect(running).toMatch(/action="\/thread\/[0-9a-f-]{36}\/stop" class="stop" data-stop>/);
    h.release();
    await turn;
    expect(await a.until('done')).toEqual({ stopped: false });
    await a.ended;
    await b.ended;
    const after = (await call('GET', `/thread/${id}`)).body;
    expect(after).toContain('<strong>fine</strong>');
    expect(after).toMatch(/<section class="turn" id="turn" data-agent="runtime · project Lead" hidden>/);
    // The page's old version is stale now: a page that reconnects with it is told to fetch itself again.
    const c = sse(`/thread/${id}/live?v=${encodeURIComponent(v)}`);
    expect(await c.until('stale')).toMatchObject({ v: versionOf(after) });
    await c.ended;
  });

  it('a failed turn makes the stream stale and the page offers Ask again; the retry\'s new job makes it stale again', async () => {
    const id = await openThread();
    const messageId = await say(id, 'Plan the migration.');
    const v0 = versionOf((await call('GET', `/thread/${id}`)).body);
    const a = sse(`/thread/${id}/live?v=${encodeURIComponent(v0)}`);
    await new Promise((r) => setTimeout(r, 250));
    expect(a.events).toEqual([]);
    await db.sql`UPDATE jobs SET status = 'failed', last_error = 'engine' WHERE job_key = ${`thread:${id}:turn:${messageId}`}`;
    await a.until('stale');
    const failed = (await call('GET', `/thread/${id}`)).body;
    expect(failed).toContain('runtime · project Lead did not answer (engine).');
    expect(failed).toMatch(/<section class="turn" id="turn" data-agent="runtime · project Lead" hidden>/);
    const b = sse(`/thread/${id}/live?v=${encodeURIComponent(versionOf(failed))}`);
    await new Promise((r) => setTimeout(r, 250));
    expect(b.events).toEqual([]); // the ended job is read once, then remembered: still the same version
    expect((await call('POST', `/thread/${id}/retry`, { form: { _csrf: csrf } })).headers['location']).toBe(`/thread/${id}?n=retried`);
    await b.until('stale');
    expect((await call('GET', `/thread/${id}`)).body).toContain('Sent. runtime · project Lead starts in a moment.');
  });

  it('Stop aborts the running turn: the owner gets the Stopped reply and the stream says done, stopped', async () => {
    const id = await openThread();
    const messageId = await say(id, 'Refactor everything.');
    const a = sse(`/thread/${id}/live`);
    const h = heldPort();
    const turn = leadTurnStage({ sql: db.sql, gate, ownerTurn: h.port }, id, messageId);
    await a.until('tool');
    const r = await call('POST', `/thread/${id}/stop`, { form: { _csrf: csrf } });
    expect(r.headers['location']).toBe(`/thread/${id}?n=stopping`);
    await turn;
    expect(await a.until('done')).toEqual({ stopped: true });
    expect(h.calls[0]?.signal?.aborted).toBe(true);
    const [last] = await db.sql<{ author: string; text: string }[]>`
      SELECT author, text FROM messages WHERE thread_id = ${id} ORDER BY seq DESC LIMIT 1`;
    expect(last).toEqual({ author: 'agent', text: STOPPED_REPLY });
    h.release();
  });

  it('the thread\'s own cards show inline with Send, Edit, Redo, Drop; a new card makes the stream stale; back returns only to a thread', async () => {
    const id = await openThread();
    const messageId = await say(id, 'Answer Alex for me.');
    const other = await openThread();
    const otherMessage = await say(other, 'Something else.');
    const page0 = (await call('GET', `/thread/${id}`)).body;
    const a = sse(`/thread/${id}/live?v=${encodeURIComponent(versionOf(page0))}`);
    await new Promise((r) => setTimeout(r, 250));
    expect(a.events.map((e) => e.event)).toEqual([]); // nothing changed yet
    const mine = await threadDraft(messageId, 'Yes, <b>Thursday</b> works.');
    const theirs = await threadDraft(otherMessage, 'Not this thread.');
    await a.until('stale'); // the card appears without a reload
    await a.ended;
    expect((await threadCards(db.sql, id)).map((c) => c.draft_id)).toEqual([mine]);

    const page = (await call('GET', `/thread/${id}`)).body;
    for (const act of ['send', 'edit', 'redo', 'drop']) expect(page).toContain(`action="/draft/${mine}/${act}"`);
    expect(page).not.toContain(`/draft/${theirs}/`);
    expect(page).toContain('Yes, &lt;b&gt;Thursday&lt;/b&gt; works.');
    expect(page.match(new RegExp(`<input type="hidden" name="back" value="/thread/${id}">`, 'g'))).toHaveLength(4);
    expect(page).toContain(`data-keep="edit:${mine}"`);

    // Send returns to the thread, which now shows what went.
    const sent = await call('POST', `/draft/${mine}/send`, { form: { _csrf: csrf, back: `/thread/${id}` } });
    expect(sent.headers['location']).toBe(`/thread/${id}?n=draft_sent`);
    const after = (await call('GET', `/thread/${id}`)).body;
    expect(after).not.toContain(`/draft/${mine}/send`);
    expect(after).toMatch(/<article class="item draft done" id="card-[0-9a-f-]{36}"><div class="draft-head"><div class="draft-to"><span class="label">Sent to<\/span>/);
    // A forged back goes to the inbox.
    expect((await call('POST', `/draft/${theirs}/drop`, { form: { _csrf: csrf, back: 'https://evil.example/thread/x' } })).headers['location'])
      .toBe('/?n=draft_dropped');
    for (const forged of ['//evil.example', `/thread/${id}/../../x`, `/thread/${id}?x=1`, `/threads`, '']) expect(backTo(forged)).toBe('/');
    expect(backTo(`/thread/${id}`)).toBe(`/thread/${id}`);
  });
});
