// memory_search over everything sbrain remembers (D-336; plan step 4b commit 8, S1–S3, F10): the owner's
// conversations with the agents (`messages`) and the sections of the `knowledge/` files join events and claims; the
// session's project ranks first; the synthetic/real split holds for both new kinds; a long message is stored and
// searchable whole.

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { memoryGetFile, memoryGetMessage, memorySearch, sessionScope } from '../src/gate/memory.js';
import { reindex } from '../src/orch/knowledge.js';
import { appendMessage, openThread } from '../src/orch/threads.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const git = (dir: string, ...args: string[]): void => {
  const r = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', ...args]);
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`);
};

describe.skipIf(!TEST_DB_URL)('memory_search: messages and knowledge files (live database)', () => {
  let db: FreshDb;
  const tmp = mkdtempSync(join(tmpdir(), 'sbrain-search-'));
  const real = { domain: 'work', project: null };
  const synthetic = { domain: 'synthetic', project: null };

  beforeAll(async () => {
    db = await freshDb();
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES
      ('main', 'main', 'agent', '{}', ${'0'.repeat(64)}), ('pl:atlas', 'project_lead', 'agent', '{}', ${'0'.repeat(64)})`;
  });
  afterAll(async () => {
    rmSync(tmp, { recursive: true, force: true });
    await db.drop();
  });

  const thread = (domain: string, scope: string | null = null, agentId = 'main'): Promise<string> =>
    openThread(db.sql, { agentId, surface: 'app', mode: 'discuss', domain, projectId: null, scope });

  it('"what did we say about X" returns the owner\'s exact message, and memory_get the whole of it', async () => {
    const t = await thread('work');
    const said = 'Let us move the team offsite to Lisbon in March, and keep the budget review for the week after.';
    const m = await appendMessage(db.sql, t, { author: 'owner', text: said });
    await appendMessage(db.sql, t, { author: 'agent', text: 'Noted: offsite in Lisbon in March.' });
    const hits = await memorySearch(db.sql, real, 'what did we say about the offsite');
    expect(hits[0]).toMatchObject({ type: 'message', id: m.id, source: 'thread', thread_key: t, author: 'owner' });
    expect(hits.map((h) => h.author)).toContain('main');
    expect(await memoryGetMessage(db.sql, real, m.id)).toMatchObject({ type: 'message', thread_id: t, agent_id: 'main', seq: 1,
      author: 'owner', text: said });
  });

  it('a 150,000-character message is stored whole and its last word is found', async () => {
    const t = await thread('work');
    const text = `${'filler '.repeat(21_429)}zanzibarfinal`;
    expect(text.length).toBeGreaterThan(150_000);
    const m = await appendMessage(db.sql, t, { author: 'owner', text });
    const [row] = await db.sql<{ n: number }[]>`SELECT length(text) AS n FROM messages WHERE id = ${m.id}`;
    expect(row?.n).toBe(text.length);
    expect((await memorySearch(db.sql, real, 'zanzibarfinal')).map((h) => h.id)).toEqual([m.id]);
  });

  it('a knowledge/ file section is found by search and returned by memory_get', async () => {
    const dir = join(tmp, 'k1');
    mkdirSync(join(dir, 'people'), { recursive: true });
    git(dir, 'init', '-q');
    const entity = '0190a8f0-0000-7000-8000-000000000001';
    writeFileSync(join(dir, 'people', 'sam.md'), [`sbrain-entity: ${entity}`, '# Sam', '', '## Work', 'Leads the data team.', '',
      '## Hobbies', 'Goes bouldering every Thursday; prefers short messages.', ''].join('\n'));
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'sam');
    expect(await reindex(db.sql, dir)).toMatchObject({ paths: 1, full: true });
    const hits = await memorySearch(db.sql, real, 'bouldering');
    expect(hits[0]).toMatchObject({ type: 'file', id: 'people/sam.md#2', source: 'knowledge', thread_key: null, author: null });
    expect(await memoryGetFile(db.sql, real, 'people/sam.md#2')).toMatchObject({ type: 'file', path: 'people/sam.md', section: 2,
      heading: 'Hobbies', text: '## Hobbies\nGoes bouldering every Thursday; prefers short messages.' });
    const whole = await memoryGetFile(db.sql, real, 'people/sam.md');
    expect(whole?.text).toContain('Leads the data team.');
    expect(whole?.text).toContain('bouldering');
    expect(await db.sql`SELECT DISTINCT entity_id::text FROM knowledge_files WHERE path = 'people/sam.md'`).toEqual([{ entity_id: entity }]);
  });

  it('a project session ranks its project\'s hits first; others rank by score', async () => {
    const proj = await thread('work', 'project:atlas', 'pl:atlas');
    const main = await thread('work', 'main');
    const at = new Date(Date.now() - 60_000);
    const p = await appendMessage(db.sql, proj, { author: 'owner', text: 'The quarzite migration ships on Friday.', at });
    const m = await appendMessage(db.sql, main, { author: 'owner', text: 'The quarzite migration ships on Friday.',
      at: new Date(at.getTime() + 1000) });
    expect((await memorySearch(db.sql, real, 'quarzite')).map((h) => h.id)).toEqual([m.id, p.id]);
    const lead = sessionScope({ agentId: 'pl:atlas', domain: 'work' });
    expect(lead).toEqual({ domain: 'work', project: 'project:atlas' });
    expect((await memorySearch(db.sql, lead, 'quarzite')).map((h) => h.id)).toEqual([p.id, m.id]);
  });

  it('a synthetic session never sees a real thread\'s message, nor the knowledge files once a real source is ingested', async () => {
    const r = await thread('work');
    const s = await thread('synthetic');
    const rm = await appendMessage(db.sql, r, { author: 'owner', text: 'The okapi contract is signed.' });
    const sm = await appendMessage(db.sql, s, { author: 'owner', text: 'The okapi sandbox is ready.' });
    expect((await memorySearch(db.sql, synthetic, 'okapi')).map((h) => h.id)).toEqual([sm.id]);
    expect((await memorySearch(db.sql, real, 'okapi')).map((h) => h.id)).toEqual([rm.id]);
    expect(await memoryGetMessage(db.sql, synthetic, rm.id)).toBeNull();
    expect((await memorySearch(db.sql, null, 'okapi')).map((h) => h.id).sort()).toEqual([rm.id, sm.id].sort());
    // Files: the instance's repository is synthetic until it ingests a real source.
    expect((await memorySearch(db.sql, synthetic, 'bouldering')).map((h) => h.type)).toEqual(['file']);
    await db.sql`INSERT INTO sources (id, connector, account_ref, domain, directions, status, authorized_by)
                 VALUES ('slack-work', 'slack', 'T0', 'work', ARRAY['in', 'out'], 'active', 'test')`;
    expect(await memorySearch(db.sql, synthetic, 'bouldering')).toEqual([]);
    expect(await memoryGetFile(db.sql, synthetic, 'people/sam.md#2')).toBeNull();
    expect((await memorySearch(db.sql, real, 'bouldering')).map((h) => h.type)).toEqual(['file']);
  });
});
