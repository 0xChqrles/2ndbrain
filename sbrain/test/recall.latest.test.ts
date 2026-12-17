// The `<latest>` block (D-430): an owner message that names a person gets that person's newest messages, whole, before
// `<recalled>`, on every agent's turn. "look at what <first name> said on slack" on a Project Lead's thread gives that
// person's newest Slack message first, then its thread; the French phrasing and a nickname work the same; a name two
// people share shows both; a later turn of the thread does not repeat what it showed; a message that names nobody gets
// no block; the main agent's other blocks are what they were. Synthetic people only. Runs only with SBRAIN_TEST_DATABASE_URL.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { m0Registry } from '../src/gate/actions.js';
import { openSession, type GateDeps } from '../src/gate/gateway.js';
import { latestBlock, searchCue, turnRecall } from '../src/orch/recall.js';
import { appendMessage, openThread } from '../src/orch/threads.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const NOW = new Date('2026-12-16T12:00:00Z');
const clock = { now: NOW, zone: 'UTC' };

// The main agent's recall on the same data before D-430 (recorded from the previous orch/recall.ts, ids by fixture key).
const HEAD_QUIET = "<recalled>\nMemory sbrain's search found for this message and not yet shown in this conversation (snippets; memory_get <id> reads\none whole):\n- [event <aOld>] 2026-12-01 \u00b7 alice.m: Old note about the zebrafish tank.\n</recalled>\n\n<situation as_of=\"2026-12-16 12:00\" zone=\"UTC\">\nWhere this stands in the dated record. An original outranks any summary of it; silence settles nothing.\nslack-work \u00b7 #general\n- [event <aOld>] 2026-12-01 09:00 alice.m (people/alice-martin.md): Old note about the zebrafish tank.\nSources that stop earlier: slack-work (2026-12-14 10:20).\n</situation>";
const HEAD_NAMED = "<profiles>\n[file people/robert-durand.md]\nsbrain-entity: <bob>\n# Robert Durand (Bob)\n\nRuns the release train.\n\n</profiles>\n\n<recalled>\nMemory sbrain's search found for this message and not yet shown in this conversation (snippets; memory_get <id> reads\none whole):\n- [event <aRoot>] 2026-12-14 \u00b7 alice.m: Can someone review the deploy script?\n</recalled>\n\n<situation as_of=\"2026-12-16 12:00\" zone=\"UTC\">\nWhere this stands in the dated record. An original outranks any summary of it; silence settles nothing.\nslack-work \u00b7 #general\n- [event <aRoot>] 2026-12-14 10:00 alice.m (people/alice-martin.md): Can someone review the deploy script?\n- [event <bReply>] 2026-12-14 10:05 Robert Durand (people/robert-durand.md): Looking now.\n- [event <aReply>] 2026-12-14 10:20 alice.m (people/alice-martin.md): Thanks, merged. Shipping after lunch.\nslack-work \u00b7 slack:T0:D0BOB\n- [event <bDm>] 2026-12-13 09:00 Robert Durand (people/robert-durand.md): Ping me when ready.\nSources that stop earlier: slack-work (2026-12-14 10:20).\n</situation>";
const HEAD_IDS = ["<aRoot>", "profile:people/robert-durand.md:<sha>", "near:<aRoot>", "near:<bReply>", "near:<aReply>", "near:<bDm>"];

it('searches without the words that only say how the message asks', () => {
  expect(searchCue('look at what Alice said on slack')).toBe('look Alice slack');
  expect(searchCue("regarde ce qu'a dit Bob sur slack")).toBe('regarde dit Bob slack');
  expect(searchCue('acme-api')).toBe('acme-api');
  expect(searchCue('what did he say?')).toBe('');
});

