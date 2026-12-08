// `sbrain trace` (ARCHITECTURE.md §13.1; issue #14) against a fresh database, driving the real pipeline: sim say (with
// a duplicate delivery) → normalize → route → qread → the inbound session (D-327; a scripted main agent that proposes a
// reply and a commitment through the real gate, queued at once: no approval cards, D-318) → outbox. The fakes meter
// their sessions through the llmproxy's store, as the proxy would. Asserts the timeline order, key lines, totals,
// prefixes and every root kind, redeliveries, read-only-ness, and snapshots the `--json` shape. Runs only with
// SBRAIN_TEST_DATABASE_URL.

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_WORLD_DIR } from '../src/cli/sim.js';
import { collectTrace, readOnly, resolveTraceId, runTrace, uuidV7Micros, isoMicros, fmtDuration, type Trace,
  type TraceEntry } from '../src/cli/trace.js';
import { simSay } from '../src/conn/sim.js';
import type { QReadOutput } from '../src/core/protocol.js';
import { gateRegistry } from '../src/gate/actions.js';
import { propose, sessionByToken, type GateDeps } from '../src/gate/gateway.js';
import { createLanePicker } from '../src/llmproxy/picker.js';
import { pgMeterStore } from '../src/llmproxy/store.js';
import { ZERO_USAGE } from '../src/llmproxy/usage.js';
import { drainJobs } from '../src/orch/jobs.js';
import { outboxTick, pipelineHandlers } from '../src/orch/start.js';
import type { OrchDeps } from '../src/orch/support.js';
import { loadWorld, seedWorld } from '../src/orch/world.js';
import { defaultModels } from '../src/runner/models.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';
import { drafting } from './support/drafts.js';

const T0 = new Date('2026-12-01T09:02:00Z'); // Tue 10:02 Paris
const MAIN = JSON.parse(readFileSync(join(DEFAULT_WORLD_DIR, 'scenarios/main-flow.json'), 'utf8')) as {
  steps: { say: { text: string } }[];
};
const MAIN_TEXT = MAIN.steps[0]?.say.text ?? '';
const ASK = 'Could we support the new scheduling strategy by Friday?';

const fyi = (): QReadOutput => ({ v: 1, kind: 'fyi', topic: 'other', project: null, project_confidence: 0, people: [], asks: [],
  commitments: [], claimed_urgency: 'none', gist: 'fyi' });
