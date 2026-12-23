// `sbrain set-aside` / `put-back` (D-451): a message set aside is in no reader's answer and in no table but `set_aside` and
// its raw delivery; put back, every row is as it was. Runs only with SBRAIN_TEST_DATABASE_URL.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runAside } from '../src/cli/memory-ops.js';
import { lastForget } from '../src/gate/forget.js';
import { findMessages, memoryGet } from '../src/gate/memory.js';
import { asideCounts, parseAside } from '../src/gate/setaside.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const A = '11111111-1111-4111-8111-111111111111';

describe('the list of messages', () => {
  it('takes ids and reasons, once each, and names the line it cannot read', () => {
    expect(parseAside(`# mine\n${A}\t12\n\n${A.toUpperCase()}\t13\n`)).toEqual([{ id: A, reason: '12' }]);
    expect(() => parseAside(`${A}\nnot an id`)).toThrow('line 2');
  });
});

describe.skipIf(!TEST_DB_URL)('set aside and put back', () => {
  const MARK = 'zqxasidemark';
  const dir = mkdtempSync(join(tmpdir(), 'aside-'));
  const file = join(dir, 'ids.tsv');
  const scope = { domain: 'personal' };
  const ids: string[] = [];
  let db: FreshDb;
  const said: string[] = [];
  const io = { out: (l: string) => { said.push(l); }, err: (l: string) => { said.push(l); } };

  /** Every column of every table that shows the marker. */
  const where = async (): Promise<string[]> => {
    const cols = await db.sql<{ t: string; c: string }[]>`SELECT c.table_name AS t, c.column_name AS c FROM information_schema.columns c
      JOIN information_schema.tables x USING (table_schema, table_name) WHERE c.table_schema = 'public' AND x.table_type = 'BASE TABLE'
        AND c.data_type IN ('text', 'jsonb', 'ARRAY', 'tsvector')`;
    const out: string[] = [];
    for (const { t, c } of cols) {
      const [r] = await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM ${db.sql(t)} WHERE ${db.sql(c)}::text ILIKE ${`%${MARK}%`}`;
      if (r!.n > 0) out.push(`${t}.${c}`);
    }
    return out.sort();
  };
  const rows = async (): Promise<string> => JSON.stringify([await db.sql`SELECT * FROM events ORDER BY id`, await db.sql`SELECT * FROM event_stages ORDER BY event_id, stage`]);

  beforeAll(async () => {
    db = await freshDb();
    await db.sql`INSERT INTO sources (id, connector, account_ref, domain, directions, status, authorized_by) VALUES ('chat', 'telegram_user', 'c', 'personal', ARRAY['in'], 'active', 'test')`;
    for (let i = 0; i < 4; i++) {
      const text = i === 1 || i === 2 ? `${MARK} number ${i}` : `ordinary number ${i}`;
      const [raw] = await db.sql<{ id: string }[]>`INSERT INTO raw_inbound (source_id, account, external_id, payload) VALUES ('chat', 'c', ${String(i)}, ${db.sql.json({ text })}) RETURNING id::text`;
      const [e] = await db.sql<{ id: string }[]>`
        INSERT INTO events (raw_id, source_id, domain, direction, object_key, object_version, occurred_at, thread_key, text, content_hash, origin)
        VALUES (${raw!.id}, 'chat', 'personal', 'in', ${`chat:${i}`}, 1, ${`2026-12-20T10:0${i}:00Z`}, 'chat:t', ${text}, '\\x00', 'external') RETURNING id::text`;
      ids.push(e!.id);
      await db.sql`INSERT INTO event_stages (event_id, stage, result) VALUES
        (${e!.id}, 'normalize', ${db.sql.json({ kind: 'message', conversation: { key: 'chat:t', type: 'user', title: i === 1 || i === 2 ? `About ${MARK}` : 'T' } })}),
        (${e!.id}, 'qread', ${db.sql.json({ output: { gist: text }, asks: [{ text }] })})`;
    }
    writeFileSync(file, `${ids[1]}\t12\n${ids[2]}\t13\n${A}\t99\n`);
  });
  afterAll(async () => { rmSync(dir, { recursive: true, force: true }); await db?.drop(); });

  it('asks before it acts, then leaves nothing for a reader; put back, all is as it was', async () => {
    const before = await rows();
    expect(await runAside(['set-aside', file], db.sql, io)).toBe(64);
    expect(await rows()).toBe(before);
    expect(await runAside(['set-aside', file, '--confirm'], db.sql, io)).toBe(0);
    expect(said.at(-1)).toContain('2 message(s) set aside (1 of');
    expect(await where()).toEqual(['raw_inbound.payload', 'set_aside.stages', 'set_aside.text']);
    expect((await findMessages(db.sql, scope, { query: MARK })).messages).toEqual([]);
    expect((await findMessages(db.sql, scope, { conversation: MARK })).messages).toEqual([]);
    expect((await findMessages(db.sql, scope, {})).messages.map((m) => m.id)).toEqual([ids[3], ids[0]]);
    expect(await memoryGet(db.sql, scope, ids[1]!)).toBeNull();
    const near = await memoryGet(db.sql, scope, ids[0]!);
    expect(near!.thread.map((m) => m.id)).toEqual([ids[3]]);
    expect(near!.thread_size).toBe(2);
    expect(await lastForget(db.sql)).not.toBeNull();
    expect(await asideCounts(db.sql)).toEqual([{ reason: '12', source: 'chat', n: 1 }, { reason: '13', source: 'chat', n: 1 }]);
    // Twice changes nothing: what is kept is the message, not its emptied row.
    expect(await runAside(['set-aside', file, '--confirm'], db.sql, io)).toBe(0);
    expect(await runAside(['put-back', '--reason', '12', '--confirm'], db.sql, io)).toBe(0);
    expect((await findMessages(db.sql, scope, { query: MARK })).messages.map((m) => m.id)).toEqual([ids[1]]);
    expect(await runAside(['put-back', file, '--confirm'], db.sql, io)).toBe(0);
    expect(await rows()).toBe(before);
    expect(await asideCounts(db.sql)).toEqual([]);
    expect(said.join('\n')).not.toContain(MARK);
  });
});
