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
import { TELEGRAM_TEXT_LIMIT } from '../src/cockpit/render.js';
import { telegramBotApi, type TgUpdate } from '../src/cockpit/telegram.js';
import { simSay } from '../src/conn/sim.js';
import type { QReadOutput } from '../src/core/protocol.js';
import { gateRegistry } from '../src/gate/actions.js';
import type { GateDeps } from '../src/gate/gateway.js';
import { BRIEF_TEXT_MAX, briefTick, buildBrief, clipWords, commitmentOrder, getBrief, renderBrief, type BriefContent, type BriefDeps } from '../src/orch/brief.js';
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
  dueMe: [], newCommitments: [], asks: [], confirmable: [],
  more: { newCommitments: 0, asks: 0, confirmable: 0 },
  counts: { unrouted: 0, briefed: 0, briefedWhat: [], silent: 0, events: 0, failures: 0, tokens: 0, lastNeeded: null },
  lanes: [],
  ...over,
});

describe('brief wording (pure)', () => {
  it('a quiet day is the heading and one line of visible silence', () => {
    const r = renderBrief(content({ counts: { ...content().counts, events: 23, tokens: 1_234_567, lastNeeded: new Date('2026-12-01T13:00:00Z') } }));
    expect(r.text).toBe("Brief du mercredi 2 décembre\n\nRien n'a eu besoin de toi depuis mar. 14:00 · 23 événements, 0 échec");
    expect(r.items).toEqual([]);
  });

  it('French sections, one item per line, numbered items for the buttons, no Lanes line (D-358)', () => {
    const r = renderBrief(content({
      dueMe: [{ commitmentId: 'k1', text: 'Support the new scheduling strategy', who: 'Alex', dueAt: new Date('2026-12-04T17:00:00Z'), overdue: false, follow: false },
        { commitmentId: 'k2', text: 'Fill out the offsite form', who: 'Jordan', dueAt: null, overdue: false, follow: true }],
      newCommitments: [{ claimId: 'c1', commitmentId: null, text: 'look into the flaky test', dueAt: null }],
      asks: [{ eventId: 'e1', askIndex: 0, who: 'Bob', text: 'can someone check the release?', reason: 'unverified_sender' }],
      confirmable: [{ claimId: 'c2', kind: 'decision', text: 'Ship round-robin first' }],
      more: { newCommitments: 0, asks: 2, confirmable: 0 },
      counts: { ...content().counts, briefed: 3, briefedWhat: ['A', 'B'], silent: 14, unrouted: 2, tokens: 45_600_000 },
      lanes: [{ kind: 'metered', lane: 'claude-a', account: 'a', observed: true, live: 2, full: false, refused: null, closedFor: null, reopensAt: null,
        window: { lane: 'claude-a', account: 'a', window: '5h', status: 'allowed', utilization: 0.42, resetsAt: new Date('2026-12-02T12:00:00Z') } }],
    }));
    expect(r.text.split('\n')).toEqual([
      'Brief du mercredi 2 décembre',
      '',
      '📌 À faire de ton côté (2)',
      '• Support the new scheduling strategy — Alex · pour le ven. 4 déc.',
      '• Fill out the offsite form — Jordan · à faire', // undated, its follow-up due: the owner's to do (D-359)
      '',
      '✍️ Tes nouveaux engagements, à valider (1)',
      '1. look into the flaky test · sans date',
      '',
      '❓ Demandes peut-être pour toi (3)',
      '2. Bob : can someone check the release? · expéditeur non vérifié',
      '… et 2 autres aux prochains briefs',
      '',
      '✅ À confirmer (1)',
      '• décision : Ship round-robin first',
      '',
      'Aussi : 3 notifications gardées pour le brief (A ; B ; …) · 2 messages non classés · 14 traités en silence',
      '',
      "Rien n'a eu besoin de toi depuis mar. 08:30 · 0 événement, 0 échec",
    ]);
    expect(r.text).not.toMatch(/Lanes|tokens|claude-a/);
    expect(r.items.map((i) => `${i.n}:${i.kind}`)).toEqual(['1:new_commitment', '2:ask', '3:confirmable']);
  });

  it('a realistic day: oldest overdue last, "… et k autres" with the month-old ones, no word cut, one Telegram message', () => {
    const d = (iso: string): Date => new Date(iso);
    const k = (id: string, text: string, who: string | null, due: string | null, overdue: boolean) =>
      ({ commitmentId: id, text, who, dueAt: due ? d(due) : null, overdue, follow: due === null });
    const b = content({
      date: '2026-12-09', now: d('2026-12-09T07:30:00Z'), since: d('2026-12-08T07:30:00Z'),
      dueMe: [
        k('m1', "Look into Alex's prototype demo and give design feedback on the onboarding flow before the next review", 'Alex',
          '2026-11-28T17:00:00Z', true),
        k('t1', 'Meet the owner for coffee around 18:30 and talk about the trip', 'Sam', '2025-03-18T17:30:00Z', true),
        k('t2', 'Get Robin more credits for the design tool', 'Jordan', '2026-06-27T10:00:00Z', true),
        k('t3', 'Talk with Casey as a possible hire', 'Riley', '2026-07-13T10:00:00Z', true),
        k('t4', 'Send the signed partnership agreement', 'Morgan', '2026-12-07T17:00:00Z', true),
        k('t5', 'Share the benchmark numbers for the new cluster', 'Taylor', '2026-12-11T17:00:00Z', false),
        k('t6', 'Review the pricing page copy', 'Jamie', '2026-12-14T17:00:00Z', false),
        k('t7', 'Reply about the conference talk', 'Avery', null, false),
        k('t8', 'Fix the staging deploy', 'Quinn', '2026-10-02T10:00:00Z', true),
        k('t9', 'Send the audit report draft', 'Drew', '2026-09-15T10:00:00Z', true),
      ],
      newCommitments: [
        { claimId: 'n1', commitmentId: 'x1', text: 'Aller probablement courir mercredi avec Alex (accord de principe, à confirmer la veille)', dueAt: null },
        { claimId: 'n2', commitmentId: 'x2', text: 'Launch the benchmarking job on the shared cluster tomorrow morning so that the numbers are ready for the Thursday sync with the whole research team', dueAt: d('2026-12-08T17:00:00Z') },
        { claimId: 'n3', commitmentId: 'x3', text: 'Ask Sam to set up at least 2 test machines for a few days', dueAt: d('2026-12-08T17:00:00Z') },
      ],
      asks: [
        { eventId: 'e1', askIndex: 0, who: 'jordan', text: 'Jordan (to the whole channel, the owner included): fill out the offsite form by Friday', reason: 'unanswered' },
        { eventId: 'e2', askIndex: 0, who: 'Robin', text: "Add the link to Casey's article in the newsletter draft", reason: 'unanswered' },
        { eventId: 'e3', askIndex: 1, who: 'Taylor Lee', text: 'Taylor tagged the owner among likely runners: react if you are in', reason: 'addressee:owner_likely' },
      ],
      more: { newCommitments: 0, asks: 39, confirmable: 0 },
      toCheck: ['2026-12-08: the launch post was planned for Fri 2026-12-04; did it slip?',
        'acme: 2026-12-08: the docs page names the wrong contact'],
      counts: { unrouted: 265, briefed: 1, briefedWhat: ['main: Alex reports that the mirror migration is done'], silent: 3, events: 369,
        failures: 0, tokens: 45_600_000, lastNeeded: d('2026-12-08T19:14:00Z') },
    });
    const r = renderBrief(b);
    const lines = r.text.split('\n');
    expect(lines[0]).toBe('Brief du mercredi 9 décembre');
    expect(lines[1]).toBe('');
    // sections: a title, its items, a blank line; one item per line, no ";"-joined lists
    const sections = r.text.split('\n\n').map((x) => x.split('\n'));
    expect(sections.map((x) => x[0])).toEqual(['Brief du mercredi 9 décembre', '📌 À faire de ton côté (10)',
      '✍️ Tes nouveaux engagements, à valider (3)', '❓ Demandes peut-être pour toi (42)', '🔎 À vérifier (2)',
      'Aussi : 1 notification gardée pour le brief (main: Alex reports that the mirror migration is done) · 265 messages non classés · 3 traités en silence',
      "Rien n'a eu besoin de toi depuis mar. 20:14 · 369 événements, 0 échec"]);
    expect(r.text).not.toMatch(/Lanes|plan tokens|OVERDUE/);
    expect(lines.filter((l) => (l.match(/•|\b\d+\. /g) ?? []).length > 1)).toEqual([]); // one item per line
    // overdue most recent first, then upcoming, then the undated; the 2025 one is not listed, it is counted
    expect(sections[1]).toEqual(['📌 À faire de ton côté (10)',
      '• Send the signed partnership agreement — Morgan · en retard depuis le lun. 7 déc.',
      "• Look into Alex's prototype demo and give design feedback on the onboarding flow before the next review — Alex · en retard depuis le sam. 28 nov.",
      '• Fix the staging deploy — Quinn · en retard depuis le ven. 2 oct.',
      "… et 7 autres, dont 4 en retard de plus d'un mois"]);
    expect(commitmentOrder(b.dueMe).map((x) => x.commitmentId)).toEqual(['t4', 'm1', 't8', 't9', 't3', 't2', 't1', 't5', 't6', 't7']);
    // numbering: the numbered lines are the items, in order
    const numbered = lines.filter((l) => /^\d+\. /.test(l)).map((l) => Number(l.split('.')[0]));
    expect(numbered).toEqual(r.items.filter((i) => i.kind !== 'confirmable').map((i) => i.n));
    expect(r.items.map((i) => `${i.n}:${i.kind}`)).toEqual(['1:new_commitment', '2:new_commitment', '3:new_commitment', '4:ask', '5:ask', '6:ask']);
    // the asker is not named twice
    expect(lines).toContain('4. Jordan (to the whole channel, the owner included): fill out the offsite form by Friday · sans réponse, d\'avant sbrain');
    expect(lines).toContain("5. Robin : Add the link to Casey's article in the newsletter draft · sans réponse, d'avant sbrain");
    expect(lines).toContain('6. Taylor tagged the owner among likely runners: react if you are in · sans doute pour toi');
    expect(lines).toContain('… et 39 autres aux prochains briefs');
    expect(lines).toContain('• 8 déc. : the launch post was planned for Fri 2026-12-04; did it slip?');
    expect(lines).toContain('• acme: 8 déc. : the docs page names the wrong contact');
    // never a word cut: a clipped text is a word-boundary prefix of the original
    const long = 'Launch the benchmarking job on the shared cluster tomorrow morning so that the numbers are ready for the Thursday sync with the whole research team';
    const line2 = lines.find((l) => l.startsWith('2. '));
    const clipped = /^2\. (.*)… · mar\. 8 déc\.$/.exec(line2 ?? '')?.[1];
    expect(clipped).toBeDefined();
    expect(long.startsWith(clipped!)).toBe(true);
    expect(long[clipped!.length]).toBe(' ');
    expect(r.text.length).toBeLessThanOrEqual(BRIEF_TEXT_MAX);
  });

  it('a brief too long for one message lists fewer commitments first, never cuts a word, and keeps every numbered item', () => {
    const words = (i: number): string => `Item ${i} ${'lorem ipsum dolor sit amet consectetur '.repeat(6)}end`;
    const many = Array.from({ length: 40 }, (_, i) => ({ commitmentId: `k${i}`, text: words(i), who: `Person ${i}`,
      dueAt: new Date(Date.UTC(2026, 10, 1 + (i % 28))), overdue: true, follow: false }));
    const b = content({ dueMe: many,
      newCommitments: Array.from({ length: 5 }, (_, i) => ({ claimId: `n${i}`, commitmentId: null, text: words(i), dueAt: null })),
      asks: Array.from({ length: 3 }, (_, i) => ({ eventId: `e${i}`, askIndex: 0, who: 'Sam', text: words(i), reason: 'implicit' })),
      confirmable: Array.from({ length: 10 }, (_, i) => ({ claimId: `c${i}`, kind: 'preference', text: words(i) })),
      more: { newCommitments: 7, asks: 30, confirmable: 4 },
      toCheck: Array.from({ length: 6 }, (_, i) => words(i)) });
    const r = renderBrief(b);
    expect(r.text.length).toBeLessThanOrEqual(BRIEF_TEXT_MAX);
    expect(r.items).toHaveLength(18);
    for (const l of r.text.split('\n')) {
      const m = /(Item \d+ [a-z ]+?)…/.exec(l);
      if (m) expect(words(0).replace('Item 0', `Item ${/Item (\d+)/.exec(l)?.[1]}`)[m[1]!.length]).toBe(' ');
    }
    // with the synthetic label and every outcome, still one message
    const stored = { id: '01a23687-5367-77f6-aeb8-52e9de5b8d3f', text: r.text, renderedHash: 'ab'.repeat(32), synthetic: true,
      items: r.items.map((i) => ({ n: i.n, kind: i.kind, outcome: i.kind === 'confirmable' ? 'skipped' : 'handled' })) };
    expect(renderBriefMessage(stored).text.length).toBeLessThanOrEqual(TELEGRAM_TEXT_LIMIT);
    expect(renderBriefMessage(stored).text).toMatch(/\n\nFait : 1 pris en charge · .* · 18 laissé pour son propre bouton$/);
  });

  it('clipWords collapses whitespace and cuts at a word boundary', () => {
    expect(clipWords('  a   b\n c  ')).toBe('a b c');
    expect(clipWords('the quick brown fox jumps', 15)).toBe('the quick…');
    expect(clipWords('the quick, brown fox', 12)).toBe('the quick…');
    expect(clipWords('x'.repeat(20), 10)).toBe(`${'x'.repeat(9)}…`);
  });

  it('the curator\'s "To check" items get a section of their own (D-346), dated in French; none, no section', () => {
    const r = renderBrief(content({ toCheck: ['2026-12-01: the dentist is Tuesday or Thursday?', 'acme: API v1 or v2?'] }));
    expect(r.text).toContain('🔎 À vérifier (2)\n• 1 déc. : the dentist is Tuesday or Thursday?\n• acme: API v1 or v2?\n\n');
    expect(renderBrief(content()).text).not.toContain('À vérifier');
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
      steps: { qreader: { classify: async (e) => script(e) },
        writer: { draft: unwired }, notifier: { deliver: async (n) => notifierResult(await deliver(ddeps, n.id)) } } };
    bdeps = { sql: db.sql, gate, now: () => now, notifier: deps.steps.notifier };
  });
  afterAll(async () => {
    await tg.stop();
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
    // An ask to someone else stored with triage 'brief' before D-359: the brief skips it.
    const legacy = await db.sql`UPDATE event_stages SET result = jsonb_set(result, '{asks}', result->'asks' || ${db.sql.json([{ index: 1, addressee: 'other',
      deadline: null, deadline_unparsed: null, triage: 'brief', reason: 'addressee:other', text: 'Sam, a legacy ask to someone else' }])})
                 WHERE stage = 'qread' AND result->'asks' @> '[{"triage": "brief"}]'`;
    expect(legacy.count).toBe(1);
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
    expect(lines[0]).toBe('Brief du mercredi 2 décembre');
    expect(b!.text).toContain('📌 À faire de ton côté (1)\n• Support the new scheduling strategy — Alex · pour le ven. 4 déc.\n\n');
    expect(b!.text).not.toContain('Renew the domain'); // beyond the week
    // Other people's commitments stay tracked, not listed (D-359).
    expect(b!.text).not.toContain('Send the perf numbers');
    expect(b!.text).not.toContain('On attend');
    expect(b!.text).not.toContain('legacy ask');
    expect(b!.text).toContain('✍️ Tes nouveaux engagements, à valider (2)\n1. send Sam the benchmark numbers · mer. 2 déc.\n2. look into the flaky test · sans date\n\n');
    expect(b!.text).toMatch(/❓ Demandes peut-être pour toi \(1\)\n3\. Bob : someone should rerun the flaky retry test · (implicite|sans doute pour toi)\n\n/);
    expect(b!.text).toContain('Aussi : 1 notification gardée pour le brief (Mirror fetch slow)');
    expect(lines.at(-1)).toMatch(/^Rien n'a eu besoin de toi depuis mar\. \d\d:\d\d · 3 événements, 0 échec$/);
    expect(b!.text.length).toBeLessThanOrEqual(BRIEF_TEXT_MAX);
    expect((await db.sql`SELECT 1 FROM notifications WHERE delivery = 'brief' AND briefed_at IS NULL`).length).toBe(0);

    // Delivered once, through the notifier, with the label and its buttons.
    const sent = tg.sent('sendMessage').filter((p) => String(p['text']).includes('Brief du mercredi 2 décembre'));
    expect(sent).toHaveLength(1);
    expect(String(sent[0]?.['text'])).toMatch(/^\[monde synthétique\]/);
    const kb = (sent[0]?.['reply_markup'] as { inline_keyboard: { text: string }[][] }).inline_keyboard;
    expect(kb.map((r) => r.map((x) => x.text))).toEqual([['✓ 1', '✗ 1'], ['✓ 2', '✗ 2'], ["Je m'en occupe 3"]]);
    const [n] = await db.sql<{ tier: string; delivery: string; telegram_msg_id: string }[]>`
      SELECT tier, delivery, telegram_msg_id FROM notifications WHERE kind = 'brief'`;
    expect(n).toMatchObject({ tier: 'decide', delivery: 'now' });
  });

  it('taps: ok confirms, fix drops, handle hands the ask to an inbound session; each once, bound to the brief and its message', async () => {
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
    expect(String(edit?.params['text'])).toMatch(/\n\nFait : 1 confirmé · 2 abandonné$/);
    expect((edit?.params['reply_markup'] as { inline_keyboard: { text: string }[][] }).inline_keyboard.map((r) => r.map((x) => x.text)))
      .toEqual([["Je m'en occupe 3"]]);

    // [handle]: the ask the triage sent to the brief goes to an inbound session once the owner says so (D-327).
    const inbound = () => db.sql<{ event_id: string }[]>`SELECT payload->>'event_id' AS event_id FROM jobs WHERE task = 'inbound'`;
    expect(await inbound()).toHaveLength(0);
    expect(await tap(briefCallbackData('handle', b.id, 3, b.renderedHash), msgId)).toMatch(/the main agent is on it/);
    expect((await inbound()).map((j) => j.event_id)).toEqual([items[2]?.event_id]);
    expect(await tap(briefCallbackData('handle', b.id, 3, b.renderedHash), msgId)).toMatch(/Already handled/);
    expect(await inbound()).toHaveLength(1);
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
    expect(b.text).not.toContain('nouveaux engagements'); // already listed yesterday
    expect(b.text).not.toContain('Demandes peut-être pour toi');
    expect(b.text).toContain('✅ À confirmer (1)\n• décision : Ship round-robin first\n\n');
    expect(b.text).not.toContain('Always ask before deploying');
    const msg = renderBriefMessage(b);
    expect(msg.reply_markup?.inline_keyboard.map((r) => r.map((x) => x.text))).toEqual([['Tout confirmer (1)']]);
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
    expect(out[0]?.split('\n')[0]).toBe('Brief du samedi 5 décembre');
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
