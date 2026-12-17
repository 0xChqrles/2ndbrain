// Long citation lists (D-436). The curator's worktree shows a long list as `<first id> (+n #k<hash>)`; code puts the
// whole list back before anything parses evidence or commits: lossless (a property test over random files), and each
// edit a session may make (a reference copied, two merged, one deleted with its line, ids added after one, a mangled or
// unknown key, a file left alone). memory_get gives the compact form by default and the whole list on request; the
// search index takes a section of megabytes of ids, and one refused section never keeps the others out. Synthetic ids
// and text only.

import { spawnSync } from 'node:child_process';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { compactShown, compactTree, expandTree, SHORT_LIST } from '../src/core/evidence.js';
import { m0Registry } from '../src/gate/actions.js';
import { openSession, type GateDeps } from '../src/gate/gateway.js';
import { createMcpServer } from '../src/gate/mcp.js';
import { memorySearch } from '../src/gate/memory.js';
import { indexRows, reindex } from '../src/orch/knowledge.js';
import { withIndex } from '../src/orch/rebuild-eval.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

/** A synthetic id: `n` in the last group, so lists are easy to read in a failure. */
const uid = (n: number): string => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const ids = (from: number, count: number): string[] => Array.from({ length: count }, (_, i) => uid(from + i));

