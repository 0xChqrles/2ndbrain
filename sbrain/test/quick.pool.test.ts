// Quick answers (D-428): the preload read at knowledge HEAD, the per-turn context, and the warm pool over a fake
// WarmEngine (no model is called): the halt sentinel stops every spawn, a refused lane falls over to the next one, every
// lane refused gives noLaneReply, one runs row per answer, no `web` session, a HEAD change replaces the spare, and a
// follow-up stays in the same process. Synthetic data only. Runs only with SBRAIN_TEST_DATABASE_URL.

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sha256 } from '../src/core/hash.js';
import type { ClaudeLane, Lane } from '../src/core/lanes.js';
import { m0Registry } from '../src/gate/actions.js';
import { audit, type GateDeps } from '../src/gate/gateway.js';
import type { LanePicker } from '../src/llmproxy/picker.js';
import { noLaneReply } from '../src/orch/ownerturn.js';
import { buildPreload, createQuickPool, DEFAULT_QUESTION, knowledgeHead, QUICK_INSTRUCTIONS, WARMUP, type QuickPool,
  type WarmEngine, type WarmSpawn } from '../src/orch/quick.js';
import { StepError } from '../src/runner/engine.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', ...args],
    { encoding: 'utf8' }).trim();
}
function put(dir: string, rel: string, text: string): void {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
}

/** A fake warm process per spawn: records its turns; `reply` answers, or throws (a shed). */
interface Fake {
  o: Parameters<WarmSpawn>[0];
  turns: string[];
  alive: boolean;
  closed: boolean;
}

