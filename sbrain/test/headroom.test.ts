// Lane headroom (ROADMAP §16 step 4, plan B1; D-295; src/llmproxy/headroom.ts): the brief's Lanes line, `sbrain status`,
// `/status` and alert 3 read the picker's inputs with the picker's rule (a lane is closed only when its vendor refuses
// it, D-316). Pure cases on fixed inputs (each lane's words, the line omitted without observations, a ladder exhausted
// only when every rung is refused), then the database reads (spend, the brief's line, the alert's conditions).

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { telegramBotApi } from '../src/cockpit/telegram.js';
import { loadInstanceConfig } from '../src/core/config.js';
import type { Lane } from '../src/core/lanes.js';
import type { Logger } from '../src/core/log.js';
import { exhaustedOf, headroomOf, instanceHeadroomConfig, laneModels, lanesText, laneText, readHeadroom,
  type LaneHeadroom } from '../src/llmproxy/headroom.js';
import type { PoolInputs } from '../src/llmproxy/picker.js';
import { pickLane, type PoolLanes, type PoolWindow } from '../src/llmproxy/pool.js';
import { recordCheck } from '../src/ops/checks.js';
import { evaluateAlerts } from '../src/ops/alerts.js';
import { briefDeps, buildBrief } from '../src/orch/brief.js';
import { createLanePicker } from '../src/llmproxy/picker.js';
import type { Sql } from '../src/core/db.js';
import { gateRegistry } from '../src/gate/actions.js';
import { defaultModels, modelRoute } from '../src/runner/models.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';
import { MOCK_TOKEN, TelegramBotMock } from './support/telegram-bot-mock.js';

const NOW = new Date('2030-01-07T12:00:00Z'); // a Monday; pure cases only take it as an argument
const H = 3_600_000;
const at = (ms: number, from = NOW): Date => new Date(from.getTime() + ms);
const w = (lane: Lane, account: string, window: string, utilization: number | null, o: Partial<PoolWindow> = {}): PoolWindow =>
  ({ lane, account, window, status: 'allowed', utilization, resetsAt: at(26 * H), observedAt: at(-60_000), ...o });
const inputs = (windows: PoolWindow[], o: Partial<PoolInputs> = {}): PoolInputs => ({ windows, ...o });
const REJ = { status: 'rejected' } as const;

const PLANS: PoolLanes = { claude: [{ lane: 'claude-a', account: 'a' }, { lane: 'claude-b', account: 'b' }], codex: [], gemini: null };
const ALL: PoolLanes = { claude: [...PLANS.claude, { lane: 'claude-api', account: 'default' }], codex: [{ account: 'main' }],
  gemini: { account: 'default' } };
const text = (h: LaneHeadroom[]): string | null => lanesText(h, 'UTC');

