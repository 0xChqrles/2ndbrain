import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { redactNotes } from '../src/gate/forget.js';
import { buildPairs, pairLeads } from '../src/orch/rebuild-pairs.js';
import type { RecordRow } from '../src/orch/rebuild-history.js';
import { pairPath, profileIndex, storePairs, type Pair, type PairFact } from '../src/orch/relationships.js';
import { reconcileProfiles } from '../src/orch/synthesis.js';

const a = randomUUID(), alias = randomUUID(), b = randomUUID(), c = randomUUID();
const person = { ids: [a, alias], names: ['Remy Lane'], apps: ['imessage', 'whatsapp'] };
const people = new Map([[a, person], [alias, person], [c, { ids: [c], names: ['Remy Brook'], apps: [] }]]);
const pair: Pair = ['people/lane.md', 'people/sam.md'];
let wt: string;
beforeEach(() => {
  wt = mkdtempSync(join(tmpdir(), 'sbrain-pair-'));
  mkdirSync(join(wt, 'people'));
  writeFileSync(join(wt, pair[0]), `sbrain-entity: ${a}\n# Rémy Lane\nGarden.\n`);
  writeFileSync(join(wt, pair[1]), `sbrain-entity: ${b}\n# Sam (Sammy)\nGarden.\n`);
  writeFileSync(join(wt, 'people/jo.md'), `sbrain-entity: ${randomUUID()}\n# Jo\nGarden.\n`);
});
afterEach(() => rmSync(wt, { recursive: true, force: true }));
function row(author: string | null, text: string, extra: Partial<RecordRow> = {}): RecordRow {
  return { id: randomUUID(), author, text, origin: author ? 'external' : 'owner', direction: author ? 'in' : 'out',
    at: new Date('2026-03-04T10:00Z'), source: 'messages', connector: 'messages_export', thread: 'x', title: 'Garden',
    note: null, kind: 'group', speaker: null, forwarded: false, ...extra };
}

it('finds cross-app exchanges and private reports without a group roster or ambiguous given name', () => {
  const cue = row(alias, 'Well done Sammy!');
  const response = row(b, 'Thanks!');
  const direct = row(a, 'Hi', { kind: 'user', thread: 'direct' });
  const report = row(null, 'Sam wants to visit you', { kind: 'user', thread: 'direct' });
  const records = [cue, response, direct, report, row(b, 'Hello Remy'), row(b, 'Thanks Jo', { forwarded: true }),
    row(null, 'Jo and Sam', { kind: 'ai_chat', connector: 'chatgpt_export', origin: 'external', direction: 'in' })];
  const { leads } = pairLeads(profileIndex(wt), people, records, []);
  expect(leads).toHaveLength(1);
  expect(leads[0]!.pair).toEqual(pair);
  expect([...leads[0]!.rows.values()].filter((r) => r.primary).map((r) => r.row)).toEqual([cue, report]);
  expect(leads[0]!.rows.get(response.id)?.primary).toBe(false);
  expect(pairLeads(profileIndex(wt), people, [direct, response], []).leads).toEqual([]);
});

it('batches independent pairs and confines each claim to its own original evidence', async () => {
  const cue = row(a, 'Thanks Sam!');
  const reply = row(b, 'Happy to help');
  const mail = row(c, 'They run the garden together', { connector: 'gmail', speaker: 'Pat' });
  const observations = [{ topic: 'Garden', text: 'Jo works with Sam', subject: 'Jo', person: undefined,
    evidence: [{ id: mail.id, at: mail.at, author: c }], source: 'mail' }];
  const count = await buildPairs(wt, people, [cue, reply, mail], observations, '', async (page) => {
    expect(page.system).toContain('natural French');
    const input = page.input as { pairs: unknown[]; transcript: unknown[][] };
    expect(input.pairs).toHaveLength(2);
    expect(input.transcript.map((r) => r[7])).toEqual(['Pat', 'Rémy Lane', 'Sam (Sammy)']);
    const check = (pair: number, evidence: number[], kind = 'observed') =>
      page.check!(page.schema.parse({ facts: [{ pair, kind, evidence, text: 'Garden' }] }));
    expect(() => check(1, [1, 2])).toThrow('pair citation');
    expect(() => check(2, [3])).toThrow('pair citation');
    expect(() => check(1, [1])).toThrow('participant');
    check(1, [1], 'reported');
    check(2, [2, 3]);
    return page.schema.parse({ facts: [{ pair: 2, kind: 'observed', evidence: [2, 3], text: 'Rémy thanked Sam.' }] });
  });
  expect(count).toBe(1);
  const body = readFileSync(join(wt, pairPath(pair)), 'utf8');
  expect(body).toContain('[2026-03-04 · observed] Rémy thanked Sam.');
  expect(body).toContain(cue.id);
  expect(body).toContain(reply.id);
  expect(body).not.toContain(mail.id);
});

it('coalesces reverse edges, follows identity merges and drops forgotten facts', () => {
  const duplicate = 'people/remy.md';
  writeFileSync(join(wt, duplicate), `sbrain-entity: ${alias}\n# Rémy Lane\nGarden.\n`);
  const id = randomUUID();
  const dates = new Map([[id, new Date()]]);
  const fact: PairFact = { pair, text: 'Supported', evidence: [id], kind: 'reported' };
  expect(storePairs(wt, [fact, { ...fact, pair: [pair[1], pair[0]] }, { ...fact, pair: [pair[1], duplicate] },
    { ...fact, pair: [pair[0], duplicate] }], dates)).toBe(3);
  const redirects = reconcileProfiles(wt, people);
  expect(storePairs(wt, [], dates, redirects)).toBe(1);
  expect(readdirSync(join(wt, 'relationships'))).toHaveLength(1);
  expect(readFileSync(join(wt, pairPath(pair)), 'utf8').match(/Supported/g)).toHaveLength(1);
  expect(() => storePairs(wt, [fact], new Map())).toThrow('citation');
  expect(() => storePairs(wt, [{ ...fact, pair: [pair[0], pair[0]] }], dates)).toThrow('self');
  expect(redactNotes(wt, [], [id]).changed).toEqual([pairPath(pair)]);
  expect(storePairs(wt, [], dates)).toBe(0);
  expect(existsSync(join(wt, pairPath(pair)))).toBe(false);
});

it('preserves both ends of a long exchange and avoids calls when there are no leads', async () => {
  const ordinary = row(a, 'Hello');
  const long = row(a, 'Sam ' + 'x'.repeat(200_000) + ' cross-source');
  expect(await buildPairs(wt, people, [ordinary], [], '', async () => { throw new Error('unexpected call'); })).toBe(0);
  const fragments: string[] = [];
  expect(await buildPairs(wt, people, [long], [], '', async (page) => {
    const input = page.input as { transcript: string[][] };
    fragments.push(input.transcript[0]![9]!);
    return page.schema.parse({ facts: [] });
  })).toBe(0);
  expect(fragments.length).toBeGreaterThan(1);
  expect(fragments.join('')).toEqual(long.text);
  expect(existsSync(join(wt, 'relationships'))).toBe(false);
});
