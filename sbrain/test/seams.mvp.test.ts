// The usable-MVP seams end to end (D-430, D-427): the Slack connector's sweep stores `channel_name` on its raw rows
// (P3), normalize turns it into the conversation title (P1), route names the author from the connector, and an agent
// finds the message through the MCP tool message_find by the author's first name (P4), with the right title; a row
// stored before channel_name takes its title from the conversation entity `sbrain source slack titles` names. The
// arguments the Lead's bootstrap prompt and charter give message_find (P5) are the tool's own. A scripted Slack Web
// API and synthetic people only; Slack is never called. Runs only with SBRAIN_TEST_DATABASE_URL.

import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runSource } from '../src/cli/source.js';
import { withNameLookups } from '../src/conn/slack/connector.js';
import { sweepHistory, type SlackSource } from '../src/conn/slack/ingest.js';
import { compareTs } from '../src/conn/slack/raw.js';
import type { SlackConversation, SlackWebApi } from '../src/conn/slack/web.js';
import { gateRegistry } from '../src/gate/actions.js';
import { openSession, type GateDeps } from '../src/gate/gateway.js';
import { createMcpServer, MCP_TOOLS } from '../src/gate/mcp.js';
import { drainJobs } from '../src/orch/jobs.js';
import { pipelineHandlers } from '../src/orch/start.js';
import type { OrchDeps } from '../src/orch/support.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const TEAM = 'T0SYNTH01';
const OWNER = 'U0OWNER01';
const NOW = new Date('2026-12-02T10:00:00Z');
const SYSTEM = fileURLToPath(new URL('../../system/', import.meta.url));

/** A scripted Slack with one channel and one DM, each with one message from Alex. */
class FakeSlack implements SlackWebApi {
  convs: { conv: SlackConversation; messages: Record<string, unknown>[] }[] = [
    { conv: { id: 'C0RUNTIME1', type: 'channel', name: 'runtime' },
      messages: [{ type: 'message', ts: '1796115600.000100', user: 'U0ALEX001', text: 'did the scheduler fix ship?' }] },
    { conv: { id: 'D0ALEX0001', type: 'im', user: 'U0ALEX001' },
      messages: [{ type: 'message', ts: '1796115700.000100', user: 'U0ALEX001', text: 'got a minute later?' }] },
  ];
  async authTest() { return { teamId: TEAM, userId: OWNER, url: 'https://synthetic-example.slack.com/' }; }
  async openSocketUrl() { return 'wss://fake/1'; }
  async listConversations() { return { conversations: this.convs.map((c) => c.conv), next: null }; }
  async history(channel: string, oldest: string) {
    const all = (this.convs.find((c) => c.conv.id === channel)?.messages ?? []).filter((m) => compareTs(String(m['ts']), oldest) > 0);
    return { messages: all, next: null };
  }
  async replies() { return { messages: [], next: null }; }
  async members() { return []; }
  async userName(id: string) { return id === 'U0ALEX001' ? 'Alex Synthetic' : null; }
}

/** The keys every `message_find {…}` call in a text names. */
const findArgs = (text: string): string[] =>
  [...text.matchAll(/message_find \{([^}]*)\}/g)].flatMap((m) => [...m[1]!.matchAll(/(\w+):/g)].map((k) => k[1]!));

