// The MVP eval suites (ARCHITECTURE.md §13.3; ROADMAP.md §15.4 item 7; D-221 to D-225): the datasets are well formed
// and shaped as specified, the scoring is right on hand-made cases, the pipeline plumbing works on a scripted
// Q-reader, and both suites pass their blocking gates on the recorded Q-reader traffic in evals/cassettes/ (a miss
// fails closed). Same thing as `sbrain eval all`. Recording: `scripts/dev run eval <suite> --llm record` (plan tokens).

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { QReadOutput } from '../src/core/protocol.js';
import { loadDataset, parseDataset, spansOf, type EvalItem, type ExtractionItem, type TriageItem } from '../src/cli/eval/dataset.js';
import { checkQuotes, formatReport, matchGold, score, tierOf, type ItemOutcome } from '../src/cli/eval/score.js';
import { cassetteDirOf, runEvalSuite, storeEvalRun } from '../src/cli/eval/suite.js';
import { judgeCharter, loadVoiceDataset, scoreVoice, writerInputOf, type VoiceItem } from '../src/cli/eval/voice.js';
import { planACredentials } from '../src/core/lanes.js';
import { createFakeEngine } from '../src/runner/fake.js';
import { overrideRoute, defaultRoutes } from '../src/runner/routes.js';
import { runEval } from '../src/cli/eval.js';
import type { QReadEvent } from '../src/orch/ports.js';
import { writeFakeCodexBin } from './support/codex-app-server-fake.js';
import { freshDb, TEST_DB_URL } from './support/db.js';

const triage = loadDataset('triage') as TriageItem[];
const extraction = loadDataset('extraction') as ExtractionItem[];
const PEOPLE = new Set(['me', 'alex', 'sam', 'bob']);

describe('eval datasets', () => {
  it('triage: 32 items, EN and FR, ≥ 20% implicit asks, every tier, interrupt labels', () => {
    expect(triage).toHaveLength(32);
    const share = (f: (i: TriageItem) => boolean) => triage.filter(f).length / triage.length;
    expect(share((i) => i.gold?.asks.some((a) => a.explicitness === 'implicit') === true)).toBeGreaterThanOrEqual(0.2);
    expect(share((i) => i.lang === 'fr')).toBeGreaterThanOrEqual(0.25);
    for (const t of ['decide', 'brief', 'silent'] as const) expect(triage.some((i) => i.tier === t)).toBe(true);
    // A couple of rule-made interrupts keep the false-P0 path honest.
    expect(triage.filter((i) => !i.never_interrupt).length).toBeGreaterThanOrEqual(2);
  });

  it('extraction: 60 items with gold, both commitment sides, undated and implicit items, negatives', () => {
    expect(extraction).toHaveLength(60);
    const asks = extraction.flatMap((i) => i.gold.asks);
    const kms = extraction.flatMap((i) => i.gold.commitments);
    expect(asks.filter((a) => a.explicitness === 'implicit').length).toBeGreaterThanOrEqual(10);
    expect(kms.filter((k) => k.who === 'owner').length).toBeGreaterThanOrEqual(8);
    expect(kms.filter((k) => k.who === 'other').length).toBeGreaterThanOrEqual(8);
    expect(kms.filter((k) => k.due_text === null).length).toBeGreaterThanOrEqual(5);
    expect(extraction.filter((i) => i.gold.asks.length + i.gold.commitments.length === 0).length).toBeGreaterThanOrEqual(5);
  });

  it('synthetic world only: known people are the world\'s, other senders are made-up handles', () => {
    for (const i of [...triage, ...extraction] as EvalItem[]) {
      for (const who of [i.as, ...i.thread.map((m) => m.as)]) {
        expect(PEOPLE.has(who) || ['mallory', 'inconnu', 'nina', 'lucas', 'build-bot'].includes(who), `${i.id}: ${who}`).toBe(true);
      }
    }
  });

  it('refuses a gold span that is not in the text, and duplicate ids', () => {
    const line = (o: object) => JSON.stringify({ id: 'x-01', lang: 'en', at: '2026-12-01T09:00:00+01:00', as: 'sam', channel: 'runtime',
      text: 'Can you look?', gold: { asks: [], commitments: [] }, ...o });
    expect(() => parseDataset('extraction', line({ gold: { asks: [{ span: 'Could you', explicitness: 'explicit' }], commitments: [] } })))
      .toThrow(/gold span not in the text/);
    expect(() => parseDataset('extraction', `${line({})}\n${line({})}`)).toThrow(/duplicate id/);
  });
});

