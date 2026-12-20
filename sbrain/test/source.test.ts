// `sbrain source add|list` and `sbrain route set|clear|list` (plan T3, T5, T8; D-260 to D-262): real
// sources and conversation rules without SQL. Synthetic ids only. The DB parts run only with SBRAIN_TEST_DATABASE_URL.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runRoute, runSource } from '../src/cli/source.js';
import { validSetting } from '../src/cli/settings.js';
import { loadSlackSource } from '../src/conn/slack/ingest.js';
import { addSource } from '../src/gate/sources.js';
import { addProject } from '../src/orch/projects.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

describe('muted_conversations setting', () => {
  it('takes connector conversation keys only', () => {
    expect(validSetting('muted_conversations', ['telegram:-1001700000001', 'slack:T0SYNTH01:C0RUNTIME1', 'sim:general'])).toBeNull();
    expect(validSetting('muted_conversations', [])).toBeNull();
    expect(validSetting('muted_conversations', ['general'])).not.toBeNull();
    expect(validSetting('muted_conversations', 'telegram:1')).not.toBeNull();
  });
});

describe.skipIf(!TEST_DB_URL)('source and route commands (live database)', () => {
  let db: FreshDb;
  let lines: string[] = [];
  const io = { out: (l: string) => lines.push(l), err: (l: string) => lines.push(`ERR ${l}`) };
  const run = async (f: typeof runSource, argv: string[]) => {
    lines = [];
    const code = await f(argv, db.sql, io);
    return { code, out: lines.join('\n') };
  };

  beforeAll(async () => {
    db = await freshDb();
  });
  afterAll(async () => {
    await db.drop();
  });

  it('source add registers an active source a connector can start from; re-adding updates and reactivates it', async () => {
    const add = await run(runSource, ['add', 'slack-work', '--connector', 'slack', '--account', 'T0SYNTH01/U0OWNER01', '--domain', 'work']);
    expect(add).toMatchObject({ code: 0, out: expect.stringMatching(/^added: slack-work/) });
    const [row] = await db.sql<{ status: string; directions: string[]; default_scope: string | null; authorized_by: string }[]>`
      SELECT status, directions, default_scope, authorized_by FROM sources WHERE id = 'slack-work'`;
    expect(row).toEqual({ status: 'active', directions: ['in', 'out'], default_scope: null, authorized_by: 'owner' });
    expect(await loadSlackSource(db.sql, 'slack-work', { teamId: 'T0SYNTH01', userId: 'U0OWNER01', url: 'https://x.invalid/' }))
      .toMatchObject({ id: 'slack-work', account: 'T0SYNTH01/U0OWNER01' });

    await db.sql`UPDATE sources SET status = 'paused' WHERE id = 'slack-work'`;
    const again = await run(runSource, ['add', 'slack-work', '--connector', 'slack', '--account', 'T0SYNTH01/U0OWNER01',
      '--domain', 'personal', '--scope', 'project:atlas']);
    expect(again).toMatchObject({ code: 0, out: expect.stringMatching(/^updated \(was paused\)/) });
    const list = await run(runSource, ['list']);
    expect(list.out).toContain('slack-work  slack  T0SYNTH01/U0OWNER01  personal → project:atlas  active  activated 20');
    expect(list.out).toContain('sim  sim  sim  synthetic → main  active  activated -');
    const [audit] = await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM audit_log WHERE event = 'source.add'`;
    expect(audit?.n).toBe(2);
  });

  it('the activation date (D-348): set on insert, kept on a re-add, set again from revoked; --activated-at sets it', async () => {
    const at = async () => (await db.sql<{ a: Date }[]>`SELECT activated_at AS a FROM sources WHERE id = 'tg-act'`)[0]?.a;
    const add = (extra: string[] = []) => run(runSource, ['add', 'tg-act', '--connector', 'telegram_user', '--account', '5000000003',
      '--domain', 'personal', ...extra]);
    const before = Date.now();
    expect((await add()).code).toBe(0);
    const first = await at();
    expect(first?.getTime()).toBeGreaterThanOrEqual(before - 5_000);
    await db.sql`UPDATE sources SET status = 'paused' WHERE id = 'tg-act'`;
    expect((await add()).code).toBe(0);
    expect(await at()).toEqual(first); // a paused source keeps its history boundary
    await db.sql`UPDATE sources SET status = 'revoked', activated_at = activated_at - interval '1 day' WHERE id = 'tg-act'`;
    expect((await add()).code).toBe(0);
    expect((await at())?.getTime()).toBeGreaterThanOrEqual(first?.getTime() ?? Infinity); // revoked: a new boundary
    const hand = new Date(Date.now() - 30 * 86_400_000);
    expect((await add(['--activated-at', hand.toISOString()])).code).toBe(0);
    expect(await at()).toEqual(hand);
    expect((await add(['--activated-at', 'yesterday'])).code).toBe(64);
    const [audit] = await db.sql<{ payload: Record<string, unknown> }[]>`
      SELECT payload FROM audit_log WHERE event = 'source.add' AND payload->>'source' = 'tg-act' ORDER BY seq DESC LIMIT 1`;
    expect(audit?.payload['activated_at']).toBe(hand.toISOString());
    await db.sql`UPDATE sources SET status = 'revoked' WHERE id = 'tg-act'`;
  });

  it('source add for Slack fills the account from auth.test, or refuses one that is not the token\'s (D-284)', async () => {
    const slackAuth = async () => ({ teamId: 'T0SYNTH02', userId: 'U0OWNER02' });
    lines = [];
    expect(await runSource(['add', 'slack-two', '--connector', 'slack', '--domain', 'work'], db.sql, io, { slackAuth })).toBe(0);
    const [row] = await db.sql<{ account_ref: string }[]>`SELECT account_ref FROM sources WHERE id = 'slack-two'`;
    expect(row?.account_ref).toBe('T0SYNTH02/U0OWNER02');
    lines = [];
    expect(await runSource(['add', 'slack-two', '--connector', 'slack', '--account', 'E0ENT/U0OWNER02', '--domain', 'work'], db.sql, io,
      { slackAuth })).toBe(64);
    expect(lines.join('\n')).toContain('auth.test says T0SYNTH02/U0OWNER02');
    lines = [];
    expect(await runSource(['add', 'slack-three', '--connector', 'slack', '--domain', 'work'], db.sql, io,
      { slackAuth: async () => { throw new Error('no credential'); } })).toBe(64);
    await db.sql`UPDATE sources SET status = 'revoked' WHERE id = 'slack-two'`;
  });

  it('source add refuses bad arguments and a connector change', async () => {
    expect((await run(runSource, ['add', 'x', '--connector', 'email', '--account', 'a', '--domain', 'work'])).code).toBe(64);
    expect((await run(runSource, ['add', 'x', '--connector', 'slack', '--account', 'a', '--domain', 'synthetic'])).code).toBe(64);
    for (const scope of ['team', 'pro', 'perso', 'main']) {
      expect((await run(runSource, ['add', 'x', '--connector', 'slack', '--account', 'a', '--domain', 'work', '--scope', scope])).code).toBe(64);
    }
    expect((await run(runSource, ['add', 'Bad_Id', '--connector', 'slack', '--account', 'a', '--domain', 'work'])).code).toBe(64);
    expect((await run(runSource, ['add', 'slack-work', '--connector', 'telegram_user', '--account', '1', '--domain', 'work'])).code).toBe(1);
    expect(await addSource(db.sql, { id: 'slack-work', connector: 'telegram_user', accountRef: '1', domain: 'work', defaultScope: null },
      'owner:cli')).toEqual({ ok: false, reason: 'connector_mismatch' });
  });

  it('a WhatsApp source takes the phone number, digits only, a leading + dropped (D-369)', async () => {
    expect((await run(runSource, ['add', 'wa', '--connector', 'whatsapp', '--account', 'me', '--domain', 'personal'])).code).toBe(64);
    const r = await run(runSource, ['add', 'wa', '--connector', 'whatsapp', '--account', '+15550100001', '--domain', 'personal']);
    expect(r.code).toBe(0);
    const [row] = await db.sql<{ account_ref: string; status: string }[]>`SELECT account_ref, status FROM sources WHERE id = 'wa'`;
    expect(row).toEqual({ account_ref: '15550100001', status: 'active' });
    expect(validSetting('muted_conversations', ['whatsapp:120363000000000001@g.us', 'whatsapp:15550100002@s.whatsapp.net'])).toBeNull();
  });

  it('a Telegram source keeps its read scope unless it is given again', async () => {
    await run(runSource, ['add', 'tg-me', '--connector', 'telegram_user', '--account', '5000000001', '--domain', 'personal',
      '--read-scope', '{"channels":["-1001700000002"]}']);
    await run(runSource, ['add', 'tg-me', '--connector', 'telegram_user', '--account', '5000000001', '--domain', 'personal']);
    const [row] = await db.sql<{ scope: unknown }[]>`SELECT scope FROM sources WHERE id = 'tg-me'`;
    expect(row?.scope).toEqual({ channels: ['-1001700000002'] });
    expect((await run(runSource, ['add', 'tg-me', '--connector', 'telegram_user', '--account', '1', '--domain', 'personal',
      '--read-scope', '[]'])).code).toBe(64);
  });

  it('a re-add with a read scope keeps the attachments skip list unless it names it; a list the connectors would ignore is refused (D-443)', async () => {
    const scope = async () => (await db.sql<{ scope: unknown }[]>`SELECT scope FROM sources WHERE id = 'tg-skip'`)[0]?.scope;
    const add = (readScope: string) => run(runSource, ['add', 'tg-skip', '--connector', 'telegram_user', '--account', '5000000004',
      '--domain', 'personal', '--read-scope', readScope]);
    expect((await add('{"exclude":["-1001"],"attachments_skip_kinds":["Video"]}')).code).toBe(0);
    // Another chat excluded later: the skip list stays, and the owner is told.
    const again = await add('{"exclude":["-1001","-1002"]}');
    expect(again).toMatchObject({ code: 0, out: expect.stringContaining('attachments_skip_kinds kept: video') });
    expect(await scope()).toEqual({ exclude: ['-1001', '-1002'], attachments_skip_kinds: ['video'] });
    // Through the gate too.
    expect(await addSource(db.sql, { id: 'tg-skip', connector: 'telegram_user', accountRef: '5000000004', domain: 'personal',
      defaultScope: null, readScope: { exclude: [] } }, 'owner:cli')).toEqual({ ok: true, created: false, was: 'active', keptSkipKinds: ['video'] });
    expect(await scope()).toEqual({ exclude: [], attachments_skip_kinds: ['video'] });
    // An empty list clears it.
    expect((await add('{"exclude":[],"attachments_skip_kinds":[]}')).out).not.toContain('kept');
    expect(await scope()).toEqual({ exclude: [], attachments_skip_kinds: [] });
    // A full MIME type, a string, a number: refused with what to write, nothing changed.
    for (const bad of ['["video/mp4"]', '"video"', '[3]', '["video", "audio/ogg"]']) {
      const r = await add(`{"attachments_skip_kinds":${bad}}`);
      expect(r).toMatchObject({ code: 64, out: expect.stringContaining('attachments_skip_kinds is a list of MIME top-level types, e.g. ["video", "audio"]') });
    }
    expect(await scope()).toEqual({ exclude: [], attachments_skip_kinds: [] });
    await expect(addSource(db.sql, { id: 'tg-skip', connector: 'telegram_user', accountRef: '5000000004', domain: 'personal',
      defaultScope: null, readScope: { attachments_skip_kinds: ['video/mp4'] } }, 'owner:cli')).rejects.toThrow();
  });

  it('route set takes main, a project or mute (one route per conversation); clear removes it; pro and perso are refused (D-326)', async () => {
    await addProject(db.sql, { name: 'atlas', repo: 'test-org/atlas', domain: 'work', url: 'file:///nowhere', defaultBranch: 'main',
      template: { file: 'system/agents/pl-template.md', sha: '0'.repeat(64) } });
    expect(await run(runRoute, ['set', 'telegram:-1001700000001', 'main'])).toMatchObject({ code: 0, out: 'telegram:-1001700000001 → main' });
    expect(await run(runRoute, ['set', 'slack:T0SYNTH01:C0ATLAS01', 'atlas'])).toMatchObject({ code: 0, out: expect.stringContaining('project:atlas') });
    expect((await run(runRoute, ['set', 'slack:T0SYNTH01:C0ATLAS01', 'project:nope'])).code).toBe(64);
    for (const old of ['pro', 'perso']) expect((await run(runRoute, ['set', 'telegram:-1001700000001', old])).code).toBe(64);
    expect((await run(runRoute, ['set', 'not a key', 'main'])).code).toBe(64);
    expect((await run(runRoute, ['set', 'telegram:1'])).code).toBe(64);
    expect((await run(runRoute, ['mute', 'telegram:1'])).code).toBe(64);
    const [conv] = await db.sql<{ kind: string; attrs: Record<string, unknown> }[]>`
      SELECT e.kind, e.attrs FROM entities e JOIN entity_aliases a ON a.entity_id = e.id
      WHERE a.alias_kind = 'conversation' AND a.value = 'slack:T0SYNTH01:C0ATLAS01'`;
    expect(conv).toMatchObject({ kind: 'channel', attrs: { key: 'slack:T0SYNTH01:C0ATLAS01', scope: 'project:atlas', project_id: expect.any(String) } });

    expect(await run(runRoute, ['set', 'telegram:5000000009', 'mute'])).toMatchObject({ code: 0, out: expect.stringContaining('→ mute') });
    expect((await run(runRoute, ['set', 'telegram:5000000009', 'mute'])).code).toBe(0);
    const muted = async () => (await db.sql<{ value: unknown }[]>`SELECT value FROM owner_settings WHERE key = 'muted_conversations'`)[0]?.value;
    expect(await muted()).toEqual(['telegram:5000000009']);
    const list = await run(runRoute, ['list']);
    expect(list.out.split('\n')).toEqual([
      'slack:T0SYNTH01:C0ATLAS01 → project:atlas (project atlas)', 'telegram:-1001700000001 → main', 'telegram:5000000009 → mute']);

    // Muting a routed conversation drops its rule; routing a muted one unmutes it.
    await run(runRoute, ['set', 'telegram:-1001700000001', 'mute']);
    await run(runRoute, ['set', 'telegram:5000000009', 'main']);
    expect((await run(runRoute, ['list'])).out.split('\n')).toEqual([
      'slack:T0SYNTH01:C0ATLAS01 → project:atlas (project atlas)', 'telegram:5000000009 → main', 'telegram:-1001700000001 → mute']);

    await run(runRoute, ['clear', 'telegram:-1001700000001']);
    await run(runRoute, ['clear', 'telegram:5000000009']);
    expect((await run(runRoute, ['list'])).out).toBe('slack:T0SYNTH01:C0ATLAS01 → project:atlas (project atlas)');
    expect(await muted()).toEqual([]);
  });
});
