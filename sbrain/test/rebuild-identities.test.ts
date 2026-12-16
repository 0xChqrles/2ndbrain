import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { profileAliases, profileIds } from '../src/harness/knowledge.js';
import { wireSize } from '../src/orch/archive-input.js';
import type { RecordRow } from '../src/orch/rebuild-history.js';
import { reviewCloseness } from '../src/orch/rebuild-closeness.js';
import { resolvePeople } from '../src/orch/rebuild-identities.js';
import { pairPath, storePairs } from '../src/orch/relationships.js';

let wt: string;
beforeEach(() => {
  wt = mkdtempSync(join(tmpdir(), 'sbrain-identity-'));
  mkdirSync(join(wt, 'people'));
});
afterEach(() => rmSync(wt, { recursive: true, force: true }));
const a = randomUUID(), b = randomUUID(), c = randomUUID();
const one = 'people/a.md', two = 'people/b.md', three = 'people/c.md';
const read = (file: string) => readFileSync(join(wt, file), 'utf8');
function row(author: string | null, text: string, extra: Partial<RecordRow> = {}): RecordRow {
  return { id: randomUUID(), author, text, origin: 'external', direction: 'in', at: new Date('2026-03-04T10:00Z'),
    source: 'messages', connector: 'messages_export', thread: 'x', title: 'Garden', note: null, kind: 'user',
    speaker: null, forwarded: false, ...extra };
}
function profile(file: string, name: string, id: string | null, ...rows: RecordRow[]) {
  const marker = id ? 'sbrain-entity: ' + id : 'sbrain-mention: ' + rows[0]!.id;
  writeFileSync(join(wt, file), [marker, '# ' + name, '', '## Essentials',
    '- Draft ' + file + ' · evidence ' + rows.map((r) => r.id).join(' '), ''].join('\n'));
}
const merge = { profiles: [1,2], basis: 'self_identification', evidence: [1,2], reason: 'Même pseudonyme confirmé.' };

