// The absorb pass (plan step 4b commit 20, H3–H5, answer A12; D-349): a conversation's history, routed `absorb` by the
// route stage (D-348), is read into knowledge/ by a memory job of agent `curator` in a worktree of its own, a slice at a
// time and oldest first; a slice produces candidates; the commitments it reports are inserted once; an ask the
// owner answered later is dropped, a recent unanswered one goes to the first brief after the pass; nothing is Q-read,
// proposed or executed. A scripted session (a fake AgentRunPort editing files), a real repository, a live database.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { archiveParts, splitText } from '../src/orch/archive-input.js';
import { DEFAULT_WORLD_DIR } from '../src/cli/sim.js';
import { simSay } from '../src/conn/sim.js';
import type { JsonObject } from '../src/core/hash.js';
import { m0Registry } from '../src/gate/actions.js';
import type { GateDeps } from '../src/gate/gateway.js';
import { ensureKnowledgeRepo } from '../src/harness/knowledge.js';
import { backgroundSystemAppend } from '../src/harness/prompt.js';
import { drainExtraction } from '../src/cli/extract.js';
import { createLanePicker } from '../src/llmproxy/picker.js';
import { defaultModels } from '../src/runner/models.js';
import { runAbsorb } from '../src/cli/absorb.js';
import { controlLevel } from '../src/gate/halt.js';
import { ABSORB_SCHEMA, absorbEndStage, absorbKey, absorbRuns, absorbStage, migrateQueuedQreads, parseAbsorbResult,
  type AbsorbJob } from '../src/orch/absorb.js';
import { claimableTasks } from '../src/orch/control.js';
import { selectBrief } from '../src/orch/brief.js';
import { DeferJobError, drainJobs } from '../src/orch/jobs.js';
import type { AgentRunInput, AgentRunPort } from '../src/orch/ports.js';
import { BACKGROUND_TASKS, pipelineHandlers } from '../src/orch/start.js';
import type { OrchDeps } from '../src/orch/support.js';
import { loadWorld, seedWorld } from '../src/orch/world.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const git = (dir: string, ...args: string[]): string => {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};

describe('the absorb pass, pure parts', () => {
  it('reads the session\'s last message as its result, also inside prose; an unreadable one reports nothing', () => {
    const r = { report: 'people/alex.md', commitments: [{ event: 'e1', side: 'me', text: 'Review it', due_text: null }], asks: [] };
    expect(parseAbsorbResult(`Done.\n${JSON.stringify(r)}`)).toEqual(r);
    expect(parseAbsorbResult('no json here')).toEqual({ report: 'no json here', commitments: [], asks: [] });
    expect(ABSORB_SCHEMA).toMatchObject({ type: 'object', required: ['report', 'commitments', 'asks', 'observations'] });
  });

  it('is a memory job: its session is told of the memory files and tools, not of the tools that send (A12)', () => {
    const s = backgroundSystemAppend({ agentId: 'curator', charter: '# Curator', workdir: '/w', purpose: 'absorb' });
    expect(s).toContain('This is the absorb pass');
    expect(s).toContain('memory_search, memory_get and memory_state');
    expect(s).not.toContain('message_send');
    expect(s).not.toContain('notify_owner');
    expect(BACKGROUND_TASKS).toContain('absorb');
  });
});

it('partitions encoded archive records without dropping text or breaking surrogate pairs', () => {
  const rows = [{ text: 'début' }, { text: '🪴'.repeat(90_000) }, { text: 'fin' }];
  const parts = archiveParts(rows, (part) => ({ part }), splitText);
  expect(parts.length).toBeGreaterThan(3);
  expect(parts.flat().map((r) => r.text).join('')).toBe(rows.map((r) => r.text).join(''));
  expect(parts.flat().every((r) => !/[\ud800-\udfff]/u.test(r.text))).toBe(true);
});