describe('compactTree / expandTree (pure)', () => {
  const l1 = ids(100, 9);
  const l2 = ids(200, 7);
  const base = new Map([
    ['topics/a.md', `# A\n\n- fact one · evidence ${l1.join(' ')}\n- fact two · evidence ${l2.join(' ')} · state {"nature":"decision","subject":"a"}\n`
      + `- short · evidence ${ids(300, SHORT_LIST).join(' ')}\n`],
    ['people/b.md', `sbrain-entity: ${uid(1)}\n# B\n\n- met · evidence ${l1.join(' ')}\n`],
    ['USER.md', '# User\n\n- no citation here\n'],
  ]);
  const { files: view, refs } = compactTree(base);
  const viewOf = (p: string): string => view.get(p) ?? '';
  const ref1 = /fact one · evidence (\S+ \(\+8 #k[0-9a-f]+\))/.exec(viewOf('topics/a.md'))?.[1] ?? '';
  const ref2 = /fact two · evidence (\S+ \(\+6 #k[0-9a-f]+\))/.exec(viewOf('topics/a.md'))?.[1] ?? '';
  const key1 = /#(k[0-9a-f]+)/.exec(ref1)?.[1] ?? '';
  const expand = (edited: Map<string, string>) => expandTree(edited, refs, view, base);

  it('shows a long list as its first id and a reference; a short one, and a file without one, as they are', () => {
    expect(ref1).toBe(`${l1[0]} (+8 #${key1})`);
    expect(key1).toMatch(/^k[0-9a-f]{8}$/);
    expect(viewOf('topics/a.md')).toContain(` · evidence ${ref2} · state {"nature":"decision","subject":"a"}`);
    expect(viewOf('topics/a.md')).toContain(`- short · evidence ${ids(300, SHORT_LIST).join(' ')}\n`);
    expect(viewOf('people/b.md')).toContain(`- met · evidence ${ref1}\n`); // the same list, the same reference
    expect(viewOf('USER.md')).toBe(base.get('USER.md'));
    expect(compactTree(base).files).toEqual(view); // deterministic
  });

  it('a file left alone comes back byte for byte; so does a moved line and a renamed file', () => {
    const r = expand(new Map(view));
    expect(r.files).toEqual(base);
    expect(r.lost).toEqual([]);
    const a = viewOf('topics/a.md').split('\n');
    const moved = new Map([['topics/a.md', [a[0], a[1], a[3], a[2], ...a.slice(4)].join('\n')], ['topics/renamed.md', viewOf('people/b.md')]]);
    const out = expand(moved);
    expect(out.files.get('topics/a.md')).toContain(`- fact two · evidence ${l2.join(' ')} · state`);
    expect(out.files.get('topics/renamed.md')).toBe(base.get('people/b.md'));
  });

  it('an edited statement keeps its list; a reference copied to another line or file comes back whole', () => {
    const edited = new Map([
      ['topics/a.md', viewOf('topics/a.md').replace('- fact one', '- fact one, reworded')],
      ['topics/c.md', `# C\n\n- copied · evidence ${ref1}\n`],
    ]);
    const r = expand(edited);
    expect(r.files.get('topics/a.md')).toContain(`- fact one, reworded · evidence ${l1.join(' ')}\n`);
    expect(r.files.get('topics/c.md')).toBe(`# C\n\n- copied · evidence ${l1.join(' ')}\n`);
    expect(r.lost).toEqual([]);
  });

  it('two references merged on one line: the union, in order, without a duplicate; ids added after one stay', () => {
    const overlap = [l2[0]!, l1[3]!, ...l2.slice(1)];
    const { files: v, refs: r } = compactTree(new Map([['x.md', `- a · evidence ${l1.join(' ')}\n- b · evidence ${overlap.join(' ')}\n`]]));
    const [, ra = '', rb = ''] = /- a · evidence (.+)\n- b · evidence (.+)\n/.exec(v.get('x.md') ?? '') ?? [];
    const merged = `- a and b · evidence ${ra} ${rb} ${uid(999)} ${l1[0]}\n`;
    const out = expandTree(new Map([['x.md', merged]]), r).files.get('x.md');
    expect(out).toBe(`- a and b · evidence ${[...l1, l2[0], ...l2.slice(1), uid(999)].join(' ')}\n`);
  });

  it('a line deleted with its reference is gone', () => {
    const edited = new Map([['topics/a.md', viewOf('topics/a.md').split('\n').filter((l) => !l.startsWith('- fact one')).join('\n')]]);
    const r = expand(edited);
    expect(r.files.get('topics/a.md')).not.toContain('fact one');
    expect(r.files.get('topics/a.md')).toContain(l2.join(' '));
    expect(r.lost).toEqual([]);
  });

  it('a mangled key is restored from the id before it; an unknown one keeps that id and is reported', () => {
    const edited = new Map([['topics/a.md', [
      `- typo · evidence ${l1[0]} (+8 #k0badbad)`, // wrong key, known first id: the list back
      `- lost paren · evidence ${l1[0]} (+8 #${key1.slice(0, 5)}`, // half a reference
      `- pack form · evidence ${l2[0]} (+6 in file)`, // copied from a pack (D-395)
      `- unknown · evidence ${uid(777)} (+40 #kffffffff) · state {}`, // nothing to restore
      `- nothing before · evidence (+8 #kffffffff)`,
    ].join('\n')]]);
    const r = expand(edited);
    expect(r.files.get('topics/a.md')?.split('\n')).toEqual([
      `- typo · evidence ${l1.join(' ')}`,
      `- lost paren · evidence ${l1.join(' ')}`,
      `- pack form · evidence ${l2.join(' ')}`,
      `- unknown · evidence ${uid(777)} · state {}`,
      '- nothing before',
    ]);
    expect(r.lost).toEqual([{ path: 'topics/a.md', first: uid(777) }, { path: 'topics/a.md', first: null }]);
  });

  it('a list of the same first id and another length is not taken for it', () => {
    const { refs: r } = compactTree(new Map([['x.md', `- a · evidence ${l1.join(' ')}\n- b · evidence ${l1.slice(0, 7).join(' ')}\n`]]));
    const out = expandTree(new Map([['y.md', `- c · evidence ${l1[0]} (+3 #k0badbad)\n`]]), r);
    expect(out.files.get('y.md')).toBe(`- c · evidence ${l1[0]}\n`);
    expect(out.lost).toHaveLength(1);
  });

  it('round trip: expand(compact(files)) is the files, byte for byte (property)', () => {
    const pool = ids(1, 30);
    const id = fc.integer({ min: 0, max: pool.length - 1 }).map((i) => pool[i]!);
    const word = fc.constantFrom('fact', 'Paris', '(+3', '#k12', 'in file)', '·', 'évidence', '', ' ', '[unverified]', '—');
    const prose = fc.array(word, { maxLength: 6 }).map((w) => w.join(' '));
    const line = fc.oneof(
      prose,
      fc.tuple(prose, fc.array(id, { minLength: 1, maxLength: 14 }), fc.option(fc.array(id, { minLength: 1, maxLength: 8 })),
        fc.option(fc.constant(' · state {"nature":"request","subject":"x"}')), fc.boolean())
        .map(([p, list, closes, state, cr]) => `- ${p} · evidence ${list.join(' ')}${closes ? ` · closes ${closes.join(' ')}` : ''}`
          + `${state ?? ''}${cr ? '\r' : ''}`),
    );
    const file = fc.array(line, { maxLength: 12 }).map((ls) => ls.join('\n'));
    fc.assert(fc.property(fc.array(file, { minLength: 1, maxLength: 4 }), (texts) => {
      const files = new Map(texts.map((t, i) => [`f${i}.md`, t]));
      const c = compactTree(files);
      // No list of the view holds more than SHORT_LIST ids.
      for (const t of c.files.values()) {
        for (const seg of t.split(' · evidence ').slice(1)) {
          expect(seg.split(' · ')[0]!.split(' ').filter((w) => /^[0-9a-f-]{36}\r?$/.test(w)).length).toBeLessThanOrEqual(SHORT_LIST);
        }
      }
      expect(expandTree(c.files, c.refs, c.files, files).files).toEqual(files);
      // Line by line, without the file shortcut, too.
      const lineByLine = expandTree(c.files, c.refs);
      expect(lineByLine.files).toEqual(files);
      expect(lineByLine.lost).toEqual([]);
    }), { numRuns: 300 });
  });

  it('memory_get\'s form: a long list as its first id and the count of the others', () => {
    const shown = compactShown(base.get('topics/a.md') ?? '');
    expect(shown.hidden).toBe(8 + 6);
    expect(shown.text).toContain(`- fact one · evidence ${l1[0]} (+8 in file)\n`);
    expect(shown.text).toContain(`- short · evidence ${ids(300, SHORT_LIST).join(' ')}\n`);
    expect(compactShown('# none\n')).toEqual({ text: '# none\n', hidden: 0 });
  });
});

describe.skipIf(!TEST_DB_URL)('long lists in the index and in memory_get (live database)', () => {
  let db: FreshDb;
  let server: Server;
  let mcpUrl: string;
  const tmp = mkdtempSync(join(tmpdir(), 'sbrain-evidence-'));
  const dir = join(tmp, 'knowledge');
  const gate: GateDeps = { registry: m0Registry(), timeZone: 'UTC' };
  const git = (...args: string[]): string => {
    const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const many = ids(10_000, 40_000); // 1.5 MB of ids on one line

  beforeAll(async () => {
    db = await freshDb();
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('main', 'main', 'agent', '{}', ${'0'.repeat(64)})
      ON CONFLICT (id) DO NOTHING`;
    mkdirSync(join(dir, 'topics'), { recursive: true });
    git('init', '-q');
    writeFileSync(join(dir, 'MEMORY.md'), `# Memory\n\n## Now\n\n- The orchard harvest is in October · evidence ${many.join(' ')}\n`);
    // A section of 1.5 MB of words: past the tsvector limit even without ids; its start stays searchable.
    writeFileSync(join(dir, 'topics', 'long.md'), `# Long\n\n## Words\n\nquincejam ${Array.from({ length: 150_000 }, (_, i) => `w${i}x`).join(' ')}\n`);
    writeFileSync(join(dir, 'topics', 'small.md'), '# Small\n\n- The beehive is behind the barn.\n');
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base');
    server = createMcpServer({ sql: db.sql, gate });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    mcpUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await db.drop();
    rmSync(tmp, { recursive: true, force: true });
  });

  it('indexes a section of megabytes of ids and one of megabytes of words; every section is searchable', async () => {
    expect(Buffer.byteLength(many.join(' '))).toBeGreaterThan(1_400_000);
    const r = await reindex(db.sql, dir);
    expect(r).toEqual({ head: git('rev-parse', 'HEAD'), paths: 3, full: true });
    const find = async (q: string) => (await memorySearch(db.sql, null, q)).filter((h) => h.type === 'file').map((h) => h.id);
    expect(await find('orchard harvest')).toEqual(['MEMORY.md#1']);
    expect(await find('quincejam')).toEqual(['topics/long.md#1']);
    expect(await find('beehive')).toEqual(['topics/small.md#0']);
    // The ids are not words of the vector; the stored text keeps every one.
    expect(await find(many[5]!)).toEqual([]);
    const [row] = await db.sql<{ n: number }[]>`SELECT length(text) AS n FROM knowledge_files WHERE path = 'MEMORY.md' AND section = 1`;
    expect(row?.n).toBeGreaterThan(1_400_000);
  });

  it('the rebuild\'s temporary index (withIndex) takes the same sections', async () => {
    const rows = indexRows(new Map([['MEMORY.md', `# Memory\n\n## Now\n\n- The walnut is pruned in March · evidence ${many.join(' ')}\n`]]),
      'c'.repeat(40), new Date().toISOString());
    const hits = await withIndex(db.sql, rows, async (tx) => (await memorySearch(tx, null, 'walnut pruned')).filter((h) => h.type === 'file'));
    expect(hits.map((h) => h.id)).toEqual(['MEMORY.md#1']);
  });

  it('one section the database refuses is left out and reported; the others are indexed', async () => {
    await db.sql.unsafe(`CREATE FUNCTION refuse_section() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.path = 'topics/small.md' THEN RAISE EXCEPTION 'refused for the test'; END IF; RETURN NEW; END $$`);
    await db.sql.unsafe('CREATE TRIGGER refuse_section BEFORE INSERT ON knowledge_files FOR EACH ROW EXECUTE FUNCTION refuse_section()');
    try {
      writeFileSync(join(dir, 'topics', 'small.md'), '# Small\n\n- The beehive moved to the field.\n');
      writeFileSync(join(dir, 'topics', 'other.md'), '# Other\n\n- The cider press is shared.\n');
      git('add', '-A');
      git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'two');
      const r = await reindex(db.sql, dir);
      expect(r.head).toBe(git('rev-parse', 'HEAD'));
      expect(r.skipped).toEqual([expect.stringMatching(/^topics\/small\.md#0: .*refused for the test/)]);
      const paths = await db.sql<{ path: string }[]>`SELECT DISTINCT path FROM knowledge_files ORDER BY path`;
      expect(paths.map((p) => p.path)).toEqual(['MEMORY.md', 'topics/long.md', 'topics/other.md']);
    } finally {
      await db.sql.unsafe('DROP TRIGGER refuse_section ON knowledge_files; DROP FUNCTION refuse_section()');
    }
  });

  it('memory_get gives a file\'s long lists compact by default, with the count, and whole on request', async () => {
    const s = await openSession(db.sql, gate, { agentId: 'main', domain: 'work', originChannel: 'cli' });
    const call = async (method: string, params?: unknown) => {
      const res = await fetch(mcpUrl, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        headers: { 'content-type': 'application/json', authorization: `Bearer ${s.token}` } });
      return (await res.json()) as { result: { tools?: { name: string; description: string; inputSchema: { properties: Record<string, unknown> } }[];
        content?: { text: string }[] } };
    };
    const get = async (args: object) => JSON.parse((await call('tools/call', { name: 'memory_get', arguments: args })).result.content?.[0]?.text ?? '{}');
    const def = (await call('tools/list')).result.tools?.find((t) => t.name === 'memory_get');
    expect(def?.description).toContain('full_evidence: true');
    expect(Object.keys(def?.inputSchema.properties ?? {})).toEqual(['id', 'full_evidence']);
    const compact = await get({ id: 'MEMORY.md#1' });
    expect(compact).toMatchObject({ ok: true, file: { path: 'MEMORY.md', section: 1, evidence_hidden: many.length - 1 } });
    expect(compact.file.text).toBe(`## Now\n\n- The orchard harvest is in October · evidence ${many[0]} (+${many.length - 1} in file)`);
    const whole = await get({ id: 'MEMORY.md', full_evidence: true });
    expect(whole.file.text).toContain(many.join(' '));
    expect(whole.file.evidence_hidden).toBeUndefined();
    const small = await get({ id: 'topics/other.md' });
    expect(small.file).toMatchObject({ text: '# Other\n\n- The cider press is shared.' });
    expect(small.file.evidence_hidden).toBeUndefined();
  });
});
