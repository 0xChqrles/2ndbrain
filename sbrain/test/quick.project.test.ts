// The /quick fast path's pool (D-438; orch/quick.ts) on the synthetic project of the context evaluation
// (test/support/context-eval.ts), over a fake warm engine (no model is called): a project chip's process has every tool,
// works in the project's own worktree and holds the charter, the voice and the project context; the model choice picks
// its route (Fable on `lead_thorough`); prepare starts, keeps, replaces and closes spares; every question is its own
// activation for the effecting tools, kept when the same question is asked again on another lane or posted twice; tool
// steps reach the caller in plain words; a lane refusing after a tool call is not asked again; a forget closes every
// warm process within the poll; a halt warms nothing. Synthetic data only. Runs only with SBRAIN_TEST_DATABASE_URL.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Lane } from '../src/core/lanes.js';
import { m0Registry } from '../src/gate/actions.js';
import { activationOf, effectKey } from '../src/gate/activation.js';
import { audit, type GateDeps } from '../src/gate/gateway.js';
import type { LanePicker } from '../src/llmproxy/picker.js';
import { createQuickPool, plainStep, QUICK_INSTRUCTIONS, WARMUP, type QuickPool, type QuickStep, type WarmEngine, type WarmSpawn,
  type WarmStep } from '../src/orch/quick.js';
