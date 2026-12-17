import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_WORLD_DIR } from '../src/cli/sim.js';
import { loadWorld, seedWorld } from '../src/orch/world.js';
import { gateRegistry } from '../src/gate/actions.js';
import { ensureKnowledgeRepo, findPersonFile } from '../src/harness/knowledge.js';
import { curatorStage, curatorTick } from '../src/orch/curator.js';
import { compactEvidence, recipientContext } from '../src/orch/knowledge.js';
import { buildPack } from '../src/orch/pack.js';
import { directory, finishSynthesis, groupPeople, stageObservations } from '../src/orch/synthesis.js';
import type { OrchDeps } from '../src/orch/support.js';
import { personFile } from '../src/orch/writer.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const wa = { id: randomUUID(), app: 'whatsapp_user', name: 'Jo', value: '15555550123@s.whatsapp.net', contact: null };
const tg = { id: randomUUID(), app: 'telegram_user', name: 'Jay', value: '234', contact: 'phone:15555550123' };
const slack = { id: randomUUID(), app: 'slack_user', name: 'Jo', value: 'U001', contact: 'email:jo@example.test' };
const mail = { id: randomUUID(), app: 'email', name: 'J', value: 'Jo@example.test', contact: null };

it('shortens only generated citation lists for the automatic context', () => {
  const [a, b, c] = [wa.id, tg.id, mail.id];
  const body = 'sbrain-entity: ' + a + '\n- [unverified] Change · evidence ' + a + ' ' + b + ' ' + c;
  const single = '\n- Decision · evidence ' + a + '\n- example · evidence ' + a + ' ' + b + ' in a paragraph';
  const compact = compactEvidence(body + single);
  expect(compact).toBe('sbrain-entity: ' + a + '\n- [unverified] Change · evidence ' + a + ' (+2 in file)' + single);
  expect(compactEvidence(compact)).toBe(compact);
});

it('uses the practical summary for routine replies while retaining legacy profiles', () => {
  const header = 'sbrain-entity: ' + wa.id + '\n# Jo';
  const details = '\n\n## History\nA trip to Paris.';
  const summary = header + '\n\n## Essentials\nGarden co-founder.';
  expect(recipientContext(summary + details)).toBe(summary);
  expect(recipientContext(header + details)).toBe(header + details);
  expect(recipientContext(header + '\n## Essentials' + details)).toContain('Paris');
});

it('links unique provider identifiers across apps and accepts explicit transitive links, never names', () => {
  const people = groupPeople([wa, tg, slack, mail]);
  expect(people.get(tg.id)).toBe(people.get(wa.id));
  expect(people.get(mail.id)).toBe(people.get(slack.id));
  expect(people.get(slack.id)).not.toBe(people.get(wa.id));
  const mobile = { ...tg, id: randomUUID(), app: 'imessage_user', value: '+15555550123' };
  const apple = { ...mobile, id: randomUUID(), value: 'jo@example.test' };
  const messages = groupPeople([wa, tg, slack, mail, mobile, apple]);
  expect(messages.get(mobile.id)).toBe(messages.get(wa.id));
  expect(messages.get(apple.id)).toBe(messages.get(mail.id));
  expect(messages.get(apple.id)).not.toBe(messages.get(mobile.id));
  const linked = groupPeople([wa, tg, slack, mail], [[tg.id, mail.id]]);
  expect(new Set(linked.values()).size).toBe(1);
});

it('does not auto-merge shared contacts, unavailable metadata or a WhatsApp LID', () => {
  const ambiguous = groupPeople([wa, tg, { ...tg, id: randomUUID(), value: '456' }]);
  expect(new Set(ambiguous.values()).size).toBe(3);
  for (const pair of [[wa, { ...tg, contact: null }], [tg, { ...wa, value: '15555550123@lid' }]]) {
    expect(new Set(groupPeople(pair).values()).size).toBe(2);
  }
});