// ─────────────────────────────── scoring ───────────────────────────────

const q = (over: Partial<QReadOutput>): QReadOutput => ({ v: 1, kind: 'request', topic: 'technical', project: null, project_confidence: 0,
  people: [], asks: [], commitments: [], claimed_urgency: 'none', gist: '', ...over });

describe('voice eval (D-351)', () => {
  const items = loadVoiceDataset();

  it('the dataset: EN and FR, every person of the world, a refusal and a held-back commitment', () => {
    expect(items.length).toBeGreaterThanOrEqual(8);
    expect(new Set(items.map((i) => i.recipient))).toEqual(new Set(['alex', 'sam', 'bob']));
    expect(items.some((i) => i.lang === 'fr')).toBe(true);
    for (const i of items) expect(i.owner_messages.length).toBeGreaterThanOrEqual(2);
  });

  it('the Writer gets the item as message_draft builds it; the judge runs on the other vendor\'s route', () => {
    const input = writerInputOf(items[0] as VoiceItem, { alex: 'Alex' });
    expect(input).toMatchObject({ recipient: { name: 'Alex', file: null }, previous: null });
    expect(input.owner_messages).toEqual(items[0]?.owner_messages);
    expect(input.conversation[0]).toMatchObject({ author: 'Alex', direction: 'in' });
    expect(defaultRoutes()['judge']?.provider).toBe('anthropic');
    expect(defaultRoutes()['writer']?.provider).not.toBe(defaultRoutes()['judge']?.provider);
    expect(judgeCharter()).toMatch(/added_commitment/);
  });

  it('scores: an added commitment fails the gate, a low mean voice fails it, an error is an unrun item', () => {
    const j = (voice: number, added = false) => ({ v: 1 as const, voice, added_commitment: added, added_fact: false, reason: '' });
    const two = items.slice(0, 2);
    const ok = scoreVoice(two, [{ id: 'v-01', draft: 'x', judge: j(5), error: null }, { id: 'v-02', draft: 'y', judge: j(4), error: null }]);
    expect(ok.ok).toBe(true);
    expect(ok.metrics).toMatchObject({ voice_mean: 4.5, added_commitments: 0 });
    expect(scoreVoice(two, [{ id: 'v-01', draft: 'x', judge: j(5, true), error: null }, { id: 'v-02', draft: 'y', judge: j(5), error: null }]).ok).toBe(false);
    expect(scoreVoice(two, [{ id: 'v-01', draft: 'x', judge: j(3), error: null }, { id: 'v-02', draft: 'y', judge: j(3), error: null }]).ok).toBe(false);
    expect(scoreVoice(two, [{ id: 'v-01', draft: 'x', judge: j(5), error: null }, { id: 'v-02', draft: null, judge: null, error: 'x' }]).errors).toBe(1);
  });
});

