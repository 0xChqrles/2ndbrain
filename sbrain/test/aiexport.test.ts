// The AI data export importers (D-362): `sbrain import claude|chatgpt <zip-or-dir>…`. Made-up exports in
// test/fixtures/aiexport/ (every name, id and text invented), zipped here with a small writer (test/support/zipwriter.ts)
// so the stored, deflated and Zip64 paths are read. Pure parts (the zip reader, the streaming JSON splitter, both
// vendors' parsers, the normalizer), then the import against a live database: idempotent re-import, a later overlapping
// export, a split export across two zips with a manifest, the `import` job that normalizes and routes in batches with
// no per-row job, everything routed to the absorb pass (never Q-read), and the absorb pass's one job per export source.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { reportLines, runAiImport } from '../src/cli/aiimport.js';
import { collectExportFiles, kindOf, manifestFiles } from '../src/conn/aiexport/files.js';
import { importExport, ImportRefused } from '../src/conn/aiexport/import.js';
import { forEachJsonItem, type JsonItem } from '../src/conn/aiexport/jsonstream.js';
import { activeBranch, isoOf, parseChatgptConversation, parseClaudeConversation, parseClaudeProject, parseMemories,
  TOOL_TEXT_MAX } from '../src/conn/aiexport/parse.js';
import { exportExternalId, normalizeExport, RawExport } from '../src/conn/aiexport/raw.js';
import { listZip, openZipEntry } from '../src/conn/aiexport/zip.js';
import { DEFAULT_WORLD_DIR } from '../src/cli/sim.js';
import { m0Registry } from '../src/gate/actions.js';
import type { GateDeps } from '../src/gate/gateway.js';
import { memorySearch } from '../src/gate/memory.js';
import { ensureKnowledgeRepo } from '../src/harness/knowledge.js';
import { ABSORB_SCHEMA, absorbStage, absorbStatus, takeSlice, type AbsorbJob } from '../src/orch/absorb.js';
import { claimableTasks, HALT_TASKS, PAUSE_TASKS } from '../src/orch/control.js';
import { DeferJobError, TASKS } from '../src/orch/jobs.js';
import { importStage, IMPORT_BATCH } from '../src/orch/imports.js';
import type { AgentRunInput, AgentRunPort } from '../src/orch/ports.js';
import { pipelineHandlers } from '../src/orch/start.js';
import type { OrchDeps } from '../src/orch/support.js';
import { loadWorld, seedWorld } from '../src/orch/world.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';
import { writeZip, type ZipInput } from './support/zipwriter.js';

