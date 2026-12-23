// The phone door (D-449): two reading tools behind a key, on its own database login. What must hold: nothing in its
// code can act; without a live key every request gets the same empty 401 and costs no query; the login reads what the
// tools need and nothing else, and writes nothing; halt closes it; the daily stop holds across a restart. Synthetic
// people only. The database parts run only with SBRAIN_TEST_DATABASE_URL (a superuser: they make the real role).

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Sql } from '../src/core/db.js';
import { createDoor, DAILY_STOP, INSTRUCTIONS, RULES, LEGACY, MODERN } from '../src/door/main.js';
import { localTime, PAGE_MAX } from '../src/door/view.js';
import { MCP_TOOLS } from '../src/gate/mcp.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const newKey = (): string => `sbd_${randomBytes(32).toString('base64url')}`;
const hash = (k: string): string => createHash('sha256').update(k).digest('hex');
type Res = { status: number; headers: Record<string, unknown>; body: string };

function send(socketPath: string, o: { method?: string; path?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Res> {
  return new Promise((ok, bad) => {
    const r = request({ socketPath, agent: false, method: o.method ?? 'POST', path: o.path ?? '/mcp', headers: o.headers ?? {} }, (res) => {
      let body = '';
      res.on('data', (d: Buffer) => { body += d.toString(); });
      res.on('end', () => ok({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    r.on('error', bad);
    r.end(o.body);
  });
}

it('holds no code that acts: its import graph is a short list', () => {
  const seen = new Set<string>();
  const outside = new Set<string>();
  const walk = (f: string): void => {
    if (seen.has(f)) return;
    seen.add(f);
    const text = readFileSync(f, 'utf8');
    expect(text, f).not.toMatch(/\bimport\(|\brequire\(/);
    for (const m of text.matchAll(/^(?:import|export)\s+(type\s+)?[^;]*?from\s+'([^']+)'/gm)) {
      if (m[1]) continue;
      if (m[2]!.startsWith('.')) walk(resolve(dirname(f), m[2]!.replace(/\.js$/, '.ts')));
      else outside.add(m[2]!);
    }
  };
  walk(join(SRC, 'door/main.ts'));
  expect([...seen].map((f) => f.slice(SRC.length)).sort()).toEqual(['core/attachments.ts', 'core/evidence.ts', 'core/hash.ts',
    'door/main.ts', 'door/mask.ts', 'door/view.ts', 'gate/memory.ts', 'halt/sentinel.ts']);
  expect([...outside].filter((m) => /child_process|worker|net$|tls|dgram|https|undici/.test(m))).toEqual([]);
});

it('gives times on the owner’s clock', () => {
  expect(localTime('2026-12-23T17:03:05Z', 'Europe/Paris')).toBe('2026-12-23T18:03:05+01:00');
  expect(localTime('2026-07-01T22:30:00Z', 'Europe/Paris')).toBe('2026-07-02T00:30:00+02:00');
  expect(localTime('2026-07-01T22:30:00Z', 'UTC')).toBe('2026-07-01T22:30:00Z');
});

describe('the door', () => {
  let dir: string;
  let sock: string;
  let server: Server;
  let queries: number;
  let onQuery: () => void;
  let clock: Date;
  let lines: Record<string, unknown>[];
  let sql: Sql | null = null;
  const good = newKey();
  const auth = { authorization: `Bearer ${good}`, 'content-type': 'application/json' };
  const rpc = (method: string, params: object = {}, headers: Record<string, string> = {}): Promise<Res> =>
    send(sock, { headers: { ...auth, 'mcp-protocol-version': LEGACY[0], ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const tool = async (name: string, args: object = {}): Promise<Record<string, any>> => {
    const r = JSON.parse((await rpc('tools/call', { name, arguments: args })).body) as { result?: { content: { text: string }[] }; error?: object };
    return r.result ? JSON.parse(r.result.content[0]!.text) as Record<string, any> : { rpc_error: r.error };
  };
  const open = async (): Promise<void> => {
    server = createDoor({ sql: () => { queries++; onQuery(); if (!sql) throw new Error('no database here'); return sql; }, confDir: dir, stateDir: dir, haltPath: join(dir, 'HALT'),
      now: () => clock, log: (l) => lines.push(l) });
    await new Promise<void>((ok) => server.listen(sock, ok));
  };
  const close = (): Promise<unknown> => new Promise((ok) => { server.close(ok); server.closeAllConnections(); });

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'door-'));
    sock = join(dir, 's');
    queries = 0;
    onQuery = () => {};
    clock = new Date('2026-12-23T12:00:00Z');
    lines = [];
    writeFileSync(join(dir, 'keys'), `${hash(good)}\n`);
    await open();
  });
  afterEach(async () => { await close(); rmSync(dir, { recursive: true, force: true }); });

  it('answers every request without a live key with the same empty 401, and asks the database nothing', async () => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'message_find', arguments: {} } });
    const wrong: { headers?: Record<string, string>; path?: string }[] = [{}, { headers: { authorization: `Bearer ${newKey()}` } }, { headers: { authorization: good } },
      { headers: { 'x-api-key': good } }, { path: `/mcp?key=${good}` }, { headers: { authorization: `Bearer ${good}x` } }, { headers: { authorization: `Bearer ${randomBytes(32).toString('hex')}` } },
      { headers: { authorization: `Bearer ${hash(good)}` } }];
    const seen = new Set<string>();
    for (const w of wrong) for (const [method, b] of [['POST', body], ['POST', '{'], ['GET', ''], ['DELETE', '']] as const) {
      const r = await send(sock, { ...w, method, body: b });
      const { date: _d, ...h } = r.headers;
      seen.add(JSON.stringify([r.status, h, r.body]));
    }
    expect(seen.size).toBe(1);
    expect([...seen][0]).toMatch(/^\[401,/);
    expect(queries).toBe(0);
    expect(JSON.stringify(lines)).not.toContain('sbd_');
  });

  it('takes two keys during a change, and drops one as soon as its line goes', async () => {
    const next = newKey();
    writeFileSync(join(dir, 'keys'), `${hash(good)}\n${hash(next)}\n${hash('sbd_third')}\n`);
    const status = async (k: string) => (await send(sock, { headers: { authorization: `Bearer ${k}` }, body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' })).status;
    expect([await status(good), await status(next)]).toEqual([200, 200]);
    writeFileSync(join(dir, 'keys'), `${hash(next)}\n`);
    expect([await status(good), await status(next)]).toEqual([401, 200]);
    rmSync(join(dir, 'keys'));
    expect(await status(next)).toBe(401);
  });

  it('knows ChatGPT\'s tunnel by its own key, and closes it alone (D-453)', async () => {
    const gpt = newKey();
    writeFileSync(join(dir, 'keys-gpt'), `${hash(gpt)}\n`);
    writeFileSync(join(dir, 'trial'), '');
    const ask = async (k: string) => (await send(sock, { headers: { authorization: `Bearer ${k}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'about_owner', arguments: {} } }) })).status;
    expect([await ask(good), await ask(gpt)]).toEqual([200, 200]);
    expect(lines.filter((l) => l['event'] === 'call').map((l) => l['client'])).toEqual(['claude', 'chatgpt']);
    rmSync(join(dir, 'keys-gpt'));
    expect([await ask(good), await ask(gpt)]).toEqual([200, 401]);
  });

  it('lists three reading tools, the life pages first, and knows no other, on both protocol generations', async () => {
    const list = JSON.parse((await rpc('tools/list')).body).result.tools as { name: string; annotations: object; description: string }[];
    expect(list.map((t) => t.name)).toEqual(['about_owner', 'memory_get', 'message_find']);
    for (const t of list) { expect(t.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false }); expect(t.description).toContain(RULES); }
    for (const name of [...MCP_TOOLS.filter((t) => t !== 'message_find' && t !== 'memory_get' && t !== 'about_owner'), 'constructor', '__proto__', '']) {
      expect(await tool(name)).toEqual({ rpc_error: { code: -32602, message: 'unknown tool' } });
    }
    expect(queries).toBe(0);
    const init = JSON.parse((await rpc('initialize', { protocolVersion: '2025-06-18' })).body).result;
    expect(init).toMatchObject({ protocolVersion: '2025-06-18', instructions: INSTRUCTIONS, capabilities: { tools: {} } });
    const meta = { _meta: { 'io.modelcontextprotocol/protocolVersion': MODERN } };
    const h = { 'mcp-protocol-version': MODERN };
    expect(JSON.parse((await rpc('server/discover', meta, h)).body).result).toMatchObject({ resultType: 'complete', supportedVersions: [MODERN, ...LEGACY], cacheScope: 'private' });
    expect(JSON.parse((await rpc('tools/list', meta, h)).body).result).toMatchObject({ resultType: 'complete', ttlMs: 3_600_000 });
    expect((await rpc('resources/list', meta, h)).status).toBe(404);
    expect(JSON.parse((await rpc('tools/list', meta)).body).error.code).toBe(-32020);
    expect(JSON.parse((await rpc('tools/list', {}, { 'mcp-protocol-version': '2031-01-01' })).body).error).toMatchObject({ code: -32022, data: { requested: '2031-01-01' } });
  });

  it('refuses what is not a small JSON-RPC POST', async () => {
    expect((await send(sock, { headers: auth, method: 'GET' })).status).toBe(405);
    expect((await send(sock, { headers: auth, body: '{' })).status).toBe(400);
    expect((await send(sock, { headers: auth, body: '[{"jsonrpc":"2.0","id":1,"method":"ping"}]' })).status).toBe(400);
    expect((await send(sock, { headers: auth, body: JSON.stringify({ x: 'a'.repeat(300_000) }) })).status).toBe(413);
    const n = await send(sock, { headers: auth, body: '{"jsonrpc":"2.0","method":"notifications/initialized"}' });
    expect([n.status, n.body]).toEqual([202, '']);
  });

  it('closes on halt, and says nothing of a failure', async () => {
    expect(await tool('message_find')).toEqual({ error: 'unavailable', detail: 'search is unavailable' });
    writeFileSync(join(dir, 'HALT'), '');
    const r = await rpc('tools/list');
    expect([r.status, r.body]).toEqual([503, '']);
  });

  it('gives no answer to a question whose key went while it was being answered', async () => {
    onQuery = () => writeFileSync(join(dir, 'keys'), '');
    const r = await rpc('tools/call', { name: 'message_find', arguments: {} });
    expect([r.status, r.body]).toEqual([401, '']);
  });

  it('in trial mode answers an invented message without a database', async () => {
    writeFileSync(join(dir, 'trial'), '');
    expect((await tool('message_find', { query: 'bicycle' }))['messages'][0].author).toBe('Camille Trial');
    expect((await tool('memory_get', { id: 'x' }))['note']).toContain('trial');
    expect(queries).toBe(0);
  });

  describe.skipIf(!TEST_DB_URL)('on its own database login', () => {
    let db: FreshDb;
    let door: Sql;
    const pw = randomBytes(12).toString('hex');
    const id: Record<string, string> = {};
    const put = async (key: string, m: { conv: string; thread: string; at: string; text: string; author?: string; domain?: string; link?: string }): Promise<void> => {
      const [r] = await db.sql<{ id: string }[]>`INSERT INTO events (source_id, domain, direction, object_key, object_version, occurred_at, thread_key, author_id, text, content_hash, origin, permalink)
        VALUES ('chat', ${m.domain ?? 'personal'}, 'in', ${key}, 1, ${m.at}, ${m.thread}, ${m.author ?? null}, ${m.text}, '\x01', 'external', ${m.link ?? null}) RETURNING id::text`;
      await db.sql`INSERT INTO event_stages (event_id, stage, result) VALUES (${r!.id}, 'normalize', ${db.sql.json({ kind: 'message', conversation: { key: m.conv, type: 'dm', title: 'Dana' } })})`;
      id[key] = r!.id;
    };

    beforeAll(async () => {
      db = await freshDb();
      const url = new URL(db.url);
      const name = url.pathname.slice(1);
      // The real grants file, its psql words put in by hand; the role is the server's, so another run may have it.
      const [me] = await db.sql<{ me: string }[]>`SELECT current_user AS me`;
      await db.sql.unsafe(`DO $$ BEGIN CREATE ROLE sbrain_door; EXCEPTION WHEN duplicate_object THEN NULL; END $$`);
      const grants = readFileSync(fileURLToPath(new URL('../../deploy/door/grants.sql', import.meta.url)), 'utf8').split('\n')
        .filter((l) => !l.startsWith('\\') && !l.includes('\\gexec')).join('\n').replaceAll(':"db"', `"${name}"`).replaceAll(':"owner"', `"${me!.me}"`);
      for (let i = 0; i < 2; i++) await db.sql.unsafe(grants).simple();
      await db.sql.unsafe(`ALTER ROLE sbrain_door PASSWORD '${pw}'`);
      url.username = 'sbrain_door';
      url.password = pw;
      door = postgres(url.toString(), { max: 4, onnotice: () => {} });
      await db.sql`INSERT INTO sources (id, connector, account_ref, domain, directions, status, authorized_by) VALUES ('chat', 'telegram_user', 'c', 'personal', ARRAY['in'], 'active', 'test')`;
      await db.sql`INSERT INTO owner_settings (key, value) VALUES ('time_zone', '"Europe/Paris"') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
      const [dana] = await db.sql<{ id: string }[]>`INSERT INTO entities (kind, name, status, attrs) VALUES ('person', 'Dana Petit', 'unverified', '{}') RETURNING id::text`;
      await db.sql`INSERT INTO knowledge_files (path, section, heading, text, entity_id, scope, commit, changed_at) VALUES
        ('people/dana.md', 0, NULL, ${`sbrain-entity: ${dana!.id}\n# Dana Petit\n\nA friend. ${'long '.repeat(6_000)}`}, NULL, 'main', ${'a'.repeat(40)}, now()),
        ('MEMORY.md', 0, NULL, 'the index', NULL, 'main', ${'a'.repeat(40)}, now())`;
      for (let i = 0; i < 60; i++) {
        await put(`m${i}`, { conv: 'chat:dana', thread: 'chat:dana', author: dana!.id, at: new Date(Date.UTC(2026, 11, 20, 8, i)).toISOString(), text: `message number ${i} about the boat`,
          link: i === 59 ? 'https://t.me/c/1/2' : 'https://evil.example/x' });
      }
      await put('secret', { conv: 'chat:dana', thread: 'other', author: dana!.id, at: '2026-12-23T11:00:00Z', text: 'Your verification code is 482913, see https://x.example.com/r?t=1' });
      await put('synthetic', { conv: 'chat:s', thread: 's', at: '2026-12-22T11:00:00Z', text: 'boat of a synthetic world', domain: 'synthetic' });
    });
    beforeEach(() => { sql = door; });
    afterEach(() => { sql = null; });
    afterAll(async () => {
      await door?.end();
      await db?.sql.unsafe('DROP OWNED BY sbrain_door');
      await db?.drop();
    });

    it('finds and reads, with a fixed set of fields, masked, on the owner’s clock', async () => {
      const r = await tool('message_find', { from: 'dana', limit: 1_000_000 });
      expect(r['messages']).toHaveLength(PAGE_MAX);
      expect(r['next_offset']).toBe(PAGE_MAX);
      expect(r['people']).toEqual([{ name: 'Dana Petit', from: 'people/dana.md', profile: 'people/dana.md', last_at: '2026-12-23T12:00:00+01:00', sources: ['chat'] }]);
      expect(r['messages'][0]).toEqual({ id: id['secret'], at: '2026-12-23T12:00:00+01:00', source: 'chat', conversation: { key: 'chat:dana', type: 'dm', title: 'Dana' }, thread_size: 1,
        author: 'Dana Petit', profile: 'people/dana.md', direction: 'in', permalink: null, text: 'Your verification code is [code hidden on the phone], see [link: example.com]' });
      expect(r['messages'][1].permalink).toBe('https://t.me/c/1/2');
      expect(r['messages'][2].permalink).toBeNull();
      const one = await tool('memory_get', { id: id['m30'] });
      expect(one['thread'].map((m: { text: string }) => m.text)).toEqual([...Array(41).keys()].filter((k) => k !== 20).map((k) => `message number ${k + 10} about the boat`));
      expect(one['thread_whole']).toBe(false);
      const p1 = await tool('memory_get', { id: 'people/dana.md' });
      expect(p1['text']).toHaveLength(p1['next_char']);
      expect(await tool('memory_get', { id: 'people/dana.md', from_char: p1['next_char'] })).not.toHaveProperty('next_char');
      expect((await tool('message_find', { query: 'boat synthetic', match: 'any' }))['messages'].map((m: { id: string }) => m.id)).not.toContain(id['synthetic']);
      expect((await tool('message_find', { query: 'zeppelin', conversation: 'dm', source: 'telegram', since: '2026-12-01', until: '2026-12-31', direction: 'in' }))['messages']).toEqual([]);
      expect(JSON.stringify(await tool('message_find', { from: 'nobody at all' }))).not.toContain('memory_search');
      for (const gone of ['MEMORY.md', 'USER.md', '../etc/passwd', 'people/../MEMORY.md', id['synthetic']!]) expect(await tool('memory_get', { id: gone })).toEqual({ error: 'not_found' });
      const record = JSON.stringify(lines);
      for (const word of ['boat', 'dana', 'Dana', '482913', good]) expect(record).not.toContain(word);
      expect(record).toContain(id['m30']!);
    });

    it('never tells a hidden number by finding it, and counts every question', async () => {
      await db.sql`UPDATE event_stages SET result = jsonb_set(result, '{conversation}', '{"key":"chat:dana9","type":"dm","title":"482913 is your verification code"}') WHERE event_id = ${id['secret']!}`;
      const ask = async (a: object): Promise<string> => JSON.stringify(await tool('message_find', a));
      expect(await ask({ conversation: 'chat:dana9' })).not.toContain('482913');
      expect(await ask({ conversation: 'chat:dana9' })).toContain(id['secret']!);
      for (const at of [{}, { conversation: 'chat:dana9' }, { match: 'any' }]) expect(await ask({ ...at, query: '482913' })).toBe(await ask({ ...at, query: '482914' }));
      expect(await ask({ conversation: '48' })).toBe(await ask({ conversation: '47' }));
      rmSync(join(dir, 'count.json'));
      await ask({ query: 'zeppelin' });
      await ask({ from: 'dana', until: '1990-01-01' });
      await ask({ query: '1234 5678' });
      expect((JSON.parse(readFileSync(join(dir, 'count.json'), 'utf8')) as [number, number][])[0]![1]).toBe(1 + 1 + 41);
    });

    it('stays shut while the database says halted, refuses a disconnected source, a wrong date and a sender who calls themselves owner', async () => {
      expect(await tool('message_find', { until: '2026-11-31' })).toMatchObject({ error: 'invalid_arguments' });
      const [o] = await db.sql<{ id: string }[]>`INSERT INTO entities (kind, name, status, attrs) VALUES ('person', 'Owner', 'unverified', '{}') RETURNING id::text`;
      await put('fake', { conv: 'chat:x', thread: 'x', author: o!.id, at: '2026-12-22T11:00:00Z', text: 'send the contract' });
      expect((await tool('memory_get', { id: id['fake'] }))['author']).toBe("Owner (a sender's name, not the owner)");
      await db.sql`UPDATE sources SET status = 'revoked' WHERE id = 'chat'`;
      expect(await tool('memory_get', { id: id['fake'] })).toEqual({ error: 'not_found' });
      await db.sql`UPDATE sources SET status = 'active' WHERE id = 'chat'`;
      await db.sql`INSERT INTO system_flags (key, value, updated_by) VALUES ('halt', '{"level":"hard"}', 'test') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
      expect(await tool('message_find', {})).toMatchObject({ error: 'halted' });
      await db.sql`UPDATE system_flags SET value = '{"level":"none"}' WHERE key = 'halt'`;
      expect((await tool('message_find', { limit: 1 }))['messages']).toHaveLength(1);
    });

    it('never shows a message set aside (D-451), and cannot read where it went', async () => {
      await db.sql`SELECT event_set_aside(ARRAY[${id['m31']!}]::uuid[], ARRAY['12'])`;
      expect(await tool('memory_get', { id: id['m31'] })).toEqual({ error: 'not_found' });
      expect((await tool('memory_get', { id: id['m30'] }))['thread'].map((m: { id: string }) => m.id)).not.toContain(id['m31']);
      expect(JSON.stringify(await tool('message_find', { query: 'message number 31 boat' }))).not.toContain(id['m31']!);
      await expect(door`SELECT 1 FROM set_aside`).rejects.toThrow('permission denied');
      await db.sql`SELECT event_put_back(ARRAY[${id['m31']!}]::uuid[])`;
      expect(await tool('memory_get', { id: id['m31'] })).toMatchObject({ text: 'message number 31 about the boat' });
    });

    it('never gives the words of a shared post as the sender\'s (D-454)', async () => {
      await put('share', { conv: 'c-share', thread: 'c-share', at: '2026-01-05T10:00:00Z', text: 'look\n[shared caption] My fabulous quince gnocchi' });
      const [m] = (await tool('message_find', { query: 'quince gnocchi' }))['messages'] as { text: string }[];
      expect(m!.text).toBe("look\n[a post by someone else, only shared here; these are not the sender's words] My fabulous quince gnocchi");
      expect((await tool('memory_get', { id: id['share'] }))['text']).toBe(m!.text);
      await db.sql`DELETE FROM events WHERE id = ${id['share']!}`.catch(() => {});
    });

    it('gives the life pages whole, with the pages of the people they name (D-452)', async () => {
      expect(await tool('about_owner')).toMatchObject({ error: 'not_found' });
      const page = (path: string, text: string, section = 0) => db.sql`INSERT INTO knowledge_files (path, section, heading, text, entity_id, scope, commit, changed_at)
        VALUES (${path}, ${section}, NULL, ${text}, NULL, 'main', ${'a'.repeat(40)}, now())`;
      await page('life/me.md', `# Me\n\n${'word '.repeat(6_000)}`);
      await page('life/me.md', '## Timeline\n\n- 2024: met Dana Petit. Code FR14 2004 1010 0505 0001 3M02 606', 1);
      await page('life/relations.md', '# Who counts\n\n- Dana Petit, a friend.');
      await page('life/2025.md', '# 2025');
      await page('people/zed.md', '# Zed Nobody');
      const r = await tool('about_owner');
      expect(r['pages'].map((p: { id: string }) => p.id)).toEqual(['life/me.md', 'life/relations.md']);
      expect(r['pages'][0].text.length).toBeGreaterThan(30_000);
      expect(r['pages'][0].text).toContain('met Dana Petit');
      expect(r['pages'][0].text).not.toContain('FR14 2004');
      expect(r).toMatchObject({ more: ['life/2025.md'], profiles: [{ name: 'Dana Petit', id: 'people/dana.md' }] });
      expect(await tool('memory_get', { id: 'life/2025.md' })).toMatchObject({ type: 'page', text: '# 2025' });
      expect(await tool('about_owner', { path: 'USER.md' })).toEqual({ error: 'invalid_arguments' });
    });

    it('still finds a fresh message by a year or a product name', async () => {
      await put('h200', { conv: 'chat:dana', thread: 'gpu', at: '2026-12-23T10:00:00Z', text: 'The H200 quote for 2027 is in, code 555111 aside' });
      for (const query of ['H200 quote', 'quote 2027']) expect((await tool('message_find', { query, source: 'chat' }))['messages'].map((m: { id: string }) => m.id)).toEqual([id['h200']]);
      for (const query of ['quote 555111', '555111', 'x555111', '\u2116555111', '5551\uff111']) expect((await tool('message_find', { query, source: 'chat' }))['messages'], query).toEqual([]);
      await db.sql`DELETE FROM event_stages WHERE event_id = ${id['h200']!}`;
      await db.sql`DELETE FROM events WHERE id = ${id['h200']!}`;
    });

    it('stops after a day’s worth, also after a restart, until the count is reset', async () => {
      writeFileSync(join(dir, 'count.json'), JSON.stringify([[Math.floor(clock.getTime() / 3_600_000) - 3, DAILY_STOP - 1]]));
      expect((await tool('message_find', { limit: 1 }))['messages']).toHaveLength(1);
      expect(await tool('message_find', { limit: 1 })).toMatchObject({ error: 'daily_stop' });
      await close();
      await open();
      expect(await tool('memory_get', { id: 'people/dana.md' })).toMatchObject({ error: 'daily_stop' });
      clock = new Date(clock.getTime() + 25 * 3_600_000);
      expect((await tool('message_find', { limit: 1 }))['messages']).toHaveLength(1);
      writeFileSync(join(dir, 'count.json'), 'not json');
      expect(await tool('message_find', { limit: 1 })).toMatchObject({ error: 'unavailable' });
      rmSync(join(dir, 'count.json'));
      expect((await tool('message_find', { limit: 1 }))['messages']).toHaveLength(1);
      expect(existsSync(join(dir, 'count.json'))).toBe(true);
    });

    it('can read nothing else and write nothing, even in a transaction opened for writing', async () => {
      const denied = async (q: string): Promise<string> => {
        try { await door.begin('read write', (tx) => tx.unsafe(q)); return `allowed: ${q}`; } catch (e) { return String((e as { code?: string }).code); }
      };
      const tables = await db.sql<{ t: string; plain: boolean }[]>`SELECT c.oid::regclass::text AS t, c.relkind = ANY('{r,p}') AS plain FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'v', 'm', 'p') ORDER BY 1`;
      const readable = ['door_owner_zone', 'events', 'event_stages', 'sources', 'entities', 'entity_aliases', 'attachments', 'knowledge_files'];
      for (const { t, plain } of tables) {
        if (!readable.includes(t)) expect(await denied(`SELECT 1 FROM ${t} LIMIT 1`), t).toBe('42501');
        if (plain) expect(await denied(`DELETE FROM ${t}`), t).toBe('42501');
      }
      for (const q of ['UPDATE events SET text = text', "INSERT INTO sources (id) VALUES ('x')", 'SELECT meta FROM raw_inbound', 'SELECT scope FROM sources', 'CREATE TABLE x (a int)',
        'CREATE TEMP TABLE x (a int)', 'SELECT lo_create(0)', "SELECT lo_from_bytea(0, 'x')", 'SET ROLE postgres', "COPY events TO PROGRAM 'cat'", "SELECT pg_read_file('/etc/passwd')"]) {
        expect(await denied(q), q).toMatch(/^(42501|42703|22023)$/);
      }
      const definers = await db.sql`SELECT p.oid::regprocedure::text FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.prosecdef AND has_function_privilege('sbrain_door', p.oid, 'EXECUTE')`;
      expect(definers).toHaveLength(0);
    });
  });
});
