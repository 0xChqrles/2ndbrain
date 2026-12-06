// The daily brief (M3, issue #28; INTERFACE.md §11.5; ROADMAP.md §15.1 step 13, S-own): deterministic selection and
// wording, once per owner-local day at brief_time (held by focus and off spans), delivered through the notifier, and
// its buttons bound to the brief's hash: [ok n] / [fix n] on owner commitments recorded silently, [handle n] on an ask
// that went to the brief, [Confirm k] on bulk-confirmable claims. Fake Q-reader, mock Telegram, live database.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runBrief } from '../src/cli/brief.js';
import { DEFAULT_WORLD_DIR } from '../src/cli/sim.js';
import { briefCallbackData, parseBriefCallback, renderBriefMessage, renderBriefNotification } from '../src/cockpit/brief.js';
import { createCockpit, deliver, notifierResult, type Cockpit } from '../src/cockpit/cockpit.js';
import { telegramBotApi, type TgUpdate } from '../src/cockpit/telegram.js';
import { simSay } from '../src/conn/sim.js';
import type { QReadOutput } from '../src/core/protocol.js';
import { gateRegistry } from '../src/gate/actions.js';
import type { GateDeps } from '../src/gate/gateway.js';
import { BRIEF_MAX_LINES, briefTick, buildBrief, getBrief, renderBrief, type BriefContent, type BriefDeps } from '../src/orch/brief.js';
import { drainJobs } from '../src/orch/jobs.js';
import type { QReadEvent } from '../src/orch/ports.js';
import { pipelineHandlers } from '../src/orch/start.js';
import type { OrchDeps } from '../src/orch/support.js';
import { loadWorld, seedWorld } from '../src/orch/world.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';
import { MOCK_TOKEN, TelegramBotMock } from './support/telegram-bot-mock.js';

const OWNER = 777_000_333;
const T0 = new Date('2026-12-01T09:02:00Z'); // Tue 10:02 Paris
const TZ = 'Europe/Paris';

const content = (over: Partial<BriefContent> = {}): BriefContent => ({
  date: '2026-12-02', timeZone: TZ, now: new Date('2026-12-02T07:30:00Z'), since: new Date('2026-12-01T07:30:00Z'), synthetic: false,
  decisions: [], dueMe: [], dueThem: [], newCommitments: [], asks: [], confirmable: [],
  more: { newCommitments: 0, asks: 0, confirmable: 0 },
  counts: { unrouted: 0, quota: 0, briefed: 0, briefedWhat: [], silent: 0, capHit: 0, events: 0, failures: 0, tokens: 0, lastNeeded: null },
  lanes: [],
  ...over,
});

