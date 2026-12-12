import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_WORLD_DIR } from '../src/cli/sim.js';
import { simSay } from '../src/conn/sim.js';
import type { QReadOutput } from '../src/core/protocol.js';
import { gateRegistry } from '../src/gate/actions.js';
import { redactNotes } from '../src/gate/forget.js';
import { addSource } from '../src/gate/sources.js';
import { absorbStage } from '../src/orch/absorb.js';
import { createFakeEngine } from '../src/runner/fake.js';
import { createStepPorts } from '../src/runner/ports.js';
import { memoryGetFile, memorySearch } from '../src/gate/memory.js';
import { ensureKnowledgeRepo } from '../src/harness/knowledge.js';
import { curatorStage, curatorTick } from '../src/orch/curator.js';
import { activeJournal, dayBounds, experiences, localDate } from '../src/orch/day.js';
import { buildPack } from '../src/orch/pack.js';
import type { QReadEvent } from '../src/orch/ports.js';
import { turnRecall } from '../src/orch/recall.js';
import { renderJournal } from '../src/orch/sleep.js';
import { normalizeStage, qreadStage, routeStage } from '../src/orch/stages.js';
import type { OrchDeps } from '../src/orch/support.js';
import { appendMessage, openThread } from '../src/orch/threads.js';
import { loadWorld, seedWorld } from '../src/orch/world.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const zone = 'Europe/Paris';
const day = '2026-12-07';
const path = 'journal/2026/2026-12-07.md';
const result = (id: string) => [
  { kind: 'summary', text: 'Worked from home.', through: null, evidence: [id] },
  { kind: 'observation', text: 'Fusilli at noon.', through: '2026-12-08', evidence: [id] },
  { kind: 'situation', text: 'Awaiting a parcel.', through: 'open', evidence: [id] },
  { kind: 'pattern', text: 'May prefer lunch at home.', through: null, evidence: [id] },
];

it('uses local calendar boundaries on both clock changes', () => {
  for (const [d, hours] of [['2026-03-29', 23], ['2026-10-25', 25]] as const) {
    const { from, to } = dayBounds(d, zone);
    expect(to.getTime() - from.getTime()).toBe(hours * 3_600_000);
    expect(localDate(from, zone)).toBe(d);
    expect(localDate(to, zone)).not.toBe(d);
  }
});

it('carries forward an open situation and retires it on later evidence, without deleting the original', () => {
  const id = randomUUID();
  const data = { day, hash: 'test', rows: [{ id, at: new Date(), text: 'lunch', source: 'sim', author: 'me',
    conversation: 'lunch', thread: null }] };
  const doc = renderJournal(data, result(id));
  expect(doc).toContain('[unverified]');
  expect(() => renderJournal(data, result(randomUUID()))).toThrow('unknown evidence');
  const files = new Map([[path, doc]]);
  expect(activeJournal(files, '2026-12-09').map((x) => x.id)).toEqual([`${path}#3`]);
  files.set('journal/2026/2026-12-08.md', renderJournal({ ...data, day: '2026-12-08' }, [
    { ...result(id)[0], text: 'Delivered.', closes: [id] },
  ]));
  expect(activeJournal(files, '2026-12-10')).toEqual([]);
  expect(files.get(path)).toContain('Awaiting a parcel.');
});

