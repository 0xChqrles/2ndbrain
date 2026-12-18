// The night's reports, repaired then settled (D-442): every problem of the sleep reports goes back to the same session
// as a follow-up turn while the count goes down; what is still wrong is settled per entry by code and listed under
// "To check"; a day that cannot be filed waits for the next night while the others are filed; a run's failure keeps
// its reason. Synthetic messages, a real repository and database.

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { DEFAULT_WORLD_DIR } from '../src/cli/sim.js';
import { simSay } from '../src/conn/sim.js';
import type { QReadOutput } from '../src/core/protocol.js';
import { gateRegistry } from '../src/gate/actions.js';
import { ensureKnowledgeRepo } from '../src/harness/knowledge.js';
import { curatorRuns, curatorStage } from '../src/orch/curator.js';
import type { AgentRunInput, QReadEvent } from '../src/orch/ports.js';
import { failureReason, problemLines, ReportError } from '../src/orch/reports.js';
import { readSleepReport, sleepProblems, unfiledDays, type SleepDay } from '../src/orch/sleep.js';
import { normalizeStage, routeStage } from '../src/orch/stages.js';
import type { OrchDeps } from '../src/orch/support.js';
import { loadWorld, seedWorld } from '../src/orch/world.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const zone = 'Europe/Paris';
const day = '2026-12-07';
const page = (d: string): string => `journal/${d.slice(0, 4)}/${d}.md`;

