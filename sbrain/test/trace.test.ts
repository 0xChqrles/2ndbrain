// `sbrain trace` (ARCHITECTURE.md §13.1; issue #14) against a fresh database, driving the real pipeline: sim say (with
// a duplicate delivery) → normalize → route → qread → case → consult through the real gate (agent_messages, callee
// session) → cos.case → draft → propose → notify through the real cockpit deliver (a local Bot API mock) → approve
// (telegram, the owner's `ask_actions` setting asks for the card, D-258) → outbox → case done; then an auto-executed
// case (the default, D-241) with its `done` notification. The step fakes meter their sessions through the llmproxy's store, as the proxy
// would. Asserts the timeline order, key lines, totals, prefixes and every root kind, redeliveries, read-only-ness,
// and snapshots the `--json` shape. Runs only with SBRAIN_TEST_DATABASE_URL.

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_WORLD_DIR } from '../src/cli/sim.js';
import { collectTrace, readOnly, resolveTraceId, runTrace, uuidV7Micros, isoMicros, fmtDuration, type Trace,
  type TraceEntry } from '../src/cli/trace.js';
import { deliver, notifierResult } from '../src/cockpit/cockpit.js';
import { deliverDue, notifierDeps } from '../src/orch/notifier.js';
import { telegramBotApi } from '../src/cockpit/telegram.js';
import { simSay } from '../src/conn/sim.js';
import type { JsonObject } from '../src/core/hash.js';
import { ConsultReply, type CosCaseOutput, type QReadOutput } from '../src/core/protocol.js';
import { gateRegistry } from '../src/gate/actions.js';
import { consultRequest, submitConsultReply } from '../src/gate/consult.js';
import { approve, closeSession, getCard, type GateDeps } from '../src/gate/gateway.js';
import { createLanePicker } from '../src/llmproxy/picker.js';
import { pgMeterStore } from '../src/llmproxy/store.js';
import { ZERO_USAGE } from '../src/llmproxy/usage.js';
import { drainJobs } from '../src/orch/jobs.js';
import { outboxTick, pipelineHandlers } from '../src/orch/start.js';
import type { OrchDeps } from '../src/orch/support.js';
import { loadWorld, seedWorld } from '../src/orch/world.js';
import { defaultModels } from '../src/runner/models.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';
import { MOCK_TOKEN, TelegramBotMock } from './support/telegram-bot-mock.js';

const T0 = new Date('2026-12-01T09:02:00Z'); // Tue 10:02 Paris
const MAIN = JSON.parse(readFileSync(join(DEFAULT_WORLD_DIR, 'scenarios/main-flow.json'), 'utf8')) as {
  steps: { say: { text: string } }[];
};
const MAIN_TEXT = MAIN.steps[0]?.say.text ?? '';
const OWNER = 5_000_000_001;
const ASK = 'Could we support the new scheduling strategy by Friday?';

const LEAD_REPLY = { answer: 'Feasible: strategy.ts already has the plug-in point.', verdict: 'feasible' as const, confidence: 0.8,
  est_effort: '1d' as const, risks: ['no perf benchmark'], citations: [{ kind: 'code' as const, id: 'src/strategy.ts:10-40' }] };

const fyi = (): QReadOutput => ({ v: 1, kind: 'fyi', topic: 'other', project: null, project_confidence: 0, people: [], asks: [],
  commitments: [], claimed_urgency: 'none', gist: 'fyi' });
const request = (quote: string, due: string): QReadOutput => ({
  v: 1, kind: 'request', topic: 'technical', project: null, project_confidence: 0.5, people: [],
  asks: [{ text: quote, quote, explicitness: 'explicit', addressee_hint: 'owner', due_text: due }],
  commitments: [], claimed_urgency: 'normal', gist: 'Alex asks whether the new scheduling strategy can ship by Friday',
});
const cosOut = (): CosCaseOutput => ({
  v: 1, decision: 'propose',
  what: 'Reply to Alex: support the new scheduling strategy by Fri 4 Dec',
  why: 'Alex needs it for the demo; the Lead says it is feasible in about a day',
  recommend: 'Approve the reply and record the commitment',
  content_spec: { v: 1, recipient: 'alex', lang: 'en', register: 'pro', facts: ['feasible', '~1d'],
    commitments: [{ what: 'Support the new scheduling strategy', due_text: null, use_ask_deadline: true }],
    plain_draft: 'Yes, we can support it by Friday.' },
  issue: null,
});