describe.skipIf(!TEST_DB_URL)('the <latest> block (live database)', () => {
  let db: FreshDb;
  const gate: GateDeps = { registry: m0Registry(), timeZone: 'UTC' };
  const id: Record<string, string> = {};
  const names = new Map<string, string>();

  const person = async (key: string, name: string, alias: [string, string]): Promise<string> => {
    const [r] = await db.sql<{ id: string }[]>`INSERT INTO entities (kind, name, status) VALUES ('person', ${name}, 'unverified') RETURNING id::text`;
    await db.sql`INSERT INTO entity_aliases (entity_id, alias_kind, value) VALUES (${r!.id}, ${alias[0]}, ${alias[1]})`;
    id[key] = r!.id;
    names.set(r!.id, key);
    return r!.id;
  };
  let n = 0;
  const msg = async (key: string, m: { source: string; author: string; at: string; text: string; conv: string; type?: string;
    title?: string; thread?: string; domain?: string }): Promise<void> => {
    const object = `${m.conv}:${++n}`;
    const [r] = await db.sql<{ id: string }[]>`
      INSERT INTO events (source_id, domain, direction, object_key, object_version, occurred_at, thread_key, author_id, text, content_hash, origin)
      VALUES (${m.source}, ${m.domain ?? 'work'}, 'in', ${object}, 1, ${m.at}, ${m.thread ?? (m.type === 'im' ? m.conv : object)},
        ${m.author}, ${m.text}, '\x01', 'external') RETURNING id::text`;
    await db.sql`INSERT INTO event_stages (event_id, stage, result) VALUES (${r!.id}, 'normalize', ${db.sql.json({ kind: 'message',
      conversation: { key: m.conv, type: m.type ?? 'channel', title: m.title ?? null }, author: null, mentions_owner: false, badges: [],
      forwarded: null, attachments: [], invalidated: [] })})`;
    id[key] = r!.id;
    names.set(r!.id, key);
  };
  /** An owner message on a thread, and (after) the run that recalled `ids` for it, the way an owner turn leaves them. */
  const turn = async (threadId: string, agentId: string, text: string) => {
    const m = await appendMessage(db.sql, threadId, { author: 'owner', text, at: NOW });
    const r = await turnRecall(db.sql, { threadId, agentId, domain: 'work', messageId: m.id, text, pack: [], clock });
    const s = await openSession(db.sql, gate, { agentId, domain: 'work', originChannel: 'web', priority: 'owner', treeId: m.id });
    await db.sql`INSERT INTO runs (session_id, agent_id, runtime, trigger_kind, trigger_ref, tree_id, prompt_bundle_sha, context_manifest, status)
      VALUES (${s.id}, ${agentId}, 'agent', 'message', ${m.id}, ${m.id}, ${'0'.repeat(64)}, ${db.sql.json({ recalled: r.ids })}, 'ok')`;
    return r;
  };
  /** The block with every id named by its fixture key (stable across runs). */
  const named = (s: string): string => s.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (u) => `<${names.get(u) ?? 'id'}>`);
  const events = (block: string): string[] => [...block.matchAll(/^- \[event ([0-9a-f-]{36})\]/gm)].map((m) => names.get(m[1]!) ?? m[1]!);

  beforeAll(async () => {
    db = await freshDb();
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('main', 'main', 'agent', '{}', ${'0'.repeat(64)}),
      ('pl:acme', 'project_lead', 'agent', '{}', ${'0'.repeat(64)}) ON CONFLICT (id) DO NOTHING`;
    await db.sql`INSERT INTO sources (id, connector, account_ref, domain, directions, status, authorized_by) VALUES
      ('slack-work', 'slack', 'T0', 'work', ARRAY['in', 'out'], 'active', 'test'),
      ('wa', 'whatsapp', 'wa', 'personal', ARRAY['in'], 'active', 'test'),
      ('mail', 'gmail', 'work', 'work', ARRAY['in'], 'active', 'test')`;
    const alice = await person('alice', 'alice.m', ['slack_user', 'U0ALICE']);
    const aliceWa = await person('aliceWa', 'Alice M', ['whatsapp', '33600000001']);
    await db.sql`UPDATE entities SET merged_into = ${alice} WHERE id = ${aliceWa}`;
    const bob = await person('bob', 'Robert Durand', ['slack_user', 'U0BOB']);
    const brown = await person('brown', 'Alice Brown', ['slack_user', 'U0ALB']);
    const list = await person('list', 'Release Digest', ['email', 'digest@example.test']);
    for (const [path, text] of [['people/alice-martin.md', `sbrain-entity: ${alice}\n# Alice Martin\n\nLeads the platform team.\n`],
      ['people/robert-durand.md', `sbrain-entity: ${bob}\n# Robert Durand (Bob)\n\nRuns the release train.\n`]]) {
      await db.sql`INSERT INTO knowledge_files (path, section, heading, text, scope, commit, changed_at)
        VALUES (${path!}, 0, NULL, ${text!}, 'main', ${'a'.repeat(40)}, '2026-12-01T00:00:00Z')`;
    }
    const general = { source: 'slack-work', conv: 'slack:T0:C0GEN', title: '#general', thread: 'slack:T0:C0GEN:review' };
    await msg('aOld', { source: 'slack-work', conv: 'slack:T0:C0GEN', title: '#general', author: alice, at: '2026-12-01T09:00:00Z',
      text: 'Old note about the zebrafish tank.' });
    await msg('brownOld', { source: 'slack-work', conv: 'slack:T0:C0GEN', title: '#general', author: brown, at: '2026-12-02T09:00:00Z',
      text: 'Brown checking in.' });
    await msg('bDm', { source: 'slack-work', conv: 'slack:T0:D0BOB', type: 'im', author: bob, at: '2026-12-13T09:00:00Z', text: 'Ping me when ready.' });
    await msg('aRoot', { ...general, author: alice, at: '2026-12-14T10:00:00Z', text: 'Can someone review the deploy script?' });
    await msg('bReply', { ...general, author: bob, at: '2026-12-14T10:05:00Z', text: 'Looking now.' });
    await msg('aReply', { ...general, author: alice, at: '2026-12-14T10:20:00Z', text: 'Thanks, merged.\nShipping after lunch.' });
    await msg('aWa', { source: 'wa', domain: 'personal', conv: 'wa:33600000001', type: 'user', author: aliceWa, at: '2026-12-15T19:00:00Z',
      text: 'See you tonight.' });
    await msg('digest', { source: 'mail', conv: 'gmail:work:d1', type: 'email_list', author: list, at: '2026-12-15T06:00:00Z',
      text: 'Release digest for the week.' });
  });
  afterAll(async () => {
    await db.drop();
  });

  const lead = () => openThread(db.sql, { agentId: 'pl:acme', surface: 'app', mode: 'discuss', domain: 'work', projectId: null, scope: 'project:acme' });

  // First, before any owner message of the other tests is searchable.
  it('the main agent: its other blocks are unchanged, the <latest> block is added before <recalled>', async () => {
    const t = await openThread(db.sql, { agentId: 'main', surface: 'app', mode: 'discuss', domain: 'work', projectId: null });
    const quiet = await turn(t, 'main', 'zebrafish tank');
    expect(named(quiet.block)).toBe(HEAD_QUIET);
    const t2 = await openThread(db.sql, { agentId: 'main', surface: 'app', mode: 'discuss', domain: 'work', projectId: null });
    const r = await turn(t2, 'main', 'Robert Durand deploy');
    const latest = /<latest[^]*?<\/latest>\n\n/.exec(r.block)?.[0] ?? '';
    expect(latest).toContain('<latest from="robert durand">');
    expect(r.block.indexOf('<latest')).toBeLessThan(r.block.indexOf('<recalled>'));
    expect(named(r.block.replace(latest, ''))).toBe(HEAD_NAMED);
    // A profile id hashes the file, whose entity id is new each run.
    expect(r.ids.filter((x) => !x.startsWith('latest:')).map((x) => named(x).replace(/:[0-9a-f]{64}$/, ':<sha>'))).toEqual(HEAD_IDS);
  });
  it('"look at what <first name> said on slack" on a Lead thread: their newest Slack message first, then its thread', async () => {
    const t = await lead();
    const r = await turn(t, 'pl:acme', 'look at what Alice said on slack');
    const latest = r.block.slice(0, r.block.indexOf('</latest>') + '</latest>'.length);
    expect(latest.split('\n')[0]).toBe('<latest from="alice" source="slack">');
    // A first name two people share: both, each message with whose it is.
    expect(latest).toContain('"alice" may be any of 2 people: Alice Martin (people/alice-martin.md; last message 2026-12-15 19:00; on slack-work, wa)');
    expect(latest).toContain('Alice Brown (no profile; last message 2026-12-02 09:00; on slack-work)');
    expect(events(latest)).toEqual(['aReply', 'aRoot', 'brownOld', 'aOld', 'aRoot', 'bReply', 'aReply']);
    expect(named(latest)).toContain('- [event <aReply>] 2026-12-14 10:20 · slack-work · #general · thread of 3 · Alice Martin (people/alice-martin.md): '
      + 'Thanks, merged.\n  Shipping after lunch.');
    expect(named(latest)).toContain("The newest one's thread, oldest first:\n- [event <aRoot>] 2026-12-14 10:00 · Alice Martin: (above)\n"
      + '- [event <bReply>] 2026-12-14 10:05 · slack-work · #general · thread of 3 · Robert Durand (Bob) (people/robert-durand.md): Looking now.\n'
      + '- [event <aReply>] 2026-12-14 10:20 · Alice Martin: (above)\n</latest>');
    expect(latest).not.toContain('See you tonight.');
    expect(r.ids.filter((x) => x.startsWith('latest:')).map((x) => names.get(x.slice(7)))).toEqual(['aReply', 'aRoot', 'brownOld', 'aOld', 'bReply']);
    // What search finds comes after it.
    expect(r.block.indexOf('<latest')).toBeLessThan(Math.max(r.block.indexOf('<recalled>'), 0) || Infinity);

    // The next turn of the thread does not show it again; a new message does.
    expect((await turn(t, 'pl:acme', 'look at what Alice said on slack')).block).not.toContain('<latest');
    await msg('aNew', { source: 'slack-work', conv: 'slack:T0:C0GEN', title: '#general', author: id['alice']!, at: '2026-12-16T11:00:00Z',
      text: 'One more thing.' });
    const again = await turn(t, 'pl:acme', 'what did alice say on slack');
    expect(events(again.block.slice(0, again.block.indexOf('</latest>')))).toEqual(['aNew']);
    await db.sql`DELETE FROM event_stages WHERE event_id = ${id['aNew']!}`;
    await db.sql`DELETE FROM events WHERE id = ${id['aNew']!}`;
  });

  it('works in French and through a nickname, and the longest name wins', async () => {
    const r = await turn(await lead(), 'pl:acme', "regarde ce qu'a dit Bob sur slack");
    expect(r.block.split('\n')[0]).toBe('<latest from="bob" source="slack">');
    expect(r.block).toContain('"bob" is Robert Durand (Bob) (people/robert-durand.md;');
    expect(events(r.block.slice(0, r.block.indexOf('</latest>')))).toEqual(['bReply', 'bDm', 'aRoot', 'bReply', 'aReply']);
    const full = await latestBlock(db.sql, { agentId: 'pl:acme', domain: 'work', text: 'Did Alice Martin answer?', seen: new Set(), zone: 'UTC' });
    expect(full.block.split('\n').slice(0, 2)).toEqual(['<latest from="alice martin">',
      '"alice martin" is Alice Martin (people/alice-martin.md; last message 2026-12-15 19:00; on slack-work, wa).']);
    // Without a source word, every source: her WhatsApp message is the newest.
    expect(events(full.block)[0]).toBe('aWa');
  });

  it('names nobody: no block; a common word, a source word or a mailing list\'s sender is not a person', async () => {
    const t = await lead();
    for (const text of ['what is the plan for the release on slack', 'Will the deploy land today?', 'check the release digest']) {
      expect((await turn(t, 'pl:acme', text)).block).not.toContain('<latest');
    }
    // A name the memory does not know.
    expect((await latestBlock(db.sql, { agentId: 'pl:acme', domain: 'work', text: 'what did Zoltan say', seen: new Set(), zone: 'UTC' })).block).toBe('');
  });

  it('a named person with nothing on the source asked: says so once', async () => {
    const t = await lead();
    const r = await turn(t, 'pl:acme', 'what did Bob say on whatsapp');
    expect(r.block.split('\n').slice(0, 3)).toEqual(['<latest from="bob" source="whatsapp">',
      '"bob" is Robert Durand (Bob) (people/robert-durand.md; last message 2026-12-14 10:05; on slack-work).', 'No message from them on whatsapp is recorded.']);
    expect((await turn(t, 'pl:acme', 'what did Bob say on whatsapp')).block).not.toContain('<latest');
  });

});