describe('a sleep report read entry by entry (D-442)', () => {
  const id = randomUUID();
  const later = randomUUID();
  const d: SleepDay = { day, hash: 'h', rows: [{ id, at: new Date(), text: 'lunch', source: 'sim', author: 'me', conversation: 'lunch', thread: null },
    { id: later, at: new Date(), text: 'parcel', source: 'sim', author: 'me', conversation: 'post', thread: null }] };
  const summary = { kind: 'summary', text: 'Worked from home.', through: null, evidence: [id] };
  const read = (...entries: unknown[]) => readSleepReport(d, [summary, ...entries]);

  it('files a clean report as it is, with no problem', () => {
    const r = read({ kind: 'situation', text: 'Awaiting a parcel.', through: 'open', evidence: [later], closes: [randomUUID()] });
    expect(r.problems).toEqual([]);
    expect(r.entries?.map((e) => [e.kind, e.through])).toEqual([['summary', null], ['situation', 'open']]);
  });

  it('leaves out an entry that cannot be read as one, and says which', () => {
    const r = read('a sentence', { kind: 'note', text: 'Odd kind.', evidence: [id] }, { kind: 'observation', text: ' ', evidence: [id] },
      { kind: 'observation', text: 'No evidence.', evidence: [] }, { kind: 'observation', text: 'Kept.', evidence: [id] });
    expect(r.entries?.map((e) => e.text)).toEqual(['Worked from home.', 'Kept.']);
    expect(r.problems.map((p) => [p.entry, p.problem])).toEqual([[2, 'the entry is not an object'],
      [3, 'kind is missing or not one of summary, observation, situation, pattern'], [4, 'text is missing or empty'], [5, 'evidence is empty']]);
    expect(r.problems.map((p) => p.settled)).toEqual(['left out', 'left out', 'left out', 'left out']);
  });

  it('drops evidence that is not of the day\'s input, and leaves out an entry left with none', () => {
    const stray = randomUUID();
    const r = read({ kind: 'observation', text: 'Half cited.', through: null, evidence: [id, stray, 'see above'] },
      { kind: 'observation', text: 'Not cited.', through: null, evidence: [stray] });
    expect(r.entries?.map((e) => [e.text, e.evidence])).toEqual([['Worked from home.', [id]], ['Half cited.', [id]]]);
    expect(r.problems.map((p) => [p.entry, p.problem, p.settled])).toEqual([
      [2, 'evidence holds something other than ids', 'only its ids were kept'],
      [2, `evidence ${stray} is not an id of this day's input`, 'dropped'],
      [3, `evidence ${stray} is not an id of this day's input`, 'left out']]);
    // One id where the list goes is read as the list: nothing to correct.
    expect(read({ kind: 'observation', text: 'One id.', evidence: later }).problems).toEqual([]);
  });

  it('keeps closes and against ids of earlier days, dropping only what is not an id', () => {
    const earlier = randomUUID();
    const r = read({ kind: 'observation', text: 'Delivered.', evidence: [later], closes: [earlier, 'the parcel'],
      state: { nature: 'report', subject: 'parcel', by: '', against: [earlier, 'the courier said otherwise'] } });
    const e = r.entries![1]!;
    expect([e.closes, e.state?.against, e.state?.by]).toEqual([[earlier], [earlier], undefined]);
    expect(r.problems.map((p) => p.problem)).toEqual(['closes holds something other than ids', 'state.against holds something other than ids']);
  });

  it('files a non-situation marked open as the situation it asks to be, a pattern still unverified', () => {
    const r = read({ kind: 'observation', text: 'Parcel pending.', through: 'open', evidence: [later] },
      { kind: 'pattern', text: 'Orders on Mondays.', through: 'open', evidence: [later] },
      { ...summary, kind: 'summary', through: 'open' });
    expect(r.entries?.slice(1).map((e) => [e.kind, e.through, e.text])).toEqual([['situation', 'open', 'Parcel pending.'],
      ['situation', 'open', '[unverified] Orders on Mondays.'], ['summary', null, 'Worked from home.']]);
    expect(r.problems.map((p) => [p.entry, p.problem])).toEqual([[2, 'through is "open" on an observation: only a situation stays open'],
      [3, 'through is "open" on a pattern: only a situation stays open']]);
  });

  it('archives an entry whose end is before its day or not a date', () => {
    const r = read({ kind: 'observation', text: 'Yesterday.', through: '2026-12-06', evidence: [id] },
      { kind: 'observation', text: 'Soon.', through: 'next week', evidence: [id] },
      { kind: 'observation', text: 'Tomorrow.', through: '2026-12-08', evidence: [id] });
    expect(r.entries?.slice(1).map((e) => e.through)).toEqual([null, null, '2026-12-08']);
    expect(r.problems.map((p) => [p.problem, p.settled])).toEqual([['through 2026-12-06 is before the day', 'archived'],
      ['through is not a date (YYYY-MM-DD), "open" or null', 'archived']]);
  });

  it('files an entry without a state it cannot read', () => {
    const r = read({ kind: 'observation', text: 'Decided.', evidence: [id], state: { nature: 'whim', subject: 'x' } });
    expect(r.entries![1]!.state).toBeNull();
    expect(r.problems[0]!.problem).toMatch(/^state is not readable \(nature: /);
    expect(r.problems[0]!.settled).toBe('filed without its state');
  });

  it('files no day without a summary, or whose report is not an array, missing or not JSON', () => {
    expect(readSleepReport(d, [{ ...summary, evidence: [randomUUID()] }]).entries).toBeNull();
    expect(readSleepReport(d, { entries: [summary] }).problems.map((p) => p.problem)).toEqual(['the report is not a JSON array of entries']);
    expect(readSleepReport({ ...d, rows: [] }, []).entries).toEqual([]); // an empty day takes []
    const wt = mkdtempSync(join(tmpdir(), 'sbrain-sleep-report-'));
    try {
      writeFileSync(join(wt, '.sleep-2026-12-08.json'), '[{"kind":');
      expect(sleepProblems(wt, [d, { ...d, day: '2026-12-08' }]).map((p) => [p.label, p.problem])).toEqual([
        ['the sleep report of 2026-12-07', 'the report is missing'], ['the sleep report of 2026-12-08', 'the report is not valid JSON']]);
    } finally {
      rmSync(wt, { recursive: true, force: true });
    }
  });

  it('reads the days a night could not file from the root\'s watermark', () => {
    expect(problemLines([], day)).toEqual([]);
    expect(unfiledDays(JSON.stringify({ root: { commit: 'x', unfiled: ['2026-12-08', 'soon', 3] } }))).toEqual(['2026-12-08']);
    expect(unfiledDays('not json')).toEqual([]);
  });

  it('keeps a failure\'s reason when it holds no memory text, else its name', () => {
    expect(failureReason(new ReportError('retrospective: the report is missing'))).toBe('ReportError: retrospective: the report is missing');
    const zod = z.object({ kind: z.enum(['a', 'b']), tools: z.record(z.string(), z.number()) })
      .safeParse({ kind: 'a private sentence', tools: { 'a private key': 'x' } }).error!;
    expect(failureReason(zod)).toBe('ZodError: kind: Invalid option: expected one of "a"|"b", tools.?: Invalid input: expected number, received string');
    expect(failureReason(new Error('the owner said something private'))).toBe('Error');
  });
});

describe.skipIf(!TEST_DB_URL)('a night of several reports (D-442)', () => {
  let db: FreshDb;
  let deps: OrchDeps;
  let now: Date;
  let root: string;
  let dir: string;
  const reading = (e: QReadEvent): QReadOutput => ({ v: 1, kind: 'fyi', topic: 'other', project: null,
    project_confidence: 0, people: [], asks: [], commitments: [], claimed_urgency: 'none', gist: e.text });
  const ingest = async (text: string, at: string): Promise<string> => {
    const s = await simSay(db.sql, { as: 'alex', channel: 'runtime', text, at: new Date(at), thread: 'lunch' });
    const id = await normalizeStage(deps, s.deliveries[0]!);
    await routeStage(deps, id!);
    return id!;
  };
  const turns: AgentRunInput[] = [];
  /** What the session writes for a day on its first turn, and on a follow-up turn (undefined: nothing). */
  let first: (d: string, id: string, cwd: string) => unknown[];
  let repair: ((d: string, id: string) => unknown[] | undefined) = () => undefined;
  const good = (d: string, id: string): unknown[] => [{ kind: 'summary', text: `Day ${d}.`, through: null, evidence: [id] }];
  const watermark = (): { unfiled?: string[] } => JSON.parse(readFileSync(join(dir, '.sbrain/watermarks.json'), 'utf8')).root;
  const toCheck = (): string[] => (readFileSync(join(dir, 'MEMORY.md'), 'utf8').split('## To check')[1] ?? '').split('\n')
    .filter((l) => l.startsWith('- '));

  beforeEach(async () => {
    turns.length = 0;
    first = good;
    repair = () => undefined;
    root = mkdtempSync(join(tmpdir(), 'sbrain-sleep-repair-'));
    dir = join(root, 'knowledge');
    db = await freshDb();
    await seedWorld(db.sql, await loadWorld(DEFAULT_WORLD_DIR));
    await db.sql`UPDATE sources SET activated_at='2026-12-07 10:00Z' WHERE id='sim'`;
    expect(ensureKnowledgeRepo(dir, { projects: [] }).error).toBeNull();
    now = new Date('2026-12-07T17:00:00Z');
    deps = { sql: db.sql, gate: { registry: gateRegistry(), timeZone: zone, now: () => now },
      now: () => now, knowledgeDir: dir, dataDir: root, steps: {
        qreader: { classify: async (e) => reading(e) },
        writer: { draft: async () => { throw new Error('unexpected writer'); } },
        notifier: { deliver: async () => { throw new Error('unexpected delivery'); } },
        agentRun: {
          missionWorkspace: async () => { throw new Error('unexpected mission'); },
          run: async (i) => {
            turns.push(i);
            const cwd = i.cwd!;
            for (const f of existsSync(join(cwd, '.sbrain/sleep')) ? readdirSync(join(cwd, '.sbrain/sleep')).sort() : []) {
              const d = f.replace(/\.jsonl$/, '');
              const id = JSON.parse(readFileSync(join(cwd, '.sbrain/sleep', f), 'utf8').split('\n')[0]!).id as string;
              const entries = i.resume ? repair(d, id) : first(d, id, cwd);
              if (entries) writeFileSync(join(cwd, `.sleep-${d}.json`), JSON.stringify(entries));
            }
            return { text: 'Filed.', engineSessionId: i.resume ?? 'night-session' };
          },
        },
      } };
    for (const d of ['07', '08', '09']) await ingest(`Lunch on the ${d}th`, `2026-12-${d}T11:00:00Z`);
    now = new Date('2026-12-10T02:40:00Z'); // the job of the 8th, postponed: it files the 7th, 8th and 9th
  });
  afterEach(async () => {
    await db.drop();
    rmSync(root, { recursive: true, force: true });
  });

  it('sends a bad report among several back to the same session, which corrects it', async () => {
    first = (d, id) => d === '2026-12-08' ? [{ kind: 'summary', text: 'Day 8.', through: null, evidence: [randomUUID()] },
      { kind: 'observation', text: 'Pasta.', through: 'open', evidence: [id] }] : good(d, id);
    repair = (d, id) => d === '2026-12-08' ? good(d, id) : undefined;
    expect(await curatorStage(deps, { root: 'root', date: '2026-12-08' })).toBe('merged');
    expect(turns.map((t) => t.resume ?? null)).toEqual([null, 'night-session']);
    expect(turns[1]!.prompt).toContain('- .sleep-2026-12-08.json, entry 1: evidence ');
    expect(turns[1]!.prompt).toContain('- .sleep-2026-12-08.json, entry 2: through is "open" on an observation');
    expect(turns[1]!.prompt).toContain('- .sleep-2026-12-08.json: no summary entry with evidence of the day is left');
    expect(turns[1]!.prompt).not.toContain('2026-12-07');
    for (const d of ['2026-12-07', '2026-12-08', '2026-12-09']) expect(readFileSync(join(dir, page(d)), 'utf8')).toContain(`Day ${d}.`);
    expect(watermark().unfiled).toBeUndefined();
    expect(existsSync(join(dir, 'MEMORY.md')) ? toCheck() : []).toEqual([]);
    expect((await curatorRuns(db.sql, 'root')).at(-1)?.manifest).toMatchObject({ repairs: [3, 0], unfiled: [] });
  });

  it('settles what the session never corrects: the other days filed, the bad one pending, all of it under To check', async () => {
    const stray = randomUUID();
    first = (d, id) => d === '2026-12-08' ? [{ kind: 'summary', text: 'Day 8.', through: null, evidence: [stray] }]
      : d === '2026-12-07' ? [...good(d, id), { kind: 'observation', text: 'Parcel pending.', through: 'open', evidence: [id] },
        { kind: 'observation', text: 'Lunch was late.', through: '2026-12-01', evidence: [id, stray] }] : good(d, id);
    expect(await curatorStage(deps, { root: 'root', date: '2026-12-08' })).toBe('merged');
    // One follow-up turn: it did not lower the count, so code settled the rest.
    expect(turns.map((t) => t.resume ?? null)).toEqual([null, 'night-session']);
    expect(existsSync(join(dir, page('2026-12-08')))).toBe(false);
    expect(readFileSync(join(dir, page('2026-12-09')), 'utf8')).toContain('Day 2026-12-09.');
    const seventh = readFileSync(join(dir, page('2026-12-07')), 'utf8');
    expect(seventh).toContain('## situation through open\n- Parcel pending.');
    expect(seventh).toMatch(/## observation through archive\n- Lunch was late\. · evidence [0-9a-f-]{36}\n/);
    expect(seventh).not.toContain(stray);
    expect(watermark().unfiled).toEqual(['2026-12-08']);
    expect(readdirSync(dir).filter((f) => f.startsWith('.sleep-'))).toEqual([]);
    expect(toCheck()).toEqual([
      '- 2026-12-08: code settled the sleep report of 2026-12-07: entry 2: through is "open" on an observation: only a situation stays open'
        + ' (filed as a situation, open until an entry closes it); entry 3: evidence ' + stray + ' is not an id of this day\'s input (dropped);'
        + ' entry 3: through 2026-12-01 is before the day (archived).',
      '- 2026-12-08: code settled the sleep report of 2026-12-08: entry 1: evidence ' + stray + ' is not an id of this day\'s input'
        + ' (left out); no summary entry with evidence of the day is left (the day was not filed; it waits for the next night).',
    ]);
    // The next night takes the 8th again, though its records arrived long before the last journal page.
    turns.length = 0;
    first = good;
    now = new Date('2026-12-11T02:40:00Z');
    expect(await curatorStage(deps, { root: 'root', date: '2026-12-11' })).toBe('merged');
    expect(turns).toHaveLength(1);
    expect(turns[0]!.prompt).toContain('.sleep-2026-12-08.json');
    expect(readFileSync(join(dir, page('2026-12-08')), 'utf8')).toContain('Day 2026-12-08.');
    expect(watermark().unfiled).toBeUndefined();
  });

  it('leaves the problems to code when the follow-up turn itself fails', async () => {
    first = (d, id) => d === '2026-12-08' ? [] : good(d, id);
    repair = () => { throw new Error('resume refused'); };
    expect(await curatorStage(deps, { root: 'root', date: '2026-12-08' })).toBe('merged');
    expect(turns).toHaveLength(2);
    expect(existsSync(join(dir, page('2026-12-08')))).toBe(false);
    expect(existsSync(join(dir, page('2026-12-09')))).toBe(true);
    expect(watermark().unfiled).toEqual(['2026-12-08']);
  });

  it('records the reason of a failed run, which names no memory text', async () => {
    first = (d, id, cwd) => {
      mkdirSync(join(cwd, 'people'), { recursive: true });
      writeFileSync(join(cwd, 'people', 'nobody.md'), '# Nobody\n- A private remark.\n');
      return good(d, id);
    };
    await expect(curatorStage(deps, { root: 'root', date: '2026-12-08' })).rejects.toThrow('person profile missing');
    const [run] = await db.sql<{ error: string }[]>`SELECT error FROM runs WHERE trigger_kind = 'curator' AND status = 'failed'`;
    expect(run?.error).toBe('ReportError: person profile missing its entity binding or cited mention');
  });
});
