// The /quick list (D-428): the latest chat messages, those that ask the owner something first. A DM or a mention with
// no owner message after it in its thread asks; a plain group message does not; erased messages, other connectors and
// muted conversations never show; the query reads events through events_source_time. Synthetic data only. Runs only
// with SBRAIN_TEST_DATABASE_URL.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sha256 } from '../src/core/hash.js';
import { latestAsks, latestAsksQuery, whereOf } from '../src/orch/quick.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

describe('where a message was said', () => {
  it('names the app, then the DM or the conversation', () => {
    expect(whereOf('slack', 'im', null)).toBe('Slack DM');
    expect(whereOf('slack', 'channel', 'infra')).toBe('Slack #infra');
    expect(whereOf('slack', 'channel', '#infra')).toBe('Slack #infra'); // the stored form (slackConversationTitle)
    expect(whereOf('slack', 'mpim', null)).toBe('Slack group DM');
    expect(whereOf('telegram_user', 'supergroup', 'Builders')).toBe('Telegram · Builders');
    expect(whereOf('whatsapp', 'user', 'Sam')).toBe('WhatsApp DM');
    expect(whereOf('whatsapp', 'group', null)).toBe('WhatsApp group');
  });
});

describe.skipIf(!TEST_DB_URL)('latestAsks (live database)', () => {
  let db: FreshDb;
  let sam = '';
  let n = 0;
  const T0 = Date.now() - 3_600_000;

  const message = async (o: { source: string; conv: string; type: string; thread?: string; text: string; min: number;
    out?: boolean; mention?: boolean; title?: string | null }) => {
    n++;
    const [e] = await db.sql<{ id: string }[]>`
      INSERT INTO events (source_id, domain, direction, object_key, object_version, occurred_at, thread_key, author_id, text,
                          content_hash, origin)
      VALUES (${o.source}, 'work', ${o.out ? 'out' : 'in'}, ${`l-${n}`}, 1, ${new Date(T0 + o.min * 60_000)}, ${o.thread ?? o.conv},
              ${o.out ? null : sam}, ${o.text}, ${sha256(`l-${n}`)}, ${o.out ? 'owner' : 'external'})
      RETURNING id::text`;
    await db.sql`INSERT INTO event_stages (event_id, stage, result) VALUES (${e?.id ?? null}, 'normalize',
      ${db.sql.json({ kind: 'message', conversation: { key: o.conv, type: o.type, title: o.title ?? null }, author: null,
        mentions_owner: o.mention ?? false, badges: [], forwarded: null, attachments: [], invalidated: [] })})`;
    return e?.id ?? '';
  };

  beforeAll(async () => {
    db = await freshDb();
    await db.sql`INSERT INTO sources (id, connector, account_ref, domain, directions, status, authorized_by) VALUES
      ('slack-work', 'slack', 'T1', 'work', ARRAY['in', 'out'], 'active', 'owner'),
      ('telegram-perso', 'telegram_user', 'me', 'work', ARRAY['in', 'out'], 'active', 'owner'),
      ('whatsapp-perso', 'whatsapp', 'me', 'work', ARRAY['in'], 'active', 'owner'),
      ('mail-work', 'gmail', 'work', 'work', ARRAY['in', 'out'], 'active', 'owner')`;
    const [p] = await db.sql<{ id: string }[]>`INSERT INTO entities (kind, name) VALUES ('person', 'Sam') RETURNING id::text`;
    sam = p?.id ?? '';
  });
  afterAll(async () => {
    await db.drop();
  });

  it('marks DMs and mentions with no later owner message, and nothing else', async () => {
    const dm = await message({ source: 'slack-work', conv: 'slack:T1:D1', type: 'im', text: 'Can you review my PR <b>today</b>?', min: 1 });
    const mention = await message({ source: 'slack-work', conv: 'slack:T1:C1', type: 'channel', title: 'infra',
      thread: 'slack:T1:C1:1700000000.000100', text: '@owner is the deploy frozen?', min: 2, mention: true });
    const plain = await message({ source: 'telegram-perso', conv: 'telegram:-100', type: 'supergroup', title: 'Builders',
      text: 'anyone up for lunch', min: 3 });
    const answered = await message({ source: 'whatsapp-perso', conv: 'whatsapp:111', type: 'user', text: 'Dinner Friday?', min: 4 });
    await message({ source: 'whatsapp-perso', conv: 'whatsapp:111', type: 'user', text: 'Yes!', min: 5, out: true });
    const tgDm = await message({ source: 'telegram-perso', conv: 'telegram:42', type: 'user', text: 'Call me back?', min: 6 });
    const erased = await message({ source: 'slack-work', conv: 'slack:T1:D2', type: 'im', text: 'erased one', min: 7 });
    await db.sql`UPDATE events SET erased_at = now() WHERE id = ${erased}`;
    const mail = await message({ source: 'mail-work', conv: 'gmail:work:x', type: 'email', text: 'a mail', min: 8 });
    const muted = await message({ source: 'telegram-perso', conv: 'telegram:999', type: 'user', text: 'bot chat', min: 9 });
    await db.sql`INSERT INTO owner_settings (key, value) VALUES ('muted_conversations', '["telegram:999"]')
                 ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;

    const rows = await latestAsks(db.sql);
    const by = new Map(rows.map((r) => [r.id, r]));
    expect(by.get(dm)).toMatchObject({ asksYou: true, canSend: true, source: 'slack', who: 'Sam', where: 'Slack DM',
      text: 'Can you review my PR <b>today</b>?' }); // the text as stored: the page escapes it
    expect(by.get(mention)).toMatchObject({ asksYou: true, where: 'Slack #infra' });
    expect(by.get(plain)).toMatchObject({ asksYou: false, where: 'Telegram · Builders', canSend: true });
    expect(by.get(answered)).toMatchObject({ asksYou: false, canSend: false, where: 'WhatsApp DM' });
    expect(by.get(tgDm)).toMatchObject({ asksYou: true, canSend: true });
    for (const id of [erased, mail, muted]) expect(by.has(id)).toBe(false);
    // Asks first, newest first; then the others, newest first.
    expect(rows.map((r) => r.id)).toEqual([tgDm, mention, dm, answered, plain]);
    expect((await latestAsks(db.sql, { exclude: ['telegram:42'] })).some((r) => r.id === tgDm)).toBe(false);
    expect((await latestAsks(db.sql, { limit: 2, offset: 1 })).map((r) => r.id)).toEqual([mention, dm]);
  });

  it('shows a message once, at its newest version, cut to a line', async () => {
    const long = 'word '.repeat(200);
    const id1 = await message({ source: 'slack-work', conv: 'slack:T1:D3', type: 'im', text: 'first version', min: 20 });
    const [v1] = await db.sql<{ object_key: string }[]>`SELECT object_key FROM events WHERE id = ${id1}`;
    const [v2] = await db.sql<{ id: string }[]>`
      INSERT INTO events (source_id, domain, direction, object_key, object_version, occurred_at, thread_key, author_id, text,
                          content_hash, origin)
      VALUES ('slack-work', 'work', 'in', ${v1?.object_key ?? ''}, 2, ${new Date(T0 + 21 * 60_000)}, 'slack:T1:D3', ${sam}, ${long},
              ${sha256('v2')}, 'external') RETURNING id::text`;
    await db.sql`INSERT INTO event_stages (event_id, stage, result) VALUES (${v2?.id ?? null}, 'normalize',
      ${db.sql.json({ kind: 'edit', conversation: { key: 'slack:T1:D3', type: 'im', title: null }, author: null,
        mentions_owner: false, badges: [], forwarded: null, attachments: [], invalidated: [] })})`;
    const rows = await latestAsks(db.sql);
    expect(rows.some((r) => r.id === id1)).toBe(false);
    const edited = rows.find((r) => r.id === v2?.id);
    expect(edited?.text.length).toBeLessThanOrEqual(280);
    expect(edited?.text.endsWith('…')).toBe(true);
  });

  it('reads events through the events_source_time index', async () => {
    const plan = await db.sql.begin(async (tx) => {
      await tx`SET LOCAL enable_seqscan = off`; // a few test rows would make any plan a sequential scan
      return latestAsksQuery(tx, { limit: 40, offset: 0, exclude: [], explain: true });
    });
    const text = (plan as unknown as Record<string, string>[]).map((r) => Object.values(r)[0]).join('\n');
    expect(text).toMatch(/Index Scan using events_source_time on events x/);
  });
});
