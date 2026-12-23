import { randomUUID } from 'node:crypto';
import { mkdirSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { reviewOnce } from '../src/cli/extract.js';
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
import { commitPaths, reindex } from '../src/orch/knowledge.js';
import { situationAt } from '../src/gate/state.js';
import { resolvePeople } from '../src/orch/rebuild-identities.js';
import { buildPack } from '../src/orch/pack.js';
import type { QReadEvent } from '../src/orch/ports.js';
import { sha256 } from '../src/core/hash.js';
import { uuidOf } from '../src/gate/drafts.js';
import { extractPage, extractionPages, replayRecords } from '../src/orch/rebuild-history.js';
import { directory } from '../src/orch/synthesis.js';
import { outputJsonSchema, renderPrompt } from '../src/runner/engine.js';
import { compareRecall, rebuildConfig } from '../src/orch/rebuild-eval.js';
import { pairPath, type Pair } from '../src/orch/relationships.js';
import { rebuild } from '../src/orch/rebuild.js';
import { neonReview } from '../src/orch/neon-review.js';
import { namedProfiles, turnRecall } from '../src/orch/recall.js';
import { createLanePicker } from '../src/llmproxy/picker.js';
import { defaultModels } from '../src/runner/models.js';
import { lastReview, nextMonth, scheduleRetrospective, waitForHistory } from '../src/orch/retrospective.js';
import { pipelineHandlers } from '../src/orch/start.js';
import { DeferJobError, drainJobs } from '../src/orch/jobs.js';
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

it('files a night whose report gives one id, a sentence or nothing where the list of contradicting ids goes', () => {
  const id = randomUUID();
  const other = randomUUID();
  const data = { day, hash: 'test', rows: [{ id, at: new Date(), text: 'lunch', source: 'sim', author: 'me',
    conversation: 'lunch', thread: null }] };
  const state = (against: unknown) => [...result(id), { kind: 'observation', text: 'The parcel is late.', through: null, evidence: [id],
    state: { nature: 'report', subject: 'parcel', against } }];
  expect(renderJournal(data, state(other))).toContain(`"against":["${other}"]`);
  expect(renderJournal(data, state([other, 'the courier said otherwise']))).toContain(`"against":["${other}"]`);
  for (const v of ['the courier said otherwise', null, undefined, 3]) {
    const doc = renderJournal(data, state(v));
    expect(doc).toContain('"subject":"parcel"');
    expect(doc).not.toContain('against');
  }
});

it('carries forward an open situation and retires it on later evidence, without deleting the original', () => {
  const id = randomUUID();
  const data = { day, hash: 'test', rows: [{ id, at: new Date(), text: 'lunch', source: 'sim', author: 'me',
    conversation: 'lunch', thread: null }] };
  const doc = renderJournal(data, result(id));
  expect(doc).toContain('[unverified]');
  expect(() => renderJournal(data, result(randomUUID()))).toThrow('sleep: 2026-12-07: no summary entry with evidence of the day is left');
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

  it('checks redirected profile questions against the merged candidate, keeping both accounts and names', async () => {
    const x = await ingest('I am also called Green', '2026-12-07T09:00:00Z');
    const y = await ingest('I work in the orchard', '2026-12-07T09:01:00Z');
    await db.sql`UPDATE sources SET connector='telegram_user' WHERE id='sim'`;
    const records = await replayRecords(db.sql, true);
    const a = records.find((r) => r.id === x)!.author!, b = randomUUID();
    records.find((r) => r.id === y)!.author = b;
    const first = 'people/a.md', second = 'people/b.md';
    writeFileSync(join(dir, first), 'sbrain-entity: ' + a + '\n# Sam\n\n## Essentials\n- Nickname · evidence ' + x + '\n');
    writeFileSync(join(dir, second), 'sbrain-entity: ' + b + '\n# Green\n\n## Essentials\n- Orchard · evidence ' + y + '\n');
    await commitPaths(dir, ['people'], 'Separate profiles');
    const result = await resolvePeople(dir, new Map(), new Map(), records, '', async (p) => {
      const out = p.schema.parse({ candidates: [{ left: 1, right: 2 }],
        merges: [{ profiles: [1,2], basis: 'self_identification', reason: 'Même personne', evidence: [1,2] }] });
      p.check!(out);
      return out;
    });
    const head = await commitPaths(dir, ['people'], 'Joint profile');
    const config = rebuildConfig.parse({ broadcasts: false, questions: [
      { path: first, question: 'Sam?', expected: ['Orchard'] },
      { path: second, question: 'Green?', expected: ['Nickname'] },
    ] });
    expect((await compareRecall(db.sql, dir, head!, config, now, zone)).passed).toBe(false);
    expect(await compareRecall(db.sql, dir, head!, config, now, zone, result)).toMatchObject({ passed: true, bindings: true, candidate: [{ passed: true },{ passed: true }] });
    expect(await namedProfiles(db.sql, 'personal', 'Green')).toEqual([]);
  });

  it('resumes verified pages into a private worktree and tests named recall without publishing', async () => {
    const id = await ingest('Sam planted crocuses', '2026-12-07T09:00:00Z');
    await ingest('Ignored channel', '2026-12-07T09:01:00Z');
    await db.sql`UPDATE sources SET connector='telegram_user' WHERE id='sim'`;
    await db.sql`UPDATE event_stages SET result=jsonb_set(result,'{conversation,type}',
      CASE WHEN event_id=${id} THEN '"user"'::jsonb ELSE '"channel"'::jsonb END) WHERE stage='normalize'`;
    await db.sql`DELETE FROM jobs WHERE task IN ('normalize','route')`;
    const folder = join(root, 'rebuild');
    mkdirSync(folder);
    const checks = { broadcasts: false, questions: [{ question: 'Remember Sam?', path: 'people/sam.md', expected: ['crocus'] }] };
    writeFileSync(join(folder, 'checks.json'), JSON.stringify(checks));
    deps.picker = createLanePicker({ sql: db.sql, lanes: { claude: [], codex: [], gemini: null,
      geminiPlan: { account: 'default' } }, models: defaultModels() });
    let calls = 0;
    deps.steps.extract = { name: 'fixture', async run(spec, auth) {
      expect(auth.lane).toBe('gemini-plan');
      expect(auth.target?.thinking).toBe(spec.route === 'absorb' ? 'high' : 'xhigh');
      calls++;
      const { transcript, candidates, endMarker } = spec.input as { transcript?: unknown[]; candidates?: unknown[]; endMarker: string };
      expect(spec.system).toContain('natural French');
      expect(spec.system).toContain('quotes verbatim');
      const fact = { text: 'Sam a planté des crocus.', inferred: false, evidence: [1] };
      if (transcript) {
        expect(transcript).toHaveLength(1);
        return { output: spec.output.parse({ endMarker, observations: [{ ...fact, topic: 'Jardin', subject: 'Sam', account: 0 }] }) };
      }
      if (candidates) return { output: spec.output.parse({ endMarker: calls === 2 ? 'missing' : endMarker,
        memories: [{ ...fact, subject: 1, heading: 'Essentials' }] }) };
      return { output: spec.output.parse({ endMarker, findings: [{ ...fact, section: 'topic', title: 'Garden', people: [] }] }) };
    } };
    const run = () => rebuild(deps, new AbortController().signal);
    await expect(run()).rejects.toThrow('incomplete relationships input');
    writeFileSync(join(folder, 'checks.json'), JSON.stringify({ ...checks, requiredSources: ['mail'] }));
    expect(await run()).toBe(75);
    expect(calls).toBe(2);
    // Simulate an interrupted pre-D-404 run. Only the prompt and observation language differ.
    const [page] = extractionPages(await replayRecords(db.sql, false), await directory(db.sql, []),
      readFileSync(join(dir, 'USER.md'), 'utf8'));
    await extractPage(page!, async ({ phase, route, legacyExtractionSystem, input, schema }) => {
      expect(legacyExtractionSystem).not.toContain('natural French');
      const old = uuidOf(sha256(JSON.stringify(['rebuild-v1', phase, route, legacyExtractionSystem, input, outputJsonSchema(schema)])));
      const output = { observations: [{ text: 'Planted crocuses', topic: 'Garden', subject: 'Sam', account: 0, evidence: [1] }] };
      const updated = await db.sql`UPDATE runs SET trigger_ref=${old}, output=${db.sql.json(output)},
        context_manifest='{"rebuild":"extraction"}' WHERE context_manifest->>'rebuild'='extraction' AND status='ok'`;
      expect(updated.count).toBe(1);
      return schema.parse(output);
    });
    writeFileSync(join(folder, 'checks.json'), JSON.stringify(checks));
    expect(await run()).toBe(0);
    expect(calls).toBe(4);
    const report = () => JSON.parse(readFileSync(join(folder, 'status.json'), 'utf8'));
    expect(report().scores.baseline[0].passed).toBe(false);
    expect(report().scores.candidate[0].passed).toBe(true);
    const profile = readFileSync(join(report().wt, 'people/sam.md'), 'utf8');
    expect(profile).toContain('sbrain-mention: ' + id);
    expect(profile).toContain('Sam a planté des crocus.');
    expect(profile).not.toContain('Planted crocuses');
    expect(existsSync(join(folder, report().base + '.bundle'))).toBe(true);
    expect(existsSync(join(dir, 'people/sam.md'))).toBe(false);
    expect(await namedProfiles(db.sql, 'personal', 'Sam')).toEqual([]);
    checks.questions[0]!.expected = ['tulips'];
    writeFileSync(join(folder, 'checks.json'), JSON.stringify(checks));
    expect(await run()).toBe(1);
    expect(report().phase).toBe('compare');
    expect(calls).toBe(4);
  });

  it('partitions oversized shared files and draft merges, checking every ending', async () => {
    mkdirSync(join(dir, '.sbrain'), { recursive: true });
    writeFileSync(join(dir, 'STYLE.md'), 'y'.repeat(205000));
    writeFileSync(join(dir, '.sbrain/review.json'), JSON.stringify({ sources: [], journals: [], dialogues: [] }));
    const ids = [randomUUID(),randomUUID()];
    writeFileSync(join(dir, '.sbrain/observations.jsonl'), ids.map((id) => JSON.stringify({
      topic: 'Garden', text: 'a'.repeat(90000), source: 'sim', evidence: [{ id, author: 'owner', at: now.toISOString() }],
    })).join('\n'));
    let pages = 0;
    let merges = 0;
    await neonReview(dir, new Map(), { name: 'fixture', async run(spec) {
      expect(spec.system).toContain('natural French');
      expect(Buffer.byteLength(renderPrompt(spec.input, null))).toBeLessThanOrEqual(160000);
      const { files, observations, drafts, endMarker } = spec.input as { files?: unknown[]; observations?: [number][];
        drafts?: unknown[]; endMarker: string };
      if (files) { pages++; return { output: spec.output.parse({ endMarker, summary: 'Gardeners' }) }; }
      if (drafts) merges++;
      const item = { section: 'now', title: '', inferred: false, people: [], text: drafts ? 'Consensus' : 'x'.repeat(90000),
        evidence: drafts ? drafts.map((_,i) => i + 1) : [observations![0]![0]] };
      return { output: spec.output.parse({ findings: [item], endMarker }) };
    } }, { lane: 'gemini-plan', target: { provider: 'google', model: 'gemini-4-neon' }, sessionId: randomUUID(), sessionToken: 'test' });
    expect(pages).toBeGreaterThan(1);
    expect(merges).toBe(3);
    expect(readFileSync(join(dir, 'MEMORY.md'), 'utf8')).toContain(ids.join(' '));
  });

  it('verifies each part and maps cross-part findings through to original events', async () => {
    const ids = [randomUUID(), randomUUID()];
    mkdirSync(join(dir, '.sbrain'), { recursive: true });
    writeFileSync(join(dir, '.sbrain/review.json'), JSON.stringify({ sources: [], journals: [], dialogues: [] }));
    writeFileSync(join(dir, '.sbrain/observations.jsonl'), ids.map((id) => JSON.stringify({
      topic: 'Garden', text: 'a'.repeat(90000), source: 'sim', evidence: [{ id, author: 'owner', at: now.toISOString() }],
    })).join('\n'));
    let omitEnd = true;
    const run = () => neonReview(dir, new Map(), { name: 'fixture', async run(spec) {
      const { observations, drafts, endMarker } = spec.input as { observations?: [number][]; drafts?: unknown[]; endMarker: string };
      const item = { section: 'now', title: '', inferred: false, people: [], text: 'Garden plans changed',
        evidence: drafts ? [1, 2] : [observations![0]![0]] };
      if (drafts) expect(drafts).toHaveLength(2);
      return { output: spec.output.parse({ findings: [item], endMarker: omitEnd && drafts ? 'missing' : endMarker }) };
    } }, { lane: 'gemini-plan', target: { provider: 'google', model: 'gemini-4-neon' }, sessionId: randomUUID(), sessionToken: 'test' });
    await expect(run()).rejects.toThrow('incomplete final review input');
    expect(existsSync(join(dir, '.retrospective.json'))).toBe(false);
    omitEnd = false;
    await run();
    expect(readFileSync(join(dir, 'MEMORY.md'), 'utf8')).toContain(ids.join(' '));
  });

  it('reviews only the initial job on Neon and publishes verified findings exactly once', async () => {
    const id = await ingest('Garden meetings moved to Mondays', '2026-12-07T09:00:00Z');
    deps.steps.agentRun = {
      missionWorkspace: async () => { throw new Error('unexpected mission'); },
      run: async () => ({ text: JSON.stringify({ report: 'observed', asks: [], commitments: [],
        observations: [{ topic: 'garden', text: 'Meet on Mondays', evidence: [id] }] }), engineSessionId: null }),
    };
    const { absorb } = pipelineHandlers(deps);
    await drainJobs(db.sql, { handlers: { absorb: absorb! } });
    delete deps.steps.agentRun;
    await db.sql`INSERT INTO jobs(task, job_key, payload) VALUES ('curator','older','{}')`;
    await scheduleRetrospective(db.sql, day);
    deps.picker = createLanePicker({ sql: db.sql, lanes: { claude: [], codex: [], gemini: null,
      geminiPlan: { account: 'default' } }, models: defaultModels() });
    let calls = 0;
    deps.steps.initialReview = { name: 'fixture', async run(spec, auth) {
      expect(auth.lane).toBe('gemini-plan');
      expect(auth.target).toMatchObject({ model: 'gemini-4-neon', thinking: 'xhigh' });
      const { observations } = spec.input as { observations: [number, string, string, string, number[]][] };
      expect(observations).toHaveLength(1);
      const item = { section: 'now', text: 'Garden meetings on Mondays', title: '', inferred: false,
        people: [], evidence: [++calls === 1 ? 80 : 1] };
      return { output: spec.output.parse({ endMarker: (spec.input as { endMarker: string }).endMarker, findings: [item, { ...item, section: 'person',
        people: observations[0]![4], title: 'Alex' }, { ...item, section: 'person', title: 'Sam', text: 'Sam co-founded the garden.' },
        { ...item, section: 'person', title: 'Alex', text: 'Ambiguous namesake.' }, { ...item, section: 'topic', title: 'Garden', inferred: true }] }) };
    } };
    await expect(curatorStage(deps, { root: 'root', date: day, retrospective: 'initial' })).rejects.toThrow('unknown review citation');
    expect(await lastReview(dir, 'HEAD')).toBeUndefined();
    expect(await reviewOnce(deps)).toBe(0);
    expect(await reviewOnce(deps)).toBe(0);
    expect(calls).toBe(2);
    const mention = readFileSync(join(dir, 'people/sam.md'), 'utf8');
    expect(mention).toContain(`sbrain-mention: ${id}\n# Sam`);
    expect(mention).not.toContain('sbrain-entity:');
    const named = await namedProfiles(db.sql, 'synthetic', 'Do you remember Sám?');
    expect(named.map((p) => p.path)).toEqual(['people/sam.md']);
    expect(named[0]?.text).toContain('co-founded');
    expect(await namedProfiles(db.sql, 'synthetic', 'Same garden?')).toEqual([]);
    await db.sql`UPDATE knowledge_files SET text='# Sam (Sammy)\nsbrain-alias: Sam Lane (Sparrow)' WHERE path='people/sam.md' AND section=0`;
    for (const question of ['Sam?', 'Sammy?', 'Sam (Sammy)?', 'Sam Lane?', 'Sparrow?']) {
      expect((await namedProfiles(db.sql, 'synthetic', question)).map((p) => p.path)).toEqual(['people/sam.md']);
    }
    await db.sql`UPDATE knowledge_files SET text='# Sam' WHERE path LIKE 'people/%' AND section=0`;
    expect(await namedProfiles(db.sql, 'synthetic', 'Sam')).toEqual([]);
    expect(existsSync(join(dir, 'people/alex.md'))).toBe(false);
    expect(await db.sql`SELECT job_key FROM jobs WHERE task='curator' AND status='queued'`).toEqual([{ job_key: 'older' }]);
    expect(readFileSync(join(dir, 'MEMORY.md'), 'utf8')).toContain('Garden meetings on Mondays');
    expect(readFileSync(join(dir, 'topics/garden.md'), 'utf8')).toContain('[unverified]');
    expect(readFileSync(join(dir, 'archive/retrospectives/initial.md'), 'utf8')).toContain(id);
    expect(existsSync(join(dir, '.sbrain/review.json'))).toBe(false);
  });

  it('reserves observations until the archive finishes, then routes synthesis to GPT and catches up months once', async () => {
    const old = await ingest('Old choice', '2026-12-07T09:00:00Z');
    const fresh = await ingest('A newer decision', '2026-12-07T12:00:00Z');
    const job = { root: 'root', date: day, retrospective: 'initial' as const };
    const plan = await scheduleRetrospective(db.sql, day, true);
    expect(plan).toMatchObject({ status: 'planned', revisit: 1 });
    expect(await db.sql`SELECT 1 FROM event_stages WHERE stage='retrospective_input'`).toEqual([]);
    expect(await scheduleRetrospective(db.sql, day)).toMatchObject({ status: 'queued', revisit: 1 });
    expect((await scheduleRetrospective(db.sql, day)).revisit).toBe(0);
    const calls: string[] = [];
    let invalid = true;
    deps.steps.agentRun = {
      missionWorkspace: async () => { throw new Error('unexpected mission'); },
      run: async (i) => {
        if (!i.resume) expect(i.prompt).toContain('natural French');
        if (i.purpose === 'absorb') {
          const revisit = i.prompt.includes('Retrospective replay');
          const id = revisit ? fresh : old;
          calls.push(revisit ? 'replay' : 'history');
          return { text: JSON.stringify({ report: 'observed', asks: [],
            commitments: revisit ? [{ event: fresh, side: 'me', text: 'do not create', due_text: null }] : [],
            observations: [{ topic: 'garden', text: revisit ? 'Changed direction' : 'Early idea', evidence: [id] }] }),
            engineSessionId: null };
        }
        expect(i.codex?.account).toBe('main');
        expect(i.model?.effort).toBe('high');
        const meta = JSON.parse(readFileSync(join(i.cwd!, '.sbrain/review.json'), 'utf8'));
        calls.push(meta.period);
        const facts = readFileSync(join(i.cwd!, '.sbrain/observations.jsonl'), 'utf8');
        if (meta.period === 'initial') {
          expect(facts).toContain(old);
          expect(facts).toContain(fresh);
          if (!i.resume) expect(i.prompt).toContain('ChatGPT');
        } else expect(facts).toBe('');
        // An unknown citation the follow-up turn corrects once told (D-442).
        if (i.resume) {
          expect(i.prompt).toContain('- .retrospective.json, entry 1: evidence ');
          invalid = false;
        }
        writeFileSync(join(i.cwd!, '.retrospective.json'), JSON.stringify({ findings: [
          { text: 'Shifted focus', evidence: [old, invalid ? randomUUID() : fresh], inferred: true },
        ] }));
        return { text: 'Reviewed.', engineSessionId: 'review' };
      },
    };
    await expect(curatorStage(deps, job)).rejects.toBeInstanceOf(DeferJobError);
    await expect(curatorStage(deps, { root: 'root', date: day })).rejects.toBeInstanceOf(DeferJobError);
    expect(calls).toEqual([]);
    const { absorb } = pipelineHandlers(deps);
    await drainJobs(db.sql, { handlers: { absorb: absorb! } });
    expect(calls.sort()).toEqual(['history', 'replay']);
    expect(await db.sql`SELECT 1 FROM commitments WHERE source_event=${fresh}`).toEqual([]);
    expect(await db.sql`SELECT event_id FROM event_stages WHERE stage='retrospective_read'`).toEqual([{ event_id: fresh }]);
    await db.sql`INSERT INTO plan_windows (lane, account, provider, window_name, status, utilization, resets_at, observed_at)
      VALUES ('codex','main','openai','7d','allowed',0.1, now() + interval '1 day',now())`;
    deps.picker = createLanePicker({ sql: db.sql, lanes: { claude: [], codex: [{ account: 'main' }], gemini: null },
      models: defaultModels() });
    expect(await curatorStage(deps, job)).toBe('merged');
    expect(invalid).toBe(false);
    const { curator } = pipelineHandlers(deps);
    await drainJobs(db.sql, { handlers: { curator: curator! } });
    expect(await lastReview(dir, 'HEAD')).toEqual({ period: 'initial', date: day });
    expect(await curatorStage(deps, job)).toBe('nothing');
    const report = 'archive/retrospectives/initial.md';
    expect(readFileSync(join(dir, report), 'utf8')).toContain('[unverified] Shifted focus');
    expect(existsSync(join(dir, '.sbrain/review.json'))).toBe(false);
    expect((await memoryGetFile(db.sql, null, report + '#0'))?.text).toContain(fresh);
    expect((await scheduleRetrospective(db.sql, day)).status).toBe('done');
    now = new Date('2027-01-03T02:45:00Z');
    expect(await curatorTick(deps)).toEqual(['root']);
    expect(await curatorTick(deps)).toEqual([]);
    await drainJobs(db.sql, { handlers: { curator: curator! } });
    expect((await lastReview(dir, 'HEAD'))?.period).toBe('2026-12');
    expect(await curatorTick(deps)).toEqual([]);
    expect(calls.slice(2)).toEqual(['initial','initial','2026-12']);
  });

  it('replays legacy absorption without disturbing the original stage and detects a missing or failed slice', async () => {
    const id = await ingest('Already read before synthesis', '2026-12-07T09:10:00Z');
    const ref = randomUUID();
    await db.sql`INSERT INTO event_stages(event_id,stage,result) VALUES (${id},'absorb',${db.sql.json({ run: ref })})`;
    await db.sql`UPDATE jobs SET status='done' WHERE task='absorb'`;
    expect((await scheduleRetrospective(db.sql, day)).revisit).toBe(1);
    await db.sql`UPDATE jobs SET status='failed' WHERE task='absorb' AND payload ? 'revisit'`;
    await expect(waitForHistory(db.sql)).rejects.toThrow('history incomplete');
    expect(await db.sql`SELECT result FROM event_stages WHERE event_id=${id} AND stage='absorb'`).toEqual([{ result: { run: ref } }]);
    expect(nextMonth({ period: '2026-12', date: day }, '2027-04-10')).toBe('2027-01');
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

  it('files one relationship during sleep, reads it from either profile and scores only the pair', async () => {
    const id = await ingest('Sam and Jo started the club', '2026-12-07T16:00:00Z');
    now = new Date('2026-12-08T02:40:00Z');
    const job = { root: 'root', date: '2026-12-08' };
    const pair: Pair = ['people/jo.md', 'people/sam.md'];
    let invalid = true;
    deps.steps.agentRun = {
      missionWorkspace: async () => { throw new Error('unexpected mission'); },
      run: async (i) => {
        expect(i.prompt).toContain('.relationships.json');
        for (const [j, name] of ['Jo', 'Sam (Sammy)'].entries()) {
          writeFileSync(join(i.cwd!, pair[j]!), 'sbrain-mention: ' + id + '\n# ' + name + '\n- Member · evidence ' + id);
        }
        writeFileSync(join(i.cwd!, '.sleep-2026-12-07.json'), JSON.stringify(result(id)));
        // A citation the follow-up turn corrects once told (D-442).
        if (i.resume) {
          expect(i.prompt).toContain('- .relationships.json, entry 1: evidence ');
          invalid = false;
        }
        writeFileSync(join(i.cwd!, '.relationships.json'), JSON.stringify([
          { pair, kind: 'reported', text: 'Alex reported co-founders.', evidence: [invalid ? randomUUID() : id] },
        ]));
        return { text: 'Filed.', engineSessionId: 'night' };
      },
    };
    expect(await curatorStage(deps, job)).toBe('merged');
    expect(invalid).toBe(false);
    expect(existsSync(join(dir, '.relationships.json'))).toBe(false);
    const file = pairPath(pair);
    for (const text of ['Sammy', 'Jo', 'Sammy and Jo']) {
      const turn = await turnRecall(db.sql, { agentId: 'main', domain: 'synthetic', threadId: randomUUID(),
        messageId: randomUUID(), text, pack: [], clock: { now, zone } });
      expect(turn.ids.some((id) => id.startsWith((text.includes('and') ? 'pair:' : 'pair-preview:') + file))).toBe(true);
      expect(turn.block.match(/co-founders/g)).toHaveLength(1);
    }
    const head = (await memoryGetFile(db.sql, null, file))!.commit;
    const config = rebuildConfig.parse({ broadcasts: false,
      questions: [{ path: pair[0], question: 'Jo?', expected: ['Member'] }],
      relationships: [{ pair, question: 'Jo and Sammy?', expected: ['co-founders'] }] });
    expect((await compareRecall(db.sql, dir, head, config, now, zone)).passed).toBe(true);
    config.relationships[0]!.expected = ['Member'];
    expect((await compareRecall(db.sql, dir, head, config, now, zone)).passed).toBe(false);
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
    // Nothing filed for a day without a summary: it waits, and the owner sees why (D-442).
    expect(await curatorStage(deps, job)).toBe('merged');
    expect(existsSync(join(dir, path))).toBe(false);
    expect(readFileSync(join(dir, 'MEMORY.md'), 'utf8')).toContain('the sleep report of 2026-12-07: entry 1: evidence ');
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
    expect(redactNotes(dir, [evidence!]).changed).toEqual([path]);
    expect(readFileSync(join(dir, path), 'utf8')).not.toContain('Fusilli');
  });

  it('reads a condition the same day, consolidates it overnight, and settles it only on the answer it waited for', async () => {
    const hold = await ingest('Hold the print order until the sponsor approves the artwork.', '2026-12-07T15:00:00Z', 'print');
    const view = (at: Date) => situationAt(db.sql, { about: 'Can we send the print order?', at, scope: null });
    const open = (v: Awaited<ReturnType<typeof view>>) => v.entries.map((e) => [e.mark?.nature, e.status]);
    // Before the night: no entry yet, and the original is already there.
    const evening = await view(now);
    expect(open(evening)).toEqual([]);
    expect(evening.exchanges.flatMap((x) => x.records.map((r) => r.id))).toEqual([hold]);
    const filed = new Map([['2026-12-07', [{ kind: 'summary', text: 'Posters ready.', through: null, evidence: [hold] },
      { kind: 'situation', text: 'The print order is on hold.', through: 'open', evidence: [hold],
        state: { nature: 'condition', subject: 'workshop', by: 'owner', waits: 'the sponsor approves the artwork' } }]]]);
    deps.steps.agentRun = { missionWorkspace: async () => { throw new Error('unexpected mission'); },
      run: async (i) => {
        expect(i.prompt).toContain('Silence settles nothing');
        for (const [d, entries] of filed) {
          if (existsSync(join(i.cwd!, `.sbrain/sleep/${d}.jsonl`))) writeFileSync(join(i.cwd!, `.sleep-${d}.json`), JSON.stringify(entries));
        }
        return { text: 'Filed.', engineSessionId: null };
      } };
    now = new Date('2026-12-08T02:40:00Z');
    expect(await curatorStage(deps, { root: 'root', date: '2026-12-08' })).toBe('merged');
    expect(open(await view(now))).toContainEqual(['condition', 'open']);
    // The next day's answer reaches the question before any consolidation, and closes the entry after it.
    const answer = await ingest('The sponsor approves the artwork.', '2026-12-08T10:00:00Z', 'sponsor');
    now = new Date('2026-12-08T11:00:00Z');
    const midday = await view(now);
    expect(open(midday)).toContainEqual(['condition', 'open']);
    expect(midday.exchanges.flatMap((x) => x.records.map((r) => r.id))).toContain(answer);
    filed.set('2026-12-08', [{ kind: 'summary', text: 'Sponsor answered.', through: null, evidence: [answer] },
      { kind: 'observation', text: 'The sponsor approved the print order artwork.', through: null, evidence: [answer], closes: [hold],
        state: { nature: 'completed', subject: 'workshop' } } as never]);
    now = new Date('2026-12-09T02:40:00Z');
    expect(await curatorStage(deps, { root: 'root', date: '2026-12-09' })).toBe('merged');
    expect((await view(now)).entries.find((e) => e.mark?.waits)).toMatchObject({ status: 'closed', closedBy: { day: '2026-12-08' } });
    expect((await view(new Date('2026-12-08T09:00:00Z'))).entries.find((e) => e.mark?.waits)).toMatchObject({ status: 'open' });
    // The answer is erased: the line goes, and the condition is open again.
    expect(redactNotes(dir, [answer]).changed).toEqual(['journal/2026/2026-12-08.md']);
    await commitPaths(dir, ['journal/2026/2026-12-08.md'], 'Forget');
    await reindex(db.sql, dir);
    expect((await view(now)).entries.find((e) => e.mark?.waits)).toMatchObject({ status: 'open', closedBy: null });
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