const FIX = fileURLToPath(new URL('./fixtures/aiexport/', import.meta.url));
const fixture = (dir: string, name: string): string => readFileSync(join(FIX, dir, name), 'utf8');
const json = (dir: string, name: string): unknown => JSON.parse(fixture(dir, name));
const zipOf = (path: string, dir: string, names: readonly string[], opts: { zip64?: boolean; method?: 0 | 8; prefix?: string } = {}): string => {
  writeZip(path, names.map((n): ZipInput => ({ name: `${opts.prefix ?? ''}${n}`, data: fixture(dir, n), method: opts.method ?? 8 })),
    { zip64: opts.zip64 ?? false });
  return path;
};
const tmp = mkdtempSync(join(tmpdir(), 'sbrain-aiexport-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

async function items(text: string, chunk = 1): Promise<{ shape: string; got: JsonItem[] }> {
  const buf = Buffer.from(text, 'utf8');
  const parts: Buffer[] = [];
  for (let i = 0; i < buf.length; i += chunk) parts.push(buf.subarray(i, i + chunk));
  const got: JsonItem[] = [];
  const shape = await forEachJsonItem(Readable.from(parts), (x) => { got.push(x); });
  return { shape, got };
}

describe('the streaming JSON splitter', () => {
  it('splits a top-level array across any chunk boundary, strings with brackets, quotes and escapes included', async () => {
    const text = '﻿ [ {"a": "x]},[{\\"y"}, [1, {"b": [2]}], "s,]", 3 , null, {"é": "ü"} ]  ';
    for (const chunk of [1, 2, 3, 7, 1000]) {
      const { shape, got } = await items(text, chunk);
      expect(shape).toBe('ok');
      expect(got).toEqual([{ ok: true, value: { a: 'x]},[{"y' } }, { ok: true, value: [1, { b: [2] }] }, { ok: true, value: 's,]' },
        { ok: true, value: 3 }, { ok: true, value: null }, { ok: true, value: { 'é': 'ü' } }]);
    }
  });

  it('counts a malformed element and keeps the others; a truncated file, a scalar or non-JSON are told apart', async () => {
    const { shape, got } = await items('[{"a": 1}, {"b": tru}, {"c": 3}]', 4);
    expect(shape).toBe('ok');
    expect(got.map((g) => g.ok)).toEqual([true, false, true]);
    expect((await items('[{"a": 1}, {"b": ', 5)).shape).toBe('truncated');
    expect((await items('[{"a": 1}, {"b": ', 5)).got.map((g) => g.ok)).toEqual([true, false]);
    expect((await items('42')).shape).toBe('not_array');
    expect((await items('')).shape).toBe('not_array');
    expect((await items('{"x": 1}')).shape).toBe('not_array');
  });

  it('reads the first array of a top-level object (a file that wraps the list)', async () => {
    const { shape, got } = await items('{"version": 2, "conversations": [{"id": 1}, {"id": 2}]}', 3);
    expect(shape).toBe('ok');
    expect(got).toEqual([{ ok: true, value: { id: 1 } }, { ok: true, value: { id: 2 } }]);
  });
});

describe('the zip reader', () => {
  const read = async (s: Readable): Promise<string> => {
    const parts: Buffer[] = [];
    for await (const c of s as AsyncIterable<Buffer>) parts.push(c);
    return Buffer.concat(parts).toString('utf8');
  };
  for (const zip64 of [false, true]) {
    it(`lists and inflates stored and deflated entries${zip64 ? ' (Zip64 records)' : ''}`, async () => {
      const path = join(tmp, `t${zip64 ? '64' : ''}.zip`);
      const big = 'conversation '.repeat(50_000);
      writeZip(path, [{ name: 'a/stored.json', data: '[1]', method: 0 }, { name: 'deflated.json', data: big, method: 8 },
        { name: 'empty.txt', data: '', method: 0 }, { name: 'é/ü.json', data: '{"x": "ü"}' }], { zip64 });
      const entries = await listZip(path);
      expect(entries.map((e) => [e.name, e.method, e.size])).toEqual([['a/stored.json', 0, 3], ['deflated.json', 8, big.length],
        ['empty.txt', 0, 0], ['é/ü.json', 8, 11]]);
      expect(entries[0]?.mtime.toISOString()).toBe('2025-06-01T12:30:00.000Z');
      expect(await read(await openZipEntry(path, entries[0]!))).toBe('[1]');
      expect(await read(await openZipEntry(path, entries[1]!))).toBe(big);
      expect(await read(await openZipEntry(path, entries[2]!))).toBe('');
      expect(await read(await openZipEntry(path, entries[3]!))).toBe('{"x": "ü"}');
    });
  }

  it('refuses a file that is not a zip, and lists a directory\'s and a zip\'s JSON files in one set (Mac junk ignored)', async () => {
    const notZip = join(tmp, 'not.zip');
    writeFileSync(notZip, 'hello');
    await expect(listZip(notZip)).rejects.toThrow(/not a zip/);
    const zip = join(tmp, 'set.zip');
    writeZip(zip, [{ name: 'export/conversations.json', data: '[]' }, { name: '__MACOSX/export/._conversations.json', data: 'x' },
      { name: 'export/chat.html', data: '<html/>' }]);
    const { files, errors } = await collectExportFiles([zip, join(FIX, 'claude'), notZip, join(tmp, 'absent.zip')]);
    expect(files.map((f) => [f.path, kindOf(f)])).toEqual([['export/conversations.json', 'conversations'],
      ['conversations.json', 'conversations'], ['memories.json', 'memories'], ['projects.json', 'projects'], ['users.json', 'users']]);
    expect(errors).toEqual([expect.stringContaining('not a zip'), expect.stringContaining('absent.zip: not found')]);
  });
});

describe('the parsers', () => {
  it('reads timestamps: ISO with any fraction, epoch seconds (float), epoch milliseconds', () => {
    expect(isoOf('2025-03-02T09:15:00.123456Z')).toBe('2025-03-02T09:15:00.123Z');
    expect(isoOf(1736935200.5)).toBe('2025-01-15T10:00:00.500Z');
    expect(isoOf(1736935200500)).toBe('2025-01-15T10:00:00.500Z');
    expect(isoOf('1736935200')).toBe('2025-01-15T10:00:00.000Z');
    expect(isoOf(null)).toBeNull();
    expect(isoOf('soon')).toBeNull();
  });

  it('Claude: text blocks and tools used, attachments and files, skips malformed and empty messages; ignores unknown keys', () => {
    const [c1, c2, notOne, noUuid, cg] = json('claude', 'conversations.json') as unknown[];
    const p = parseClaudeConversation(c1);
    expect(p?.items.map((i) => [i.message.id.slice(-2), i.message.role])).toEqual([['01', 'owner'], ['02', 'assistant'], ['03', 'owner']]);
    expect(p?.items[0]?.message.text).toBe('I\'m building a raised bed for tomatoes with my neighbour Lea Martin. What soil mix should we use?'
      + '\n\n[attachment: bed-plan.txt]\nBed: 2m x 1m, 40cm deep, south-facing wall [corner {A}]\n\n[file: photo-of-yard.jpg]');
    expect(p?.items[1]?.message.text).toBe('[tool: web_search]\n\nA common mix is 60% topsoil, 30% compost and 10% "aeration" material such as perlite.');
    expect(p?.items[0]?.message.at).toBe('2025-03-02T09:15:01.000Z');
    expect(p?.items[0]?.conversation).toEqual({ id: 'c0000000-0000-4000-8000-000000000001', title: 'Planning the garden beds' });
    expect(p?.skipped).toEqual({ malformed: 2, empty: 1 });
    // A message with no date takes its conversation's.
    expect(parseClaudeConversation(c2)?.items[1]?.message.at).toBe('2025-04-10T18:00:00.000Z');
    expect([notOne, noUuid, cg].map(parseClaudeConversation)).toEqual([null, null, null]);
  });

  it('Claude projects (a card in the owner\'s words, each document) and memories (every string but ids)', () => {
    const [p1, bad] = json('claude', 'projects.json') as unknown[];
    const p = parseClaudeProject(p1, '2025-06-01T00:00:00.000Z');
    expect(p?.items.map((i) => [i.kind, i.message.role, i.message.id.split(':')[0]])).toEqual([['instructions', 'owner', 'card'],
      ['document', 'document', 'doc']]);
    expect(p?.items[0]?.message.text).toContain('Instructions:\nAnswer in French.');
    expect(p?.items[1]?.message).toMatchObject({ name: 'planting-calendar.md', at: '2025-02-21T10:00:00.000Z' });
    expect(p?.skipped).toEqual({ empty: 1 });
    expect(parseClaudeProject(bad, '2025-06-01T00:00:00.000Z')).toBeNull();
    const m = parseMemories('claude', json('claude', 'memories.json'), '2025-06-01T00:00:00.000Z');
    expect(m.items.map((i) => i.message.text)).toEqual([
      'conversations_memory:\nSam lives in a small city flat with a yard, grows tomatoes, and is looking for night-shift bakery work.',
      'project_memories / b0000000-0000-4000-8000-000000000001:\nThe garden is shared with the neighbour Lea Martin.']);
    // Same text, same id: a later export's unchanged memory dedups.
    expect(parseMemories('claude', json('claude', 'memories.json'), '2026-01-01T00:00:00.000Z').items[0]?.message.id).toBe(m.items[0]?.message.id);
  });

  it('ChatGPT: the active branch only, from current_node; hidden, system and reasoning left out; short tool output kept', () => {
    const [c1, c2, broken, claudeShaped] = json('chatgpt', 'conversations.json') as unknown[];
    const p = parseChatgptConversation(c1);
    expect(p?.items.map((i) => [i.kind, i.message.id, i.message.role])).toEqual([
      ['instructions', expect.stringMatching(/^[0-9a-f]{32}$/), 'owner'],
      ['chat', 'n-u1b', 'owner'], ['chat', 'n-tool', 'tool'], ['chat', 'n-a1b', 'assistant'], ['chat', 'n-u2', 'owner'],
      ['memory', expect.stringMatching(/^[0-9a-f]{32}$/), 'memory'], ['chat', 'n-code', 'assistant'], ['chat', 'n-a3', 'assistant']]);
    const text = Object.fromEntries((p?.items ?? []).map((i) => [i.message.id, i.message.text]));
    expect(text['n-u2']).toBe('[image]\n\nHere\'s my crumb, is it underproofed?');
    expect(text['n-code']).toBe('```python\nprint(20 / 80)\n```');
    expect(p?.items[0]?.message.text).toBe('ChatGPT custom instructions\n\nI bake bread on night shifts and garden on weekends.\n\nBe brief. Metric units.');
    expect(p?.items[0]?.conversation).toEqual({ id: 'instructions', title: 'ChatGPT custom instructions' });
    expect(p?.items[2]?.message.name).toBe('browser');
    expect(p?.items[1]?.message.at).toBe('2025-01-15T10:01:40.000Z');
    // The old branch (n-u1, n-a1) is off the path; the system root message and the reasoning are left out.
    expect(p?.skipped).toEqual({ off_branch: 2, system: 1, 'content:thoughts': 1 });
    // No current_node: the newest leaf.
    expect(parseChatgptConversation(c2)?.items.map((i) => i.message.id)).toEqual(['u', 'a-new']);
    expect([broken, claudeShaped, 42].map(parseChatgptConversation)).toEqual([null, null, null]);
  });

  it('ChatGPT: a long tool output is left out; a cycle in the parents stops the walk', () => {
    const conv = { id: 'x', create_time: 1, current_node: 't', mapping: {
      r: { id: 'r', parent: null, message: null },
      u: { id: 'u', parent: 'r', message: { id: 'u', author: { role: 'user' }, content: { content_type: 'text', parts: ['run it'] } } },
      t: { id: 't', parent: 'u', message: { id: 't', author: { role: 'tool', name: 'python' },
        content: { content_type: 'execution_output', text: 'x'.repeat(TOOL_TEXT_MAX + 1) } } } } };
    expect(parseChatgptConversation(conv)?.items.map((i) => i.message.id)).toEqual(['u']);
    expect(parseChatgptConversation(conv)?.skipped).toEqual({ tool_long: 1 });
    const cyclic = { a: { id: 'a', parent: 'b', message: {} }, b: { id: 'b', parent: 'a', message: {} } };
    expect(activeBranch(cyclic, 'a').path.map((n) => n['id'])).toEqual(['b', 'a']);
  });

  it('a manifest\'s data files: strings or objects, with their kind when given', () => {
    expect(manifestFiles(json('claude-split-a', 'manifest.json'))).toEqual([{ path: 'conversations-000.json', kind: null },
      { path: 'conversations-001.json', kind: 'conversations' }, { path: 'part-777.json', kind: 'projects' },
      { path: 'missing-002.json', kind: 'conversations' }]);
    expect(manifestFiles(null)).toEqual([]);
    expect(manifestFiles({ data_files: 'x' })).toEqual([]);
    expect(kindOf({ base: 'conversations-000.json', path: 'x/conversations-000.json' })).toBe('conversations');
    expect(kindOf({ base: '0001.json', path: 'conversations/0001.json' })).toBe('conversations');
    expect(kindOf({ base: 'user.json', path: 'user.json' })).toBe('users');
    expect(kindOf({ base: 'chat.json', path: 'chat.json' })).toBe('other');
  });
});

describe('normalizeExport', () => {
  const base = { v: 1, format: 'claude', account: 'acct-1', kind: 'chat', conversation: { id: 'c1', title: 'T' },
    message: { id: 'm1', role: 'owner', name: null, at: '2025-03-02T09:15:01.000Z', text: 'hi' } } as const;
  it('the owner\'s words are out with the owner\'s account; the assistant\'s are in, nameless as a person', () => {
    expect(normalizeExport(base)).toMatchObject({ objectKey: 'claude:c1:m1', threadKey: 'claude:c1', direction: 'out',
      author: { kind: 'claude_account', id: 'acct-1' }, authorName: null, permalink: 'https://claude.ai/chat/c1',
      conversation: { key: 'claude:c1', type: 'ai_chat', title: 'T' }, occurredAt: '2025-03-02T09:15:01.000Z', objectVersion: 1 });
    expect(normalizeExport({ ...base, format: 'chatgpt', message: { ...base.message, role: 'assistant' } }))
      .toMatchObject({ direction: 'in', author: null, authorName: 'ChatGPT', permalink: 'https://chatgpt.com/c/c1' });
    expect(normalizeExport({ ...base, format: 'chatgpt', message: { ...base.message, role: 'tool', name: 'browser' } }).authorName)
      .toBe('ChatGPT (tool browser)');
    expect(normalizeExport({ ...base, kind: 'document', conversation: { id: 'project:p1', title: 'Project: G' },
      message: { ...base.message, role: 'document', name: 'a.md' } })).toMatchObject({ authorName: 'Document a.md',
      permalink: 'https://claude.ai/project/p1', conversation: { type: 'ai_document' } });
    expect(normalizeExport({ ...base, kind: 'memory', conversation: { id: 'memories', title: 'Claude memory' },
      message: { ...base.message, role: 'memory' } })).toMatchObject({ authorName: 'Claude memory', permalink: null });
    expect(exportExternalId(RawExport.parse(base))).toBe('c1:m1');
    expect(() => normalizeExport({ ...base, extra: 1 })).toThrow();
    expect(() => normalizeExport({ ...base, message: { ...base.message, at: 'yesterday' } })).toThrow();
  });
});

describe('the task lists', () => {
  it('import is a task; it runs under a pause, not a hard halt; the absorb slice holds at least one message', () => {
    expect(TASKS).toContain('import');
    expect(PAUSE_TASKS).toContain('import');
    expect(HALT_TASKS).not.toContain('import');
    const m = (n: number): { text: string } => ({ text: 'x'.repeat(n) });
    expect(takeSlice([m(10), m(10), m(10)], 2, 100)).toHaveLength(2);
    expect(takeSlice([m(60), m(50), m(10)], 10, 100)).toHaveLength(1);
    expect(takeSlice([m(500)], 10, 100)).toHaveLength(1);
  });
});

describe.skipIf(!TEST_DB_URL)('the import (live database)', () => {
  let db: FreshDb;
  let deps: OrchDeps;
  const NOW = new Date('2026-12-09T09:00:00Z');
  const gate: GateDeps = { registry: m0Registry(), timeZone: 'Europe/Paris', now: () => NOW };
  const runs: AgentRunInput[] = [];
  let script: (i: AgentRunInput) => Promise<string> = async () => JSON.stringify({ observations: [], report: 'Nothing.', commitments: [], asks: [] });
  const port: AgentRunPort = {
    run: async (i) => { runs.push(i); return { text: await script(i), engineSessionId: null }; },
    missionWorkspace: async () => { throw new Error('no missions here'); },
  };
  let n = 0;

  /** Runs the source's import job to the end, batch after batch, as the worker would. */
  const drainImport = async (source: string, batch?: number): Promise<number> => {
    let activations = 0;
    for (;;) {
      activations++;
      try {
        await importStage(deps, { source }, null, batch === undefined ? {} : { batch });
        return activations;
      } catch (e) {
        if (!(e instanceof DeferJobError) || e.message !== 'import: the next batch') throw e;
      }
    }
  };
  const routes = async (source: string): Promise<{ next: string; direction: string; origin: string; author: string | null }[]> => db.sql`
    SELECT r.result->>'next' AS next, e.direction, e.origin, n.result->>'author_name' AS author
    FROM events e JOIN event_stages r ON r.event_id = e.id AND r.stage = 'route'
      JOIN event_stages n ON n.event_id = e.id AND n.stage = 'normalize'
    WHERE e.source_id = ${source} ORDER BY e.occurred_at, e.id`;

  beforeAll(async () => {
    db = await freshDb();
    await seedWorld(db.sql, await loadWorld(DEFAULT_WORLD_DIR));
    await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
  });
  afterAll(async () => { await db.drop(); });
  beforeEach(async () => {
    n++;
    const dir = join(tmp, `k${n}`, 'knowledge');
    expect(ensureKnowledgeRepo(dir).error).toBeNull();
    runs.length = 0;
    script = async () => JSON.stringify({ observations: [], report: 'Nothing.', commitments: [], asks: [] });
    deps = { sql: db.sql, gate, now: () => NOW, knowledgeDir: dir, dataDir: join(tmp, `k${n}`, 'data'), steps: { agentRun: port } as never };
    await db.sql`DELETE FROM jobs`;
    await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
  });

  it('imports a Claude export once: a source of its own, no job per row, one import job that routes every row to the absorb pass', async () => {
    const zip = zipOf(join(tmp, 'claude.zip'), 'claude', ['users.json', 'conversations.json', 'projects.json', 'memories.json'],
      { prefix: 'data-2025/' });
    const r = await importExport(db.sql, { format: 'claude', inputs: [zip] });
    expect(r).toMatchObject({ source: 'claude-export', sourceState: 'created', account: '11111111-aaaa-4bbb-8ccc-000000000001',
      conversations: 2, malformedConversations: 2, otherFormat: 1, items: 9, stored: 9, duplicates: 0, invalid: 0, errors: [], missing: [],
      skipped: { malformed: 2, empty: 2, malformed_project: 1 }, job: true });
    expect(await db.sql`SELECT connector, account_ref, domain, status FROM sources WHERE id = 'claude-export'`)
      .toEqual([{ connector: 'claude_export', account_ref: '11111111-aaaa-4bbb-8ccc-000000000001', domain: 'personal', status: 'active' }]);
    // The trigger's per-row normalize jobs were removed with the rows' insert; one import job instead.
    expect(await db.sql`SELECT task, job_key, payload FROM jobs ORDER BY id`)
      .toEqual([{ task: 'import', job_key: 'import:claude-export', payload: { source: 'claude-export' } }]);

    // Batches of 4: three activations, each deferred behind what was queued meanwhile.
    expect(await drainImport('claude-export', 4)).toBe(3);
    const rows = await routes('claude-export');
    expect(rows).toHaveLength(9);
    expect(new Set(rows.map((x) => x.next))).toEqual(new Set(['absorb']));
    expect(rows.filter((x) => x.direction === 'out').map((x) => x.origin)).toEqual(['owner', 'owner', 'owner', 'owner']);
    expect(rows.filter((x) => x.direction === 'in').map((x) => x.author).sort())
      .toEqual(['Claude', 'Claude', 'Claude memory', 'Claude memory', 'Document planting-calendar.md']);
    // No per-row job, no Q-read; one absorb job over the whole source (the import job is the one run by hand here).
    expect(await db.sql`SELECT task, job_key, payload FROM jobs WHERE status = 'queued' AND task <> 'import' ORDER BY id`)
      .toEqual([{ task: 'absorb', job_key: 'absorb:claude-export:all', payload: { source: 'claude-export', all: true } }]);
    expect(await db.sql`SELECT 1 FROM jobs WHERE task IN ('normalize', 'route', 'qread', 'inbound')`).toEqual([]);
    // The owner's account is an alias of the owner entity; no person was made for the assistant.
    expect(await db.sql`SELECT e.attrs->>'owner' AS owner FROM entity_aliases a JOIN entities e ON e.id = a.entity_id
                        WHERE a.alias_kind = 'claude_account'`).toEqual([{ owner: 'true' }]);
    expect(await db.sql`SELECT 1 FROM entities WHERE name ILIKE '%claude%'`).toEqual([]);
    // Stored and searchable.
    const hits = await memorySearch(db.sql, null, 'raised bed tomatoes soil');
    expect(hits.filter((h) => h.type === 'event' && h.source === 'claude-export').map((h) => h.thread_key))
      .toContain('claude:c0000000-0000-4000-8000-000000000001');

    // The same export again: nothing new; a later export that overlaps it adds the new message of the old
    // conversation and the new conversation only.
    expect(await importExport(db.sql, { format: 'claude', inputs: [zip] })).toMatchObject({ sourceState: 'updated', stored: 0, duplicates: 9 });
    const later = await importExport(db.sql, { format: 'claude', inputs: [join(FIX, 'claude-later')] });
    expect(later).toMatchObject({ conversations: 2, items: 6, stored: 3, duplicates: 3, account: '11111111-aaaa-4bbb-8ccc-000000000001' });
    await drainImport('claude-export');
    expect(await routes('claude-export')).toHaveLength(12);
    expect(await db.sql`SELECT count(*)::int AS n FROM events WHERE thread_key = 'claude:c0000000-0000-4000-8000-000000000001'`)
      .toEqual([{ n: 4 }]);

    // A dry run changes nothing; an export of another account is refused for this source.
    const before = await db.sql`SELECT count(*)::int AS n FROM raw_inbound`;
    expect(await importExport(db.sql, { format: 'claude', inputs: [zip], dryRun: true })).toMatchObject({ stored: 0, duplicates: 9, job: false });
    expect(await db.sql`SELECT count(*)::int AS n FROM raw_inbound`).toEqual(before);
    await expect(importExport(db.sql, { format: 'claude', inputs: [join(FIX, 'claude-split-a')] })).rejects.toBeInstanceOf(ImportRefused);

    const st = (await absorbStatus(db.sql)).sources.find((s) => s.source === 'claude-export');
    expect(st).toMatchObject({ connector: 'claude_export', routed: 12, absorbed: 0, importPending: 0 });
  });

  it('a split export: two zips (one Zip64), a manifest that names files by kind, a missing part reported', async () => {
    const a = zipOf(join(tmp, 'split-a.zip'), 'claude-split-a', ['manifest.json', 'users.json', 'conversations-000.json']);
    const b = zipOf(join(tmp, 'split-b.zip'), 'claude-split-b', ['conversations-001.json', 'part-777.json'], { zip64: true, method: 0 });
    const r = await importExport(db.sql, { format: 'claude', inputs: [a, b], source: 'claude-robin' });
    expect(r).toMatchObject({ source: 'claude-robin', account: '22222222-aaaa-4bbb-8ccc-000000000002', conversations: 3, items: 5,
      stored: 5, missing: ['missing-002.json'] });
    expect(r.files.find((f) => f.where.endsWith('!part-777.json'))?.kind).toBe('projects');
    await drainImport('claude-robin');
    const titles = await db.sql<{ title: string }[]>`
      SELECT DISTINCT n.result->'conversation'->>'title' AS title FROM events e
        JOIN event_stages n ON n.event_id = e.id AND n.stage = 'normalize' WHERE e.source_id = 'claude-robin' ORDER BY 1`;
    expect(titles.map((t) => t.title)).toEqual(['Bike repair', 'Choir rehearsal schedule', 'Project: Choir']);
    expect(reportLines(r, false).join('\n')).toContain('the manifest names files no input holds (pass every zip of the export): missing-002.json');
  });

  it('imports a ChatGPT export with branches, then its split files; the CLI prints what it did', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => err.push(l) };
    const zip = zipOf(join(tmp, 'chatgpt.zip'), 'chatgpt', ['user.json', 'conversations.json']);
    expect(await runAiImport(['chatgpt', zip, '--domain', 'personal'], db.sql, io)).toBe(0);
    expect(out.join('\n')).toContain('chatgpt export → source chatgpt-export (created, account user-FAKE0000000000000001)');
    expect(out.join('\n')).toContain('1 conversation looks like a Claude export: sbrain import claude …?');
    expect(out.join('\n')).toContain('left out: content:thoughts 1, off_branch 3, system 1');
    expect(err).toEqual([]);
    expect(await runAiImport(['chatgpt', join(FIX, 'chatgpt-split')], db.sql, io)).toBe(0);
    await drainImport('chatgpt-export');
    const texts = await db.sql<{ text: string }[]>`SELECT text FROM events WHERE source_id = 'chatgpt-export' ORDER BY occurred_at, id`;
    expect(texts.map((t) => t.text)).not.toContain('It depends on the bread (old branch).');
    expect(texts.map((t) => t.text)).toContain('Gift ideas for my sister Noor, who loves hiking?');
    expect(await db.sql`SELECT DISTINCT thread_key FROM events WHERE source_id = 'chatgpt-export' ORDER BY 1`).toEqual([
      { thread_key: 'chatgpt:e0000000-0000-4000-8000-000000000001' }, { thread_key: 'chatgpt:e0000000-0000-4000-8000-000000000002' },
      { thread_key: 'chatgpt:e0000000-0000-4000-8000-000000000004' }, { thread_key: 'chatgpt:e0000000-0000-4000-8000-000000000005' },
      { thread_key: 'chatgpt:instructions' }, { thread_key: 'chatgpt:memories' }]);
    expect(await runAiImport(['chatgpt'], db.sql, io)).toBe(64);
    expect(await runAiImport(['chatgpt', zip, '--domain', 'home'], db.sql, io)).toBe(64);
  });

  it('a hard halt defers the import job; a pause lets it run', async () => {
    await importExport(db.sql, { format: 'claude', inputs: [join(FIX, 'claude')], source: 'claude-halt' });
    await db.sql`UPDATE system_flags SET value = '{"level": "hard"}' WHERE key = 'halt'`;
    await expect(importStage(deps, { source: 'claude-halt' }, null)).rejects.toThrow('import: halted');
    expect(await claimableTasks(deps)(['import', 'absorb'])).toEqual([]);
    await db.sql`UPDATE system_flags SET value = '{"level": "soft"}' WHERE key = 'halt'`;
    expect(await claimableTasks(deps)(['import', 'absorb', 'qread'])).toEqual(['import', 'absorb']);
    expect(await importStage(deps, { source: 'claude-halt' }, null)).toBe('done');
    expect(IMPORT_BATCH).toBeGreaterThan(9);
  });

  it('the absorb pass: one job for the source, conversations whole and in order, the export prompt, no commitments or asks', async () => {
    const src = 'claude-absorb';
    await importExport(db.sql, { format: 'claude', inputs: [join(FIX, 'claude'), join(FIX, 'claude-later')], source: src });
    const job: AbsorbJob = { source: src, all: true };
    // While the import job is pending, the pass waits for it.
    await expect(absorbStage(deps, job, null)).rejects.toThrow('absorb: the import still routes the export');
    await drainImport(src);
    await db.sql`DELETE FROM jobs`;
    script = async (i) => {
      expect(i.purpose).toBe('absorb');
      expect(i.outputSchema).toBe(ABSORB_SCHEMA);
      expect(i.prompt).toContain('Absorb pass on the owner\'s Claude data export (source claude-absorb)');
      expect(i.prompt).toContain('The assistant\'s words are not facts');
      const t = readFileSync(/ in (\S+transcript\.md)/.exec(i.prompt)?.[1] ?? '', 'utf8');
      // Whole conversations, each in time order, conversations by their first message.
      const order = [...t.matchAll(/\(conversation ([^,]+), thread/g)].map((m) => m[1]);
      expect([...new Set(order)]).toEqual(['Project: Garden planner', 'Planning the garden beds', 'Planning the garden beds (renamed)',
        'Cover letter for the bakery job', 'Learning sourdough', 'Claude memory']);
      expect(t).toContain('· Claude · event');
      expect(t).toContain('· the owner · event');
      const people = join(i.cwd ?? '', 'people');
      expect(existsSync(people) ? readdirSync(people).filter((f) => f.endsWith('.md') && f !== 'README.md') : []).toEqual([]);
      writeFileSync(join(i.cwd ?? '', 'USER.md'), `${readFileSync(join(i.cwd ?? '', 'USER.md'), 'utf8')}\n- Gardens with a neighbour; bakes.\n`);
      const ev = [...t.matchAll(/· event ([0-9a-f-]{36})$/gm)].map((m) => m[1] ?? '');
      return JSON.stringify({ observations: [], report: 'USER.md', commitments: [{ event: ev[2], side: 'me', text: 'Order compost', due_text: 'Friday' }],
        asks: [{ event: ev[3], text: 'An ask from an AI' }] });
    };
    expect(await absorbStage(deps, job, null)).toBe('absorbed');
    expect(runs).toHaveLength(1);
    const dir = deps.knowledgeDir ?? '';
    expect(spawnSync('git', ['-C', dir, 'show', 'HEAD:USER.md'], { encoding: 'utf8' }).stdout).not.toContain('- Gardens with a neighbour; bakes.');
    // Nothing is a commitment or an ask; every message of the source is read.
    expect(await db.sql`SELECT 1 FROM commitments c JOIN events e ON e.id = c.source_event WHERE e.source_id = ${src}`).toEqual([]);
    expect(await db.sql`SELECT 1 FROM event_stages s JOIN events e ON e.id = s.event_id
                        WHERE e.source_id = ${src} AND s.stage = 'absorb' AND jsonb_array_length(s.result->'asks') > 0`).toEqual([]);
    expect((await absorbStatus(db.sql)).sources.find((s) => s.source === src)).toMatchObject({ routed: 12, absorbed: 12 });
    // Then the source's STYLE.md pass, on the owner's messages, with its own prompt.
    expect(await db.sql`SELECT payload FROM jobs WHERE task = 'absorb' AND status = 'queued'`).toEqual([{ payload: { source: src, style: true } }]);
    script = async (i) => {
      expect(i.prompt).toContain('STYLE.md from the owner\'s Claude data export');
      expect(i.prompt).toContain('## Writing to AI assistants');
      return JSON.stringify({ observations: [], report: 'STYLE.md', commitments: [], asks: [] });
    };
    expect(await absorbStage(deps, { source: src, style: true }, null)).toBe('absorbed');
    expect(await absorbStage(deps, job, null)).toBe('nothing');
  }, 60_000);

  it('a slice is cut by characters too: the next one reads where it stopped', async () => {
    const src = 'claude-slices';
    await importExport(db.sql, { format: 'claude', inputs: [join(FIX, 'claude')], source: src });
    await drainImport(src);
    await db.sql`DELETE FROM jobs`;
    const sizes: number[] = [];
    script = async (i) => {
      const t = readFileSync(/ in (\S+transcript\.md)/.exec(i.prompt)?.[1] ?? '', 'utf8');
      sizes.push([...t.matchAll(/· event /g)].length);
      return JSON.stringify({ observations: [], report: 'r', commitments: [], asks: [] });
    };
    await expect(absorbStage(deps, { source: src, all: true }, null, undefined, { sliceChars: 150 })).rejects.toThrow('absorb: the next slice');
    expect(sizes[0]).toBeGreaterThanOrEqual(1);
    expect(sizes[0]).toBeLessThan(9);
    for (let k = 0; k < 20; k++) {
      try {
        await absorbStage(deps, { source: src, all: true }, null, undefined, { sliceChars: 150 });
        break;
      } catch (e) {
        if (!(e instanceof DeferJobError)) throw e;
      }
    }
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(9);
  }, 60_000); // a git worktree, commit and merge per slice

  it('the pipeline handlers run the import job', async () => {
    const src = 'claude-handler';
    await importExport(db.sql, { format: 'claude', inputs: [join(FIX, 'claude')], source: src });
    const handler = pipelineHandlers(deps).import;
    if (!handler) throw new Error('no import handler');
    const [j] = await db.sql<{ id: string }[]>`SELECT id::text FROM jobs WHERE job_key = ${`import:${src}`}`;
    await handler({ id: j?.id ?? '', task: 'import', payload: { source: src }, attempt: 1, maxAttempts: 5, signal: new AbortController().signal });
    expect(await routes(src)).toHaveLength(9);
  });
});