describe.skipIf(!TEST_DB_URL)('the absorb pass (live database, real repository)', () => {
  let db: FreshDb;
  const tmp = mkdtempSync(join(tmpdir(), 'sbrain-absorb-'));
  let n = 0;
  let dir = '';
  let dataDir = '';
  /** The sim source's activation; every message below is from before it. */
  const ACT = new Date('2026-11-01T09:00:00Z');
  const ago = (days: number): Date => new Date(ACT.getTime() - days * 86_400_000);
  const gate: GateDeps = { registry: m0Registry(), timeZone: 'Europe/Paris', now: () => ACT };
  const runs: AgentRunInput[] = [];
  let script: (i: AgentRunInput) => Promise<string> = async () => JSON.stringify({ observations: [], report: 'Nothing.', commitments: [], asks: [] });
  let deps: OrchDeps;

  const port: AgentRunPort = {
    run: async (i) => {
      runs.push(i);
      return { text: await script(i), engineSessionId: null };
    },
    missionWorkspace: async () => { throw new Error('no missions here'); },
  };
  const transcriptOf = (i: AgentRunInput): string => readFileSync(/ in (\S+transcript\.md)/.exec(i.prompt)?.[1] ?? '', 'utf8');
  /** The event ids of a transcript, in order. */
  const eventsIn = (t: string): string[] => [...t.matchAll(/· event ([0-9a-f-]{36})$/gm)].map((m) => m[1] ?? '');
  const say = async (as: string, text: string, at: Date, thread: string | null = null): Promise<{ sim: string; event: string }> => {
    const s = await simSay(db.sql, { as, channel: 'runtime', text, at, thread });
    await route();
    const [e] = await db.sql<{ id: string }[]>`SELECT e.id::text FROM events e JOIN raw_inbound r ON r.id = e.raw_id WHERE r.external_id = ${s.id}`;
    return { sim: s.id, event: e?.id ?? '' };
  };
  /** Normalize and route only: the absorb job is run by hand. */
  const route = async (): Promise<void> => {
    const all = pipelineHandlers(deps);
    if (!all.normalize || !all.route) throw new Error('no pipeline handlers');
    await drainJobs(db.sql, { handlers: { normalize: all.normalize, route: all.route }, backoffMs: () => 0 });
  };
  const job = (): AbsorbJob => ({ source: 'sim', conversation: convKey });
  let convKey = '';
  const keyOf = async (event: string): Promise<string> => (await db.sql<{ key: string }[]>`
    SELECT result->'conversation'->>'key' AS key FROM event_stages WHERE event_id = ${event} AND stage = 'normalize'`)[0]?.key ?? '';

  beforeAll(async () => {
    db = await freshDb();
    await seedWorld(db.sql, await loadWorld(DEFAULT_WORLD_DIR));
    await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
  });
  afterAll(async () => {
    await db.drop();
    rmSync(tmp, { recursive: true, force: true });
  });
  beforeEach(async () => {
    n += 1;
    dir = join(tmp, `k${n}`, 'knowledge');
    dataDir = join(tmp, `k${n}`, 'data');
    expect(ensureKnowledgeRepo(dir).error).toBeNull();
    runs.length = 0;
    script = async () => JSON.stringify({ observations: [], report: 'Nothing.', commitments: [], asks: [] });
    deps = { sql: db.sql, gate, now: () => ACT, knowledgeDir: dir, dataDir, steps: { agentRun: port } as never };
    await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
    await db.sql`UPDATE sources SET activated_at = ${ACT} WHERE id = 'sim'`;
    // Each test starts with no history: earlier tests' events are absorbed already (stage), their jobs gone.
    await db.sql`INSERT INTO event_stages (event_id, stage, result) SELECT id, s, '{}' FROM events, unnest(ARRAY['absorb', 'absorb_style']) s
                 ON CONFLICT DO NOTHING`;
    await db.sql`DELETE FROM jobs`;
    await db.sql`DELETE FROM runs WHERE agent_id = 'curator'`;
  });

  it('extracts inline on the Google plan, maps citations back to UUIDs and leaves other work alone', async () => {
    const m = await say('alex', 'Use the shared Tuesday report', ago(55));
    convKey = await keyOf(m.event);
    await db.sql`INSERT INTO jobs(task, payload) VALUES ('curator', '{}')`;
    deps.picker = createLanePicker({ sql: db.sql, models: defaultModels(),
      lanes: { claude: [], codex: [], gemini: null, geminiPlan: { account: 'default' } } });
    let calls = 0;
    deps.steps.extract = { name: 'fixture', async run(spec, auth) {
      expect(auth.lane).toBe('gemini-plan');
      expect(auth.target).toMatchObject({ model: 'gemini-4-neon', thinking: 'high' });
      expect(spec.route).toBe('absorb');
      expect(spec.input).toMatchObject({ transcript: expect.stringContaining('event e1') });
      const event = ++calls === 2 ? 'e99' : 'e1';
      const endMarker = calls === 1 ? 'MISSING' : (spec.input as { endMarker: string }).endMarker;
      return { output: spec.output.parse({ endMarker, report: 'Saved', commitments: [], asks: [{ event, text: 'Use report' }],
        observations: [{ topic: 'reports', text: 'Tuesday report', evidence: [event] }] }) };
    } };
    await expect(absorbStage(deps, job(), null)).rejects.toThrow('incomplete extraction input');
    await expect(absorbStage(deps, job(), null)).rejects.toThrow('outside its slice');
    expect(await db.sql`SELECT 1 FROM event_stages WHERE event_id=${m.event} AND stage='absorb'`).toEqual([]);
    expect(await drainExtraction(deps, new AbortController().signal)).toBe(0);
    expect(runs).toHaveLength(0);
    expect(calls).toBe(3);
    const [row] = await db.sql`SELECT engine, model, output->>'text' AS text FROM runs WHERE status='ok' AND trigger_kind='absorb'`;
    expect(row).toMatchObject({ engine: 'gemini-plan', model: 'gemini-4-neon' });
    expect(JSON.parse(row?.['text'])).toMatchObject({ asks: [{ event: m.event }], observations: [{ evidence: [m.event] }] });
    expect(await db.sql`SELECT task FROM jobs WHERE status='queued'`).toEqual([{ task: 'curator' }]);
    expect(git(dir, 'grep', '-l', m.event, 'HEAD', '--', '.observations/')).toContain('.jsonl');
  });

  it('absorbs a conversation oldest first: observations, commitments once, asks kept by SQL, nothing triaged or sent', async () => {
    const bob = await say('bob', 'Can you sign the audit scope?', ago(60));
    const alex = await say('alex', 'Can you review the strategy doc by Friday?', ago(10));
    const own = await say('me', 'Sure, I will review it by Friday.', ago(9), alex.sim);
    const sam = await say('sam', 'Could you send me the staging credentials?', ago(5));
    convKey = await keyOf(alex.event);
    const routes = await db.sql<{ next: string }[]>`
      SELECT result->>'next' AS next FROM event_stages WHERE stage = 'route' AND event_id = ANY(${[bob.event, alex.event, own.event, sam.event]}::uuid[])`;
    expect(routes.map((r) => r.next)).toEqual(['absorb', 'absorb', 'absorb', 'absorb']);
    expect(await db.sql`SELECT payload, job_key FROM jobs WHERE task = 'absorb' AND status = 'queued'`)
      .toEqual([{ payload: { source: 'sim', conversation: convKey }, job_key: `absorb:sim:${convKey}` }]);

    script = async (i) => {
      expect(i.agentId).toBe('curator');
      expect(i.purpose).toBe('absorb');
      expect(i.outputSchema).toBe(ABSORB_SCHEMA);
      expect(i.cwd?.startsWith(join(dataDir, 'absorb'))).toBe(true);
      const t = transcriptOf(i);
      expect(eventsIn(t)).toEqual([bob.event, alex.event, own.event, sam.event]); // oldest first
      expect(t).toContain('· the owner · event');
      expect(i.prompt).toContain('Edit no files');
      for (const name of ['alex', 'sam', 'bob']) {
        expect(existsSync(join(i.cwd ?? '', 'people', name + '.md'))).toBe(false);
      }
      i.onEvent?.({ kind: 'tool_call', name: 'Edit', paths: [] });
      return JSON.stringify({ report: 'Who Alex is.',
        observations: [{ topic: 'Runtime', text: 'Runtime PM; sends strategy docs for review.', evidence: [alex.event] }],
        commitments: [{ event: own.event, side: 'me', text: 'Review the strategy doc', due_text: 'by Friday' },
          { event: 'not-in-the-slice', side: 'me', text: 'Ignored', due_text: null }],
        asks: [{ event: bob.event, text: 'Sign the audit scope' }, { event: alex.event, text: 'Review the strategy doc' },
          { event: sam.event, text: 'Send the staging credentials' }] });
    };
    expect(await absorbStage(deps, job(), null)).toBe('absorbed');
    expect(runs).toHaveLength(1);

    // Merged once, the watermark naming the run in the merge commit; the worktree, branch and transcript gone.
    const key = absorbKey(job());
    const [run] = await absorbRuns(db.sql, key);
    expect(run).toMatchObject({ status: 'ok', manifest: { key, events: [bob.event, alex.event, own.event, sam.event], stored: true,
      tools: { Edit: 1 } } });
    expect(git(dir, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ')).toHaveLength(3);
    expect(JSON.parse(git(dir, 'show', 'HEAD:.sbrain/watermarks.json'))[key]).toMatchObject({ run: run?.ref, events: 4, last: sam.event });
    expect(git(dir, 'show', 'HEAD:.observations/' + run?.ref + '.jsonl')).toContain('Runtime PM');
    expect(existsSync(join(dir, 'people/alex.md'))).toBe(false);
    expect(existsSync(join(dir, 'people/bob.md'))).toBe(false);
    expect(git(dir, 'branch', '--list', 'absorb/*')).toBe('');
    expect(existsSync(join(dataDir, 'absorb'))).toBe(true);
    expect(spawnSync('ls', [join(dataDir, 'absorb')], { encoding: 'utf8' }).stdout.trim()).toBe('');
    expect(await db.sql`SELECT 1 FROM knowledge_files WHERE path = 'people/alex.md' OR path LIKE '.observations/%'`).toHaveLength(0);

    // The commitment of a message of the slice, once; the asks: Alex's answered later by the owner (dropped), Sam's
    // recent (the brief), Bob's older than the window (memory only).
    expect(await db.sql`SELECT side, text, dated, source_event::text, status FROM commitments WHERE source_event IS NOT NULL`)
      .toEqual([{ side: 'me', text: 'Review the strategy doc', dated: true, source_event: own.event, status: 'open' }]);
    const stages = await db.sql<{ event: string; asks: JsonObject[] }[]>`
      SELECT event_id::text AS event, result->'asks' AS asks FROM event_stages
      WHERE stage = 'absorb' AND event_id = ANY(${[bob.event, alex.event, own.event, sam.event]}::uuid[])`;
    const asks = Object.fromEntries(stages.map((s) => [s.event, s.asks]));
    expect(Object.keys(asks)).toHaveLength(4);
    expect(asks[alex.event]).toEqual([]);
    expect(asks[sam.event]).toEqual([{ index: 0, text: 'Send the staging credentials', triage: 'brief', reason: 'unanswered' }]);
    expect(asks[bob.event]).toEqual([{ index: 0, text: 'Sign the audit scope', triage: 'memory', reason: 'unanswered' }]);

    // Nothing from history is Q-read, handled, proposed or executed (acceptance 17).
    expect(await db.sql`SELECT task FROM jobs WHERE task IN ('qread', 'inbound')`).toEqual([]);
    expect(await db.sql`SELECT 1 FROM proposals`).toEqual([]);
    expect(await db.sql`SELECT 1 FROM executions`).toEqual([]);

    // While a job of the source is pending (here its STYLE.md pass), the brief does not list the asks yet.
    const marks = { date: '2026-11-01', timeZone: 'Europe/Paris', now: ACT, since: ago(1), sinceDb: ago(1) };
    await db.sql`UPDATE jobs SET status = 'done' WHERE task = 'absorb' AND payload ? 'conversation'`;
    expect((await selectBrief(db.sql, marks)).asks).toEqual([]);

    // The owner's own message waits for the source's STYLE.md pass, enqueued when the conversation was done.
    expect(await db.sql`SELECT payload, job_key FROM jobs WHERE task = 'absorb' AND status = 'queued'`)
      .toEqual([{ payload: { source: 'sim', style: true }, job_key: 'absorb:sim:style' }]);

    // A rerun is a no-op: no session, no second commitment.
    expect(await absorbStage(deps, job(), null)).toBe('nothing');
    expect(runs).toHaveLength(1);

    // A restart after the merge, before the store (orch.absorb.after_merge): the watermark names the run, so no
    // session and no second merge; the store runs once more and inserts nothing twice.
    await db.sql`DELETE FROM event_stages WHERE stage = 'absorb' AND event_id = ANY(${[bob.event, alex.event, own.event, sam.event]}::uuid[])`;
    await db.sql`UPDATE runs SET context_manifest = context_manifest - 'stored' WHERE trigger_kind = 'absorb'`;
    const head = git(dir, 'rev-parse', 'HEAD');
    expect(await absorbStage(deps, job(), null)).toBe('absorbed');
    expect(runs).toHaveLength(1);
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(head);
    expect(await db.sql`SELECT 1 FROM commitments WHERE source_event IS NOT NULL`).toHaveLength(1);
    expect(await db.sql`SELECT 1 FROM event_stages WHERE stage = 'absorb' AND event_id = ANY(${[bob.event, alex.event, own.event, sam.event]}::uuid[])`)
      .toHaveLength(4);

    // The STYLE.md pass: the owner's own messages only; only STYLE.md edited.
    script = async (i) => {
      expect(eventsIn(transcriptOf(i))).toEqual([own.event]);
      expect(i.prompt).toContain('STYLE.md');
      writeFileSync(join(i.cwd ?? '', 'STYLE.md'), `${readFileSync(join(i.cwd ?? '', 'STYLE.md'), 'utf8')}\n- Short, direct replies in English.\n`);
      return JSON.stringify({ observations: [], report: 'STYLE.md', commitments: [], asks: [] });
    };
    await db.sql`DELETE FROM jobs WHERE task = 'absorb' AND payload ? 'conversation'`;
    expect(await absorbStage(deps, { source: 'sim', style: true }, null)).toBe('absorbed');
    expect(git(dir, 'show', 'HEAD:STYLE.md')).not.toContain('- Short, direct replies in English.');
    expect(await db.sql`SELECT 1 FROM event_stages WHERE stage = 'absorb_style' AND event_id = ${own.event}`).toHaveLength(1);

    // The first brief after the pass lists Sam's recent unanswered ask, and only it.
    await db.sql`DELETE FROM jobs WHERE task = 'absorb'`;
    expect((await selectBrief(db.sql, marks)).asks).toEqual([{ eventId: sam.event, askIndex: 0, who: 'Sam',
      text: 'Send the staging credentials', reason: 'unanswered' }]);
  });

  it('a later slice starts where the last one stopped; the job goes back to the queue between them', async () => {
    const said = [];
    for (let k = 0; k < 3; k++) said.push(await say('alex', `history ${k}`, ago(3 - k)));
    convKey = await keyOf(said[0]?.event ?? '');
    const seen: string[][] = [];
    script = async (i) => {
      seen.push(eventsIn(transcriptOf(i)));
      return JSON.stringify({ observations: [], report: 'ok', commitments: [], asks: [] });
    };
    await expect(absorbStage(deps, job(), null, undefined, { slice: 2 })).rejects.toThrow(DeferJobError);
    expect(await absorbStage(deps, job(), null, undefined, { slice: 2 })).toBe('absorbed');
    expect(seen).toEqual([[said[0]?.event, said[1]?.event], [said[2]?.event]]);
    expect(runs[0]?.prompt).toContain('(1 more come in later slices)');
    const key = absorbKey(job());
    const all = await absorbRuns(db.sql, key);
    expect(all.map((r) => r.status)).toEqual(['ok', 'ok']);
    expect(JSON.parse(git(dir, 'show', 'HEAD:.sbrain/watermarks.json'))[key]).toMatchObject({ run: all[1]?.ref, events: 1 });
    expect(git(dir, 'log', '--merges', '--format=%s').split('\n')).toHaveLength(2);
  });

  it('a halt kills the session: nothing is merged; after the resume the slice is read again, once', async () => {
    const s = await say('sam', 'old news', ago(2));
    convKey = await keyOf(s.event);
    const head = git(dir, 'rev-parse', 'HEAD');
    script = async (i) => {
      writeFileSync(join(i.cwd ?? '', 'topics', 'half.md'), '# half-done\n');
      await db.sql`UPDATE system_flags SET value = '{"level": "hard"}' WHERE key = 'halt'`;
      throw new Error('killed by the halt');
    };
    await expect(absorbStage(deps, job(), null)).rejects.toBeInstanceOf(DeferJobError);
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(head);
    expect(await db.sql`SELECT 1 FROM event_stages WHERE stage = 'absorb' AND event_id = ${s.event}`).toEqual([]);
    await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
    script = async (i) => {
      expect(existsSync(join(i.cwd ?? '', 'topics', 'half.md'))).toBe(false); // a fresh worktree
      return JSON.stringify({ observations: [], report: 'ok', commitments: [], asks: [] });
    };
    expect(await absorbStage(deps, job(), null)).toBe('absorbed');
    expect((await absorbRuns(db.sql, absorbKey(job()))).map((r) => r.status)).toEqual(['failed', 'ok']);
    expect(git(dir, 'log', '--merges', '--format=%s').split('\n')).toHaveLength(1);
  });

  it('a message routed while its conversation\'s job runs gets a second job, which waits for the first', async () => {
    const s = await say('alex', 'first', ago(2));
    convKey = await keyOf(s.event);
    const [running] = await db.sql<{ id: string }[]>`UPDATE jobs SET status = 'running', attempts = 1, lease_until = now() + interval '1 hour' WHERE task = 'absorb' RETURNING id::text`;
    await say('alex', 'second', ago(1));
    expect((await db.sql<{ job_key: string; status: string }[]>`SELECT job_key, status FROM jobs WHERE task = 'absorb' ORDER BY job_key`))
      .toEqual([{ job_key: `absorb:sim:${convKey}`, status: 'running' }, { job_key: `absorb:sim:${convKey}:again`, status: 'queued' }]);
    await expect(absorbStage(deps, job(), randomId())).rejects.toThrow(/another job of this conversation runs/);
    expect(await absorbStage(deps, job(), running?.id ?? null)).toBe('absorbed');
    expect(runs).toHaveLength(1);
  });

  // ─────────────── the live-instance migration (plan commit 21, D-350) ───────────────

  /**
   * Messages stored and routed `qread` before activation dates existed, each with its queued Q-read job: `n` messages
   * over `conversations` conversations of the sim source, `at` + `minutes` apart. Returns their event ids.
   */
  const routedForQread = async (tag: string, n: number, conversations: number, at: Date): Promise<string[]> => {
    const rows = await db.sql<{ id: string }[]>`
      INSERT INTO events (source_id, domain, direction, object_key, object_version, occurred_at, text, content_hash, origin, scope)
      SELECT 'sim', s.domain, 'in', ${tag} || '-' || i, 1, ${at}::timestamptz + i * interval '1 minute', 'history ' || i,
             sha256(convert_to(${tag} || i, 'UTF8')), 'external', 'main'
      FROM generate_series(1, ${n}::int) i, sources s WHERE s.id = 'sim'
      RETURNING id::text`;
    const ids = rows.map((r) => r.id);
    await db.sql`
      INSERT INTO event_stages (event_id, stage, result)
      SELECT e.id, 'normalize', jsonb_build_object('conversation', jsonb_build_object('key',
               'sim:' || ${tag} || ':' || (split_part(e.object_key, '-', 2)::int % ${conversations}::int), 'title', 'old chat'))
      FROM events e WHERE e.id = ANY(${ids}::uuid[])`;
    await db.sql`INSERT INTO event_stages (event_id, stage, result) SELECT id, 'route', '{"next": "qread"}' FROM unnest(${ids}::uuid[]) id`;
    await db.sql`INSERT INTO jobs (task, payload, job_key) SELECT 'qread', jsonb_build_object('event_id', id), 'event:' || id || ':qread'
                 FROM unnest(${ids}::uuid[]) id`;
    return ids;
  };

  it('moves 3,100 queued Q-reads of history over 40 conversations to 40 absorb jobs, once; newer messages keep theirs', async () => {
    const old = await routedForQread('mig', 3_100, 40, ago(10));
    const recent = await routedForQread('new', 5, 1, new Date(ACT.getTime() + 60_000));
    const lines: string[] = [];
    const io = { out: (l: string) => lines.push(l), err: (l: string) => lines.push(`ERR ${l}`) };

    // The dry run counts and changes nothing.
    expect(await runAbsorb(['migrate', '--dry-run'], db.sql, io)).toBe(0);
    expect(lines.join('\n')).toContain('dry run: 3100 queued Q-reads of history would move to the absorb pass, over 40 conversations (40 new absorb jobs); 5 Q-reads of newer messages kept');
    expect(await db.sql`SELECT count(*)::int AS n FROM jobs WHERE task = 'qread'`).toEqual([{ n: 3_105 }]);
    expect(await controlLevel(db.sql)).toBe('none');

    const r = await migrateQueuedQreads(db.sql);
    expect(r).toMatchObject({ dryRun: false, activated: [], jobs: 3_100, conversations: 40, enqueued: 40, kept: 5, pause: 'set' });
    const qreads = await db.sql<{ event: string }[]>`SELECT payload->>'event_id' AS event FROM jobs WHERE task = 'qread'`;
    expect(qreads.map((q) => q.event).sort()).toEqual([...recent].sort());
    expect(await db.sql`SELECT count(*)::int AS n FROM jobs WHERE task = 'absorb' AND payload ? 'conversation'`).toEqual([{ n: 40 }]);
    expect(await db.sql`SELECT payload FROM jobs WHERE task = 'absorb' AND payload ? 'end'`).toEqual([{ payload: { end: r.mark } }]);
    expect(await db.sql`SELECT count(*)::int AS n FROM event_stages WHERE stage = 'route' AND result->>'next' = 'absorb'
                        AND event_id = ANY(${old}::uuid[])`).toEqual([{ n: 3_100 }]);
    expect(await controlLevel(db.sql)).toBe('soft');

    // A second run changes nothing: no job, no pause mark, no second end job.
    expect(await migrateQueuedQreads(db.sql)).toMatchObject({ jobs: 0, conversations: 0, enqueued: 0, kept: 5, pause: 'none', mark: null });
    expect(await db.sql`SELECT count(*)::int AS n FROM jobs WHERE task = 'absorb'`).toEqual([{ n: 41 }]);

    lines.length = 0;
    expect(await runAbsorb(['status'], db.sql, io)).toBe(0);
    expect(lines.find((l) => l.startsWith('sim '))).toContain('jobs 40 queued, 0 running, 0 failed');
    expect(lines.at(-1)).toBe(`pause: soft (ends with the absorb pass ${r.mark}); 1 end job pending`);
    await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
  });

  it('under its pause the pass runs and Q-read waits; the pause ends with the last absorb job', async () => {
    const old = await routedForQread('pz', 6, 3, ago(3));
    const recent = await routedForQread('pn', 1, 1, new Date(ACT.getTime() + 60_000));
    const r = await migrateQueuedQreads(db.sql);
    expect(r).toMatchObject({ jobs: 6, conversations: 3, pause: 'set' });
    const ran: string[] = [];
    script = async (i) => {
      ran.push(`absorb ${eventsIn(transcriptOf(i)).length}`);
      return JSON.stringify({ observations: [], report: 'ok', commitments: [], asks: [] });
    };
    const all = pipelineHandlers(deps);
    const absorb = all.absorb;
    if (!absorb) throw new Error('no absorb handler');
    await drainJobs(db.sql, { backoffMs: () => 0, taskFilter: claimableTasks(deps), handlers: {
      absorb: async (j) => {
        if ('end' in j.payload) ran.push(`end under ${await controlLevel(db.sql)}`);
        await absorb(j);
      },
      qread: async (j) => { ran.push(`qread ${String(j.payload['event_id'] === recent[0])} under ${await controlLevel(db.sql)}`); } } });
    expect(ran).toEqual(['absorb 2', 'absorb 2', 'absorb 2', 'end under soft', 'qread true under none']);
    expect(await db.sql`SELECT count(*)::int AS n FROM event_stages WHERE stage = 'absorb' AND event_id = ANY(${old}::uuid[])`).toEqual([{ n: 6 }]);
    expect(await db.sql`SELECT actor, payload FROM audit_log WHERE event = 'system.unpause' ORDER BY seq DESC LIMIT 1`)
      .toEqual([{ actor: 'system:absorb', payload: { mark: r.mark } }]);
  });

  it('a pause the owner set again after the migration is kept when the pass ends', async () => {
    await routedForQread('po', 1, 1, ago(1));
    const r = await migrateQueuedQreads(db.sql);
    expect(r.pause).toBe('set');
    await db.sql`UPDATE system_flags SET value = '{"level": "soft", "reason": "mine"}' WHERE key = 'halt'`;
    await db.sql`DELETE FROM jobs WHERE task = 'absorb' AND payload ? 'conversation'`;
    expect(await absorbEndStage(deps, { end: r.mark ?? '' }, null)).toBe('kept');
    expect(await controlLevel(db.sql)).toBe('soft');
  });
});

const randomId = (): string => '999999999';