describe.skipIf(!TEST_DB_URL)('the MVP seams (live database)', () => {
  let db: FreshDb;
  let server: Server;
  let mcpUrl: string;
  const gate: GateDeps = { registry: gateRegistry(), timeZone: 'UTC', now: () => NOW };

  beforeAll(async () => {
    db = await freshDb();
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('main', 'main', 'agent', '{}', ${'0'.repeat(64)})
      ON CONFLICT (id) DO NOTHING`;
    await db.sql`INSERT INTO sources (id, connector, account_ref, domain, directions, status, authorized_by)
      VALUES ('slack-seam', 'slack', ${`${TEAM}/${OWNER}`}, 'work', ARRAY['in'], 'active', 'test')`;
    server = createMcpServer({ sql: db.sql, gate });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    mcpUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await db.drop();
  });

  const call = async (token: string, method: string, params?: unknown) => {
    const res = await fetch(mcpUrl, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` } });
    return (await res.json()) as { result: { tools?: { name: string; inputSchema: { properties: Record<string, unknown> } }[];
      content?: { text: string }[]; isError?: boolean } };
  };

  it('a swept Slack message is found by its author\'s first name, under its conversation\'s title', async () => {
    const f = new FakeSlack();
    const src: SlackSource = withNameLookups({ id: 'slack-seam', account: `${TEAM}/${OWNER}`, teamId: TEAM, ownerUserId: OWNER,
      teamUrl: 'https://synthetic-example.slack.com/' }, f);
    expect(await sweepHistory(db.sql, src, f, { now: NOW })).toMatchObject({ stored: 2, incomplete: [] });
    // normalize (the raw insert's trigger queued it) and route; no Q-read: this test reads, it does not triage.
    const all = pipelineHandlers({ sql: db.sql, gate, now: () => NOW, steps: {} as never } satisfies OrchDeps);
    await drainJobs(db.sql, { handlers: { normalize: all.normalize!, route: all.route! } });
    const titles = await db.sql<{ key: string; title: string | null }[]>`
      SELECT s.result #>> '{conversation,key}' AS key, s.result #>> '{conversation,title}' AS title
      FROM event_stages s JOIN events e ON e.id = s.event_id WHERE e.source_id = 'slack-seam' AND s.stage = 'normalize' ORDER BY 1`;
    expect(titles).toEqual([{ key: `slack:${TEAM}:C0RUNTIME1`, title: '#runtime' }, { key: `slack:${TEAM}:D0ALEX0001`, title: 'Alex Synthetic' }]);

    const s = await openSession(db.sql, gate, { agentId: 'main', domain: 'work', originChannel: 'cli' });
    const r = await call(s.token, 'tools/call', { name: 'message_find', arguments: { from: 'Alex', source: 'slack', conversation: 'runtime' } });
    expect(r.result.isError).not.toBe(true);
    const found = JSON.parse(r.result.content?.[0]?.text ?? '{}') as { ok: boolean; messages: Record<string, unknown>[] };
    expect(found.ok).toBe(true);
    expect(found.messages).toHaveLength(1);
    expect(found.messages[0]).toMatchObject({ source: 'slack-seam', text: 'did the scheduler fix ship?', author: 'Alex Synthetic',
      conversation: { key: `slack:${TEAM}:C0RUNTIME1`, type: 'channel', title: '#runtime' } });
    // The DM, by its title (the person's name) and by `dm`.
    const dm = JSON.parse((await call(s.token, 'tools/call', { name: 'message_find', arguments: { from: 'alex', conversation: 'dm' } }))
      .result.content?.[0]?.text ?? '{}') as { messages: { conversation: { title: string | null } }[] };
    expect(dm.messages.map((m) => m.conversation.title)).toEqual(['Alex Synthetic']);
  });

  it('a row stored before channel_name gets its title from the backfilled conversation entity', async () => {
    // An older row in another channel, stored with no channel_name (as rows before D-430 are).
    await db.sql`INSERT INTO raw_inbound (source_id, account, external_id, payload) VALUES ('slack-seam', ${`${TEAM}/${OWNER}`},
      'C0OLDCHAN1:1796115500.000100', ${db.sql.json({ v: 1, via: 'history', team_id: TEAM, owner_user_id: OWNER,
        team_url: 'https://synthetic-example.slack.com/', channel: 'C0OLDCHAN1', channel_type: 'channel', event_id: null,
        message: { type: 'message', ts: '1796115500.000100', user: 'U0ALEX001', text: 'the old plan still holds' } })})`;
    const all = pipelineHandlers({ sql: db.sql, gate, now: () => NOW, steps: {} as never } satisfies OrchDeps);
    await drainJobs(db.sql, { handlers: { normalize: all.normalize!, route: all.route! } });
    const f = new FakeSlack();
    f.convs.push({ conv: { id: 'C0OLDCHAN1', type: 'channel', name: 'planning' }, messages: [] });
    const out: string[] = [];
    expect(await runSource(['slack', 'titles'], db.sql, { out: (l) => out.push(l), err: (l) => out.push(l) }, { slackWeb: async () => f }))
      .toBe(0);
    const s = await openSession(db.sql, gate, { agentId: 'main', domain: 'work', originChannel: 'cli' });
    const r = JSON.parse((await call(s.token, 'tools/call', { name: 'message_find', arguments: { from: 'Alex', conversation: 'planning' } }))
      .result.content?.[0]?.text ?? '{}') as { messages: { text: string; conversation: { title: string | null } }[] };
    expect(r.messages).toEqual([expect.objectContaining({ text: 'the old plan still holds', conversation: expect.objectContaining({ title: '#planning' }) })]);
  });

  it('the bootstrap prompt and the Lead charter call message_find with the tool\'s own arguments', async () => {
    expect(MCP_TOOLS).toContain('message_find');
    const s = await openSession(db.sql, gate, { agentId: 'main', domain: 'work', originChannel: 'cli' });
    const def = (await call(s.token, 'tools/list')).result.tools?.find((t) => t.name === 'message_find');
    const known = new Set(Object.keys(def?.inputSchema.properties ?? {}));
    const prompt = readFileSync(`${SYSTEM}prompts/project-bootstrap.md`, 'utf8');
    const charter = readFileSync(`${SYSTEM}agents/pl-template.md`, 'utf8');
    const named = [...findArgs(prompt), ...(/message_find \(([^)]*)\)/.exec(charter)?.[1]?.split(/,\s*/) ?? [])];
    expect(named.length).toBeGreaterThan(3);
    expect(named.filter((k) => !known.has(k))).toEqual([]);
  });
});