import { StepError } from '../src/runner/engine.js';
import { commit, NOW, put, seedContextEval, type Seeded } from './support/context-eval.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const MCP = 'http://127.0.0.1:9/mcp';
const wait = async (ok: () => boolean, ms = 2_000): Promise<void> => {
  for (let i = 0; i < ms / 10 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
};

interface Fake {
  o: Parameters<WarmSpawn>[0];
  turns: string[];
  activations: string[];
  alive: boolean;
  closed: boolean;
  /** Fails the running turn (the process was killed). */
  kill?: () => void;
  deltasAfterClose: number;
}

describe.skipIf(!TEST_DB_URL)('quick answers on a project: every tool, its worktree, its context (live database, fake engine)', () => {
  let db: FreshDb;
  let s: Seeded;
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sbrain-quick-project-')));
  const worktrees = join(root, 'worktrees');
  const sentinel = join(root, 'halt', 'HALT');
  const gate: GateDeps = { registry: m0Registry(), timeZone: 'UTC', now: () => new Date(), haltSentinel: sentinel };
  let pool: QuickPool | null = null;
  let fakes: Fake[] = [];
  let shedding = new Set<Lane>();
  /**
   * What a turn does before it answers: steps (`{cwd}` in a label: the process's working directory), whether the lane
   * then refuses, a hold until the test releases it (or the process is closed: the turn fails), and something to do
   * just before it answers.
   */
  let script: { steps?: WarmStep[]; shedAfterSteps?: boolean; hold?: Promise<void>; before?: () => Promise<void> } = {};

  const picker: LanePicker = {
    pool: {} as LanePicker['pool'],
    async pick(req) {
      const model = req.route === 'lead_thorough' ? 'claude-fable-5-2' : 'claude-opus-5-5';
      for (const lane of ['claude-a', 'claude-b'] as const) {
        if (req.exclude?.includes(lane)) continue;
        return { kind: 'lane', lane, account: lane, harness: 'claude', model: { provider: 'anthropic', model },
          effort: req.route === 'lead_thorough' ? 'high' : 'medium', step: 0, utilization: 0 };
      }
      return { kind: 'queue', until: null, reasons: ['every lane refused'] };
    },
  };
  const spawn: WarmSpawn = async (o) => {
    const f: Fake = { o, turns: [], activations: [], alive: true, closed: false, deltasAfterClose: 0 };
    fakes.push(f);
    const engine: WarmEngine = {
      get alive() { return f.alive; },
      async turn(text, onDelta, onStep) {
        f.turns.push(text);
        if (text === WARMUP) return { text: 'ready', usage: { model: o.model, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 9 } };
        f.activations.push(await activationOf(db.sql, o.gateSession));
        if (shedding.has(o.lane) && !script.shedAfterSteps) throw new StepError('shed', 'claude: lane refused (HTTP 429)', 429);
        if (script.steps?.length) {
          onDelta('Bluefin wants a CSV export; checking the repository.');
          for (const st of script.steps) onStep?.({ ...st, ...(st.label ? { label: st.label.replace('{cwd}', o.session?.cwd ?? '') } : {}) });
          if (script.shedAfterSteps) throw new StepError('shed', 'claude: lane refused (HTTP 429)', 429);
        }
        if (script.hold) {
          const hold = script.hold;
          await new Promise<void>((resolve, reject) => {
            f.kill = () => reject(new StepError('engine', 'claude: the warm process was closed'));
            void hold.then(resolve);
          });
        }
        await script.before?.();
        const out = `A CSV export by January 15 (${o.lane}).`;
        if (f.closed) f.deltasAfterClose++;
        onDelta(out);
        return { text: out, usage: { model: o.model, inputTokens: 100, outputTokens: 10, cacheReadTokens: 90, cacheWriteTokens: 0 } };
      },
      async close() {
        f.alive = false;
        f.closed = true;
        f.kill?.();
      },
    };
    return engine;
  };
  const newPool = (o: { warmUp?: boolean; forgetPollMs?: number } = {}): QuickPool =>
    (pool = createQuickPool({ sql: db.sql, gate, picker, spawn, knowledgeDir: s.knowledgeDir, mirrorsDir: s.mirrorsDir, worktreesDir: worktrees,
      mcpUrl: MCP, now: () => NOW, warmUp: o.warmUp ?? true, forgetPollMs: o.forgetPollMs ?? 60_000 }));
  const asked = (f: Fake | undefined): string[] => (f?.turns ?? []).filter((t) => t !== WARMUP);

  beforeAll(async () => {
    db = await freshDb();
    s = await seedContextEval(db.sql, root);
  });
  afterAll(async () => {
    await db.drop();
    rmSync(root, { recursive: true, force: true });
  });
  beforeEach(() => {
    fakes = [];
    shedding = new Set();
    script = {};
    rmSync(join(root, 'halt'), { recursive: true, force: true });
  });
  afterEach(async () => {
    await pool?.close();
    pool = null;
  });

  it('a project chip: every tool in the project\'s own worktree, the charter then its context; Fable on its own route', async () => {
    const p = newPool();
    await p.prepare({ project: 'kestrel', model: 'fable' });
    expect(fakes).toHaveLength(1);
    const f = fakes[0];
    expect(f?.turns).toEqual([WARMUP]);
    expect(f?.o.session?.mcpUrl).toBe(MCP);
    const cwd = f?.o.session?.cwd ?? '';
    expect(cwd.startsWith(`${join(worktrees, 'quick', 'kestrel')}.q`)).toBe(true); // its own worktree of the mirror
    expect(existsSync(join(cwd, '.git'))).toBe(true);
    expect(f?.o).toMatchObject({ model: 'claude-fable-5-2', effort: 'high' });
    const prompt = f?.o.systemPrompt ?? '';
    expect(prompt.startsWith(QUICK_INSTRUCTIONS)).toBe(true);
    expect(prompt).toContain('<project_context project="kestrel"');
    expect(prompt).toContain('CSV export');
    expect(prompt).not.toContain('Osprey billing freeze'); // the other project's
    // The charter: answer at once from the context, else say what is checked and check; never claim a check not made.
    expect(QUICK_INSTRUCTIONS).toMatch(/answer at once, with no tool call first: one to three/);
    expect(QUICK_INSTRUCTIONS).toMatch(/one short sentence saying what is known and what you are checking/);
    expect(QUICK_INSTRUCTIONS).toMatch(/Never claim a check that was not made/);

    const deltas: string[] = [];
    const r = await p.ask({ text: 'What does Bluefin Labs want?', project: 'kestrel', model: 'fable' }, (d) => deltas.push(d));
    expect(r).toMatchObject({ ok: true, text: 'A CSV export by January 15 (claude-a).', canSend: false });
    expect(asked(f)).toHaveLength(1); // the warm spare answered
    expect(asked(f)[0]).toMatch(/^<quick now="[^"]+" project="kestrel">/);
    await wait(() => fakes.length === 2 && fakes[1]?.turns.length === 1);
    expect(fakes[1]?.o.model).toBe('claude-fable-5-2'); // the next one for the last project used
    if (!r.ok) throw new Error('no answer');
    const [run] = await db.sql<{ m: Record<string, unknown>; status: string; model: string }[]>`
      SELECT context_manifest AS m, status, model FROM runs WHERE id = ${r.answerId}`;
    expect(run).toMatchObject({ status: 'ok', model: 'claude-fable-5-2', m: { chip: 'kestrel', model_choice: 'fable', tools: true } });
    expect(await p.last()).toEqual({ project: 'kestrel', model: 'fable' });
    await p.close();
    // A new pool (serve restarted) reads the last key used from the runs.
    expect(await newPool().last()).toEqual({ project: 'kestrel', model: 'fable' });
  });

  it('Everything works in knowledge/ with the memory preload, on Opus by default', async () => {
    const p = newPool();
    await p.prepare({});
    expect(fakes[0]?.o.session).toEqual({ cwd: s.knowledgeDir, mcpUrl: MCP });
    expect(fakes[0]?.o).toMatchObject({ model: 'claude-opus-5-5', effort: 'medium' });
    expect(fakes[0]?.o.systemPrompt).toContain('<memory>');
    expect(fakes[0]?.o.systemPrompt).not.toContain('<project_context');
  });

  it('each question is its own activation; the same question on another lane keeps it; the same tap posted twice is one question', async () => {
    const p = newPool({ warmUp: false });
    const tap = '0193e7a0-0000-7000-8000-00000000a001';
    const a = await p.ask({ text: 'What does Bluefin want?', project: 'kestrel', askId: tap }, () => {});
    if (!a.ok) throw new Error('no answer');
    const first = fakes.find((f) => f.activations.length > 0);
    expect(first?.activations).toEqual([`run:main:quick:${tap}`]);
    // A follow-up in the same process and session: a new question, a new activation.
    const b = await p.ask({ followUpOf: a.answerId, text: 'shorter', project: 'kestrel' }, () => {});
    expect(b.ok).toBe(true);
    expect(first?.activations).toHaveLength(2);
    expect(first?.activations[1]).toMatch(/^run:main:quick:[0-9a-f-]{36}$/);
    expect(first?.activations[1]).not.toBe(first?.activations[0]);
    // The same tap posted again: the stored answer, no turn.
    const turns = fakes.flatMap((f) => f.turns).length;
    const again = await p.ask({ text: 'What does Bluefin want?', project: 'kestrel', askId: tap }, () => {});
    expect(again).toMatchObject({ ok: true, answerId: a.answerId, text: a.text });
    expect(fakes.flatMap((f) => f.turns)).toHaveLength(turns);
    // A lane that refuses: the question asked again on the next lane, a new session, the same activation and keys.
    shedding = new Set<Lane>(['claude-a']);
    const tap2 = '0193e7a0-0000-7000-8000-00000000a002';
    const c = await p.ask({ text: 'And by when?', project: 'kestrel', askId: tap2 }, () => {});
    expect(c).toMatchObject({ ok: true, text: 'A CSV export by January 15 (claude-b).' });
    const both = fakes.filter((f) => f.turns.some((t) => t.includes('And by when?')));
    expect(both.map((f) => f.o.lane)).toEqual(['claude-a', 'claude-b']);
    expect(both[0]?.o.gateSession).not.toBe(both[1]?.o.gateSession);
    expect(both.map((f) => f.activations.at(-1))).toEqual([`run:main:quick:${tap2}`, `run:main:quick:${tap2}`]);
    const key = (f: Fake | undefined) => effectKey('main', f?.activations.at(-1) ?? '', 'message_draft', 'idem:x');
    expect(key(both[0])).toBe(key(both[1]));
    const runs = await db.sql<{ status: string; error: string | null }[]>`
      SELECT status, error FROM runs WHERE trigger_kind = 'quick' AND trigger_ref = ${tap2} ORDER BY started_at, id`;
    expect(runs).toEqual([{ status: 'failed', error: 'shed' }, { status: 'ok', error: null }]);
  });

  it('tool steps reach the caller in plain words; a lane refusing after a tool call is not asked again', async () => {
    const p = newPool({ warmUp: false });
    script = { steps: [{ name: 'Read', label: 'Read {cwd}/docs/export.md' }, { name: 'mcp__sbrain__memory_search', label: 'Searching the memory: Bluefin' },
      { name: 'Bash', label: 'Show the latest commits' }] };
    const steps: QuickStep[] = [];
    const deltas: string[] = [];
    const r = await p.ask({ text: 'Is the export started?', project: 'kestrel' }, (d) => deltas.push(d), (st) => steps.push(st));
    expect(r.ok).toBe(true);
    expect(steps.map((x) => x.text)).toEqual(['Reading docs/export.md', 'Searching the memory: Bluefin', 'Show the latest commits']);
    expect(deltas[0]).toBe('Bluefin wants a CSV export; checking the repository.');
    if (!r.ok) throw new Error('no answer');
    const [run] = await db.sql<{ steps: string[] }[]>`SELECT context_manifest->'steps' AS steps FROM runs WHERE id = ${r.answerId}`;
    expect(run?.steps).toEqual(steps.map((x) => x.text));

    shedding = new Set<Lane>(['claude-a']);
    script = { ...script, shedAfterSteps: true };
    const half = await p.ask({ text: 'Is the export deployed?', project: 'kestrel' }, () => {});
    expect(half).toMatchObject({ ok: false, reason: 'failed', text: expect.stringContaining('after the session had started checking') });
    expect(fakes.filter((f) => f.turns.some((t) => t.includes('Is the export deployed?')))).toHaveLength(1); // no other process was asked
    const [failed] = await db.sql<{ status: string; error: string }[]>`
      SELECT status, error FROM runs WHERE context_manifest->>'question' = 'Is the export deployed?'`;
    expect(failed).toEqual({ status: 'failed', error: 'shed_after_tools' });
  });

  it('prepare keeps an unchanged spare, replaces a changed one, closes those neither selected nor last used; nothing under a halt', async () => {
    const p = newPool();
    await p.prepare({ project: 'kestrel' });
    await p.prepare({ project: 'kestrel' });
    expect(fakes).toHaveLength(1); // the same context: kept
    // A new message naming the project: the page's next open replaces the spare with the new context.
    await db.sql`INSERT INTO events (source_id, domain, direction, object_key, object_version, occurred_at, thread_key, author_id, text,
                                     content_hash, origin)
      VALUES ('slack-work', 'work', 'in', 'slack:T0:C0GEN:new-1', 1, '2026-12-18T09:00:00Z', 'slack:T0:C0GEN:new-1', ${s.ids['priya'] ?? null},
              'Kestrel: the CSV export spec is in review now.', '\\x01', 'external')`;
    await p.prepare({ project: 'kestrel' });
    expect(fakes).toHaveLength(2);
    expect(fakes[0]?.closed).toBe(true);
    expect(fakes[1]?.o.systemPrompt).toContain('the CSV export spec is in review now');
    // The owner asks on kestrel, then picks Everything: kestrel's next spare (the last used) stays, Everything's starts.
    await p.ask({ text: 'Where is the spec?', project: 'kestrel' }, () => {});
    await wait(() => fakes.length === 3 && fakes[2]?.turns.length === 1);
    await p.prepare({ project: null });
    const everything = fakes.find((f) => f.o.session?.cwd === s.knowledgeDir);
    expect(everything?.closed).toBe(false);
    expect(fakes[2]?.closed).toBe(false); // the last used project's
    // Another chip: Everything's spare is neither selected nor last used any more.
    await p.prepare({ project: 'osprey' });
    await wait(() => everything?.closed === true);
    expect(everything?.closed).toBe(true);
    expect(fakes[2]?.closed).toBe(false);
    // Halted: nothing warms, nothing restarts.
    const n = fakes.length;
    put(root, 'halt/HALT', '{"reason":"test"}');
    await p.prepare({ project: 'kestrel', model: 'fable' });
    await p.start();
    expect(fakes).toHaveLength(n);
  });

  it('a forget closes every warm process within the poll, and those built at its HEAD once the redaction\'s commit moves it', async () => {
    const p = newPool({ forgetPollMs: 20 });
    await p.prepare({ project: 'kestrel' });
    const a = fakes[0];
    expect(a?.alive).toBe(true);
    await audit(db.sql, { actor: 'owner:cli', event: 'memory.forget', ref: null, payload: { kind: 'event' } });
    await wait(() => a?.closed === true);
    expect(a?.closed).toBe(true);
    // Built again at the same knowledge HEAD (the redaction not committed yet): closed when the commit lands.
    await p.prepare({ project: 'kestrel' });
    const b = fakes[1];
    expect(b?.alive).toBe(true);
    put(s.knowledgeDir, 'projects/kestrel/notes/redacted.md', '# A note\n[forgotten]\n');
    commit(s.knowledgeDir, 'forget: redact');
    await wait(() => b?.closed === true);
    expect(b?.closed).toBe(true);
    await p.prepare({ project: 'kestrel' });
    const c = fakes[2];
    await new Promise((r) => setTimeout(r, 100));
    expect(c?.alive).toBe(true); // built after the redaction's commit: it stays
  });

  it('a forget during an answer stops it at once; its run keeps no text, question or steps, even when the forget wiped it mid-answer', async () => {
    const p = newPool({ warmUp: false, forgetPollMs: 20 });
    let release = (): void => {};
    script = { steps: [{ name: 'Grep', label: 'Grep Bluefin' }], hold: new Promise<void>((r) => { release = r; }) };
    const deltas: string[] = [];
    const asking = p.ask({ text: 'What does Bluefin Labs want from Kestrel?', project: 'kestrel' }, (d) => deltas.push(d));
    await wait(() => fakes.some((f) => f.kill !== undefined));
    const busy = fakes.find((f) => f.kill !== undefined);
    // The forget (gate/forget.ts) wipes the running run and appends its audit row; the pool sees it within the poll.
    await db.sql`SELECT forget_quick_answers(ARRAY[]::text[], ARRAY['bluefin labs'])`;
    await audit(db.sql, { actor: 'owner:cli', event: 'memory.forget', ref: null, payload: { kind: 'event' } });
    const r = await asking;
    release();
    expect(busy?.closed).toBe(true); // killed mid-turn, not left to finish
    expect(busy?.deltasAfterClose).toBe(0);
    expect(r).toMatchObject({ ok: false, reason: 'failed', text: expect.stringContaining('A forget ran') });
    expect(deltas.join('')).not.toContain('January 15');
    const runs = await db.sql<{ status: string; error: string; output: unknown; q: string; steps: unknown }[]>`
      SELECT status, error, output, context_manifest->>'question' AS q, context_manifest->'steps' AS steps
      FROM runs WHERE trigger_kind = 'quick' ORDER BY started_at DESC LIMIT 1`;
    expect(runs).toEqual([{ status: 'failed', error: 'forgotten', output: null, q: '[forgotten]', steps: [] }]);

    // A forget that lands while the turn finishes, before the pool's poll: the run is written, then wiped again.
    const q = newPool({ warmUp: false, forgetPollMs: 60_000 });
    await q.ask({ text: 'Warm it', project: 'kestrel' }, () => {}); // reads the newest forget
    script = { before: async () => {
      await db.sql`SELECT forget_quick_answers(ARRAY[]::text[], ARRAY['bluefin labs'])`;
      await audit(db.sql, { actor: 'owner:cli', event: 'memory.forget', ref: null, payload: { kind: 'event' } });
    } };
    const late = await q.ask({ text: 'And what does Bluefin Labs need?', project: 'kestrel' }, () => {});
    expect(late).toMatchObject({ ok: false, text: expect.stringContaining('A forget ran') });
    const [row] = await db.sql<{ output: unknown; q: string }[]>`
      SELECT output, context_manifest->>'question' AS q FROM runs WHERE trigger_kind = 'quick' ORDER BY started_at DESC LIMIT 1`;
    expect(row).toEqual({ output: null, q: '[forgotten]' });
    await q.close();
  });

  it('each process of a project has its own worktree, on the upstream\'s newest commit; a clean one goes when it is closed', async () => {
    const p = newPool();
    await p.prepare({ project: 'kestrel', model: 'opus' });
    await p.prepare({ project: 'kestrel', model: 'fable' });
    const [a, b] = fakes;
    const dirA = a?.o.session?.cwd ?? '';
    const dirB = b?.o.session?.cwd ?? '';
    expect(dirA).not.toBe(dirB);
    // A scratch edit in one process's worktree, then the project's upstream moves the same file.
    expect(existsSync(dirA)).toBe(false); // the Opus spare, no longer selected: closed, its clean worktree removed
    writeFileSync(join(dirB, 'src', 'worker.ts'), 'export const BATCH_SECONDS = 30; // a session\'s scratch edit\n');
    const repo = join(s.mirrorsDir, 'example-org', 'kestrel');
    put(repo, 'src/worker.ts', 'export const BATCH_SECONDS = 10;\nexport const FLUSH_ON_SHUTDOWN = true;\n');
    const head = commit(repo, 'Batch every 10 seconds', '2026-12-18T08:00:00Z');
    // A process started now starts on the new commit.
    const r = await p.ask({ text: 'How often does the worker batch?', project: 'kestrel', model: 'opus' }, () => {});
    expect(r.ok).toBe(true);
    const used = fakes.find((f) => f.turns.some((t) => t.includes('How often')));
    const dirC = used?.o.session?.cwd ?? '';
    expect(execFileSync('git', ['-C', dirC, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()).toBe(head);
    expect(readFileSync(join(dirC, 'src', 'worker.ts'), 'utf8')).toContain('BATCH_SECONDS = 10');
    await wait(() => fakes.length >= 4);
    const dirs = fakes.map((f) => f.o.session?.cwd ?? '');
    expect(new Set(dirs).size).toBe(dirs.length); // never two processes in one directory
    // Closed: the clean worktrees and their branches go; the one with the scratch edit is kept.
    await p.close();
    pool = null;
    for (const d of dirs.filter((x) => x !== dirB)) expect(existsSync(d)).toBe(false);
    expect(existsSync(dirB)).toBe(true);
    const branches = execFileSync('git', ['-C', repo, 'branch', '--list', 'quick/*'], { encoding: 'utf8' });
    expect(branches).not.toContain(dirA.split('/').at(-1) ?? 'x');
    expect(branches).toContain(dirB.split('/').at(-1) ?? 'x');
    // A new serve's start sweeps what a stopped one left, but a worktree with uncommitted work.
    const leftover = join(worktrees, 'quick', 'kestrel.qzz-abcdef');
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '-b', 'quick/kestrel.qzz-abcdef', leftover, 'main']);
    await newPool().start();
    expect(existsSync(leftover)).toBe(false);
    expect(existsSync(dirB)).toBe(true);
    expect(readdirSync(join(worktrees, 'quick')).filter((n) => n.startsWith('kestrel.q')).length).toBeGreaterThan(0);
  });

  it('Everything: a question naming one project with a repository goes to that project\'s process, and says so', async () => {
    const p = newPool({ warmUp: false });
    await p.prepare({});
    const everything = fakes[0];
    expect(everything?.o.systemPrompt).toContain('<repositories>');
    expect(everything?.o.systemPrompt).toContain(`git -C ${join(s.mirrorsDir, 'example-org', 'kestrel')} show refs/heads/main:<path>`);
    const r = await p.ask({ text: 'How do I deploy Kestrel to prod?', project: null }, () => {});
    expect(r).toMatchObject({ ok: true, project: 'kestrel', model: 'opus' });
    const used = fakes.find((f) => f.turns.some((t) => t.includes('How do I deploy Kestrel')));
    expect(used?.o.session?.cwd?.startsWith(`${join(worktrees, 'quick', 'kestrel')}.q`)).toBe(true);
    expect(used?.o.systemPrompt).toContain('<project_context project="kestrel"');
    if (!r.ok) throw new Error('no answer');
    const [run] = await db.sql<{ m: Record<string, unknown> }[]>`SELECT context_manifest AS m FROM runs WHERE id = ${r.answerId}`;
    expect(run?.m).toMatchObject({ chip: null, project: 'kestrel', routed: true });
    expect(await p.last()).toEqual({ project: null, model: 'opus' }); // the page stays on Everything
    // Its follow-up, still on Everything: the same process, a short turn (the question it follows names the project).
    const f = await p.ask({ followUpOf: r.answerId, text: 'shorter', project: null }, () => {});
    expect(f).toMatchObject({ ok: true, project: 'kestrel' });
    expect(used?.turns.at(-1)).toMatch(/^<owner>/);
    // By its alias too; a question naming no project, or only one without a repository, stays on Everything.
    expect(await p.ask({ text: 'Is kestrel-ingest on call this week?', project: null }, () => {})).toMatchObject({ project: 'kestrel' });
    expect(await p.ask({ text: 'What is the Osprey freeze about?', project: null }, () => {})).toMatchObject({ project: null });
    expect(await p.ask({ text: 'What is on today?', project: null }, () => {})).toMatchObject({ project: null });
  });

  it('a follow-up asked after a model switch is answered on the model selected, by a fresh process with the last answer', async () => {
    const p = newPool({ warmUp: false });
    const a = await p.ask({ text: 'Who is the pilot customer?', project: 'kestrel', model: 'opus' }, () => {});
    if (!a.ok) throw new Error('no answer');
    const b = await p.ask({ followUpOf: a.answerId, text: 'and who is the account manager?', project: 'kestrel', model: 'fable' }, () => {});
    expect(b).toMatchObject({ ok: true, project: 'kestrel', model: 'fable' });
    const fable = fakes.find((f) => f.o.model === 'claude-fable-5-2' && f.turns.some((t) => t.includes('account manager')));
    expect(fable?.turns.at(-1)).toContain('<earlier');
  });
});

describe('plainStep', () => {
  it('says what a tool call does in the owner\'s words, with no path above the working copy', () => {
    const cwd = '/data/worktrees/quick/kestrel';
    expect(plainStep('Read', `Read ${cwd}/src/export.ts`, cwd)).toBe('Reading src/export.ts');
    expect(plainStep('Read', 'Read /etc/somewhere/deep/file.md', cwd)).toBe('Reading deep/file.md');
    expect(plainStep('Grep', 'Grep csv_export', cwd)).toBe('Searching the code for “csv_export”');
    expect(plainStep('Glob', 'Glob **/*.md', cwd)).toBe('Looking for files: **/*.md');
    expect(plainStep('Bash', 'Show the latest commits', cwd)).toBe('Show the latest commits');
    expect(plainStep('Bash', undefined, cwd)).toBe('Running a command');
    expect(plainStep('WebFetch', 'WebFetch https://docs.example.com/a/b', cwd)).toBe('Reading docs.example.com');
    expect(plainStep('WebSearch', 'WebSearch csv rfc', cwd)).toBe('Searching the web for “csv rfc”');
    expect(plainStep('Task', 'Find the export code', cwd)).toBe('Asking a helper: Find the export code');
    expect(plainStep('mcp__sbrain__message_find', 'Looking up messages: priya', cwd)).toBe('Looking up messages: priya');
    expect(plainStep('mcp__github__get_issue', 'get_issue', cwd)).toBe('Using github: get_issue');
    expect(plainStep('Edit', `Edit ${cwd}/README.md`, cwd)).toBe('Editing README.md');
  });
});
