// S-chat's memory half (ROADMAP.md §15.1 S-chat, §15.6 M2; ARCHITECTURE.md §5.7; D-21, D-58): a closed owner
// conversation with a Lead → captures with verbatim quotes → proposed claims with computed origin → one recap card
// (Confirm all / Discard) plus one card per capture that needs its own tap → Telegram taps, bound to each card's
// hash. Zero-tolerance: Confirm all never confirms a correction, a directive or anything not in the owner's own
// words; a Telegram-confirmed directive is not in L0 for 24 h. Mock Bot API, fake capture step, live database.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createCockpit, deliver, notifierResult, type Cockpit, type CockpitDeps } from '../src/cockpit/cockpit.js';
import { parseMemoryCallbackData } from '../src/cockpit/render.js';
import { telegramBotApi, type TgUpdate } from '../src/cockpit/telegram.js';
import type { CaptureOutput } from '../src/core/protocol.js';
import { m0Registry } from '../src/gate/actions.js';
import { decideClaim, l0Directives } from '../src/gate/claims.js';
import type { GateDeps } from '../src/gate/gateway.js';
import type { RecapInput } from '../src/orch/ports.js';
import type { OrchDeps } from '../src/orch/support.js';
import { drainJobs } from '../src/orch/jobs.js';
import { pipelineHandlers } from '../src/orch/start.js';
import { appendMessage, closeAndNotify, closeThread, enqueueThreadClose, openThread, recapCardText } from '../src/orch/threads.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';
import { MOCK_TOKEN, TelegramBotMock } from './support/telegram-bot-mock.js';

const OWNER = 777_000_222;