describe.skipIf(!TEST_DB_URL)('daily memory through the real pipeline, PostgreSQL and Git', () => {
  let db: FreshDb;
  let deps: OrchDeps;
  let now: Date;
  let root: string;
  let dir: string;
  const reading = (e: QReadEvent): QReadOutput => ({ v: 1, kind: 'fyi', topic: 'other', project: null,
    project_confidence: 0, people: [], asks: [], commitments: [], claimed_urgency: 'none', gist: e.text });
  const ingest = async (text: string, at: string, thread = 'lunch') => {
    const s = await simSay(db.sql, { as: 'alex', channel: 'runtime', text, at: new Date(at), thread });
    const id = await normalizeStage(deps, s.deliveries[0]!);
    await routeStage(deps, id!);
    return id!;
  };
  beforeEach(async () => {
    now = new Date('2026-12-07T17:00:00Z');
    root = mkdtempSync(join(tmpdir(), 'sbrain-day-'));
    dir = join(root, 'knowledge');
    db = await freshDb();
    await seedWorld(db.sql, await loadWorld(DEFAULT_WORLD_DIR));
    await db.sql`UPDATE sources SET activated_at='2026-12-07 10:00Z' WHERE id='sim'`;
    expect(ensureKnowledgeRepo(dir, { projects: [] }).error).toBeNull();
    deps = { sql: db.sql, gate: { registry: gateRegistry(), timeZone: zone, now: () => now },
      now: () => now, knowledgeDir: dir, dataDir: root, steps: {
        qreader: { classify: async (e) => reading(e) },
        writer: { draft: async () => { throw new Error('unexpected writer'); } },
        notifier: { deliver: async () => { throw new Error('unexpected delivery'); } },
      } };
  });
  afterEach(async () => {
    await db.drop();
    rmSync(root, { recursive: true, force: true });
  });

  it('coalesces jobs, rejects incomplete answers atomically and never replays imported history', async () => {
    await ingest('Old import', '2026-12-07T09:00:00Z');
    const a = await ingest('Fusilli', '2026-12-07T11:00:00Z');
    const b = await ingest('At noon', '2026-12-07T11:00:01Z');
    deps.steps.qreader.classifyBurst = async () => [];
    await expect(qreadStage(deps, a)).rejects.toThrow('incomplete');
    expect(await db.sql`SELECT 1 FROM event_stages WHERE stage='qread'`).toHaveLength(0);
    let calls = 0;
    deps.steps.qreader.classifyBurst = async (items) => {
      calls++;
      expect(items.map((e) => e.eventId)).toEqual([a, b]);
      expect(items.flatMap((e) => e.thread)).toEqual([]);
      return items.map((e) => ({ eventId: e.eventId, reading: reading(e) })).reverse();
    };
    const results = await Promise.all([qreadStage(deps, b), qreadStage(deps, a)]);
    expect(results.map((x) => x.output?.['gist'])).toEqual(['At noon', 'Fusilli']);
    await qreadStage(deps, a);
    expect(calls).toBe(1);
    expect((await experiences(db.sql, day, zone)).map((r) => r.text)).toEqual(['Fusilli', 'At noon']);
  });

  it('appends only new observations on resume, rebuilding the complete day on a fresh session', async () => {
    await ingest('Fusilli', '2026-12-07T11:00:00Z');
    const threadId = await openThread(db.sql, { agentId: 'main', surface: 'chat', mode: 'quick', domain: 'synthetic',
      projectId: null, openedAt: now });
    const { id } = await appendMessage(db.sql, threadId, { author: 'owner', text: 'Hello', at: now });
    const request = { agentId: 'main', domain: 'synthetic', threadId, text: 'hello', pack: [], clock: { now, zone } };
    const first = await turnRecall(db.sql, { ...request, messageId: id });
    expect(first.block).toContain('Fusilli');
    await db.sql`INSERT INTO runs (agent_id, runtime, trigger_kind, trigger_ref, tree_id, prompt_bundle_sha, context_manifest, status)
      VALUES ('main','agent','message',${id},${id},${'0'.repeat(64)},${db.sql.json({ recalled: first.ids })},'ok')`;
    await ingest('Parcel', '2026-12-07T16:00:00Z', 'post');
    const second = await turnRecall(db.sql, { ...request, messageId: randomUUID() });
    expect(second.block).toContain('Parcel');
    expect(second.block).not.toContain('Fusilli');
    expect(second.freshBlock).toContain('Fusilli');
  });

  it('sleeps without notes, retries invalid output, archives, recalls and revises a late day', async () => {
    await ingest('Old import', '2026-12-07T09:00:00Z');
    await ingest('Parcel', '2026-12-07T16:00:00Z', 'post');
    now = new Date('2026-12-08T02:40:00Z');
    const job = { root: 'root', date: '2026-12-08' };
    expect(await curatorTick(deps)).toEqual(['root']);
    let calls = 0;
    deps.steps.agentRun = {
      missionWorkspace: async () => { throw new Error('unexpected mission'); },
      run: async (i) => {
        calls++;
        const lines = readFileSync(join(i.cwd!, '.sbrain/sleep/2026-12-07.jsonl'), 'utf8');
        expect(lines).not.toContain('Old import');
        expect(lines).toContain('Parcel');
        if (calls === 3) expect(lines).toContain('Late arrival');
        const id = JSON.parse(lines.split('\n')[0]!).id as string;
        writeFileSync(join(i.cwd!, '.sleep-2026-12-07.json'), JSON.stringify(result(calls === 1 ? randomUUID() : id)));
        return { text: 'Filed the day.', engineSessionId: null };
      },
    };
    await expect(curatorStage(deps, job)).rejects.toThrow('unknown evidence');
    expect(existsSync(join(dir, path))).toBe(false);
    expect(await curatorStage(deps, job)).toBe('merged');
    expect(existsSync(join(dir, '.sbrain/sleep/2026-12-07.jsonl'))).toBe(false);
    expect(await curatorStage(deps, job)).toBe('nothing');
    const pack = () => buildPack({ sql: db.sql, now, timeZone: zone, knowledgeDir: dir },
      { agentId: 'main', inbound: { authorId: null } });
    expect((await pack()).text).toContain('Fusilli');
    now = new Date('2026-12-09T02:40:00Z');
    expect((await pack()).text).not.toContain('Fusilli');
    expect((await pack()).text).toContain('Awaiting a parcel');
    expect((await memoryGetFile(db.sql, null, `${path}#2`))?.text).toContain('Fusilli');
    expect((await memorySearch(db.sql, null, 'Fusilli')).some((h) => h.id === `${path}#2`)).toBe(true);
    await ingest('Late arrival', '2026-12-07T17:00:00Z', 'late');
    expect(await curatorStage(deps, { ...job, date: '2026-12-09' })).toBe('merged');
    expect(calls).toBe(3);
    const original = readFileSync(join(dir, path), 'utf8');
    const evidence = / · evidence ([a-f0-9-]+)/.exec(original)?.[1];
    expect(evidence).toBeTruthy();
    expect(redactNotes(dir, [evidence!])).toEqual([path]);
    expect(readFileSync(join(dir, path), 'utf8')).not.toContain('Fusilli');
  });

  it('catches up from the scheduled night when the very first sleep is delayed', async () => {
    await ingest('Monday lunch', '2026-12-07T11:00:00Z');
    await ingest('Tuesday lunch', '2026-12-08T11:00:00Z');
    now = new Date('2026-12-09T02:40:00Z');
    deps.steps.agentRun = {
      missionWorkspace: async () => { throw new Error('unexpected mission'); },
      run: async (i) => {
        for (const date of ['2026-12-07', '2026-12-08']) {
          const line = readFileSync(join(i.cwd!, `.sbrain/sleep/${date}.jsonl`), 'utf8');
          const id = JSON.parse(line).id as string;
          writeFileSync(join(i.cwd!, `.sleep-${date}.json`), JSON.stringify(result(id)));
        }
        return { text: 'Filed both days.', engineSessionId: null };
      },
    };
    expect(await curatorStage(deps, { root: 'root', date: '2026-12-08' })).toBe('merged');
    expect(existsSync(join(dir, path))).toBe(true);
    expect(existsSync(join(dir, 'journal/2026/2026-12-08.md'))).toBe(true);
  });

  it('reads 21 messages across four chats once per chat, without 6,644 archived messages in the prompt', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 21; i++) {
      ids.push(await ingest(`new ${i}`, `2026-12-09T01:00:${String(i).padStart(2, '0')}Z`, `chat${i % 4}`));
    }
    await db.sql`INSERT INTO events (source_id,domain,direction,object_key,object_version,occurred_at,thread_key,text,content_hash,origin)
      SELECT 'sim','synthetic','in','archive-'||i,1,'2026-12-01T10:00:00Z'::timestamptz,
        'sim:runtime:chat'||(i%4),'archived',decode(repeat('00',32),'hex'),'external' FROM generate_series(1,6644) i`;
    const engine = createFakeEngine({ qreader: (input) => {
      const { thread, events } = input as { thread: unknown[]; events: QReadEvent[] };
      expect(thread).toEqual([]);
      expect(JSON.stringify(input)).not.toContain('archived');
      return { readings: events.map((e) => ({ eventId: e.eventId, reading: reading(e) })) };
    } });
    deps.steps.qreader = createStepPorts(engine).qreader;
    const out = await Promise.all(ids.map((id) => qreadStage(deps, id)));
    expect(out.map((x) => x.output?.['gist'])).toEqual(ids.map((_, i) => `new ${i}`));
    expect(engine.calls).toHaveLength(4);
  });

  it('folds legacy chat import jobs into a durable source pass before any new model work', async () => {
    await addSource(db.sql, { id: 'legacy', connector: 'whatsapp', accountRef: '15550100000', domain: 'personal',
      defaultScope: null, activatedAt: now }, 'owner:test');
    deps.steps.agentRun = { run: async () => { throw new Error('unexpected model call'); },
      missionWorkspace: async () => { throw new Error('unexpected mission'); } };
    for (const conversation of ['chat1', 'chat2']) {
      expect(await absorbStage(deps, { source: 'legacy', conversation }, null)).toBe('nothing');
    }
    expect(await db.sql`SELECT payload FROM jobs WHERE task='absorb' AND payload->>'source'='legacy'`)
      .toEqual([{ payload: { source: 'legacy', all: true } }]);
  });
});
