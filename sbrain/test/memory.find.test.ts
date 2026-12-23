// message_find and memory_get's thread (D-430): an agent reads what a person said, the latest in a conversation or on a
// source, in one call. A first name, a nickname, a profile alias, a Slack user id and a merged account all resolve to the
// person; a name two people share returns both; only a message's latest version shows, never an erased one, never across
// the synthetic/real split; attachments come with their stored path; a bare date is the owner's day. memory_get on an
// event returns its thread in order. Through the MCP endpoint: listed, argument errors, halt. Synthetic people only.
// Runs only with SBRAIN_TEST_DATABASE_URL.

import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { m0Registry } from '../src/gate/actions.js';
import { openSession, type GateDeps } from '../src/gate/gateway.js';
import { createMcpServer } from '../src/gate/mcp.js';
import { findMessages, memoryGet, resolveFrom } from '../src/gate/memory.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const real = { domain: 'work', project: null };
const synthetic = { domain: 'synthetic', project: null };
const DATA = '/srv/sbrain/test/data';
const SHA = 'ab'.repeat(32);

describe.skipIf(!TEST_DB_URL)('message_find (live database)', () => {
  let db: FreshDb;
  let server: Server;
  let mcpUrl: string;
  const gate: GateDeps = { registry: m0Registry(), timeZone: 'UTC' };
  const id: Record<string, string> = {};

  /** A person entity with its accounts. */
  const person = async (key: string, name: string, aliases: [string, string][] = [], attrs: object = {}): Promise<string> => {
    const [r] = await db.sql<{ id: string }[]>`INSERT INTO entities (kind, name, status, attrs) VALUES ('person', ${name}, 'unverified',
      ${db.sql.json(attrs as never)}) RETURNING id::text`;
    id[key] = r!.id;
    for (const [kind, value] of aliases) await db.sql`INSERT INTO entity_aliases (entity_id, alias_kind, value) VALUES (${r!.id}, ${kind}, ${value})`;
    return r!.id;
  };
  const profile = (path: string, text: string) => db.sql`INSERT INTO knowledge_files (path, section, heading, text, entity_id, scope, commit, changed_at)
    VALUES (${path}, 0, NULL, ${text}, NULL, 'main', ${'a'.repeat(40)}, now())`;
  let n = 0;
  /** A message as normalize and route leave it: the event, its normalize record, its author. */
  const msg = async (key: string, m: { source: string; domain?: string; author?: string | null; at: string; text: string | null;
    conv: string; type?: string; title?: string | null; thread?: string; object?: string; version?: number; kind?: string;
    direction?: 'in' | 'out'; origin?: string; raw?: string | null }): Promise<string> => {
    const object = m.object ?? `${m.conv}:${++n}`;
    const [r] = await db.sql<{ id: string }[]>`
      INSERT INTO events (raw_id, source_id, domain, direction, object_key, object_version, occurred_at, thread_key, author_id, text,
        content_hash, origin, permalink)
      VALUES (${m.raw ?? null}, ${m.source}, ${m.domain ?? 'work'}, ${m.direction ?? 'in'}, ${object}, ${m.version ?? 1}, ${m.at},
        ${m.thread ?? ((m.type ?? 'channel') === 'channel' ? object : m.conv)}, ${m.author ?? null}, ${m.text}, '\x01', ${m.origin ?? 'external'}, ${`https://example.test/${n}`})
      RETURNING id::text`;
    await db.sql`INSERT INTO event_stages (event_id, stage, result) VALUES (${r!.id}, 'normalize', ${db.sql.json({ kind: m.kind ?? 'message',
      conversation: { key: m.conv, type: m.type ?? 'channel', title: m.title ?? null }, author: null, mentions_owner: false, badges: [],
      forwarded: null, attachments: [], invalidated: [] })})`;
    id[key] = r!.id;
    return r!.id;
  };

  beforeAll(async () => {
    db = await freshDb();
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('main', 'main', 'agent', '{}', ${'0'.repeat(64)})
      ON CONFLICT (id) DO NOTHING`;
    await db.sql`INSERT INTO sources (id, connector, account_ref, domain, directions, status, authorized_by) VALUES
      ('slack-work', 'slack', 'T0', 'work', ARRAY['in', 'out'], 'active', 'test'),
      ('wa', 'whatsapp', 'wa', 'personal', ARRAY['in'], 'active', 'test'),
      ('gpt', 'chatgpt_export', 'gpt', 'personal', ARRAY['in'], 'active', 'test'),
      ('tg', 'telegram_user', 'tg', 'personal', ARRAY['in'], 'active', 'test'),
      ('mail', 'gmail', 'work', 'work', ARRAY['in', 'out'], 'active', 'test')`;
    const owner = await person('owner', 'Owner', [], { owner: true });
    const alice = await person('alice', 'alice.m', [['slack_user', 'U0ALICE']]);
    const aliceWa = await person('aliceWa', 'Alice WhatsApp', [['whatsapp', '33600000001']]);
    await db.sql`UPDATE entities SET merged_into = ${alice} WHERE id = ${aliceWa}`;
    const bob = await person('bob', 'Robert Durand', [['slack_user', 'U0BOB']]);
    const brown = await person('brown', 'Alice Brown', [['slack_user', 'U0ALB']]);
    await person('placeholder', 'slack_user:U0NONAME', [['slack_user', 'U0NONAME']]);
    const sim = await person('sim', 'Alice Sim', [['sim', 'alice']]);
    await profile('people/alice-martin.md', `sbrain-entity: ${alice}\n# Alice Martin\nsbrain-alias: Lili\n\nLeads the platform team.\n`);
    await profile('people/robert-durand.md', `sbrain-entity: ${bob}\n# Robert Durand (Bob)\n\nRuns the release train.\n`);

    // #general: Alice twice, Bob once; a thread under Alice's first message with three replies, one erased.
    const general = { source: 'slack-work', conv: 'slack:T0:C0GEN', title: '#general' };
    await msg('a1', { ...general, author: alice, at: '2026-12-10T09:00:00Z', text: 'The release slips to Thursday.', thread: 'slack:T0:C0GEN:1' });
    await msg('r1', { ...general, author: bob, at: '2026-12-10T09:05:00Z', text: 'Thursday works for QA.', thread: 'slack:T0:C0GEN:1' });
    await msg('r2', { ...general, author: brown, at: '2026-12-10T09:06:00Z', text: 'Who tells the client?', thread: 'slack:T0:C0GEN:1' });
    await msg('r3', { ...general, author: alice, at: '2026-12-10T09:07:00Z', text: 'I will.', thread: 'slack:T0:C0GEN:1' });
    await msg('gone', { ...general, author: bob, at: '2026-12-10T09:08:00Z', text: 'Forgotten reply.', thread: 'slack:T0:C0GEN:1' });
    await db.sql`UPDATE events SET erased_at = now() WHERE id = ${id['gone']!}`;
    await msg('a2', { ...general, author: alice, at: '2026-12-12T10:00:00Z', text: 'Draft of the plan, first try.', object: 'slack:T0:C0GEN:edit' });
    await msg('a2v2', { ...general, author: alice, at: '2026-12-12T10:01:00Z', text: 'Draft of the plan, attached.', object: 'slack:T0:C0GEN:edit',
      version: 2 });
    await msg('b1', { ...general, author: bob, at: '2026-12-13T08:00:00Z', text: 'Last word in general.' });
    await msg('del', { ...general, author: bob, at: '2026-12-13T09:00:00Z', text: 'Deleted later.', object: 'slack:T0:C0GEN:del' });
    await msg('delv', { ...general, author: bob, at: '2026-12-13T09:10:00Z', text: null, object: 'slack:T0:C0GEN:del', version: 1_000_000,
      kind: 'delete' });
    // #general-ops, a DM with Bob, a WhatsApp chat with Alice's other account (merged), an email from Alice Brown.
    await msg('ops', { source: 'slack-work', conv: 'slack:T0:C0OPS', title: '#general-ops', author: brown, at: '2026-12-14T07:00:00Z',
      text: 'Ops note.' });
    await msg('dm', { source: 'slack-work', conv: 'slack:T0:D0BOB', type: 'im', author: bob, at: '2026-12-09T12:00:00Z', text: 'Ping me later.' });
    await msg('wa1', { source: 'wa', domain: 'personal', conv: 'wa:33600000001', type: 'user', author: aliceWa, at: '2026-12-11T20:00:00Z',
      text: 'Dinner on Saturday?' });
    await msg('mail1', { source: 'mail', conv: 'gmail:work:t1', type: 'email', title: 'Quarterly invoice', author: brown,
      at: '2026-12-08T08:00:00Z', text: 'Invoice attached.' });
    await msg('own', { source: 'slack-work', conv: 'slack:T0:D0BOB', type: 'im', author: owner, at: '2026-12-09T12:05:00Z', text: 'Will do.',
      direction: 'out', origin: 'owner' });
    await msg('gpt1', { source: 'gpt', domain: 'personal', conv: 'gpt:1', type: 'user', at: '2026-12-01T10:00:00Z', text: 'A zygote thesis, explained.' });
    const news = await person('news', 'Daily News', [['telegram_channel', '-1001']]);
    await msg('news1', { source: 'tg', domain: 'personal', conv: 'tg:-1001', author: news, at: '2026-12-02T10:00:00Z', text: 'Zygote thesis makes headlines.' });
    // Late at night in UTC, already the next day in Paris.
    await msg('night', { source: 'slack-work', conv: 'slack:T0:C0GEN', title: '#general', author: bob, at: '2026-12-10T23:30:00Z',
      text: 'Night owl message.' });
    // The synthetic world.
    await msg('simmsg', { source: 'sim', domain: 'synthetic', conv: 'sim:general', author: sim, at: '2026-12-15T09:00:00Z',
      text: 'Synthetic Alice speaks.' });
    // A stored file on the edited message's raw row.
    const [raw] = await db.sql<{ id: string }[]>`INSERT INTO raw_inbound (source_id, account, external_id, payload)
      VALUES ('slack-work', 'T0', 'x1', '{}') RETURNING id::text`;
    await db.sql`UPDATE events SET raw_id = ${raw!.id} WHERE id = ${id['a2v2']!}`;
    await db.sql`INSERT INTO attachments (raw_id, source_id, ordinal, file_key, name, mime, size, sha256, status)
      VALUES (${raw!.id}, 'slack-work', 0, 'F1', 'plan.pdf', 'application/pdf', 1234, ${SHA}, 'stored')`;

    server = createMcpServer({ sql: db.sql, gate, dataDir: DATA });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    mcpUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await db.drop();
  });
  beforeEach(async () => {
    await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
  });

  const ids = (r: { messages: { id: string }[] }) => r.messages.map((m) => m.id);

  it('resolves a profile alias, a nickname, a Slack user id and a first-name prefix to the person', async () => {
    expect((await resolveFrom(db.sql, real, 'Lili')).map((p) => p.profile)).toEqual(['people/alice-martin.md']);
    expect((await resolveFrom(db.sql, real, 'bob')).map((p) => p.profile)).toEqual(['people/robert-durand.md']);
    expect((await resolveFrom(db.sql, real, 'U0BOB')).map((p) => p.profile)).toEqual(['people/robert-durand.md']);
    expect((await resolveFrom(db.sql, real, '@u0bob')).map((p) => p.profile)).toEqual(['people/robert-durand.md']);
    expect((await resolveFrom(db.sql, real, 'Rob')).map((p) => p.profile)).toEqual(['people/robert-durand.md']);
    expect((await resolveFrom(db.sql, real, 'people/robert-durand.md')).map((p) => p.name)).toEqual(['Robert Durand (Bob)']);
    expect(await resolveFrom(db.sql, real, 'Zoltan')).toEqual([]);
    // A placeholder name is nobody's name; the account still resolves by its id.
    expect(await resolveFrom(db.sql, real, 'slack')).toEqual([]);
  });

  it('reads a merged account as the same person, under the profile that binds the survivor', async () => {
    const r = await findMessages(db.sql, real, { from: 'Lili' });
    expect(r.people).toEqual([expect.objectContaining({ name: 'Alice Martin', profile: 'people/alice-martin.md',
      entities: expect.arrayContaining([id['alice'], id['aliceWa']]), sources: ['slack-work', 'wa'] })]);
    expect(ids(r)).toEqual([id['a2v2'], id['wa1'], id['r3'], id['a1']]);
    expect(r.messages.every((m) => m.profile === 'people/alice-martin.md')).toBe(true);
    expect(r.messages[1]).toMatchObject({ source: 'wa', author: 'Alice Martin', conversation: { key: 'wa:33600000001', type: 'user' } });
  });

  it('returns every person a shared first name may mean, each message tagged with whose it is', async () => {
    const r = await findMessages(db.sql, real, { from: 'Alice', source: 'slack' });
    expect(r.people?.map((p) => [p.name, p.profile]).sort()).toEqual([['Alice Brown', null], ['Alice Martin', 'people/alice-martin.md']]);
    expect(r.sources).toEqual(['slack-work']);
    expect(ids(r)).toEqual([id['ops'], id['a2v2'], id['r3'], id['r2'], id['a1']]);
    expect(r.messages.map((m) => m.profile)).toEqual([null, 'people/alice-martin.md', 'people/alice-martin.md', null, 'people/alice-martin.md']);
  });

  it('maps "slack" to the Slack sources, pages newest first, and says why nothing came back', async () => {
    const all = await findMessages(db.sql, real, { source: 'slack' });
    expect(all.messages.every((m) => m.source === 'slack-work')).toBe(true);
    const sorted = [...all.messages].sort((a, b) => b.at.localeCompare(a.at));
    expect(all.messages.map((m) => m.at)).toEqual(sorted.map((m) => m.at));
    const p1 = await findMessages(db.sql, real, { source: 'slack', limit: 3 });
    const p2 = await findMessages(db.sql, real, { source: 'slack', limit: 3, offset: p1.next_offset! });
    expect(p1.next_offset).toBe(3);
    expect([...ids(p1), ...ids(p2)]).toEqual(ids(all).slice(0, 6));
    expect((await findMessages(db.sql, real, { source: ['email', 'whatsapp'] })).sources).toEqual(['mail', 'wa']);
    expect((await findMessages(db.sql, real, { source: 'fax' })).note).toMatch(/no source is called fax; the sources are: .*mail \(gmail\)/);
    expect((await findMessages(db.sql, real, { from: 'Zoltan' })).note).toMatch(/nobody sbrain knows is named "Zoltan"/);
  });

  it('finds the last message in a channel by its title, a whole title before a longer one, and the direct messages', async () => {
    const last = await findMessages(db.sql, real, { conversation: '#general', limit: 1 });
    expect(last.conversations).toEqual([{ key: 'slack:T0:C0GEN', title: '#general' }]);
    expect(last.messages.map((m) => m.text)).toEqual(['Last word in general.']);
    expect(last.next_offset).toBe(1);
    expect((await findMessages(db.sql, real, { conversation: 'ops' })).messages.map((m) => m.id)).toEqual([id['ops']]);
    expect((await findMessages(db.sql, real, { conversation: 'slack:T0:D0BOB' })).messages.map((m) => m.author)).toEqual(['owner', 'Robert Durand (Bob)']);
    expect(ids(await findMessages(db.sql, real, { from: 'Bob', conversation: 'dm' }))).toEqual([id['dm']]);
    expect(ids(await findMessages(db.sql, real, { conversation: 'dm', direction: 'out' }))).toEqual([id['own']]);
    for (const from of ['me', 'Moi']) expect(ids(await findMessages(db.sql, real, { conversation: 'dm', from }))).toEqual([id['own']]);
    expect(ids(await findMessages(db.sql, real, { conversation: 'invoice' }))).toEqual([id['mail1']]);
    expect((await findMessages(db.sql, real, { conversation: 'nowhere' })).note).toMatch(/no conversation/);
    expect(ids(await findMessages(db.sql, real, { query: 'release thursday' }))).toEqual([id['a1']]);
  });

  it('finds a subject: every word first, else the best matches, common words and AI chats aside, and pages the same way', async () => {
    // No message holds all three words: the one with two of them comes before the ones with one.
    const topic = await findMessages(db.sql, real, { query: 'releases slipping thursday' });
    expect(topic.matched).toBe('any');
    expect(topic.messages[0]?.id).toBe(id['a1']);
    expect(ids(topic)).toEqual([id['a1'], id['r1']]);
    expect(topic.note).toMatch(/some of them/);
    const p1 = await findMessages(db.sql, real, { query: 'releases slipping thursday', limit: 1 });
    const p2 = await findMessages(db.sql, real, { query: 'releases slipping thursday', limit: 1, offset: p1.next_offset! });
    expect([...ids(p1), ...ids(p2)]).toEqual(ids(topic));
    // Every word: newest first as before, and a word on what to try when little matched; asked for any, the rest too.
    const all = await findMessages(db.sql, real, { query: 'release thursday' });
    expect(all).toMatchObject({ matched: 'all', note: expect.stringContaining('match "any"') });
    expect(ids(await findMessages(db.sql, real, { query: 'release thursday', match: 'any' }))).toEqual([id['a1'], id['r1']]);
    // The other filters still hold, and nothing at all is said so.
    expect(ids(await findMessages(db.sql, real, { query: 'releases slipping thursday', from: 'Bob' }))).toEqual([id['r1']]);
    expect(await findMessages(db.sql, real, { query: "zeppelin d'azur | & !" })).toMatchObject({ messages: [], note: expect.stringMatching(/other words/) });
    // The owner's chats with an assistant and a news channel stay out of a subject unless their source is named.
    const s = await openSession(db.sql, gate, { agentId: 'main', domain: 'work', originChannel: 'cli' });
    const q = { query: 'zygote thesis' };
    expect((await tool(s.token, 'message_find', q)).payload['messages']).toEqual([]);
    expect((await tool(s.token, 'message_find', { ...q, source: 'gpt' })).payload['messages']).toHaveLength(1);
    expect((await tool(s.token, 'message_find', { ...q, source: 'telegram' })).payload['messages']).toHaveLength(1);
  });

  it('shows an edited message once, as edited, with its stored file; hides a deleted one and an erased one', async () => {
    const r = await findMessages(db.sql, real, { conversation: 'general' }, { dataDir: DATA });
    expect(ids(r)).not.toContain(id['a2']);
    expect(ids(r)).not.toContain(id['del']);
    expect(ids(r)).not.toContain(id['delv']);
    expect(ids(r)).not.toContain(id['gone']);
    const edited = r.messages.find((m) => m.id === id['a2v2']);
    expect(edited).toMatchObject({ text: 'Draft of the plan, attached.', thread_size: 1, permalink: expect.stringMatching(/^https:/),
      attachments: [{ name: 'plan.pdf', mime: 'application/pdf', size: 1234, status: 'stored', path: join(DATA, 'files', SHA) }] });
    expect(r.messages.find((m) => m.id === id['a1'])).toMatchObject({ thread_key: 'slack:T0:C0GEN:1', thread_size: 4 });
  });

  it('keeps the synthetic/real split: a synthetic session sees only the synthetic world', async () => {
    const s = await findMessages(db.sql, synthetic, { from: 'Alice' });
    expect(ids(s)).toEqual([id['simmsg']]);
    expect(s.people?.map((p) => p.name)).toEqual(['Alice Sim']);
    expect(ids(await findMessages(db.sql, real, { from: 'Alice Sim' }))).toEqual([]);
    expect(await memoryGet(db.sql, synthetic, id['a1']!)).toBeNull();
  });

  it('reads a bare date as the owner\'s day', async () => {
    const paris = { zone: 'Europe/Paris' };
    expect(ids(await findMessages(db.sql, real, { from: 'Bob', since: '2026-12-11', until: '2026-12-11' }, paris))).toEqual([id['night']]);
    expect(ids(await findMessages(db.sql, real, { from: 'Bob', since: '2026-12-10', until: '2026-12-10' }, { zone: 'UTC' })))
      .toEqual([id['night'], id['r1']]);
    expect(ids(await findMessages(db.sql, real, { from: 'Bob', since: '2026-12-10T09:06:00+01:00', until: '2026-12-10T10:00:00Z' })))
      .toEqual([id['r1']]);
    await expect(findMessages(db.sql, real, { since: 'yesterday' })).rejects.toThrow(RangeError);
  });

  it('memory_get on an event returns its thread in order, without the erased reply, and its files', async () => {
    const e = await memoryGet(db.sql, real, id['r2']!, { dataDir: DATA });
    expect(e).toMatchObject({ type: 'event', id: id['r2'], text: 'Who tells the client?', thread_size: 4, thread_whole: true,
      conversation: { key: 'slack:T0:C0GEN', type: 'channel', title: '#general' } });
    expect(e?.thread.map((m) => m.text)).toEqual(['The release slips to Thursday.', 'Thursday works for QA.', 'I will.']);
    // An old version still resolves, and its thread shows what it became.
    const old = await memoryGet(db.sql, real, id['a2']!, { dataDir: DATA });
    expect(old).toMatchObject({ text: 'Draft of the plan, first try.', attachments: [] });
    // A chat without threads: the messages on each side of it.
    const dm = await memoryGet(db.sql, real, id['dm']!);
    expect(dm).toMatchObject({ thread_whole: true, conversation: { type: 'im' } });
    expect(dm?.thread.map((m) => m.id)).toEqual([id['own']]);
  });

  const call = async (token: string, method: string, params?: unknown) => {
    const res = await fetch(mcpUrl, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` } });
    return (await res.json()) as { result: { tools?: { name: string; description: string; inputSchema: { properties: Record<string, { description?: string }> } }[];
      content?: { text: string }[]; isError?: boolean } };
  };
  const tool = async (token: string, name: string, args: unknown) => {
    const r = await call(token, 'tools/call', { name, arguments: args });
    return { payload: JSON.parse(r.result.content?.[0]?.text ?? '{}') as Record<string, any>, isError: r.result.isError === true };
  };

  it('is an MCP tool: listed with described arguments, read-only, with argument errors and halt', async () => {
    const s = await openSession(db.sql, gate, { agentId: 'main', domain: 'work', originChannel: 'cli' });
    const list = await call(s.token, 'tools/list');
    const def = list.result.tools?.find((t) => t.name === 'message_find');
    expect(def?.description).toContain('{from: "Alice", source: "slack"}');
    expect(Object.keys(def?.inputSchema.properties ?? {})).toEqual(['from', 'source', 'conversation', 'query', 'match', 'since', 'until', 'direction',
      'limit', 'offset']);
    expect(Object.values(def?.inputSchema.properties ?? {}).every((p) => (p.description ?? '').length > 10)).toBe(true);
    const found = await tool(s.token, 'message_find', { from: 'bob', source: 'slack', limit: 1 });
    expect(found).toMatchObject({ isError: false, payload: { ok: true, people: [{ profile: 'people/robert-durand.md' }], next_offset: 1,
      messages: [{ id: id['b1'], author: 'Robert Durand (Bob)' }] } });
    const got = await tool(s.token, 'memory_get', { id: id['a2v2'] });
    expect(got.payload).toMatchObject({ ok: true, event: { attachments: [{ path: join(DATA, 'files', SHA) }] } });
    expect(await tool(s.token, 'message_find', { from: 'bob', limit: 0 })).toEqual({ isError: true, payload: { ok: false, error: 'invalid_arguments' } });
    expect(await tool(s.token, 'message_find', { who: 'bob' })).toEqual({ isError: true, payload: { ok: false, error: 'invalid_arguments' } });
    expect(await tool(s.token, 'message_find', { since: 'last week' })).toMatchObject({ isError: true,
      payload: { ok: false, error: 'invalid_arguments', detail: expect.stringContaining('YYYY-MM-DD') } });
    await db.sql`UPDATE system_flags SET value = '{"level": "hard"}' WHERE key = 'halt'`;
    expect(await tool(s.token, 'message_find', { from: 'bob' })).toEqual({ isError: true, payload: { ok: false, error: 'halted' } });
  });
});