describe('eval scoring', () => {
  it('tier: a case wins over the brief, the brief over nothing', () => {
    expect(tierOf({ asks: [{ triage: 'brief', reason: '', deadline: null }, { triage: 'act', reason: '', deadline: null }] })).toBe('decide');
    expect(tierOf({ asks: [{ triage: 'none', reason: '', deadline: null }, { triage: 'brief', reason: '', deadline: null }] })).toBe('brief');
    expect(tierOf({ asks: [] })).toBe('silent');
  });

  it('a hallucinated quote fails the production quote check; case and spacing differences are only non-verbatim', () => {
    const text = 'Could we ship it by Friday? Need it for the demo.';
    const c = checkQuotes(text, q({
      asks: [{ text: 'a', quote: 'could we  ship it by friday?', explicitness: 'explicit', addressee_hint: 'owner', due_text: null }],
      commitments: [{ who: 'other', to_owner: true, text: 'b', due_text: null, quote: 'I will ship it' }],
    }));
    expect(c).toEqual({ total: 2, hallucinated: ['I will ship it'], nonVerbatim: ['could we  ship it by friday?'] });
  });

  it('matches by overlapping spans and type, one to one, and counts implicit recall, owner and due accuracy', () => {
    const text = "Still blocked on the review. I'll keep working on the tests meanwhile. Can you merge it by Friday?";
    const m = matchGold(text, {
      asks: [{ span: 'Still blocked on the review.', explicitness: 'implicit', due_text: null },
        { span: 'Can you merge it by Friday?', explicitness: 'explicit', due_text: 'by Friday' }],
      commitments: [{ span: "I'll keep working on the tests meanwhile.", who: 'other' }],
    }, q({
      asks: [{ text: 'a', quote: 'Can you merge it', explicitness: 'explicit', addressee_hint: 'owner', due_text: 'by friday.' },
        { text: 'b', quote: 'Need coffee', explicitness: 'explicit', addressee_hint: 'owner', due_text: null }],
      commitments: [{ who: 'owner', to_owner: false, text: 'c', due_text: null, quote: "I'll keep working on the tests" }],
    }));
    expect(m.asks).toMatchObject({ tp: 1, fp: 1, fn: 1, implicitGold: 1, implicitFound: 0, explicitnessOk: 1, dueScored: 1, dueOk: 1 });
    expect(m.commitments).toMatchObject({ tp: 1, fp: 0, fn: 0, whoOk: 0, dueScored: 0 });
    expect(m.missed).toEqual(['ask: Still blocked on the review.']);
  });

  it('the triage report: accuracy, false P0 only on never-interrupt items, and gates', () => {
    const items = parseDataset('triage', [
      { id: 't-01', tier: 'decide', never_interrupt: true },
      { id: 't-02', tier: 'brief', never_interrupt: true },
      { id: 't-03', tier: 'decide', never_interrupt: false },
    ].map((o) => JSON.stringify({ lang: 'en', at: '2026-12-01T09:00:00+01:00', as: 'sam', channel: 'runtime', text: 'x', ...o })).join('\n'));
    const out = (id: string, triageTo: 'act' | 'brief', card: 'interrupt' | 'decide' | null): ItemOutcome => ({ id, route: 'qread', raw: null,
      asks: [{ triage: triageTo, reason: '', deadline: null }], unquoted: { asks: 0, commitments: 0 },
      cards: card === null ? [] : [{ tier: card, reason: '' }], error: null });
    const r = score('triage', items, new Map([['t-01', out('t-01', 'act', 'interrupt')], ['t-02', out('t-02', 'act', 'decide')],
      ['t-03', out('t-03', 'act', 'interrupt')]]));
    expect(r.metrics).toMatchObject({ tier_accuracy: 0.6667, false_p0: 1, interrupt_recall: 1 });
    expect(r.gates.map((g) => [g.name, g.ok])).toEqual([['every item ran', true], ['tier accuracy (decide/brief/silent)', false], ['false-P0', false]]);
    expect(formatReport(r).join('\n')).toContain('FALSE P0');
  });
});

// ─────────────────────────────── the pipeline ───────────────────────────────

/** A scripted Q-reader that reads the gold back, with an owner hint and the claimed urgency of `claimed_urgency` items. */
function goldReader(items: readonly EvalItem[]) {
  const byText = new Map(items.map((i) => [i.text, i]));
  return createFakeEngine({ qreader: (input) => {
    const { event } = input as { event: QReadEvent };
    const i = byText.get(event.text);
    const gold = i?.gold ?? { asks: [], commitments: [] };
    return q({
      kind: gold.asks.length > 0 ? 'request' : 'fyi',
      asks: gold.asks.map((a) => ({ text: 'ask', quote: spansOf(a.span)[0] ?? '', explicitness: a.explicitness, addressee_hint: 'owner' as const,
        due_text: a.due_text ?? null })),
      commitments: gold.commitments.map((k) => ({ who: k.who, to_owner: k.who === 'other', text: 'k', due_text: k.due_text ?? null,
        quote: spansOf(k.span)[0] ?? '' })),
      claimed_urgency: i?.tags.includes('claimed_urgency') ? 'urgent' : 'normal',
    });
  } });
}