it('reviews unrelated nicknames across apps, preserving old paths, cited memories, bindings and pair endpoints', async () => {
  const x = row(a, 'My old alias was Sunflower'), y = row(b, 'Sunflower here'), z = row(c, 'Another person');
  profile(one, 'Noa', a, x);
  profile(two, 'Sunflower', b, y);
  profile(three, 'Sam', c, z);
  const dates = new Map([[x.id, x.at]]);
  storePairs(wt, [{ pair: [one, three], kind: 'reported', text: 'Club', evidence: [x.id] },
    { pair: [one, two], kind: 'inferred', text: 'Remove', evidence: [x.id] }], dates);
  const result = await resolvePeople(wt, new Map([[two, read(two)]]), new Map(), [x,y,z], 'Correction', async (p) => {
    if (p.phase === 'identity candidates') {
      expect(JSON.stringify(p.input)).toContain('Sunflower');
      expect(() => p.check!(p.schema.parse({ candidates: [{ left: 1, right: 4 }] }))).toThrow('candidate');
      return p.schema.parse({ candidates: [{ left: 1, right: 2 }] });
    }
    expect(p.phase).toBe('identity review');
    expect(JSON.stringify(p.input)).toContain('Correction');
    expect(JSON.stringify(p.input)).toContain(x.text);
    expect(JSON.stringify(p.input)).not.toContain('Draft');
    const out = p.schema.parse({ merges: [merge] });
    p.check!(out);
    return out;
  });
  expect(result).toMatchObject({ profiles: 2, pairs: 1, reviewed: 2 });
  expect(result.redirects.get(one)).toBe(two);
  expect(result.directory.get(a)?.ids).toEqual([b,a]);
  expect(result.directory.get(a)).toBe(result.directory.get(b));
  expect(existsSync(join(wt, one))).toBe(false);
  expect(profileIds(read(two))).toEqual([b,a]);
  expect(profileAliases(read(two))).toEqual(['Noa']);
  expect(read(two).match(/^## Essentials$/gm)).toHaveLength(1);
  for (const token of ['Draft ' + one, 'Draft ' + two, merge.reason, x.id, y.id]) expect(read(two)).toContain(token);
  expect(read(pairPath([two,three]))).toContain('Club');
  expect(existsSync(join(wt, pairPath([one,two])))).toBe(false);
});

it('reviews namesakes without automatic joins and rejects transitive and unsupported links', async () => {
  const x = row(a, 'First'), y = row(b, 'Second'), z = row(c, 'Third');
  const forwarded = row(a, 'Forward', { forwarded: true });
  const ai = row(null, 'AI answer', { kind: 'ai_chat' });
  profile(one, 'Rémy', a, x, forwarded, ai);
  profile(two, 'Remy', b, y);
  profile(three, 'Remy Lane', c, z);
  const result = await resolvePeople(wt, new Map(), new Map(), [x,y,z,forwarded,ai], '', async (p) => {
    if (p.phase === 'identity candidates') return p.schema.parse({ candidates: [] });
    expect(JSON.stringify(p.input)).not.toMatch(/Forward|AI answer/);
    const check = (...merges: unknown[]) => p.check!(p.schema.parse({ merges }));
    expect(() => check({ ...merge, evidence: [1,3] })).toThrow('invalid identity evidence');
    expect(() => check({ ...merge, evidence: [1,1] })).toThrow('distinct');
    expect(() => check({ ...merge, basis: 'owner_identification' })).toThrow('owner');
    expect(() => check(merge, { ...merge, profiles: [2,3], evidence: [2,3] })).toThrow('overlapping');
    expect(() => check({ ...merge, profiles: [1,4] })).toThrow('cross-packet');
    expect(() => check({ ...merge, basis: 'same_name' })).toThrow();
    return p.schema.parse({ merges: [] });
  });
  expect(result).toMatchObject({ profiles: 3, reviewed: 3 });
  expect(result.redirects.size).toBe(0);
});

it('keeps the reporter separate and never derives a sender binding from an Instagram display name', async () => {
  const x = row(a, 'I designed the orchard map');
  const y = row(null, 'I made the orchard map', { source: 'ig', connector: 'instagram_export', speaker: 'Noa' });
  const report = row(c, 'Noa made the map');
  profile(one, 'Noa', a, x);
  profile(two, 'Noa (Orchid)', null, y, report);
  profile(three, 'Jo', c, report);
  await resolvePeople(wt, new Map(), new Map(), [x,y,report], '', async (p) => {
    if (p.phase === 'identity candidates') return p.schema.parse({ candidates: [{ left: 2, right: 3 }] });
    const check = (v: object) => p.check!(p.schema.parse({ merges: [{ ...merge, profiles: [2,3], ...v }] }));
    expect(() => check({ evidence: [3,4] })).toThrow('distinct');
    expect(JSON.stringify(p.input)).toContain('other or unbound');
    const out = p.schema.parse({ merges: [{ ...merge, basis: 'corroborated_history' }] });
    p.check!(out);
    return out;
  });
  expect(profileIds(read(one))).toEqual([a]);
  expect(read(one)).not.toContain('sbrain-mention:');
  expect(read(one)).toContain(y.id);
  expect(profileIds(read(three))).toEqual([c]);
});

it('uses an uncited mail handoff as a lead and requires the actual account as a witness', async () => {
  const mail = 'garden@example.test';
  const x = row(a, mail), y = row(b, 'My order', { connector: 'gmail', mailSender: mail, kind: 'email' });
  const report = row(c, 'I know Jo');
  profile(one, 'Jo', a, report);
  profile(two, 'Garden', b, y);
  const result = await resolvePeople(wt, new Map(), new Map(), [x,y,report], '', async (p) => {
    if (p.phase === 'identity candidates') return p.schema.parse({ candidates: [] });
    expect(JSON.stringify(p.input)).toContain(mail);
    expect(() => p.check!(p.schema.parse({ merges: [{ ...merge, evidence: [1,3] }] }))).toThrow('account');
    return p.schema.parse({ merges: [] });
  });
  expect(result).toMatchObject({ profiles: 2, reviewed: 2 });
});

it('carries original references through oversized histories and keeps unbound profiles unbound', async () => {
  const x = row(null, 'start ' + 'x'.repeat(210000)), y = row(null, 'end');
  profile(one, 'Jo', null, x);
  profile(two, 'Jo Lane', null, y);
  let pages = 0;
  await resolvePeople(wt, new Map(), new Map(), [x,y], '', async (p) => {
    expect(wireSize(p.input)).toBeLessThanOrEqual(160000);
    if (p.phase === 'identity candidates') return p.schema.parse({ candidates: [] });
    if (p.phase === 'identity evidence') {
      pages++;
      const entries = (p.input as { records: unknown[][] }).records;
      const evidence = entries.flatMap((r) => /start|end/.test(String(r[9])) ? [r[0]] : []);
      return p.schema.parse({ evidence });
    }
    const result = p.schema.parse({ merges: [merge] });
    p.check!(result);
    return result;
  });
  expect(pages).toBeGreaterThan(1);
  expect(read(one)).toContain('sbrain-mention: ' + x.id);
  expect(read(one)).toContain(y.id);
  expect(profileIds(read(one))).toEqual([]);
});

it('rechecks social labels against original messages and distinguishes interpretation from explicit testimony', async () => {
  const x = row(a, 'Rendez-vous à huit heures ?');
  const y = row(b, 'Nous sommes de très bons amis', { thread: 'second' });
  const reply = row(null, 'Ok', { origin: 'owner', direction: 'out' });
  profile(one, 'Noa', a, x);
  profile(two, 'Sam', b, y);
  writeFileSync(join(wt, one), read(one).replace('Draft', 'Ami proche'));
  writeFileSync(join(wt, two), read(two).replace('Draft', 'Amitié'));
  const count = await reviewCloseness(wt, [x, y, reply], '', async (p) => {
    expect(p.phase).toBe('closeness review');
    expect(JSON.stringify(p.input)).toContain(x.text);
    expect(JSON.stringify(p.input)).toContain('[1,1,1,1]');
    const revisions = [
      { claim: 1, text: 'Rendez-vous probablement prévu à huit heures.', evidence: [1], basis: 'inferred', quote: '' },
      { claim: 2, text: 'Sam décrit une amitié forte.', evidence: [1], basis: 'explicit', quote: 'de très bons amis' },
    ];
    expect(() => p.check!(p.schema.parse({ revisions: [revisions[0]] }))).toThrow('one revision');
    expect(() => p.check!(p.schema.parse({ revisions: [revisions[0], { ...revisions[1], quote: 'imaginaire' }] }))).toThrow('verbatim');
    const output = p.schema.parse({ revisions });
    p.check!(output);
    return output;
  });
  expect(count).toBe(2);
  expect(read(one)).toContain('[unverified] Rendez-vous');
  expect(read(one)).not.toContain('Ami proche');
  expect(read(two)).not.toContain('[unverified]');
  expect(read(two)).toContain(y.id);
});