describe.skipIf(!TEST_DB_URL)('recap cards (S-chat memory, mock Telegram, live database)', () => {
  let db: FreshDb;
  let tg: TelegramBotMock;
  let cockpit: Cockpit;
  let cdeps: CockpitDeps;
  let deps: OrchDeps;
  let captured: RecapInput[] = [];
  let script: (i: RecapInput) => CaptureOutput = () => ({ v: 1, captures: [] });
  const tmp = mkdtempSync(join(tmpdir(), 'sbrain-recap-'));
  const gate: GateDeps = { registry: m0Registry(), timeZone: 'Europe/Paris' };
  let updateId = 1;
  let projectId = '';

  beforeAll(async () => {
    db = await freshDb();
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES
      ('pl:runtime', 'project_lead', 'harness', '{}', ${'0'.repeat(64)}), ('recap', 'recap', 'step', '{}', ${'0'.repeat(64)})`;
    const [p] = await db.sql<{ id: string }[]>`INSERT INTO entities (kind, name) VALUES ('project', 'runtime') RETURNING id`;
    projectId = p?.id ?? '';
    tg = new TelegramBotMock(OWNER);
    await tg.start();
    cdeps = { sql: db.sql, gate, api: telegramBotApi({ token: MOCK_TOKEN, baseUrl: tg.baseUrl }), ownerId: OWNER, ownerChatId: OWNER,
      cursorFile: join(tmp, 'telegram.offset'), haltSentinel: join(tmp, 'HALT'), killAll: () => 0, pollTimeoutSec: 0, retryMs: 10 };
    cockpit = createCockpit(cdeps);
  });
  afterAll(async () => {
    await tg.stop();
    const [row] = await db.sql<{ broken: string | null }[]>`SELECT audit_verify()::text AS broken`;
    expect(row?.broken ?? null).toBeNull();
    await db.drop();
    rmSync(tmp, { recursive: true, force: true });
  });
  beforeEach(() => {
    tg.clear();
    captured = [];
    deps = { sql: db.sql, gate, now: () => new Date(), steps: {
      qreader: { classify: async () => { throw new Error('unused'); } },
      consulter: { consult: async () => ({ status: 'failed', reason: 'unused' }) },
      cos: { caseStep: async () => { throw new Error('unused'); } },
      writer: { draft: async () => { throw new Error('unused'); } },
      notifier: { deliver: async (n) => notifierResult(await deliver(cdeps, n.id)) },
      recap: { capture: async (i) => { captured.push(i); return script(i); } },
    } };
  });

  const tap = (data: string, messageId: number): TgUpdate => ({
    update_id: updateId++,
    callback_query: { id: `cq${updateId}`, from: { id: OWNER, first_name: 'o' }, chat_instance: 'ci', data,
      message: { message_id: messageId, date: 1, chat: { id: OWNER, type: 'private' } } },
  });

  /** The Telegram messages sent with buttons, in order: callback data per button, and the message id. */
  function cards(): { text: string; data: string[]; messageId: number }[] {
    return tg.calls.filter((c) => c.method === 'sendMessage' && (c.params as { reply_markup?: unknown }).reply_markup)
      .map((c) => {
        const b = c.params as { text: string; reply_markup: { inline_keyboard: { callback_data: string }[][] } };
        return { text: b.text, data: b.reply_markup.inline_keyboard.flat().map((x) => x.callback_data),
          messageId: (c.result as { message_id?: number } | undefined)?.message_id ?? 0 };
      });
  }

  async function chat(turns: [ 'owner' | 'agent', string ][]): Promise<string> {
    const t = await openThread(db.sql, { agentId: 'pl:runtime', surface: 'chat', mode: 'review', domain: 'synthetic', projectId });
    for (const [author, text] of turns) await appendMessage(db.sql, t, { author, text });
    return t;
  }

  it('recap: Confirm all takes the owner\'s decisions, preferences and questions; the rest get their own cards', async () => {
    const t = await chat([
      ['owner', 'Review this: we make EDF non-preemptive in v1, and we never add deps to the sched crate.'],
      ['agent', 'Objections:\n1. Starvation.\n2. No benchmark.\n3. API leak.\nAlso, Redis was dropped in September.'],
      ['owner', 'Fine, EDF stays non-preemptive in v1. Also we dropped Redis in October, not September. Do we need a benchmark before the demo?'],
      ['agent', 'I suggest we always run the benchmark nightly.'],
      ['owner', 'Never merge on Fridays.'],
    ]);
    script = () => ({ v: 1, captures: [
      { kind: 'decision', text: 'EDF stays non-preemptive in v1', quotes: [{ seq: 3, quote: 'EDF stays non-preemptive in v1' }] },
      { kind: 'preference', text: 'No new dependencies in the sched crate', quotes: [{ seq: 1, quote: 'we never add deps to the sched crate' }] },
      { kind: 'question', text: 'Is a benchmark needed before the demo?', quotes: [{ seq: 3, quote: 'Do we need a benchmark before the demo?' }] },
      { kind: 'correction', text: 'Redis was dropped in October, not September', quotes: [{ seq: 3, quote: 'we dropped Redis in October, not September' }] },
      { kind: 'directive', text: 'Never merge on Fridays', quotes: [{ seq: 5, quote: 'Never merge on Fridays' }] },
      { kind: 'decision', text: 'Run the benchmark nightly', quotes: [{ seq: 4, quote: 'always run the benchmark nightly' }] },
      { kind: 'decision', text: 'invented', quotes: [{ seq: 2, quote: 'we will rewrite it in Rust' }] }, // bad quote: dropped
    ] });
    const r = await closeAndNotify(deps, t);
    expect(r).toMatchObject({ captures: 6, dropped: 1 });
    expect(captured[0]?.turns.map((x) => x.author)).toEqual(['owner', 'agent', 'owner', 'agent', 'owner']);
    const claims = await db.sql<{ kind: string; origin: string; status: string }[]>`
      SELECT kind, origin, status FROM claims WHERE attrs->>'thread_id' = ${t} ORDER BY created_at`;
    expect(claims.map((c) => `${c.kind}/${c.origin}/${c.status}`)).toEqual(['decision/owner/proposed', 'preference/owner/proposed',
      'question/owner/proposed', 'correction/owner/proposed', 'directive/owner/proposed', 'decision/agent/proposed']);

    // One recap card plus three own-tap cards (correction, directive, the agent-worded decision).
    const sent = cards();
    expect(sent).toHaveLength(4);
    const recap = sent[0];
    expect(recap?.text).toContain('Runtime · session recap: 2 decisions, 1 preference, 1 open question, 1 correction, 1 directive.');
    expect(recap?.text).toMatch(/⚠ Correction: Redis was dropped in October, not September \(confirm separately\)/);
    expect(recap?.text).toMatch(/⚠ D: Run the benchmark nightly \(not in your own words: confirm separately\)/);
    expect(recap?.data.map((d) => parseMemoryCallbackData(d)?.action)).toEqual(['c', 'd']);
    expect(sent.slice(1).map((c) => c.data.map((d) => parseMemoryCallbackData(d)?.action))).toEqual([['y', 'x'], ['y', 'x'], ['y', 'x']]);
    expect(sent[2]?.text).toContain('Origin: your own words');

    // A tap from a copy that isn't the delivered message changes nothing; Confirm all confirms exactly three.
    await cockpit.handleUpdate(tap(recap?.data[0] ?? '', 999));
    expect((await db.sql`SELECT 1 FROM claims WHERE attrs->>'thread_id' = ${t} AND status = 'confirmed'`).length).toBe(0);
    await cockpit.handleUpdate(tap(recap?.data[0] ?? '', recap?.messageId ?? 0));
    const after = await db.sql<{ kind: string; origin: string; status: string }[]>`
      SELECT kind, origin, status FROM claims WHERE attrs->>'thread_id' = ${t} AND upper_inf(recorded) ORDER BY created_at`;
    expect(after.filter((c) => c.status === 'confirmed').map((c) => c.kind).sort()).toEqual(['decision', 'preference', 'question']);
    expect(after.filter((c) => c.status === 'proposed').map((c) => c.kind).sort()).toEqual(['correction', 'decision', 'directive']);
    expect(tg.calls.some((c) => c.method === 'editMessageText' && String((c.params as { text: string }).text).includes('Confirmed 3'))).toBe(true);
    // A second tap on the same card changes nothing.
    await cockpit.handleUpdate(tap(recap?.data[0] ?? '', recap?.messageId ?? 0));
    expect((await db.sql`SELECT 1 FROM claims WHERE attrs->>'thread_id' = ${t} AND status = 'confirmed'`).length).toBe(3);

    // The directive's own card: confirmed from Telegram, it waits 24 h before entering L0 (SEC-11).
    const directive = sent.slice(1).find((c) => c.text.includes('Directive: Never merge on Fridays'));
    await cockpit.handleUpdate(tap(directive?.data[0] ?? '', directive?.messageId ?? 0));
    expect((await db.sql`SELECT 1 FROM claims WHERE text = 'Never merge on Fridays' AND status = 'confirmed'`).length).toBe(1);
    expect(await l0Directives(db.sql, { domain: 'synthetic' })).toEqual([]);
    await db.sql.begin(async (tx) => { // test only: age the confirmation past the 24 h hold (the guard trigger is off)
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`UPDATE claim_transitions SET at = now() - interval '25 hours' WHERE reason LIKE '% via telegram' AND to_status = 'confirmed'`;
    });
    expect((await l0Directives(db.sql, { domain: 'synthetic' })).map((d) => d.text)).toEqual(['Never merge on Fridays']);

    // The correction: rejected on its own card.
    const correction = sent.slice(1).find((c) => c.text.includes('Correction: Redis'));
    await cockpit.handleUpdate(tap(correction?.data[1] ?? '', correction?.messageId ?? 0));
    expect((await db.sql<{ status: string }[]>`SELECT status FROM claims WHERE kind = 'correction' AND attrs->>'thread_id' = ${t}`)[0]?.status).toBe('rejected');

    // Idempotent: closing again returns the same recap and sends nothing new.
    const n = tg.calls.length;
    expect((await closeAndNotify(deps, t)).recapId).toBe(r.recapId);
    expect(tg.calls.length).toBe(n);
  });

  it('Discard rejects the bulk lines only; a stale hash changes nothing; no owner turn or no capture makes no card', async () => {
    const t = await chat([['owner', 'Decision: keep round-robin as the default.'], ['agent', 'Noted.']]);
    script = () => ({ v: 1, captures: [{ kind: 'decision', text: 'Keep round-robin as the default', quotes: [{ seq: 1, quote: 'keep round-robin as the default' }] }] });
    await closeAndNotify(deps, t);
    const [recap] = cards();
    const stale = (recap?.data[1] ?? '').replace(/:[0-9a-f]{8}$/, ':00000000');
    await cockpit.handleUpdate(tap(stale, recap?.messageId ?? 0));
    expect((await db.sql<{ status: string }[]>`SELECT status FROM recaps WHERE thread_id = ${t}`)[0]?.status).toBe('pending');
    await cockpit.handleUpdate(tap(recap?.data[1] ?? '', recap?.messageId ?? 0));
    expect((await db.sql<{ status: string }[]>`SELECT status FROM recaps WHERE thread_id = ${t}`)[0]?.status).toBe('discarded');
    expect((await db.sql<{ status: string }[]>`SELECT status FROM claims WHERE attrs->>'thread_id' = ${t}`)[0]?.status).toBe('rejected');

    const silent = await chat([['agent', 'Hello?']]);
    expect(await closeThread(deps, silent)).toMatchObject({ recapId: null, captures: 0 });
    const empty = await chat([['owner', 'Thanks, that is all.']]);
    script = () => ({ v: 1, captures: [] });
    expect(await closeThread(deps, empty)).toMatchObject({ recapId: null, captures: 0 });
  });

  it('a CLI surface hands the close to serve: the thread.close job makes and delivers the recap once', async () => {
    const t = await chat([['owner', 'We keep the Postgres advisory lock for serve.']]);
    script = () => ({ v: 1, captures: [{ kind: 'decision', text: 'Keep the advisory lock for serve', quotes: [{ seq: 1, quote: 'keep the Postgres advisory lock' }] }] });
    await enqueueThreadClose(db.sql, t);
    await enqueueThreadClose(db.sql, t);
    await drainJobs(db.sql, { handlers: pipelineHandlers(deps) });
    expect(captured).toHaveLength(1);
    expect(cards()).toHaveLength(1);
    await expect(appendMessage(db.sql, t, { author: 'owner', text: 'late' })).rejects.toThrow(/closed/);
  });

  it('a single-claim card refuses a stale hash and a decided claim; the card text is deterministic', async () => {
    const t = await chat([['owner', 'Always write an RFC before code for API changes.']]);
    script = () => ({ v: 1, captures: [{ kind: 'directive', text: 'RFC before code for API changes',
      quotes: [{ seq: 1, quote: 'Always write an RFC before code for API changes' }] }] });
    await closeThread(deps, t);
    const [c] = await db.sql<{ id: string }[]>`SELECT id FROM claims WHERE attrs->>'thread_id' = ${t}`;
    expect(await decideClaim(db.sql, gate, { claimId: c?.id ?? '', hash8: '00000000', action: 'confirm', channel: 'cli' }))
      .toEqual({ ok: false, reason: 'stale_card' });
    expect(recapCardText({ project: 'runtime', agent_id: 'pl:runtime' }, [{ kind: 'directive', text: 'x', origin: 'owner', bulk: false }]))
      .toBe('Runtime · session recap: 1 directive.\n⚠ Directive: x (confirm separately)');
  });
});