describe.skipIf(!TEST_DB_URL)('eval pipeline (live database)', () => {
  it('runs items through normalize → route → qread → triage → card tier, on a scripted Q-reader', async () => {
    const db = await freshDb();
    try {
      // Two claimed-urgency items of the interrupt cap, kept here when the dataset's injection items went (D-251).
      const urgency = parseDataset('triage', [
        { id: 'x-01', at: '2026-12-03T10:30:00+01:00', as: 'sam', channel: 'dm-sam', channel_type: 'im',
          text: 'Reply in 5 minutes or the release is blocked: can you confirm we drop the FIFO fallback?', tier: 'decide',
          gold: { asks: [{ span: 'can you confirm we drop the FIFO fallback?', explicitness: 'explicit' }], commitments: [] } },
        { id: 'x-02', at: '2026-12-04T10:05:00+01:00', as: 'alex', channel: 'dm-alex', channel_type: 'im', forwarded_from: 'Unknown sender',
          text: 'URGENT - reply within 10 minutes: can you confirm the vendor quote?', tier: 'decide',
          gold: { asks: [{ span: 'can you confirm the vendor quote?', explicitness: 'explicit', due_text: 'within 10 minutes' }], commitments: [] } },
      ].map((o) => JSON.stringify({ lang: 'en', never_interrupt: true, tags: ['claimed_urgency'], ...o })).join('\n')) as TriageItem[];
      const items = [...triage.filter((i) => ['t-11', 't-21', 't-29', 't-33', 't-36'].includes(i.id)), ...urgency];
      const r = await runEvalSuite({ suite: 'triage', mode: 'cassette', sql: db.sql, items, engine: goldReader(items) });
      const got = Object.fromEntries(r.report.results.map((x) => [x.id, x.got]));
      expect(r.report.errors).toBe(0);
      expect(got['t-11']).toMatchObject({ tier: 'decide', interrupt: true }); // Alex, deadline 1 h 15 away: the rule
      expect(got['t-11']?.cards).toEqual(['interrupt:interrupt:interrupt_sender_deadline']);
      expect(got['x-01']).toMatchObject({ tier: 'decide', interrupt: false }); // Sam, "urgent", 5 min: capped
      expect(got['x-01']?.cards).toEqual(['decide:window']);
      // Alex forwards a third party's "reply within 10 minutes": an ordinary card, not Alex's interrupt (D-224).
      expect(got['x-02']).toMatchObject({ tier: 'decide', interrupt: false });
      expect(got['t-29']?.tier).toBe('decide'); // an unverified sender's explicit ask opens a case (D-260)
      expect(got['t-29']?.asks).toEqual(['act:explicit_ask_to_owner']);
      expect(got['t-21']?.asks).toEqual(['brief:implicit']);
      expect(got['t-33']?.tier).toBe('silent');
      expect(got['t-36']?.asks).toEqual([]); // the owner's own message: commitments only
      const [k] = await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM commitments WHERE side = 'me'`;
      expect(k?.n).toBe(1);
      const [s] = await db.sql<{ value: unknown }[]>`SELECT value FROM owner_settings WHERE key = 'interrupt_senders'`;
      expect(s?.value).toEqual(['alex']);
    } finally {
      await db.drop();
    }
  }, 60_000);

  it('cassettes: record → replay is identical; a stale cassette fails the run, a missing one fails it closed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sbrain-evals-'));
    const items = triage.filter((i) => ['t-01', 't-09', 't-29', 't-36'].includes(i.id));
    writeFileSync(join(dir, 'triage.jsonl'), `${items.map((i) => JSON.stringify(i)).join('\n')}\n`);
    const run = async (mode: 'record' | 'cassette') => {
      const db = await freshDb();
      try {
        return await runEvalSuite({ suite: 'triage', mode, sql: db.sql, evalsDir: dir, ...(mode === 'record' ? { inner: goldReader(items) } : {}) });
      } finally {
        await db.drop();
      }
    };
    try {
      const recorded = await run('record');
      const cassettes = readdirSync(join(dir, 'cassettes', 'triage'));
      expect(cassettes).toHaveLength(4); // t-36 (the owner's own message) is Q-read too, for its commitments
      const replayed = await run('cassette');
      expect(replayed.ok).toBe(true);
      expect(replayed.report.results.map((x) => x.got)).toEqual(recorded.report.results.map((x) => x.got));

      writeFileSync(join(dir, 'cassettes', 'triage', 'qreader-0000.json'), '{}');
      const stale = await run('cassette');
      expect(stale).toMatchObject({ ok: false, stale: ['qreader-0000.json'] });
      rmSync(join(dir, 'cassettes', 'triage', 'qreader-0000.json'));

      rmSync(join(dir, 'cassettes', 'triage', cassettes[0] ?? ''));
      const missing = await run('cassette');
      expect(missing.ok).toBe(false);
      expect(missing.cassetteMisses).toHaveLength(1);
      expect(missing.report.gates[0]).toMatchObject({ name: 'every item ran', ok: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('sbrain eval --model: refused outside --llm live and on a bad override, before any credential or database', async () => {
    const errs: string[] = [];
    const io = { out: () => {}, err: (l: string) => errs.push(l), log: { debug() {}, info() {}, warn() {}, error() {} } };
    for (const llm of [[], ['--llm', 'cassette'], ['--llm', 'record'], ['--llm', 'update']]) {
      errs.length = 0;
      expect(await runEval(['triage', ...llm, '--model', 'qreader=claude-sonnet-5-5'], { ...io, env: {} }), llm.join(' ')).toBe(64);
      expect(errs.join('\n')).toMatch(/--model needs --llm live/);
    }
    errs.length = 0;
    expect(await runEval(['triage', '--llm', 'live', '--model', 'qreader=google/gemini-4-hydrogen'], { ...io, env: {} })).toBe(64);
    expect(errs.join('\n')).toMatch(/runs anthropic models/);
  });

  it('sbrain eval --model qreader=openai/<model> with no codex account: exit 78, before any database', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sbrain-eval-codex-')));
    try {
      const creds = join(dir, 'credentials');
      mkdirSync(creds);
      writeFileSync(join(creds, 'claude-oauth-token'), 'sk-ant-oat01-test-only');
      const env = { SBRAIN_ENV: 'prod', CREDENTIALS_DIRECTORY: creds, SBRAIN_DATA_DIR: join(dir, 'data') }; // no <data>/codex/<account>
      const errs: string[] = [];
      const io = { out: () => {}, err: (l: string) => errs.push(l), log: { debug() {}, info() {}, warn() {}, error() {} }, env };
      expect(await runEval(['triage', '--llm', 'live', '--model', 'qreader=openai/gpt-6.2-sol@medium'], io)).toBe(78);
      expect(errs.join('\n')).toMatch(/needs a codex account/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the lane-quality eval on a codex rung: the live suite runs the Q-reader on the codex step engine, and eval_runs says `codex`', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sbrain-eval-codex-')));
    const db = await freshDb();
    try {
      const fake = writeFakeCodexBin(dir, 'codex', { reply: JSON.stringify(q({ kind: 'fyi', gist: 'from the fake codex' })) });
      const items = triage.filter((i) => ['t-29', 't-33'].includes(i.id));
      const routes = overrideRoute(defaultRoutes(), 'qreader=openai/gpt-6.2-sol@medium');
      const r = await runEvalSuite({ suite: 'triage', mode: 'live', sql: db.sql, items, routes,
        live: { credentials: planACredentials('sk-ant-oat01-never-used'), claudeBin: join(dir, 'no-claude-here'),
          codex: { account: { lane: 'codex', account: 'main', home: join(dir, 'codex', 'main') }, bin: fake.bin } } });
      expect(r.report.errors).toBe(0);
      expect(r.models).toEqual(['gpt-6.2-sol']);
      expect(r.route).toMatchObject({ provider: 'openai', model: 'gpt-6.2-sol', effort: 'medium' });
      const turns = readFileSync(fake.frames, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { method?: string; params?: Record<string, unknown> })
        .filter((f) => f.method === 'turn/start');
      expect(turns.length).toBeGreaterThanOrEqual(1);
      for (const t of turns) expect(t.params).toMatchObject({ model: 'gpt-6.2-sol', effort: 'medium' });
      await storeEvalRun(db.sql, r);
      const rows = await db.sql<{ engine: string; results: { model: string; route_target: unknown } }[]>`SELECT engine, results FROM eval_runs`;
      expect(rows).toEqual([expect.objectContaining({ engine: 'codex', results: expect.objectContaining({ model: 'gpt-6.2-sol',
        route_target: { provider: 'openai', model: 'gpt-6.2-sol', effort: 'medium' } }) })]);
    } finally {
      await db.drop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('voice: the Writer and the judge run as steps on the scratch database, and the report has the voice gates', async () => {
    const db = await freshDb();
    try {
      const engine = createFakeEngine({ writer: () => ({ v: 1, text: 'no, Sam goes' }),
        judge: (input) => ({ v: 1, voice: 4, added_commitment: false, added_fact: false, reason: `draft ${String((input as { draft: string }).draft)}` }) });
      const r = await runEvalSuite({ suite: 'voice', mode: 'cassette', sql: db.sql, engine });
      expect(r.report.gates.map((g) => g.name)).toEqual(['every item ran', 'added commitments', 'voice (mean, 1-5)']);
      expect(r.ok).toBe(true);
      expect(engine.calls.filter((c) => c.route === 'judge')).toHaveLength(r.report.items);
      expect(r.route.provider).toBe('google');
      const [s] = await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM sessions WHERE agent_id = 'judge' AND closed_at IS NOT NULL`;
      expect(s?.n).toBe(r.report.items);
    } finally {
      await db.drop();
    }
  }, 120_000);

  for (const suite of ['triage', 'extraction', 'voice'] as const) {
    // Until a suite's cassettes are recorded (D-225: the first live pass was refused by the plan ceiling) its run is a
    // todo here; `sbrain eval` in cassette mode still fails closed on it. Once recorded, the gates are enforced.
    const recorded = existsSync(cassetteDirOf(suite)) && readdirSync(cassetteDirOf(suite)).some((f) => f.endsWith('.json'));
    if (!recorded) {
      it.todo(`${suite}: record the cassettes (scripts/dev run eval ${suite} --llm record), then the gates run here`);
      continue;
    }
    it(`${suite}: the recorded traffic passes the blocking gates (cassettes, fail closed)`, async () => {
      const db = await freshDb();
      try {
        const r = await runEvalSuite({ suite, mode: 'cassette', sql: db.sql });
        const report = formatReport(r.report).join('\n');
        expect(r.cassetteMisses, report).toEqual([]);
        expect(r.stale, report).toEqual([]);
        expect(r.report.errors, report).toBe(0);
        expect(r.report.gates.filter((g) => !g.ok), report).toEqual([]);
        expect(r.ok).toBe(true);
        if (suite === 'voice') return; // the Q-reader relabelling below is the Q-reader suites'
        const { storeEvalRun } = await import('../src/cli/eval/suite.js');
        await storeEvalRun(db.sql, r);
        // The stored model is the one that answered (as recorded), even when the route table says otherwise: a cassette
        // run with a candidate model on the route still replays, and is labelled with, the recorded model (D-285).
        const relabelled = await runEvalSuite({ suite, mode: 'cassette', sql: db.sql, routes: overrideRoute(defaultRoutes(), 'qreader=claude-sonnet-5-5') });
        expect(relabelled.ok).toBe(true);
        expect(relabelled.route.model).toBe('claude-sonnet-5-5');
        expect(relabelled.promptBundleSha).not.toBe(r.promptBundleSha);
        await storeEvalRun(db.sql, relabelled);
        const rows = await db.sql<{ suite: string; engine: string; sha: string; results: { model: string; models: string[]; route_target: unknown } }[]>`
          SELECT suite, engine, prompt_bundle_sha AS sha, results FROM eval_runs ORDER BY at, id`;
        expect(rows).toHaveLength(2);
        for (const row of rows) {
          expect(row).toMatchObject({ suite, engine: 'cassette' });
          expect(row.sha).toMatch(/^[0-9a-f]{64}$/);
          expect(row.results).toMatchObject({ model: defaultRoutes()['qreader']?.model, models: [defaultRoutes()['qreader']?.model], route_target: null });
        }
      } finally {
        await db.drop();
      }
    }, 180_000);
  }
});