describe.skipIf(!TEST_DB_URL)('sbrain trace (live database, real pipeline with step fakes)', () => {
  let db: FreshDb;
  let dataDir: string;
  let now = T0;
  let deps: OrchDeps;
  let script: (text: string) => QReadOutput = () => fyi();
  const mock = new TelegramBotMock(OWNER);
  const gate: GateDeps = { registry: gateRegistry(), timeZone: 'Europe/Paris', now: () => now };
  const main: { caseId: string; eventId: string; rawId: string; proposalId: string; qreadSession: string; text: string[]; json: Trace } =
    { caseId: '', eventId: '', rawId: '', proposalId: '', qreadSession: '', text: [], json: null as unknown as Trace };

  const meter = async (sessionId: string, model: string, tokens: number, incomplete = false): Promise<void> => {
    await pgMeterStore(db.sql).settle({ sessionId, provider: 'anthropic', model, tokens, usage: { ...ZERO_USAGE }, incomplete,
      status: 200, lane: 'claude-a', account: 'a', usdMicros: null });
  };
  const run = async (argv: string[]): Promise<{ code: number; out: string[]; err: string[] }> => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runTrace(argv, db.sql, { out: (l) => out.push(l), err: (l) => err.push(l) });
    return { code, out, err };
  };
  const drain = () => drainJobs(db.sql, { handlers: pipelineHandlers(deps) });

  beforeAll(async () => {
    db = await freshDb();
    dataDir = mkdtempSync(join(tmpdir(), 'sbrain-trace-'));
    await seedWorld(db.sql, await loadWorld(DEFAULT_WORLD_DIR));
    await mock.start();
    const api = telegramBotApi({ token: MOCK_TOKEN, baseUrl: mock.baseUrl });
    deps = {
      sql: db.sql, gate, now: () => now,
      // The engine pool's picker over two plans, none observed yet: every step lands on plan A (D-293).
      picker: createLanePicker({ sql: db.sql, models: defaultModels(),
        lanes: { claude: [{ lane: 'claude-a', account: 'a' }, { lane: 'claude-b', account: 'b' }], codex: [], gemini: null } }),
      steps: {
        qreader: { classify: async (e, _c, auth) => {
          await meter(auth.sessionId, 'claude-haiku-4-5', 1_500);
          // what the step engine reports to the run (runs.model and runs.tokens, D-293)
          auth.onUsage?.({ model: 'claude-haiku-4-5', inputTokens: 1_500, outputTokens: 200, cacheReadTokens: 30, cacheWriteTokens: 0 });
          return script(e.text);
        } },
        consulter: { consult: async (i) => {
          // What serve wires: the gate mints the callee session and writes consult.request; the Lead answers through
          // consult_reply (here: the gate function the MCP tool calls); the callee session is closed.
          const r = await consultRequest(db.sql, gate, { fromSessionId: i.fromSessionId, toAgent: i.leadAgent, caseId: i.caseId,
            request: i.request });
          if (!r.ok) return { status: 'failed', reason: r.reason };
          await meter(r.callee.sessionId, 'claude-opus-4-1', 9_000);
          await meter(r.callee.sessionId, 'claude-opus-4-1', 1_200, true); // a stream that ended without final usage
          const rep = await submitConsultReply(db.sql, gate, { sessionId: r.callee.sessionId, reply: LEAD_REPLY });
          await closeSession(db.sql, r.callee.sessionId);
          if (!rep.ok) return { status: 'failed', reason: rep.reason };
          return { status: 'answered', messageId: rep.replyId,
            reply: ConsultReply.parse({ ...LEAD_REPLY, v: 1, related_work: [] }) as unknown as JsonObject };
        } },
        cos: { caseStep: async (_i, auth) => {
          await meter(auth.sessionId, 'claude-sonnet-4-5', 4_000);
          return cosOut();
        } },
        writer: { draft: async (_i, auth) => {
          await db.sql`INSERT INTO ledger (session_id, provider, model, kind, tokens, usage, incomplete, status)
                       VALUES (${auth.sessionId}, 'google', 'gemini-2.5-flash', 'settle', 800, '{}', false, 200)`;
          return { v: 1, text: `Hi Alex, yes: we can support the new scheduling strategy by Friday.` };
        } },
        notifier: { deliver: async (n) => notifierResult(await deliver({ sql: db.sql, gate, api, ownerChatId: OWNER, now: () => now }, n.id)) },
      },
    };

    // The main flow (ROADMAP §15.1) on the asked path, so the trace shows the approval and its single uses.
    await db.sql`INSERT INTO owner_settings (key, value) VALUES ('ask_actions', '["*"]')`;
    script = (text) => (text === MAIN_TEXT ? request(ASK, 'by Friday') : fyi());
    const said = await simSay(db.sql, { as: 'alex', channel: 'runtime', text: MAIN_TEXT, at: now, thread: null, dup: true,
      channelType: 'channel', files: [], forwardedFrom: null }, { dataDir });
    expect(said.deliveries[1]).toBeNull();
    await drain();
    const [c] = await db.sql<{ id: string; source_event: string; state: string }[]>`
      SELECT id, source_event, state FROM cases WHERE thread_key = ${said.threadKey}`;
    expect(c?.state).toBe('proposed');
    const [p] = await db.sql<{ id: string }[]>`SELECT id FROM proposals WHERE case_id = ${c!.id}`;
    now = new Date('2026-12-01T12:30:05Z'); // the 13:30 Paris window: the card is delivered then (§15.1 step 9)
    await deliverDue(notifierDeps(deps));
    const card = await getCard(db.sql, gate, p!.id);
    expect(await approve(db.sql, gate, { proposalId: p!.id, renderedHash: card!.renderedHash.slice(0, 8), channel: 'telegram',
      channelRef: '1000' })).toMatchObject({ ok: true });
    await outboxTick(deps);
    expect((await db.sql<{ state: string }[]>`SELECT state FROM cases WHERE id = ${c!.id}`)[0]?.state).toBe('done');
    await db.sql`DELETE FROM owner_settings WHERE key = 'ask_actions'`;
    const [s] = await db.sql<{ id: string }[]>`SELECT id FROM sessions WHERE agent_id = 'qreader' AND tree_id = ${c!.source_event}`;
    main.caseId = c!.id;
    main.eventId = c!.source_event;
    main.rawId = said.deliveries[0] ?? '';
    main.proposalId = p!.id;
    main.qreadSession = s!.id;
  });

  afterAll(async () => {
    await mock.stop();
    rmSync(dataDir, { recursive: true, force: true });
    await db.drop();
  });

  it('prints the main flow as one ordered timeline, with the key lines and totals', async () => {
    const r = await run([main.caseId]);
    expect(r.code).toBe(0);
    main.text = r.out;
    const text = r.out.join('\n');
    expect(r.out[0]).toBe(`trace case ${main.caseId}`);
    expect(r.out[1]).toBe('scope: 1 case, 1 event, 1 raw delivery, 1 proposal, 6 sessions');

    const lines = r.out.slice(3, -1);
    const idx = (re: RegExp, from = 0): number => {
      const i = lines.findIndex((l, n) => n >= from && re.test(l));
      expect(i, `no line matches ${re}`).toBeGreaterThanOrEqual(0);
      return i;
    };
    // The pipeline, in order (each found after the previous one).
    const milestones: RegExp[] = [
      /^\s+\+0\.000s {2}raw +\S+ sim external_id=/,
      / job +#\d+ normalize \{raw=…\w{8}\} done after 1\/5 attempt/,
      / event +\S+ in sim by Alex \[runtime\] external: "Could we support the new scheduling strategy by Friday\? Need it for the demo\."/,
      / stage +normalize: message in sim:runtime from sim_user:alex/,
      / stage +route: scope=project:runtime project=runtime by channel author=active channel=runtime owner-member → qread/,
      / session +\S+ qreader via event priority=event lane=claude-a budget=20,000/,
      / run +qreader step event ok in \S+ model=claude-haiku-4-5 engine=claude-a tokens=1,500 in 200 out 30 cache-read session=/,
      / ledger +qreader anthropic\/claude-haiku-4-5 settle 1,500 tokens http 200 lane=claude-a\/a session=/,
      / stage +qread: request\/technical urgency=normal asks=1 · ask 0 → case \(explicit_ask_to_owner\) due 2026-12-04T17:00:00.000Z/,
      / case +\S+ opened \(now done, revision 0\) scope=project:runtime project=runtime sender=Alex deadline=2026-12-04T17:00:00.000Z \("by Friday"\) respond_by=2026-12-02T16:30:00.000Z consult=answered/,
      / case\.transition +new → investigating by orch:case\.open/,
      / case\.transition +investigating → awaiting_consult by orch:consult/,
      / run +pl:runtime agent consult\.r0 ok/,
      / session +\S+ pl:runtime via consult priority=event budget=200,000 depth=1 parent=…\w{8} \(cos\) closed after/,
      / message +consult\.request cos → pl:runtime answered: want=feasibility mode=quick budget=200,000/,
      / action +#0 consult\.request v1 allow \(now succeeded\) internal policy\[.*decision✓\(allow\)\]/,
      / ledger +pl:runtime anthropic\/claude-opus-4-1 settle 9,000 tokens/,
      / ledger +pl:runtime anthropic\/claude-opus-4-1 settle 1,200 tokens INCOMPLETE/,
      / message +consult\.reply pl:runtime → cos open: verdict=feasible confidence=0\.8 effort=1d citations=1 answer "Feasible: strategy\.ts/,
      / case\.transition +awaiting_consult → drafting by orch:consult/,
      / run +cos step case\.r0 ok in \S+ model=claude-opus-5-5 engine=claude-a session=/,
      / ledger +cos anthropic\/claude-sonnet-4-5 settle 4,000 tokens/,
      / run +writer step case\.r0 ok in \S+ model=claude-opus-5-5 engine=claude-a session=/,
      / ledger +writer google\/gemini-2\.5-flash settle 800 tokens/,
      / proposal +\S+ approved by cos: "Reply to Alex: support the new scheduling strategy by Fri 4 Dec" · why /,
      / action +#0 chat\.send v1 needs_approval \(now succeeded\) policy\[.*available✓ decision✓\(allow\)\] text="Hi Alex, yes/,
      / action +#1 commitment\.record v1 needs_approval \(now succeeded\)/,
      / audit +#\d+ proposal\.create by gate ref=…\w{8}/,
      / case\.transition +drafting → proposed by orch:propose/,
      / notification +proposal tier=decide delivery=now \(window_reached; was window\) delivered 2026-12-01T12:30:05\.000Z \(telegram message 1000\)/,
      / approval +telegram ref=1000 approved 2 action\(s\)/,
      / audit +#\d+ approval\.create by owner:telegram/,
      / approval\.use +approval …\w{8} consumed by #0 chat\.send \(single use\)/,
      / execution +#0 chat\.send succeeded \(approval\) → sim:/,
      / approval\.use +approval …\w{8} consumed by #1 commitment\.record/,
      / commitment +owner owes: "Support the new scheduling strategy" due 2026-12-04T17:00:00\.000Z \(open\)/,
      / execution +#1 commitment\.record succeeded \(approval\) → commitment:/,
      / case\.transition +executing → done by orch:outcome/,
    ];
    let at = 0;
    for (const m of milestones) at = idx(m, at) + 1;

    // Every entry is in time order; every line has an offset.
    const offsets = lines.map((l) => /^\s+\+(\S+)\s/.exec(l)?.[1]);
    expect(offsets.every((o) => o !== undefined)).toBe(true);
    // The duplicate delivery was dropped by UNIQUE: there's one raw row and no redelivery line.
    expect(lines.filter((l) => / raw(\.redelivery)? /.test(l))).toHaveLength(1);
    // Every job of this case is shown, and all are done.
    expect(lines.filter((l) => / job +#/.test(l)).every((l) => / done after /.test(l))).toBe(true);
    for (const task of ['normalize', 'route', 'qread', 'case.open', 'consult', 'cos.case', 'draft', 'propose', 'notify']) {
      expect(text).toMatch(new RegExp(` job +#\\d+ ${task.replace('.', '\\.')} `));
    }
    // Totals: weighted tokens of every settle row in scope, by agent, and the models.
    expect(r.out.at(-1)).toMatch(/^totals: wall \d+\.\d{3}s \(first → last entry\), \d+ entries; 16,500 weighted tokens in 5 ledger rows \(1 incomplete\) \(pl:runtime 10,200, cos 4,000, qreader 1,500, writer 800\); models: claude-haiku-4-5, claude-opus-4-1, claude-sonnet-4-5, gemini-2\.5-flash$/);
    // Text is truncated to 120 characters by default; --full prints it whole.
    expect(text).not.toContain('Recommend: Approve the reply');
    const fullOut = (await run([main.caseId, '--full'])).out.join('\n');
    expect(fullOut.length).toBeGreaterThan(text.length);
  });

  it('--json has a stable shape; entries are in time order; --full keeps text whole', async () => {
    const r = await run([main.caseId, '--json']);
    expect(r.code).toBe(0);
    expect(r.out).toHaveLength(1);
    const t = JSON.parse(r.out[0] ?? '') as Trace;
    main.json = t;
    expect(t).toMatchObject({ v: 1, root: { kind: 'case', id: main.caseId }, full: false,
      scope: { cases: [main.caseId], events: [main.eventId], raw_inbound: [main.rawId], proposals: [main.proposalId] } });
    const ats = t.entries.map((e) => e.at);
    expect([...ats].sort()).toEqual(ats);
    expect(t.totals).toMatchObject({ entries: t.entries.length, first: ats[0], last: ats.at(-1), tokens: 16_500, ledger_rows: 5,
      incomplete: 1, tokens_by_agent: { 'pl:runtime': 10_200, cos: 4_000, qreader: 1_500, writer: 800 } });
    const proposal = t.entries.find((e) => e.kind === 'proposal');
    const card = String(proposal?.data['card_text']);
    expect(card).toHaveLength(120);
    expect(card.endsWith('…')).toBe(true);
    const full = JSON.parse((await run([main.caseId, '--json', '--full'])).out[0] ?? '') as Trace;
    const [p] = await db.sql<{ card_text: string }[]>`SELECT card_text FROM proposals WHERE id = ${main.proposalId}`;
    expect(full.entries.find((e) => e.kind === 'proposal')?.data['card_text']).toBe(p?.card_text);
    expect(full.full).toBe(true);

    expect(jsonShape(t)).toMatchSnapshot();
  });

  it('resolves every root kind and unique prefixes to the same case trace', async () => {
    const caseEntries = sig(main.json.entries);
    const roots: [string, string][] = [['event', main.eventId], ['raw_inbound', main.rawId], ['proposal', main.proposalId],
      ['session', main.qreadSession], ['case', main.caseId]];
    for (const [kind, id] of roots) {
      const r = await run([id, '--json']);
      const t = JSON.parse(r.out[0] ?? '') as Trace;
      expect(t.root).toEqual({ kind, id });
      expect(sig(t.entries)).toEqual(caseEntries);
      // A unique prefix (dashes optional) resolves to the same row.
      expect(await resolveTraceId(db.sql, id.replace(/-/g, '').slice(0, 30))).toEqual({ kind, id });
    }
    // uuidv7 ids made in the same minute share their first 8 hex digits: a short prefix is ambiguous, and says so.
    const prefix = main.caseId.slice(0, 8);
    const amb = await run([prefix]);
    expect(amb.code).toBe(1);
    expect(amb.err.join('\n')).toMatch(new RegExp(`^${prefix} is ambiguous: .*case ${main.caseId}`));
    expect(await run(['ffffffff'])).toMatchObject({ code: 1, err: ['no case, event, proposal, raw_inbound or session matches ffffffff'] });
    expect((await run(['1234567'])).code).toBe(64);
    expect((await run(['not-an-id'])).code).toBe(64);
    expect((await run([main.caseId, '--verbose'])).code).toBe(64);
    expect((await run([])).code).toBe(64);
    expect(JSON.parse((await run(['ffffffff', '--json'])).out[0] ?? '')).toEqual({ error: 'not_found' });
  });

  it('shows a redelivery that normalized to the same message, from the event and from the redelivered row', async () => {
    script = () => fyi();
    now = new Date(T0.getTime() + 4 * 3_600_000);
    const said = await simSay(db.sql, { as: 'sam', channel: 'runtime', text: 'FYI the benchmark job is green again.', at: now,
      thread: null, dup: false, channelType: 'channel', files: [], forwardedFrom: null }, { dataDir });
    // A second delivery of the same message under another delivery key (a live delivery and a sweep, say).
    const [again] = await db.sql<{ id: string }[]>`
      INSERT INTO raw_inbound (source_id, account, external_id, payload)
      SELECT source_id, account, external_id || ':sweep', payload FROM raw_inbound WHERE id = ${said.deliveries[0] ?? ''}
      RETURNING id`;
    await drain();
    const [e] = await db.sql<{ id: string }[]>`SELECT id FROM events WHERE raw_id = ${said.deliveries[0] ?? ''}`;
    const t = await readOnly(db.sql, (tx) => collectTrace(tx, { kind: 'event', id: e!.id }));
    expect(t.scope).toMatchObject({ cases: [], events: [e!.id], proposals: [] });
    const redelivery = t.entries.find((x) => x.kind === 'raw.redelivery');
    expect(redelivery).toMatchObject({ id: again!.id, data: { event_id: e!.id } });
    expect(redelivery?.summary).toMatch(/: the same message as event …\w{8} \(no new event\)$/);
    expect(t.entries.filter((x) => x.kind === 'job' && x.data['task'] === 'normalize')).toHaveLength(2);
    expect(t.entries.find((x) => x.kind === 'stage' && x.id.endsWith(':route'))?.summary).toMatch(/→ qread$/);
    expect(t.entries.find((x) => x.kind === 'stage' && x.id.endsWith(':qread'))?.summary).toBe('qread: fyi/other urgency=none asks=0 · gist "fyi"');

    // Traced from the redelivered row, which no event points at.
    const fromRaw = await readOnly(db.sql, (tx) => collectTrace(tx, { kind: 'raw_inbound', id: again!.id }));
    expect(fromRaw.scope.events).toEqual([e!.id]);
    expect(fromRaw.scope.raw_inbound.sort()).toEqual([said.deliveries[0], again!.id].sort());
  });

  it('an auto-executed case shows its executions without an approval, and the done notification (D-258)', async () => {
    const text = 'Could we also keep the old strategy available until Friday?';
    script = (t) => (t === text ? request(text, 'until Friday') : fyi());
    now = new Date(T0.getTime() + 5 * 3_600_000);
    const said = await simSay(db.sql, { as: 'alex', channel: 'runtime', text, at: now, thread: null, dup: false,
      channelType: 'channel', files: [], forwardedFrom: null }, { dataDir });
    await drain();
    await outboxTick(deps);
    const [c] = await db.sql<{ id: string; state: string }[]>`SELECT id, state FROM cases WHERE thread_key = ${said.threadKey}`;
    expect(c?.state).toBe('done');
    const r = await run([c!.id]);
    expect(r.code).toBe(0);
    const lines = r.out.join('\n');
    expect(lines).toMatch(/ action +#0 chat\.send v1 allow \(now succeeded\)/);
    expect(lines).toMatch(/ execution +#0 chat\.send succeeded \(auto\) → sim:/);
    expect(lines).toMatch(/ execution +#1 commitment\.record succeeded \(auto\) → commitment:/);
    expect(lines).toMatch(/ notification +done tier=decide/);
    expect(lines).not.toMatch(/ approval(\.use)? /);
  });

  it('is read-only: it runs in a read-only transaction that refuses writes, and changes nothing', async () => {
    await expect(readOnly(db.sql, (tx) => tx`UPDATE cases SET updated_at = now()`)).rejects.toThrow(/read-only transaction/);
    const before = await fingerprint();
    await run([main.caseId, '--json', '--full']);
    await run([main.eventId]);
    expect(await fingerprint()).toEqual(before);
  });

  it('time helpers: uuidv7 microseconds, ISO with microseconds, durations', async () => {
    const [r] = await db.sql<{ id: string; us: string }[]>`
      SELECT id::text, (floor(extract(epoch FROM clock_timestamp()) * 1000000))::int8::text AS us FROM (SELECT uuidv7() AS id) x`;
    expect(Math.abs((uuidV7Micros(r!.id) ?? 0) - Number(r!.us))).toBeLessThan(5_000);
    expect(uuidV7Micros('00000000-0000-4000-8000-000000000000')).toBeNull();
    expect(isoMicros(1_796_115_600_123_456)).toBe('2026-12-01T09:00:00.123456Z');
    expect([0.042, 12.3456, 245.12, 10_925, 183_840].map(fmtDuration)).toEqual(['0.042s', '12.346s', '4m05.120s', '3h02m05s', '2d03h04m']);
  });

  /** Row counts of every table plus the audit head and the latest update stamps: any write changes one of them. */
  async function fingerprint(): Promise<unknown> {
    const tables = await db.sql<{ t: string }[]>`SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`;
    const counts: Record<string, number> = {};
    for (const { t } of tables) counts[t] = Number((await db.sql.unsafe(`SELECT count(*)::int AS n FROM ${t}`))[0]?.['n']);
    const [stamps] = await db.sql`SELECT (SELECT max(seq) FROM audit_log)::text AS audit, (SELECT max(updated_at) FROM jobs) AS jobs,
      (SELECT max(updated_at) FROM cases) AS cases, (SELECT count(*) FROM sessions WHERE closed_at IS NULL)::int AS open_sessions`;
    return { counts, stamps };
  }
});

/** The entry signature used to compare traces from different roots: kind and id, in order. */
function sig(entries: readonly TraceEntry[]): string[] {
  return entries.map((e) => `${e.kind}:${e.id}`);
}

/** The JSON shape: top-level keys, and the key set of each entry kind's `data` (values vary per run; keys don't). */
function jsonShape(t: Trace): unknown {
  const data: Record<string, string[]> = {};
  for (const e of t.entries) data[e.kind] = [...new Set([...(data[e.kind] ?? []), ...Object.keys(e.data)])].sort();
  return {
    trace: Object.keys(t).sort(),
    root: Object.keys(t.root).sort(),
    scope: Object.keys(t.scope).sort(),
    entry: [...new Set(t.entries.flatMap((e) => Object.keys(e)))].sort(),
    totals: Object.keys(t.totals).sort(),
    data: Object.fromEntries(Object.entries(data).sort(([a], [b]) => a.localeCompare(b))),
  };
}