const request = (quote: string, due: string): QReadOutput => ({
  v: 1, kind: 'request', topic: 'technical', project: null, project_confidence: 0.5, people: [],
  asks: [{ text: quote, quote, explicitness: 'explicit', addressee_hint: 'owner', due_text: due }],
  commitments: [], claimed_urgency: 'normal', gist: 'Alex asks whether the new scheduling strategy can ship by Friday',
});
describe.skipIf(!TEST_DB_URL)('sbrain trace (live database, real pipeline with step fakes)', () => {
  let db: FreshDb;
  let dataDir: string;
  let now = T0;
  let deps: OrchDeps;
  let script: (text: string) => QReadOutput = () => fyi();
  const gate: GateDeps = { registry: gateRegistry(), timeZone: 'Europe/Paris', now: () => now };
  const main: { eventId: string; rawId: string; proposalId: string; qreadSession: string; inboundSession: string; text: string[];
    json: Trace } = { eventId: '', rawId: '', proposalId: '', qreadSession: '', inboundSession: '', text: [], json: null as unknown as Trace };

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
        // The main agent's inbound session (D-327): it reads the seed's reply target, answers and records the commitment
        // through the gate, as its message_send (a drafted text, D-334) and action_submit calls would.
        agentRun: {
          run: async (i) => {
            const sid = await sessionByToken(db.sql, gate, i.sessionToken);
            await meter(sid ?? '', 'claude-opus-4-1', 4_000);
            await meter(sid ?? '', 'claude-opus-4-1', 1_200, true); // a stream that ended without final usage
            const seed = JSON.parse(/```json\n([\s\S]*?)\n```/.exec(i.prompt)?.[1] ?? 'null') as
              { reply: { type: string; params: Record<string, unknown> } };
            const thread = String(seed.reply.params['thread_key']);
            const r = await propose(db.sql, gate, { sessionId: sid ?? '', what: 'Reply to Alex: support the new scheduling strategy by Fri 4 Dec',
              why: 'Alex needs it for the demo; the Lead says it is feasible in about a day',
              recommend: 'Approve the reply and record the commitment', idem: `reply:${thread}`,
              actions: await drafting(db.sql, sid ?? '', [{ type: seed.reply.type,
                params: { ...seed.reply.params, text: 'Hi Alex, yes: we can support the new scheduling strategy by Friday.' } },
                { type: 'commitment.record', params: { side: 'me', text: 'Support the new scheduling strategy', due_at: '2026-12-04T17:00:00.000Z',
                  thread_key: thread } }]) });
            if (!r.ok) throw new Error(r.reason);
            return { text: 'Replied to Alex.', engineSessionId: null };
          },
          missionWorkspace: async () => { throw new Error('no missions here'); },
        },
        notifier: { deliver: async () => ({ status: 'sent' as const }) },
        writer: { draft: async () => { throw new Error('no Writer here'); } },
      },
    };

    // The main flow (ROADMAP §15.1): the reply runs at once (D-241, D-318).
    script = (text) => (text === MAIN_TEXT ? request(ASK, 'by Friday') : fyi());
    const said = await simSay(db.sql, { as: 'alex', channel: 'runtime', text: MAIN_TEXT, at: now, thread: null, dup: true,
      channelType: 'channel', files: [], forwardedFrom: null }, { dataDir });
    expect(said.deliveries[1]).toBeNull();
    await drain();
    const [e] = await db.sql<{ id: string }[]>`SELECT id FROM events WHERE raw_id = ${said.deliveries[0] ?? ''}`;
    const [p] = await db.sql<{ id: string; session_id: string }[]>`
      SELECT p.id, p.session_id FROM proposals p JOIN runs r ON r.session_id = p.session_id
      WHERE r.trigger_kind = 'inbound' AND r.trigger_ref = ${e!.id}`;
    await outboxTick(deps);
    const [s] = await db.sql<{ id: string }[]>`SELECT id FROM sessions WHERE agent_id = 'qreader' AND tree_id = ${e!.id}`;
    main.eventId = e!.id;
    main.rawId = said.deliveries[0] ?? '';
    main.proposalId = p!.id;
    main.qreadSession = s!.id;
    main.inboundSession = p!.session_id;
  });

  afterAll(async () => {
    rmSync(dataDir, { recursive: true, force: true });
    await db.drop();
  });

  it('prints the main flow as one ordered timeline, with the key lines and totals', async () => {
    const r = await run([main.eventId]);
    expect(r.code).toBe(0);
    main.text = r.out;
    const text = r.out.join('\n');
    expect(r.out[0]).toBe(`trace event ${main.eventId}`);
    expect(r.out[1]).toBe('scope: 1 event, 1 raw delivery, 1 proposal, 2 sessions');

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
      / session +\S+ qreader via event priority=event lane=claude-a/,
      / run +qreader step event ok in \S+ model=claude-haiku-4-5 engine=claude-a tokens=1,500 in 200 out 30 cache-read session=/,
      / ledger +qreader anthropic\/claude-haiku-4-5 settle 1,500 tokens http 200 lane=claude-a\/a session=/,
      / stage +qread: request\/technical urgency=normal asks=1 · ask 0 → act \(explicit_ask_to_owner\) due 2026-12-04T17:00:00.000Z/,
      / job +#\d+ inbound \{event=…\w{8}\} done after 1\/2 attempt/,
      / session +\S+ main via event priority=event lane=claude-a/,
      / run +main agent inbound ok in \S+ model=claude-opus-5-5 engine=claude-a session=/,
      / ledger +main anthropic\/claude-opus-4-1 settle 4,000 tokens/,
      / ledger +main anthropic\/claude-opus-4-1 settle 1,200 tokens INCOMPLETE/,
      / proposal +\S+ approved by main: "Reply to Alex: support the new scheduling strategy by Fri 4 Dec" · why /,
      / action +#0 chat\.send v1 allow \(now succeeded\) policy\[.*available✓ decision✓\(allow\)\] text="Hi Alex, yes/,
      / action +#1 commitment\.record v1 allow \(now succeeded\)/,
      / audit +#\d+ proposal\.create by gate ref=…\w{8}/,
      / execution +#0 chat\.send succeeded \(auto\) → sim:/,
      / commitment +owner owes: "Support the new scheduling strategy" due 2026-12-04T17:00:00\.000Z \(open\)/,
      / execution +#1 commitment\.record succeeded \(auto\) → commitment:/,
    ];
    let at = 0;
    for (const m of milestones) at = idx(m, at) + 1;

    // Every entry is in time order; every line has an offset.
    const offsets = lines.map((l) => /^\s+\+(\S+)\s/.exec(l)?.[1]);
    expect(offsets.every((o) => o !== undefined)).toBe(true);
    // The duplicate delivery was dropped by UNIQUE: there's one raw row and no redelivery line.
    expect(lines.filter((l) => / raw(\.redelivery)? /.test(l))).toHaveLength(1);
    // Every job of this message is shown, and all are done.
    expect(lines.filter((l) => / job +#/.test(l)).every((l) => / done after /.test(l))).toBe(true);
    expect(text).not.toMatch(/ approval(\.use)? /);
    for (const task of ['normalize', 'route', 'qread', 'inbound']) {
      expect(text).toMatch(new RegExp(` job +#\\d+ ${task.replace('.', '\\.')} `));
    }
    // Totals: weighted tokens of every settle row in scope, by agent, and the models.
    expect(r.out.at(-1)).toMatch(/^totals: wall \d+\.\d{3}s \(first → last entry\), \d+ entries; 6,700 weighted tokens in 3 ledger rows \(1 incomplete\) \(main 5,200, qreader 1,500\); models: claude-haiku-4-5, claude-opus-4-1$/);
    // Text is truncated to 120 characters by default; --full prints it whole.
    expect(text).not.toContain('Recommend: Approve the reply');
    const fullOut = (await run([main.eventId, '--full'])).out.join('\n');
    expect(fullOut.length).toBeGreaterThan(text.length);
  });

  it('--json has a stable shape; entries are in time order; --full keeps text whole', async () => {
    const r = await run([main.eventId, '--json']);
    expect(r.code).toBe(0);
    expect(r.out).toHaveLength(1);
    const t = JSON.parse(r.out[0] ?? '') as Trace;
    main.json = t;
    expect(t).toMatchObject({ v: 1, root: { kind: 'event', id: main.eventId }, full: false,
      scope: { events: [main.eventId], raw_inbound: [main.rawId], proposals: [main.proposalId] } });
    const ats = t.entries.map((e) => e.at);
    expect([...ats].sort()).toEqual(ats);
    expect(t.totals).toMatchObject({ entries: t.entries.length, first: ats[0], last: ats.at(-1), tokens: 6_700, ledger_rows: 3,
      incomplete: 1, tokens_by_agent: { main: 5_200, qreader: 1_500 } });
    const proposal = t.entries.find((e) => e.kind === 'proposal');
    const card = String(proposal?.data['card_text']);
    expect(card).toHaveLength(120);
    expect(card.endsWith('…')).toBe(true);
    const full = JSON.parse((await run([main.eventId, '--json', '--full'])).out[0] ?? '') as Trace;
    const [p] = await db.sql<{ card_text: string }[]>`SELECT card_text FROM proposals WHERE id = ${main.proposalId}`;
    expect(full.entries.find((e) => e.kind === 'proposal')?.data['card_text']).toBe(p?.card_text);
    expect(full.full).toBe(true);

    expect(jsonShape(t)).toMatchSnapshot();
  });

  it('resolves every root kind and unique prefixes to the same trace', async () => {
    const eventEntries = sig(main.json.entries);
    const roots: [string, string][] = [['raw_inbound', main.rawId], ['proposal', main.proposalId],
      ['session', main.qreadSession], ['session', main.inboundSession], ['event', main.eventId]];
    for (const [kind, id] of roots) {
      const r = await run([id, '--json']);
      const t = JSON.parse(r.out[0] ?? '') as Trace;
      expect(t.root).toEqual({ kind, id });
      expect(sig(t.entries)).toEqual(eventEntries);
      // A unique prefix (dashes optional) resolves to the same row.
      expect(await resolveTraceId(db.sql, id.replace(/-/g, '').slice(0, 30))).toEqual({ kind, id });
    }
    // uuidv7 ids made in the same minute share their first 8 hex digits: a short prefix is ambiguous, and says so.
    const prefix = main.eventId.slice(0, 8);
    const amb = await run([prefix]);
    expect(amb.code).toBe(1);
    expect(amb.err.join('\n')).toMatch(new RegExp(`^${prefix} is ambiguous: .*event ${main.eventId}`));
    expect(await run(['ffffffff'])).toMatchObject({ code: 1, err: ['no event, proposal, raw_inbound or session matches ffffffff'] });
    expect((await run(['1234567'])).code).toBe(64);
    expect((await run(['not-an-id'])).code).toBe(64);
    expect((await run([main.eventId, '--verbose'])).code).toBe(64);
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
    expect(t.scope).toMatchObject({ events: [e!.id], proposals: [] });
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

  it('is read-only: it runs in a read-only transaction that refuses writes, and changes nothing', async () => {
    await expect(readOnly(db.sql, (tx) => tx`UPDATE jobs SET updated_at = now()`)).rejects.toThrow(/read-only transaction/);
    const before = await fingerprint();
    await run([main.proposalId, '--json', '--full']);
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
      (SELECT count(*) FROM sessions WHERE closed_at IS NULL)::int AS open_sessions`;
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