describe('headroom (pure)', () => {
  it('omits the line when nothing was observed, configured or not', () => {
    expect(text(headroomOf(inputs([]), {}, NOW))).toBeNull();
    expect(headroomOf(inputs([]), {}, NOW)).toEqual([]);
    expect(text(headroomOf(inputs([]), { lanes: ALL }, NOW))).toBeNull(); // configured, never observed: still nothing
  });

  it('each plan and codex account: binding window, utilization, reset; no reserve (D-316); refused; never seen', () => {
    const ws = [w('claude-a', 'a', '5h', 0.62, { resetsAt: at(2 * H) }), w('claude-a', 'a', '7d', 0.3),
      w('codex', 'main', '7d', 0.99, { resetsAt: at(30 * H) })];
    expect(text(headroomOf(inputs(ws), { lanes: ALL }, NOW))).toBe(
      'claude-a 5h 62% (resets Mon 14:00) · claude-b no data yet · codex/main 7d 99% (resets Tue 18:00)'
      + ' · claude-api $0.00 this month · gemini-api $0.00 this month');
    const refused = [w('claude-b', 'b', '5h', 0.4, { status: 'rejected', resetsAt: at(3 * H) })];
    expect(text(headroomOf(inputs(refused), { lanes: PLANS }, NOW))).toBe('claude-a no data yet · claude-b 5h rejected (refused until Mon 15:00)');
    // A lane whose windows all reset since they were seen has its headroom back.
    expect(laneText(headroomOf(inputs([w('claude-a', 'a', '5h', 0.99, { resetsAt: at(-H) })]), {}, NOW)[0]!, 'UTC')).toBe('claude-a windows reset');
    // A codex account with no reading in the last 15 min (a lapsed sign-in: the poller writes nothing) says so; a plan
    // never ages out (it gets no header while the pick keeps work off it) (D-306).
    const stale = [w('codex', 'main', '7d', 0.3, { observedAt: at(-16 * 60_000) }), w('claude-a', 'a', '5h', 0.4, { observedAt: at(-24 * H) })];
    expect(text(headroomOf(inputs(stale), { lanes: { ...PLANS, codex: [{ account: 'main' }] } }, NOW)))
      .toBe('claude-a 5h 40% (resets Tue 14:00) · claude-b no data yet · codex/main no fresh reading (last Mon 11:44)');
    expect(text(headroomOf(inputs([w('codex', 'main', '7d', 0.3, { observedAt: at(-14 * 60_000) })]), {}, NOW))).toBe('codex/main 7d 30% (resets Tue 14:00)');
    // A read that succeeded with no 5h or 7d window: the poller's `overall` marker row (D-307), a signed-in account
    const marker = w('codex', 'main', 'overall', null, { resetsAt: null });
    expect(text(headroomOf(inputs([marker]), {}, NOW))).toBe('codex/main no window reported');
  });

  it('the gemini-plan lane (D-354): its windows like a plan\'s, a signed-out marker as refused, and seen without the configuration', () => {
    const lanes: PoolLanes = { ...PLANS, geminiPlan: { account: 'default' } };
    expect(text(headroomOf(inputs([w('gemini-plan', 'default', '5h', 0.4, { resetsAt: at(2 * H) }), w('gemini-plan', 'default', '7d', 0.1)]),
      { lanes }, NOW))).toBe('claude-a no data yet · claude-b no data yet · gemini-plan 5h 40% (resets Mon 14:00)');
    expect(laneText(headroomOf(inputs([w('gemini-plan', 'default', 'overall', null, { status: 'rejected', resetsAt: null })]), {}, NOW)[0]!, 'UTC'))
      .toBe('gemini-plan overall rejected (refused)');
    expect(laneModels(defaultModels(), 'gemini-plan')).toEqual(['gemini-4-hydrogen', 'gemini-4-neon']);
  });

  it('without the configuration: the observed lanes, and an API lane only once it spent this month (no cap, D-316)', () => {
    const spend = { 'claude-api': { dayMicros: 0, monthMicros: 0 }, 'gemini-api': { dayMicros: 2_100_000, monthMicros: 4_400_000 } };
    const h = headroomOf(inputs([w('claude-b', 'b', '7d', 0.12, { resetsAt: null })], { spend }), {}, NOW);
    expect(text(h)).toBe('claude-b 7d 12% · gemini-api $4.40 this month');
    // An API lane alone counts as an observation.
    expect(text(headroomOf(inputs([], { spend }), {}, NOW))).toBe('gemini-api $4.40 this month');
    expect(text(headroomOf(inputs([], { spend: { ...spend, 'claude-api': { dayMicros: 1, monthMicros: 3_200_000 } } }), { lanes: ALL }, NOW)))
      .toBe('claude-a no data yet · claude-b no data yet · codex/main no data yet · claude-api $3.20 this month · gemini-api $4.40 this month');
  });

  it('a ladder is exhausted only when every rung that can serve is refused; one lane refused is silent', () => {
    const models = defaultModels();
    const refused = (lane: 'claude-a' | 'claude-b', account: string, resets: number): PoolWindow => w(lane, account, '7d', 0.97, { ...REJ, resetsAt: at(resets) });
    // a plan at any utilization is not exhausted (no reserve, D-316)
    expect(exhaustedOf(inputs([w('claude-a', 'a', '7d', 1), w('claude-b', 'b', '7d', 1)]), models, { lanes: PLANS }, NOW)).toEqual([]);
    // plan A refused, plan B serves: nothing
    expect(exhaustedOf(inputs([refused('claude-a', 'a', 5 * H)]), models, { lanes: PLANS }, NOW)).toEqual([]);
    // both plans refused, plans only: every Claude route waits on the plans, one condition, until the first reopening
    const both = [refused('claude-a', 'a', 5 * H), refused('claude-b', 'b', 2 * H)];
    const plans = exhaustedOf(inputs(both), models, { lanes: PLANS }, NOW);
    expect(plans.map((x) => x.ladder)).toEqual(['claude-plans']);
    // The Writer and archive extraction use Gemini and the retrospective uses Codex (D-333, D-392).
    expect(plans[0]?.routes).toEqual(Object.keys(models.routes).filter((r) => r !== 'writer' && r !== 'absorb' && r !== 'initial_review' && r !== 'retrospective'));
    expect(plans[0]?.until).toEqual(at(2 * H));
    // with the Console key every Anthropic route overflows there: nothing waits
    const polled = [...both, w('codex', 'main', '7d', 0.1)];
    expect(exhaustedOf(inputs(polled), models, { lanes: ALL }, NOW)).toEqual([]);
    // plans and a codex account read by the poller: the routes with a codex rung (steps, missions, the review) run there;
    // the voice eval's judge is Claude only (D-351)
    const withCodex: PoolLanes = { ...PLANS, codex: [{ account: 'main' }] };
    const noCodexRung = ['lead', 'lead_thorough', 'curator', 'judge'];
    expect(exhaustedOf(inputs(polled), models, { lanes: withCodex }, NOW).map((x) => [x.ladder, x.routes])).toEqual([['claude-plans', noCodexRung]]);
    // a codex account with no fresh reading cannot take them (D-306): they wait too, as the picker says
    for (const codex of [[], [w('codex', 'main', '7d', 0.1, { observedAt: at(-H) })]]) {
      expect(exhaustedOf(inputs([...both, ...codex]), models, { lanes: withCodex }, NOW).map((x) => [x.ladder, x.routes]))
        .toEqual([['claude-plans+codex', ['qreader', 'recap', 'bulk', 'mission', 'review']], ['claude-plans', noCodexRung], ['codex', ['retrospective']]]);
    }
    // while halted the poller reads nothing (D-307): a stale codex account is judged by its last reading, so no page;
    // its reopening time is the plans' (the alert's text), never a codex retry
    const halted = exhaustedOf(inputs([...both, w('codex', 'main', '7d', 0.1, { observedAt: at(-H) })]), models, { lanes: withCodex }, NOW, { codexFresh: false });
    expect(halted.map((x) => [x.ladder, x.routes])).toEqual([['claude-plans', noCodexRung]]);
    // the poller's marker row for a read with no mapped window is a fresh reading: those routes have codex
    expect(exhaustedOf(inputs([...both, w('codex', 'main', 'overall', null, { resetsAt: null })]), models, { lanes: withCodex }, NOW).map((x) => x.ladder))
      .toEqual(['claude-plans']);
    // no lane configured or observed: a configuration gap, not an exhaustion
    expect(exhaustedOf(inputs([]), models, {}, NOW)).toEqual([]);
  });

  it('one condition per set of rungs, whatever their order in the ladder (mission: plans then codex; review: codex first)', () => {
    const models = defaultModels();
    expect(modelRoute(models, 'mission').ladder.map((s) => s.lane)).toEqual(['claude-plans', 'codex', 'claude-api']);
    expect(modelRoute(models, 'review').ladder.map((s) => s.lane)).toEqual(['codex', 'claude-plans', 'claude-api']);
    const lanes: PoolLanes = { ...PLANS, codex: [{ account: 'main' }] };
    const out = [w('claude-a', 'a', '7d', 0.97, REJ), w('claude-b', 'b', '7d', 0.98, REJ), w('codex', 'main', '7d', 0.99, REJ)];
    const x = exhaustedOf(inputs(out), models, { lanes }, NOW);
    expect(x.map((g) => g.ladder)).toEqual(['claude-plans+codex', 'claude-plans', 'codex']);
    expect(x[2]?.routes).toEqual(['retrospective']);
    expect(x[0]?.routes).toEqual(['qreader', 'recap', 'bulk', 'mission', 'review']);
  });

  it('judges a lane for the models the routes run there, as the picker does (D-296)', () => {
    const models = defaultModels();
    const opus = modelRoute(models, 'recap').ladder; // claude-plans on Opus
    const onA: PoolLanes = { claude: [{ lane: 'claude-a', account: 'a' }], codex: [], gemini: null };
    const picks = (ws: PoolWindow[]): string => pickLane({ ladder: opus, windows: ws, lanes: onA, now: NOW }).kind;
    expect(laneModels(models, 'claude-plans')).toContain(opus[0]?.model);
    expect(laneModels(models, 'claude-plans').some((m) => m.includes('fable'))).toBe(true); // lead_thorough
    // a refused window scoped to a family no route runs on the plans: neither closes the lane nor binds it
    const sonnet = [w('claude-a', 'a', '7d', 0.3), w('claude-a', 'a', '7d_sonnet', 0.97, REJ)];
    expect(text(headroomOf(inputs(sonnet), { lanes: onA }, NOW))).toBe('claude-a 7d 30% (resets Tue 14:00)');
    expect(picks(sonnet)).toBe('lane');
    // refused for Opus, open for Fable: still open (lead_thorough runs there), and the line says what is closed
    const opusFull = [w('claude-a', 'a', '7d', 0.3), w('claude-a', 'a', '7d_opus', 0.97, REJ)];
    const h = headroomOf(inputs(opusFull), { lanes: onA }, NOW);
    expect(h[0]).toMatchObject({ full: false, reopensAt: null });
    expect(text(h)).toBe('claude-a 7d 30% (resets Tue 14:00; 7d_opus rejected)');
    expect(picks(opusFull)).toBe('queue');
    // refused for every model run there: refused until the first of them reopens
    const allFull = [w('claude-a', 'a', '7d', 0.3), w('claude-a', 'a', '7d_opus', 0.97, REJ), w('claude-a', 'a', '7d_fable', 0.98, { ...REJ, resetsAt: at(30 * H) })];
    expect(text(headroomOf(inputs(allFull), { lanes: onA }, NOW))).toBe('claude-a 7d_fable rejected (refused until Tue 14:00)');
    // a route table that runs Sonnet on the plans: the same Sonnet window now closes the lane
    const onSonnet = { ...models, routes: { recap: { ...modelRoute(models, 'recap'),
      ladder: opus.map((s) => ({ ...s, model: 'claude-sonnet-5-1' })) } } };
    expect(text(headroomOf(inputs(sonnet), { lanes: onA, models: onSonnet }, NOW))).toBe('claude-a 7d_sonnet rejected (refused until Tue 14:00)');
  });

  it("a CLI's configuration: the instance's lanes when this shell sees a Claude credential, else the observed lanes", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sbrain-headroom-'));
    try {
      const base = { SBRAIN_ENV: 'dev', SBRAIN_DATA_DIR: dir };
      const none = await instanceHeadroomConfig(loadInstanceConfig(base), base);
      expect(none.lanes).toBeNull();
      expect(Object.keys(none.models?.routes ?? {})).toEqual(Object.keys(defaultModels().routes));
      // a Console key alone runs an instance (D-316)
      const key = { ...base, SBRAIN_CRED_ANTHROPIC_API_KEY: 'sk-ant-api-test' };
      expect((await instanceHeadroomConfig(loadInstanceConfig(key), key)).lanes).toEqual({
        claude: [{ lane: 'claude-api', account: 'default' }], codex: [], gemini: null, geminiPlan: null });
      const plan = { ...key, CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat-test' };
      expect((await instanceHeadroomConfig(loadInstanceConfig(plan), plan)).lanes).toEqual({
        claude: [{ lane: 'claude-a', account: 'a' }, { lane: 'claude-api', account: 'default' }], codex: [], gemini: null, geminiPlan: null });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("serve's brief reads the picker's lanes (one source with the pick)", () => {
    const sql = {} as Sql; // never queried: the picker reads only when it picks
    const picker = createLanePicker({ sql, lanes: ALL, models: defaultModels() });
    const deps = { sql, gate: { registry: gateRegistry(), timeZone: 'UTC' }, now: () => NOW, steps: { notifier: { deliver: async () => ({ status: 'unavailable' as const }) } } };
    expect(briefDeps({ ...deps, picker }).lanes).toMatchObject({ lanes: ALL });
    expect(briefDeps({ ...deps, picker: null }).lanes).toBeUndefined();
  });
});

describe.skipIf(!TEST_DB_URL)('headroom (database)', () => {
  let db: FreshDb;
  beforeEach(async () => { db = await freshDb(); });
  afterEach(async () => { await db.drop(); });

  const window = async (lane: string, account: string, name: string, utilization: number, resetsAt: Date, status = 'allowed'): Promise<void> => {
    await db.sql`INSERT INTO plan_windows (lane, account, provider, window_name, status, utilization, resets_at, representative, observed_at)
      VALUES (${lane}, ${account}, 'anthropic', ${name}, ${status}, ${utilization}, ${resetsAt}, true, now())`;
  };

  it('reads spend like the proxy writes it (no cap); the brief stores the lanes text but does not print it (D-358)', async () => {
    const now = new Date();
    expect(await readHeadroom(db.sql)).toEqual([]);
    await window('claude-a', 'a', '5h', 0.4, at(3 * H, now));
    await db.sql`INSERT INTO ledger (provider, kind, tokens, lane, account, usd_micros) VALUES ('google', 'settle', 10, 'gemini-api', 'default', 1250000)`;
    // a lane_budgets row left by an older version is read by nothing (D-316)
    await db.sql`INSERT INTO owner_settings (key, value) VALUES ('lane_budgets', ${db.sql.json({ 'gemini-api': { month: 30 } })})`;
    const h = await readHeadroom(db.sql, { lanes: { claude: [{ lane: 'claude-a', account: 'a' }], codex: [], gemini: { account: 'default' } } });
    expect(h.map((x) => (x.kind === 'api' ? `${x.lane} ${x.spend.monthMicros}` : `${x.lane} ${x.window?.utilization}`)))
      .toEqual(['claude-a 0.4', 'gemini-api 1250000']);
    const gate = { registry: gateRegistry(), timeZone: 'UTC' };
    const b = await buildBrief({ sql: db.sql, gate, now: () => now,
      lanes: { lanes: { claude: [{ lane: 'claude-a', account: 'a' }], codex: [], gemini: { account: 'default' } } } });
    const lines = b.text.split('\n');
    expect(b.text).not.toMatch(/Lanes|claude-a|gemini-api|tokens/);
    expect(lines.at(-1)).toMatch(/^Rien n'a eu besoin de toi depuis /);
    const [c] = await db.sql<{ lanes: string | null }[]>`SELECT counts->>'lanes' AS lanes FROM briefs WHERE id = ${b.id}`;
    expect(c?.lanes).toMatch(/^claude-a 5h 40% \(resets \w{3} \d\d:\d\d\) · gemini-api \$1\.25 this month$/);
  });

  it('alert 3: one plan refused is silent; the whole ladder refused is one alert until a lane reopens', async () => {
    const now = new Date();
    await window('claude-a', 'a', '7d', 1, at(30 * H, now), 'rejected');
    const plans = { lanes: { claude: [{ lane: 'claude-a' as const, account: 'a' }, { lane: 'claude-b' as const, account: 'b' }], codex: [], gemini: null } };
    expect((await evaluateAlerts(db.sql, now, plans)).filter((c) => c.alert === 3)).toEqual([]);
    // an observation from hours ago still counts: a refused lane gets no calls, so no fresher header
    await db.sql`INSERT INTO plan_windows (lane, account, provider, window_name, status, utilization, resets_at, observed_at)
      VALUES ('claude-b', 'b', 'anthropic', '5h', 'rejected', 1, ${at(2 * H, now)}, ${at(-8 * H, now)})`;
    const a3 = (await evaluateAlerts(db.sql, now, plans)).filter((c) => c.alert === 3);
    expect(a3.map((c) => c.key)).toEqual(['ladder:claude-plans']);
    expect(a3[0]?.what).toMatch(/^No lane serves qreader, recap, bulk, lead, /);
    expect(a3[0]?.what.length).toBeLessThanOrEqual(90);
    expect(a3[0]?.why).toMatch(/^claude-plans: all refused; the first one reopens \w{3} \d\d:\d\d UTC$/);
    await db.sql`DELETE FROM plan_windows WHERE lane = 'claude-b'`;
    expect((await evaluateAlerts(db.sql, now, plans)).filter((c) => c.alert === 3)).toEqual([]);
  });

  it('alert 3 while halted: a codex account the poller could not read is judged by its last reading, not paged (D-307)', async () => {
    const now = new Date();
    await window('claude-a', 'a', '7d', 0.97, at(30 * H, now), 'rejected');
    await window('claude-b', 'b', '7d', 0.98, at(30 * H, now), 'rejected');
    await db.sql`INSERT INTO plan_windows (lane, account, provider, window_name, status, utilization, resets_at, observed_at)
      VALUES ('codex', 'main', 'openai', '7d', 'allowed', 0.3, ${at(50 * H, now)}, ${at(-20 * 60_000, now)})`; // the halt began 20 min ago
    const lanes = { lanes: { claude: [{ lane: 'claude-a' as const, account: 'a' }, { lane: 'claude-b' as const, account: 'b' }],
      codex: [{ account: 'main' }], gemini: null } };
    const keys = async (): Promise<string[]> => (await evaluateAlerts(db.sql, now, lanes)).filter((c) => c.alert === 3).map((c) => c.key);
    expect(await keys()).toEqual(['ladder:claude-plans+codex', 'ladder:claude-plans', 'ladder:codex']); // not halted: the freshness rule pages
    await db.sql`INSERT INTO system_flags (key, value, updated_by) VALUES ('halt', '{"level": "full"}', 'owner:test')
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by`;
    try {
      expect(await keys()).toEqual(['ladder:claude-plans']); // the owner's own halt: no halt:system, no codex page
    } finally {
      await db.sql`DELETE FROM system_flags WHERE key = 'halt'`;
      await db.sql`DELETE FROM plan_windows`;
    }
  });

  it('serve hands the configured lanes to alert 3 and /status: plan B unseen keeps the ladder open', async () => {
    const OWNER = 777_000_333;
    const QUIET: Logger = { debug() {}, info() {}, warn() {}, error() {} };
    const { startServe } = await import('../src/serve.js');
    const dir = mkdtempSync(join(tmpdir(), 'sbrain-headroom-serve-'));
    const tg = new TelegramBotMock(OWNER);
    tg.pollDelayMs = 20;
    await tg.start();
    const now = new Date();
    await window('claude-a', 'a', '7d', 1, at(30 * H, now), 'rejected'); // plan A refused; plan B configured, never called
    // without the configuration the monitor would see plan A alone and call the ladder exhausted
    expect((await evaluateAlerts(db.sql, now)).filter((c) => c.alert === 3).map((c) => c.key)).toEqual(['ladder:claude-plans']);
    await recordCheck(db.sql, { kind: 'backup', ok: false }); // alert 4: proof that a monitor pass ran
    const served = await startServe({ sql: db.sql, env: 'dev', log: QUIET, haltSentinel: join(dir, 'halt', 'HALT'), dataDir: dir,
      mirrorsDir: join(dir, 'mirrors'), knowledgeDir: join(dir, 'knowledge'),
      stepEngine: { name: 'none', run: () => Promise.reject(new Error('no model in this test')) },
      leadEngine: { kind: 'fixture', reply: null } as never, proxy: { host: '127.0.0.1', port: 0 }, mcp: { host: '127.0.0.1', port: 0 },
      telegram: { api: telegramBotApi({ token: MOCK_TOKEN, baseUrl: tg.baseUrl }), ownerId: OWNER, ownerChatId: OWNER, pollTimeoutSec: 0 },
      pool: { lanes: PLANS, models: defaultModels() }, monitorMs: 30 });
    try {
      tg.queue.push({ update_id: 1, message: { message_id: 1, date: Math.floor(Date.now() / 1000), chat: { id: OWNER, type: 'private' },
        from: { id: OWNER }, text: '/status' } } as never);
      const reply = async (): Promise<string | undefined> => tg.sent('sendMessage').map((m) => String(m['text'])).find((t) => t.includes('Lanes:'));
      const keys = async (): Promise<string[]> => (await db.sql<{ key: string }[]>`SELECT key FROM alerts ORDER BY id`).map((r) => r.key);
      const end = Date.now() + 10_000;
      while ((!(await reply()) || !(await keys()).includes('check:backup')) && Date.now() < end) await new Promise((r) => setTimeout(r, 30));
      expect(await reply()).toMatch(/\nLanes: claude-a 7d rejected \(refused until \w{3} \d\d:\d\d\) · claude-b no data yet$/);
      await new Promise((r) => setTimeout(r, 150)); // a few more passes
      expect(await keys()).toEqual(['check:backup']);
    } finally {
      await served.stop();
      await tg.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