describe('brief wording (pure)', () => {
  it('a quiet day is one line of visible silence', () => {
    const r = renderBrief(content({ counts: { ...content().counts, events: 23, tokens: 1_234_567, lastNeeded: new Date('2026-12-01T13:00:00Z') } }));
    expect(r.text).toBe('Brief · Wed 2 Dec\nNothing needed you since Tue 14:00 · 23 events, 0 failures, 1.2M plan tokens');
    expect(r.items).toEqual([]);
  });

  it('never more than 12 lines, numbered items for the buttons, "+k more" past three', () => {
    const many = Array.from({ length: 9 }, (_, i) => ({ proposalId: `00000000-0000-0000-0000-00000000000${i}`, what: `Card ${i}`,
      respondBy: new Date('2026-12-02T16:30:00Z') }));
    const r = renderBrief(content({
      decisions: many,
      dueMe: [{ commitmentId: 'k1', text: 'Support the new scheduling strategy', who: 'Alex', dueAt: new Date('2026-12-04T17:00:00Z'), overdue: false, follow: false }],
      dueThem: [{ commitmentId: 'k2', text: 'Send the perf numbers', who: 'Sam', dueAt: new Date('2026-12-01T17:00:00Z'), overdue: true, follow: false }],
      newCommitments: [{ claimId: 'c1', commitmentId: null, text: 'look into the flaky test', dueAt: null }],
      asks: [{ eventId: 'e1', askIndex: 0, who: 'Bob', text: 'can someone check the release?', reason: 'unverified_sender' }],
      confirmable: [{ claimId: 'c2', kind: 'decision', text: 'Ship round-robin first' }],
      more: { newCommitments: 0, asks: 2, confirmable: 0 },
      counts: { ...content().counts, briefed: 3, briefedWhat: ['A', 'B'], silent: 14, capHit: 1, unrouted: 2 },
      lanes: [{ kind: 'metered', lane: 'claude-a', account: 'a', observed: true, live: 2, full: false, refused: null, closedFor: null, reopensAt: null,
        window: { lane: 'claude-a', account: 'a', window: '5h', status: 'allowed', utilization: 0.42, resetsAt: new Date('2026-12-02T12:00:00Z') } }],
    }));
    const lines = r.text.split('\n');
    expect(lines.length).toBeLessThanOrEqual(BRIEF_MAX_LINES);
    expect(lines).toEqual([
      'Brief · Wed 2 Dec',
      'Decide (9): Card 0 (by Wed 17:30); Card 1 (by Wed 17:30); Card 2 (by Wed 17:30); +6 more',
      'Due from you (1): Support the new scheduling strategy (Alex) · Fri 4 Dec',
      'Waiting on them (1): OVERDUE Send the perf numbers (Sam) · Tue 1 Dec',
      'New commitments you made (1): [4] look into the flaky test · undated',
      'Asks that may be for you (3): [5] Bob: "can someone check the release?" (unverified sender); +2 more next time',
      'To confirm (1): decision: Ship round-robin first',
      'Also: 3 held for the brief (A; B; …) · 1 over the interrupt cap · 14 handled silently · 2 unrouted',
      'Lanes: claude-a 5h 42% (resets Wed 13:00)',
      '9 decisions waiting · 0 events, 0 failures, 0 plan tokens',
    ]);
    // Only the three decisions the text shows are items, so a large backlog never overflows brief_items.n (1–99).
    expect(r.items.map((i) => `${i.n}:${i.kind}`)).toEqual(['1:decision', '2:decision', '3:decision', '4:new_commitment', '5:ask',
      '6:confirmable']);
  });

  it('callback data round-trips, stays under 64 bytes, and Confirm is item 0 only', () => {
    const id = '01a23687-5367-77f6-aeb8-52e9de5b8d3f';
    const data = briefCallbackData('handle', id, 12, 'ab'.repeat(32));
    expect(data.length).toBeLessThanOrEqual(64);
    expect(parseBriefCallback(data)).toEqual({ action: 'handle', briefId: id, n: 12, hash8: 'abababab' });
    expect(parseBriefCallback(briefCallbackData('confirm', id, 0, 'cd'.repeat(32)))?.action).toBe('confirm');
    expect(parseBriefCallback(`v5:c:${'a'.repeat(32)}:3:abababab`)).toBeNull();
    expect(parseBriefCallback(`v5:o:${'a'.repeat(32)}:0:abababab`)).toBeNull();
  });
});