describe.skipIf(!TEST_DB_URL)('quick answers: preload, context, pool (live database, fake engine)', () => {
  let db: FreshDb;
  const tmp = mkdtempSync(join(tmpdir(), 'sbrain-quick-'));
  const knowledge = join(tmp, 'knowledge');
  const sentinel = join(tmp, 'halt', 'HALT');
  const gate: GateDeps = { registry: m0Registry(), timeZone: 'UTC', now: () => new Date(), haltSentinel: sentinel };
  let alex = '';
  let pool: QuickPool | null = null;
  let fakes: Fake[] = [];
  /** Lanes whose non-warm-up turns are refused (shed); lanes the picker never offers. */
  let shedding = new Set<Lane>();
  let refused = new Set<Lane>();
  let reply = (_text: string, lane: ClaudeLane): string => `Yes, it ran at 02:00 (${lane}).`;
  let n = 0;

  const picker: LanePicker = {
    pool: {} as LanePicker['pool'],
    async pick(req) {
      for (const lane of ['claude-a', 'claude-b'] as const) {
        if (refused.has(lane) || req.exclude?.includes(lane)) continue;
        return { kind: 'lane', lane, account: lane, harness: 'claude', model: { provider: 'anthropic', model: 'claude-opus-5-5' },
          effort: 'medium', step: 0, utilization: 0 };
      }
      return { kind: 'queue', until: null, reasons: ['every lane refused'] };
    },
  };
  const spawn: WarmSpawn = async (o) => {
    const f: Fake = { o, turns: [], alive: true, closed: false };
    fakes.push(f);
    const engine: WarmEngine = {
      get alive() { return f.alive; },
      async turn(text, onDelta) {
        f.turns.push(text);
        if (text !== WARMUP && shedding.has(o.lane)) throw new StepError('shed', 'claude: lane refused (HTTP 429)', 429);
        const out = text === WARMUP ? 'ready' : reply(text, o.lane);
        for (const w of out.split(/(?<= )/)) onDelta(w);
        return { text: out, usage: { model: 'claude-opus-5-5', inputTokens: 1200, outputTokens: 20, cacheReadTokens: 900,
          cacheWriteTokens: 300 } };
      },
      async close() {
        f.alive = false;
        f.closed = true;
      },
    };
    return engine;
  };
  const newPool = (o: { warmUp?: boolean } = {}): QuickPool =>
    (pool = createQuickPool({ sql: db.sql, gate, picker, spawn, knowledgeDir: knowledge, warmUp: o.warmUp ?? false }));

  const message = async (o: { thread: string; text: string; out?: boolean; minAgo?: number }) => {
    n++;
    const [e] = await db.sql<{ id: string }[]>`
      INSERT INTO events (source_id, domain, direction, object_key, object_version, occurred_at, thread_key, author_id, text,
                          content_hash, origin)
      VALUES ('sim', 'synthetic', ${o.out ? 'out' : 'in'}, ${`q-${n}`}, 1, ${new Date(Date.now() - (o.minAgo ?? 1) * 60_000)},
              ${o.thread}, ${o.out ? null : alex}, ${o.text}, ${sha256(`q-${n}`)}, ${o.out ? 'owner' : 'external'})
      RETURNING id::text`;
    await db.sql`INSERT INTO event_stages (event_id, stage, result) VALUES (${e?.id ?? null}, 'normalize',
      ${db.sql.json({ kind: 'message', conversation: { key: 'sim:runtime', type: 'channel', title: 'runtime' }, author: null,
        mentions_owner: true, badges: [], forwarded: null, attachments: [], invalidated: [] })})`;
    return e?.id ?? '';
  };

  beforeAll(async () => {
    db = await freshDb();
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('main', 'main', 'agent', '{"workdir": "knowledge"}', ${'0'.repeat(64)})`;
    const [p] = await db.sql<{ id: string }[]>`INSERT INTO entities (kind, name) VALUES ('person', 'Alex') RETURNING id::text`;
    alex = p?.id ?? '';
    mkdirSync(knowledge, { recursive: true });
    git(knowledge, 'init', '-q', '-b', 'master');
    put(knowledge, 'SOUL.md', '# Soul\nPlain, warm, direct.\n');
    put(knowledge, 'USER.md', '# The owner\n\n## Essentials\nRuns the synthetic backups.\nWrites short replies.\n\n## History\nLONG-HISTORY-NOT-PRELOADED\n');
    put(knowledge, 'STYLE.md', '# Style\nShort sentences, no emoji at work.\n');
    put(knowledge, 'MEMORY.md', '# Memory\nThe backup job runs nightly at 02:00.\n');
    put(knowledge, 'projects/parser-demo/PROJECT.md', '# parser-demo\n## Now\nShipping the parser.\n');
    put(knowledge, 'people/alex.md', `sbrain-entity: ${alex}\n# Alex\n\n## Essentials\nColleague on the infra team.\nPrefers English.\n\n## History\nALEX-HISTORY\n`);
    git(knowledge, 'add', '-A');
    git(knowledge, 'commit', '-q', '-m', 'seed');
  });
  afterAll(async () => {
    await db.drop();
    rmSync(tmp, { recursive: true, force: true });
  });
  beforeEach(() => {
    fakes = [];
    shedding = new Set();
    refused = new Set();
    reply = (_text, lane) => `Yes, it ran at 02:00 (${lane}).`;
    rmSync(join(tmp, 'halt'), { recursive: true, force: true });
  });
  afterEach(async () => {
    await pool?.close();
    pool = null;
  });

  it('builds the preload from HEAD, not the working tree, the same bytes every time', async () => {
    const head = await knowledgeHead(knowledge);
    expect(head).toMatch(/^[0-9a-f]{40}$/);
    put(knowledge, 'STYLE.md', '# Style\nUNCOMMITTED-EDIT\n'); // an agent half-way through an edit
    const a = await buildPreload(knowledge, head);
    const b = await buildPreload(knowledge, head);
    git(knowledge, 'checkout', '--', 'STYLE.md');
    expect(a.text).toBe(b.text);
    expect(a.hash).toBe(b.hash);
    expect(a.commit).toBe(head);
    expect(a.text.startsWith(QUICK_INSTRUCTIONS)).toBe(true);
    expect(a.text).not.toContain('UNCOMMITTED-EDIT');
    expect(a.text).toContain('Short sentences, no emoji at work.');
    expect(a.text).toContain('The backup job runs nightly at 02:00.');
    expect(a.text).toContain('Shipping the parser.');
    expect(a.text).toContain('Runs the synthetic backups.');
    expect(a.text).not.toContain('LONG-HISTORY-NOT-PRELOADED'); // USER.md: its Essentials only
    expect(a.text).not.toContain('Colleague on the infra team.'); // people stay out of the prefix
    expect(a.people.get(alex)).toContain('Colleague on the infra team.');
    expect(a.people.get(alex)).not.toContain('ALEX-HISTORY');
    // The instructions say what the answer must be: the owner's words, their language, short, and hold when unknown.
    expect(QUICK_INSTRUCTIONS).toMatch(/language of the question/);
    expect(QUICK_INSTRUCTIONS).toMatch(/holding sentence/);
    expect(QUICK_INSTRUCTIONS).toMatch(/Never invent/);
  });

  it('spawns nothing while the halt sentinel is there', async () => {
    const p = newPool({ warmUp: true });
    put(tmp, 'halt/HALT', '{"reason":"test"}');
    await p.start();
    const ev = await message({ thread: 'sim:runtime:h1', text: 'Did the backup run?' });
    const r = await p.ask({ eventId: ev }, () => {});
    expect(r).toMatchObject({ ok: false, reason: 'halted' });
    expect(fakes).toEqual([]);
    expect(await db.sql`SELECT 1 FROM runs WHERE trigger_kind = 'quick' AND context_manifest->>'event_id' = ${ev}`).toEqual([]);
  });

  it('answers a tapped message from its context, writes one run, and opens no web session', async () => {
    const p = newPool({ warmUp: true });
    await p.start();
    expect(fakes).toHaveLength(1);
    expect(fakes[0]?.turns).toEqual([WARMUP]); // the spare is warm before the owner asks
    const before = await message({ thread: 'sim:runtime:t1', text: 'Is the nightly job still on?', minAgo: 5 });
    await message({ thread: 'sim:runtime:t1', text: 'Yes, same as always.', out: true, minAgo: 4 });
    const ev = await message({ thread: 'sim:runtime:t1', text: 'Did the backup run last night?', minAgo: 1 });
    const deltas: string[] = [];
    const r = await p.ask({ eventId: ev }, (s) => deltas.push(s));
    expect(r).toMatchObject({ ok: true, text: 'Yes, it ran at 02:00 (claude-a).', canSend: false }); // sim: Copy only
    expect(deltas.join('')).toBe('Yes, it ran at 02:00 (claude-a).');
    // The spare answered; a new spare is warming.
    const used = fakes[0];
    expect(used?.turns).toHaveLength(2);
    const turn = used?.turns[1] ?? '';
    expect(turn).toMatch(/^<quick now="[^"]+" project="everything">/);
    expect(turn).toContain('Did the backup run last night?');
    expect(turn).toContain('Is the nightly job still on?');
    expect(turn).toContain('OWNER: Yes, same as always.');
    expect(turn).toContain('(the message being answered)');
    expect(turn).toContain('Colleague on the infra team.'); // the asker's essentials
    expect(turn).toContain(`<owner>\n${DEFAULT_QUESTION}\n</owner>`);
    expect(before).not.toBe(ev);
    if (!r.ok) throw new Error('no answer');
    const runs = await db.sql<{ id: string; agent_id: string; runtime: string; engine: string; model: string; status: string;
      tokens: Record<string, number>; output: { text: string }; m: Record<string, unknown> }[]>`
      SELECT id::text, agent_id, runtime, engine, model, status, tokens, output, context_manifest AS m FROM runs
      WHERE trigger_kind = 'quick' AND context_manifest->>'event_id' = ${ev}`;
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ id: r.answerId, agent_id: 'main', runtime: 'step', engine: 'claude-a', model: 'claude-opus-5-5',
      status: 'ok', output: { text: r.text } });
    expect(runs[0]?.tokens).toMatchObject({ input: 1200, output: 20, cache_read: 900, cache_write: 300 });
    expect(runs[0]?.m).toMatchObject({ commit: await knowledgeHead(knowledge), event_id: ev, question: DEFAULT_QUESTION });
    expect(String(runs[0]?.m['seen_at'])).toMatch(/^\d{4}-/);
    // Every process has its own owner session with origin `event`, open while it lives; none is a `web` session.
    expect(await db.sql`SELECT 1 FROM sessions WHERE origin_channel = 'web'`).toEqual([]);
    const open = await db.sql<{ origin_channel: string; priority: string; lane: string }[]>`
      SELECT origin_channel, priority, lane FROM sessions WHERE closed_at IS NULL AND agent_id = 'main'`;
    expect(open.length).toBeGreaterThanOrEqual(1);
    expect(open.every((s) => s.origin_channel === 'event' && s.priority === 'owner')).toBe(true);
    await p.close();
    pool = null;
    expect(fakes.every((f) => f.closed)).toBe(true);
    expect(await db.sql`SELECT 1 FROM sessions WHERE closed_at IS NULL AND agent_id = 'main'`).toEqual([]);
  });

  it('keeps a follow-up in the same process, as a short turn', async () => {
    const p = newPool();
    const ev = await message({ thread: 'sim:runtime:f1', text: 'Can you send me the restore steps?' });
    reply = (text) => (text.startsWith('<quick') ? 'Sure, I will send them today.' : 'Will send today.');
    const a = await p.ask({ eventId: ev }, () => {});
    if (!a.ok) throw new Error('no answer');
    const b = await p.ask({ followUpOf: a.answerId, text: 'shorter' }, () => {});
    expect(b).toMatchObject({ ok: true, text: 'Will send today.' });
    const f = fakes.find((x) => x.turns.length === 2);
    expect(f?.turns[1]).toBe('<owner>\nshorter\n</owner>');
    if (!b.ok) throw new Error('no answer');
    const [run] = await db.sql<{ m: Record<string, unknown> }[]>`SELECT context_manifest AS m FROM runs WHERE id = ${b.answerId}`;
    expect(run?.m).toMatchObject({ follow_up: a.answerId, event_id: ev, live: true });
    // A follow-up on an answer the process no longer holds: a new question with the last answer in it.
    const c = await p.ask({ text: 'What should I tell them about parser-demo?', project: 'parser-demo' }, () => {});
    expect(c.ok).toBe(true);
    const d = await p.ask({ followUpOf: a.answerId, text: 'in French' }, () => {});
    expect(d.ok).toBe(true);
    const last = fakes.flatMap((x) => x.turns).at(-1) ?? '';
    expect(last).toContain('<earlier question=');
    expect(last).toContain('Sure, I will send them today.');
    expect(last).toContain('Can you send me the restore steps?');
    const demo = fakes.flatMap((x) => x.turns).find((t) => t.includes('project="parser-demo"'));
    expect(demo).toContain('<owner>\nWhat should I tell them about parser-demo?\n</owner>');
    expect(demo).not.toContain('<message');
  });

  it('drops the live conversation after a forget: the follow-up reads its answer back from the run, which forget wipes', async () => {
    const p = newPool();
    const ev = await message({ thread: 'sim:runtime:f2', text: 'Is the restore drill on Thursday?' });
    reply = (text) => (text.startsWith('<quick') ? 'Yes, Thursday at ten.' : 'Thursday, ten.');
    const a = await p.ask({ eventId: ev }, () => {});
    if (!a.ok) throw new Error('no answer');
    const live = fakes.find((x) => x.turns.length === 1 && !x.closed);
    expect(live).toBeDefined();
    // A forget runs in the CLI's process: the pool sees its audit row at the next question.
    await audit(db.sql, { actor: 'owner:cli', event: 'memory.forget', ref: null, payload: { kind: 'event' } });
    const b = await p.ask({ followUpOf: a.answerId, text: 'shorter' }, () => {});
    expect(b.ok).toBe(true);
    expect(live?.closed).toBe(true); // the process that held the message and the answer is gone
    expect(live?.turns).toHaveLength(1);
    const asked = fakes.flatMap((x) => x.turns).find((t) => t.includes('shorter')) ?? '';
    expect(asked).toContain('<earlier question='); // a fresh process, given the answer read back from its run
    expect(asked).toContain('Yes, Thursday at ten.');
    // Once forget has wiped the run, nothing is left to follow up on.
    await db.sql`UPDATE runs SET output = NULL WHERE id = ${a.answerId}`;
    await audit(db.sql, { actor: 'owner:cli', event: 'memory.forget', ref: null, payload: { kind: 'event' } });
    expect(await p.ask({ followUpOf: a.answerId, text: 'again' }, () => {})).toMatchObject({ ok: false, reason: 'not_found' });
  });

  it('asks again on the next lane when one refuses; every lane refused gives noLaneReply', async () => {
    const p = newPool();
    shedding = new Set<Lane>(['claude-a']);
    const ev = await message({ thread: 'sim:runtime:s1', text: 'Did the backup run?' });
    const r = await p.ask({ eventId: ev }, () => {});
    expect(r).toMatchObject({ ok: true, text: 'Yes, it ran at 02:00 (claude-b).' });
    if (!r.ok) throw new Error('no answer');
    const [run] = await db.sql<{ engine: string; m: { fell_over: string[] } }[]>`
      SELECT engine, context_manifest AS m FROM runs WHERE id = ${r.answerId}`;
    expect(run).toMatchObject({ engine: 'claude-b', m: { fell_over: ['claude-a'] } });
    expect(fakes.find((f) => f.o.lane === 'claude-a' && f.turns.length > 0)?.closed).toBe(true);
    // The refused lane's process asked the same question: the new one got it whole.
    const turns = fakes.flatMap((f) => f.turns);
    expect(turns.filter((t) => t.includes('Did the backup run?'))).toHaveLength(2);

    shedding = new Set<Lane>(['claude-a', 'claude-b']);
    const ev2 = await message({ thread: 'sim:runtime:s2', text: 'And today?' });
    const all = await p.ask({ eventId: ev2 }, () => {});
    expect(all).toEqual({ ok: false, reason: 'no_lane', text: noLaneReply(null, 'UTC') });
    refused = new Set<Lane>(['claude-a', 'claude-b']);
    const none = await p.ask({ text: 'When is the parser shipping?' }, () => {});
    expect(none).toEqual({ ok: false, reason: 'no_lane', text: noLaneReply(null, 'UTC') });
  });

  it('keeps the spare across a commit of notes, and replaces it when a preloaded file changes', async () => {
    const p = newPool({ warmUp: true });
    await p.start();
    const first = fakes[0];
    put(knowledge, 'notes/2026-12-17/thread-x.md', '# A note\nNothing preloaded.\n');
    git(knowledge, 'add', '-A');
    git(knowledge, 'commit', '-q', '-m', 'note');
    expect((await p.ask({ text: 'Is the backup on tonight?' }, () => {})).ok).toBe(true);
    expect(first?.turns).toHaveLength(2); // the warm spare answered: the preload is the same bytes
    const [run] = await db.sql<{ commit: string }[]>`
      SELECT context_manifest->>'commit' AS commit FROM runs WHERE context_manifest->>'question' = 'Is the backup on tonight?'`;
    expect(run?.commit).toBe(await knowledgeHead(knowledge)); // the HEAD the turn was read at
    for (let i = 0; i < 200 && fakes[1]?.turns.length !== 1; i++) await new Promise((r) => setTimeout(r, 10)); // the next spare warms
    const next = fakes[1];
    expect(next?.o.systemPrompt).toBe(first?.o.systemPrompt);
    put(knowledge, 'MEMORY.md', '# Memory\nThe backup job runs nightly at 02:00.\nNEW-FACT-AFTER-COMMIT\n');
    git(knowledge, 'commit', '-q', '-am', 'memory');
    const r = await p.ask({ text: 'When does the backup run?' }, () => {});
    expect(r.ok).toBe(true);
    expect(next?.closed).toBe(true);
    expect(next?.turns).toEqual([WARMUP]); // never asked: started on the older memory files
    const used = fakes.find((f) => f.turns.some((t) => t.includes('When does the backup run?')));
    expect(used?.o.systemPrompt).toContain('NEW-FACT-AFTER-COMMIT');
  });

  it('says what is missing when nothing is asked or the message is gone', async () => {
    const p = newPool();
    expect(await p.ask({}, () => {})).toMatchObject({ ok: false, reason: 'not_found' });
    expect(await p.ask({ eventId: '00000000-0000-4000-8000-000000000000' }, () => {})).toMatchObject({ ok: false, reason: 'not_found' });
    expect(await p.ask({ followUpOf: '00000000-0000-4000-8000-000000000000', text: 'x' }, () => {}))
      .toMatchObject({ ok: false, reason: 'not_found' });
    expect(fakes).toEqual([]);
  });
});