describe.skipIf(!TEST_DB_URL)('cross-source synthesis', () => {
  let db: FreshDb;
  let dir: string;
  let deps: OrchDeps;
  let root: string;
  const now = new Date('2026-12-10T03:45:00Z');
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  const path = (p: string) => join(dir, p);
  beforeEach(async () => {
    db = await freshDb();
    await seedWorld(db.sql, await loadWorld(DEFAULT_WORLD_DIR));
    root = mkdtempSync(join(tmpdir(), 'sbrain-synthesis-'));
    dir = join(root, 'knowledge');
    expect(ensureKnowledgeRepo(dir).error).toBeNull();
    for (const a of [wa, tg, slack]) {
      await db.sql`INSERT INTO entities(id,name,kind,status,attrs) VALUES
        (${a.id},${a.name},'person','unverified',${db.sql.json({ knowledge_contact: a.contact })})`;
      await db.sql`INSERT INTO entity_aliases(entity_id,alias_kind,value) VALUES (${a.id},${a.app},${a.value})`;
    }
    deps = { sql: db.sql, gate: { registry: gateRegistry(), timeZone: 'UTC', now: () => now },
      now: () => now, knowledgeDir: dir, dataDir: root, steps: {
        qreader: { classify: async () => { throw new Error('unexpected reader'); } },
        writer: { draft: async () => { throw new Error('unexpected writer'); } },
        notifier: { deliver: async () => { throw new Error('unexpected delivery'); } },
      } };
  });
  afterEach(async () => {
    await db.drop();
    rmSync(root, { recursive: true, force: true });
  });

  it('requires a real source for a person known by mention alone', async () => {
    const id = randomUUID();
    writeFileSync(path('people/sam.md'), `sbrain-mention: ${id}\n# Sam\n- Met at the garden · evidence ${id}\n`);
    await expect(finishSynthesis(db.sql, dir, [], await directory(db.sql))).rejects.toThrow('relationship evidence');
    writeFileSync(path('people/sam.md'), `sbrain-mention: ${id}\n# Sam\n- Uncited\n`);
    await expect(finishSynthesis(db.sql, dir, [], await directory(db.sql))).rejects.toThrow('cited mention');
  });

  it('rejects a same-name link with a fabricated citation', async () => {
    writeFileSync(path('people/jo.md'), `sbrain-entity: ${wa.id}\nsbrain-entity: ${slack.id}\n# Jo\nFriend ${randomUUID()}\n`);
    await expect(finishSynthesis(db.sql, dir, [], await directory(db.sql))).rejects.toThrow('cited evidence');
  });

  it('rejects invented evidence, synthesizes both sources in a single night and binds one file to both senders', async () => {
    expect(() => stageObservations(dir, randomUUID(), [{ topic: 'jo', text: 'Guess', evidence: [randomUUID()] }],
      'sim', [])).toThrow('outside its slice');
    for (const author of [wa, tg]) {
      const id = randomUUID();
      stageObservations(dir, randomUUID(), [{ topic: author.name, text: 'Candidate ' + author.name, evidence: [id] }],
        author.app, [{ id, at: now, author_id: author.id, owner: false }]);
    }
    git('add', '-A');
    git('-c', 'user.name=sbrain', '-c', 'user.email=sbrain@localhost', 'commit', '-qm', 'candidates');
    expect(await curatorTick(deps)).toEqual(['root']);
    let calls = 0;
    deps.steps.agentRun = {
      missionWorkspace: async () => { throw new Error('unexpected mission'); },
      run: async (i) => {
        calls++;
        const file = (rel: string) => join(i.cwd!, rel);
        const input = readFileSync(file('.sbrain/observations.jsonl'), 'utf8');
        expect(input).toContain('Candidate Jo');
        expect(input).toContain('Candidate Jay');
        expect(JSON.parse(readFileSync(file('.sbrain/people.json'), 'utf8'))).toContainEqual(
          expect.objectContaining({ ids: [tg.id, wa.id].sort() }));
        if (calls === 1) throw new Error('interrupted');
        writeFileSync(file('people/jo.md'), `sbrain-entity: ${wa.id}\n# Jo\nCoordinates the garden.\n`);
        writeFileSync(file('people/jay.md'), `sbrain-entity: ${tg.id}\n# Jay\nHandles seed orders.\n`);
        writeFileSync(file('people/stub.md'), `sbrain-entity: ${slack.id}\n# Jo\n`);
        writeFileSync(file('USER.md'), '# Owner\n## Essentials\nGarden planner\n## Background\nDormant hobby\n');
        return { text: 'Done', engineSessionId: null };
      },
    };
    const job = { root: 'root', date: '2026-12-10' };
    await expect(curatorStage(deps, job)).rejects.toThrow();
    expect(readdirSync(path('.observations'))).toHaveLength(2);
    expect(await curatorStage(deps, job)).toBe('merged');
    expect(await curatorStage(deps, job)).toBe('nothing');
    expect(calls).toBe(2);
    expect(git('ls-files', '.observations')).toBe('');
    expect(existsSync(path('.sbrain/people.json'))).toBe(false);
    expect(readdirSync(path('people')).filter((p) => p.endsWith('.md'))).toHaveLength(1);
    expect(findPersonFile(dir, wa.id)).toEqual(findPersonFile(dir, tg.id));
    expect(personFile(dir, tg.id)).toContain('Coordinates the garden');
    expect(personFile(dir, wa.id)).toContain('Handles seed orders');
    for (const id of [tg.id, wa.id, slack.id]) {
      const pack = await buildPack({ sql: db.sql, knowledgeDir: dir, now, timeZone: 'UTC' },
        { agentId: 'main', inbound: { authorId: id } });
      expect(pack.text.includes('Handles seed orders')).toBe(id !== slack.id);
      expect(pack.text).toContain('Garden planner');
      expect(pack.text).not.toContain('Dormant hobby');
      expect(pack.text).not.toContain('Candidate Jo');
    }
  });
});