describe.skipIf(!TEST_DB_URL)('daily brief (live database, mock Telegram)', () => {
  let db: FreshDb;
  let tg: TelegramBotMock;
  let cockpit: Cockpit;
  let now = T0;
  let deps: OrchDeps;
  let bdeps: BriefDeps;
  let dataDir: string;
  let script: (e: QReadEvent) => QReadOutput;
  let updateId = 1;
  const gate: GateDeps = { registry: gateRegistry(), timeZone: TZ, now: () => now };
  const drain = (tasks: readonly string[] = ['normalize', 'route', 'qread']) => {
    const all = pipelineHandlers(deps);
    return drainJobs(db.sql, { handlers: Object.fromEntries(Object.entries(all).filter(([k]) => tasks.includes(k))) });
  };
  const say = (as: string, channel: string, text: string) => simSay(db.sql, { as, channel, text, at: now, thread: null, dup: false,
    channelType: 'channel', files: [], forwardedFrom: null }, { dataDir });
  const tap = async (data: string, messageId: number): Promise<string> => {
    const id = `cq${updateId}`;
    await cockpit.handleUpdate({ update_id: updateId++, callback_query: { id, from: { id: OWNER, first_name: 'Owner' }, chat_instance: 'x',
      data, message: { message_id: messageId, date: Math.floor(now.getTime() / 1000), chat: { id: OWNER, type: 'private' } } } } satisfies TgUpdate);
    const call = tg.calls.find((c) => c.method === 'answerCallbackQuery' && c.params['callback_query_id'] === id);
    return String(call?.params['text'] ?? '');
  };

  beforeAll(async () => {
    db = await freshDb();
    dataDir = mkdtempSync(join(tmpdir(), 'sbrain-brief-'));
    await seedWorld(db.sql, await loadWorld(DEFAULT_WORLD_DIR));
    tg = new TelegramBotMock(OWNER);
    await tg.start();
    const api = telegramBotApi({ token: MOCK_TOKEN, baseUrl: tg.baseUrl });
    const ddeps = { sql: db.sql, gate, api, ownerChatId: OWNER, now: () => now, renderers: { brief: renderBriefNotification } };
    cockpit = createCockpit({ ...ddeps, ownerId: OWNER, cursorFile: join(dataDir, 'tg.offset'), haltSentinel: join(dataDir, 'HALT'),
      killAll: () => 0, pollTimeoutSec: 0, retryMs: 10 });
    const unwired = async (): Promise<never> => { throw new Error('not in this test'); };
    deps = { sql: db.sql, gate, now: () => now,
      steps: { qreader: { classify: async (e) => script(e) }, consulter: { consult: unwired }, cos: { caseStep: unwired },
        writer: { draft: unwired }, notifier: { deliver: async (n) => notifierResult(await deliver(ddeps, n.id)) } } };
    bdeps = { sql: db.sql, gate, now: () => now, notifier: deps.steps.notifier };
  });
  afterAll(async () => {
    await tg.stop();
    const [r] = await db.sql<{ broken: string | null }[]>`SELECT audit_verify()::text AS broken`;
    expect(r?.broken ?? null).toBeNull();
    await db.drop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('lists the day: silent owner commitments, an implicit ask, due and overdue commitments, brief-tier items, health', async () => {
    const own = (text: string, quote: string, due: string | null): QReadOutput => ({ v: 1, kind: 'commitment_by_owner', topic: 'other', project: null,
      project_confidence: 0, people: [], asks: [], commitments: [{ who: 'owner', to_owner: false, text, due_text: due, quote }],
      claimed_urgency: 'none', gist: 'an owner promise' });
    script = (e) => (e.text.includes('benchmark') ? own('send Sam the benchmark numbers', 'send Sam the benchmark numbers tomorrow', 'tomorrow')
      : e.text.includes('flaky') && e.author.name === 'Owner' ? own('look into the flaky test', 'look into the flaky test', null)
        : { v: 1, kind: 'request', topic: 'technical', project: null, project_confidence: 0.4, people: [], claimed_urgency: 'none', gist: 'an ask',
          commitments: [], asks: [{ text: 'someone should rerun the flaky retry test', quote: 'someone should rerun the flaky retry test',
            explicitness: 'implicit', addressee_hint: 'group', due_text: null }] });
    await say('me', 'runtime', "I'll send Sam the benchmark numbers tomorrow");
    await say('me', 'runtime', "I'll look into the flaky test");
    await say('bob', 'runtime', 'FYI someone should rerun the flaky retry test before the release');
    await drain();
    await db.sql`INSERT INTO commitments (side, text, due_at, dated, domain, counterparty_text)
                 VALUES ('me', 'Support the new scheduling strategy', '2026-12-04T17:00:00Z', true, 'synthetic', 'Alex'),
                        ('them', 'Send the perf numbers', '2026-12-01T17:00:00Z', true, 'synthetic', 'Sam'),
                        ('me', 'Renew the domain', '2026-12-30T17:00:00Z', true, 'synthetic', null)`;
    await db.sql`INSERT INTO notifications (kind, tier, suggested_tier, delivery, deliver_at, body)
                 VALUES ('system', 'brief', 'brief', 'brief', ${now}, ${db.sql.json({ what: 'Mirror fetch slow' })})`;

    now = new Date('2026-12-02T07:29:00Z'); // Wed 08:29 Paris: not yet
    expect(await briefTick(bdeps)).toBeNull();
    now = new Date('2026-12-02T07:30:30Z');
    const id = await briefTick(bdeps);
    expect(id).not.toBeNull();
    expect(await briefTick(bdeps)).toBeNull(); // once per day

    const b = await getBrief(db.sql, id!);
    const lines = b!.text.split('\n');
    expect(lines[0]).toBe('Brief · Wed 2 Dec');
    expect(b!.text).toContain('Due from you (1): Support the new scheduling strategy (Alex) · Fri 4 Dec');
    expect(b!.text).not.toContain('Renew the domain'); // beyond the week
    expect(b!.text).toContain('Waiting on them (1): OVERDUE Send the perf numbers (Sam) · Tue 1 Dec');
    expect(b!.text).toContain('New commitments you made (2): [1] send Sam the benchmark numbers · Wed 2 Dec; [2] look into the flaky test · undated');
    expect(b!.text).toMatch(/Asks that may be for you \(1\): \[3\] Bob: "someone should rerun the flaky retry test" \((implicit|to the group|probably for you)\)/);
    expect(b!.text).toContain('Also: 1 held for the brief (Mirror fetch slow)');
    expect(lines.at(-1)).toMatch(/^Nothing needed you since Tue \d\d:\d\d · 3 events, 0 failures, 0 plan tokens$/);
    expect(lines.length).toBeLessThanOrEqual(BRIEF_MAX_LINES);
    expect((await db.sql`SELECT 1 FROM notifications WHERE delivery = 'brief' AND briefed_at IS NULL`).length).toBe(0);

    // Delivered once, through the notifier, with the label and its buttons.
    const sent = tg.sent('sendMessage').filter((p) => String(p['text']).includes('Brief · Wed 2 Dec'));
    expect(sent).toHaveLength(1);
    expect(String(sent[0]?.['text'])).toMatch(/^\[synthetic world\]/);
    const kb = (sent[0]?.['reply_markup'] as { inline_keyboard: { text: string }[][] }).inline_keyboard;
    expect(kb.map((r) => r.map((x) => x.text))).toEqual([['ok 1', 'fix 1'], ['ok 2', 'fix 2'], ['handle 3']]);
    const [n] = await db.sql<{ tier: string; delivery: string; telegram_msg_id: string }[]>`
      SELECT tier, delivery, telegram_msg_id FROM notifications WHERE kind = 'brief'`;
    expect(n).toMatchObject({ tier: 'decide', delivery: 'now' });
  });

  it('taps: ok confirms, fix drops, handle opens a case; each once, bound to the brief and its message', async () => {
    const [n] = await db.sql<{ telegram_msg_id: string; brief: string }[]>`
      SELECT telegram_msg_id, substring(dedup_key FROM 7) AS brief FROM notifications WHERE kind = 'brief'`;
    const msgId = Number(n!.telegram_msg_id);
    const b = (await getBrief(db.sql, n!.brief))!;
    const items = await db.sql<{ n: number; claim_id: string | null; commitment_id: string | null; event_id: string | null }[]>`
      SELECT n, claim_id, commitment_id, event_id FROM brief_items WHERE brief_id = ${b.id} ORDER BY n`;

    expect(await tap(briefCallbackData('ok', b.id, 1, b.renderedHash), msgId + 99)).toMatch(/Unknown brief/);
    expect(await tap(briefCallbackData('ok', b.id, 1, '00'.repeat(32)), msgId)).toMatch(/out of date/);
    expect(await tap(briefCallbackData('handle', b.id, 1, b.renderedHash), msgId)).toMatch(/does not fit/);

    expect(await tap(briefCallbackData('ok', b.id, 1, b.renderedHash), msgId)).toBe('Commitment 1 confirmed.');
    expect(await tap(briefCallbackData('ok', b.id, 1, b.renderedHash), msgId)).toMatch(/Already confirmed/);
    const [c1] = await db.sql<{ status: string }[]>`SELECT status FROM claims WHERE lineage_id = (SELECT lineage_id FROM claims WHERE id = ${items[0]!.claim_id}) AND upper_inf(recorded)`;
    expect(c1?.status).toBe('confirmed');

    expect(await tap(briefCallbackData('fix', b.id, 2, b.renderedHash), msgId)).toMatch(/Commitment 2 dropped/);
    const [c2] = await db.sql<{ status: string }[]>`SELECT status FROM claims WHERE lineage_id = (SELECT lineage_id FROM claims WHERE id = ${items[1]!.claim_id}) AND upper_inf(recorded)`;
    expect(c2?.status).toBe('rejected');
    expect((await db.sql<{ status: string }[]>`SELECT status FROM commitments WHERE claim_id = ${items[1]!.claim_id}`)[0]?.status).toBe('dropped');

    // The message is edited: outcomes, and only the buttons left.
    const edit = tg.calls.filter((c) => c.method === 'editMessageText').at(-1);
    expect(String(edit?.params['text'])).toMatch(/Done: \[1\] confirmed · \[2\] dropped$/);
    expect((edit?.params['reply_markup'] as { inline_keyboard: { text: string }[][] }).inline_keyboard.map((r) => r.map((x) => x.text)))
      .toEqual([['handle 3']]);

    // [handle]: the ask the triage sent to the brief opens a case once the owner says so.
    expect(await db.sql`SELECT 1 FROM cases`).toHaveLength(0);
    expect(await tap(briefCallbackData('handle', b.id, 3, b.renderedHash), msgId)).toMatch(/a case is open/);
    await drain(['case.open']);
    const cases = await db.sql<{ source_event: string; state: string }[]>`SELECT source_event, state FROM cases`;
    expect(cases).toHaveLength(1);
    expect(cases[0]?.source_event).toBe(items[2]?.event_id);
    expect(await tap(briefCallbackData('handle', b.id, 3, b.renderedHash), msgId)).toMatch(/Already handled/);
  });

  it('the next brief lists only what is new; Confirm bulk-confirms owner decisions and leaves the rest', async () => {
    const [p] = await db.sql<{ id: string }[]>`SELECT id FROM entities WHERE kind = 'project' AND name = 'runtime'`;
    const ins = async (kind: string, text: string, origin: 'owner' | 'untrusted'): Promise<string> => {
      const [t] = await db.sql<{ id: string }[]>`INSERT INTO threads (agent_id, surface, domain, project_id) VALUES ('pl:runtime', 'chat', 'synthetic', ${p!.id}) RETURNING id`;
      const [m] = await db.sql<{ id: string }[]>`INSERT INTO messages (thread_id, seq, author, text) VALUES (${t!.id}, 1, ${origin === 'owner' ? 'owner' : 'agent'}, ${text}) RETURNING id`;
      const [c] = await db.sql<{ id: string }[]>`SELECT claim_insert('orch:capture', ${db.sql.json({ author: 'owner', kind, status: 'proposed',
        text, domain: 'synthetic', project_id: p!.id, evidence: [{ message_id: m!.id, quote: text }] })}) AS id`;
      return c!.id;
    };
    const decision = await ins('decision', 'Ship round-robin first', 'owner');
    await ins('directive', 'Always ask before deploying', 'owner'); // not bulk: never listed for Confirm
    now = new Date('2026-12-03T07:31:00Z'); // Thu 08:31 Paris
    await db.sql`INSERT INTO owner_settings (key, value) VALUES ('mode', ${db.sql.json({ mode: 'deep', until: '2026-12-03T09:00:00Z' })})
                 ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    expect(await briefTick(bdeps)).toBeNull(); // a focus block covers 08:30: the brief waits for its end
    now = new Date('2026-12-03T09:00:30Z');
    const id = await briefTick(bdeps);
    expect(id).not.toBeNull();
    const b = (await getBrief(db.sql, id!))!;
    expect(b.text).not.toContain('New commitments'); // already listed yesterday
    expect(b.text).not.toContain('Asks that may be for you');
    expect(b.text).toContain('To confirm (1): decision: Ship round-robin first');
    expect(b.text).not.toContain('Always ask before deploying');
    const msg = renderBriefMessage(b);
    expect(msg.reply_markup?.inline_keyboard.map((r) => r.map((x) => x.text))).toEqual([['Confirm 1']]);
    const [n] = await db.sql<{ telegram_msg_id: string }[]>`SELECT telegram_msg_id FROM notifications WHERE dedup_key = ${`brief:${id}`}`;
    expect(await tap(briefCallbackData('confirm', b.id, 0, b.renderedHash), Number(n!.telegram_msg_id))).toBe('Confirmed 1.');
    const [c] = await db.sql<{ status: string }[]>`SELECT status FROM claims WHERE lineage_id = (SELECT lineage_id FROM claims WHERE id = ${decision}) AND upper_inf(recorded)`;
    expect(c?.status).toBe('confirmed');
  });

  it('quiet weekends skip the brief; buildBrief is idempotent per date', async () => {
    await db.sql`UPDATE owner_settings SET value = '"normal"' WHERE key = 'mode'`;
    now = new Date('2026-12-05T08:00:00Z'); // Sat 09:00 Paris: off all day (quiet_hours weekends)
    expect(await briefTick(bdeps)).toBeNull();
    const a = await buildBrief(bdeps);
    const again = await buildBrief(bdeps);
    expect(again).toEqual({ id: a.id, created: false, text: a.text });
    expect((await db.sql`SELECT 1 FROM briefs WHERE local_date = '2026-12-05'`).length).toBe(1);
  });

  it('sbrain brief: prints the stored brief, a preview when none is built, and --send builds once', async () => {
    const out: string[] = [];
    const run = (argv: string[]) => runBrief(argv, db.sql, gate, () => now, (l) => out.push(l));
    expect(await run(['--bogus'])).toBe(64);
    now = new Date('2026-12-05T09:00:00Z'); // Sat: built by the previous test
    out.length = 0;
    expect(await run([])).toBe(0);
    expect(out[0]?.split('\n')[0]).toBe('Brief · Sat 5 Dec');
    now = new Date('2026-12-07T08:00:00Z'); // Mon: none yet
    out.length = 0;
    expect(await run([])).toBe(0);
    expect(out.at(-1)).toMatch(/^\(preview: not stored/);
    expect(await db.sql`SELECT 1 FROM briefs WHERE local_date = '2026-12-07'`).toHaveLength(0);
    out.length = 0;
    expect(await run(['--send'])).toBe(0);
    expect(out.at(-1)).toMatch(/^brief \S+ built; sbrain serve delivers it$/);
    out.length = 0;
    expect(await run(['--send'])).toBe(0);
    expect(out.at(-1)).toMatch(/already built today/);
    // The notification waits, due, for serve's delivery tick (this process has no bot).
    const rows = await db.sql<{ delivery: string; delivered_at: Date | null }[]>`
      SELECT n.delivery, n.delivered_at FROM notifications n JOIN briefs b ON n.dedup_key = 'brief:' || b.id::text
      WHERE b.local_date = '2026-12-07'`;
    expect(rows).toEqual([{ delivery: 'now', delivered_at: null }]);
  });
});
