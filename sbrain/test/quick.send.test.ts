// Sending a quick answer (D-428): the owner's Send makes one draft (gate/quickdraft.ts) and runs the review card's own
// Send (reviewSend), so the message is queued at most once (idem review:<draft id>), even when tapped twice or killed
// at the review's crash points; a newer message in the thread, a halt or a WhatsApp chat queue nothing; an edit is sent
// as the owner wrote it; a quick draft never becomes a Telegram card. Synthetic data only, no executor runs. Runs only
// with SBRAIN_TEST_DATABASE_URL.

import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sha256 } from '../src/core/hash.js';
import { gateRegistry } from '../src/gate/actions.js';
import type { GateDeps } from '../src/gate/gateway.js';
import { quickDraft } from '../src/gate/quickdraft.js';
import { unpostedCards } from '../src/gate/review.js';
import type { LanePicker } from '../src/llmproxy/picker.js';
import { createQuickPool, quickSend, type QuickPool, type WarmSpawn } from '../src/orch/quick.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

const CHILD = fileURLToPath(new URL('./support/quick-send-child.ts', import.meta.url));
const SBRAIN_DIR = fileURLToPath(new URL('..', import.meta.url));
const ANSWER = 'Yes, merged it this morning.';
/** Message times, a second apart (connectors store milliseconds). */
const T0 = Date.now() - 3_600_000;

describe.skipIf(!TEST_DB_URL)('quick answer Send (live database)', () => {
  let db: FreshDb;
  const tmp = mkdtempSync(join(tmpdir(), 'sbrain-quicksend-'));
  const sentinel = join(tmp, 'halt', 'HALT');
  const gate: GateDeps = { registry: gateRegistry(), timeZone: 'UTC', now: () => new Date(), haltSentinel: sentinel };
  let pool: QuickPool;
  let sam = '';
  let n = 0;

  const picker: LanePicker = {
    pool: {} as LanePicker['pool'],
    async pick() {
      return { kind: 'lane', lane: 'claude-a', account: 'claude-a', harness: 'claude',
        model: { provider: 'anthropic', model: 'claude-opus-5-5' }, effort: 'medium', step: 0, utilization: 0 };
    },
  };
  const fake: WarmSpawn = async () => ({
    alive: true,
    async turn(_text, onDelta) {
      onDelta(ANSWER);
      return { text: ANSWER, usage: { model: 'claude-opus-5-5', inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 } };
    },
    async close() {},
  });
  const deps = () => ({ sql: db.sql, gate, now: () => new Date() });

  const message = async (o: { source: string; conv: string; type: string; text: string; out?: boolean; objectKey?: string }) => {
    n++;
    const [e] = await db.sql<{ id: string }[]>`
      INSERT INTO events (source_id, domain, direction, object_key, object_version, occurred_at, thread_key, author_id, text,
                          content_hash, origin)
      VALUES (${o.source}, 'work', ${o.out ? 'out' : 'in'}, ${o.objectKey ?? `${o.conv}:${n}`}, 1, ${new Date(T0 + n * 1000)}, ${o.conv},
              ${o.out ? null : sam}, ${o.text}, ${sha256(`s-${n}`)}, ${o.out ? 'owner' : 'external'})
      RETURNING id::text`;
    await db.sql`INSERT INTO event_stages (event_id, stage, result) VALUES (${e?.id ?? null}, 'normalize',
      ${db.sql.json({ kind: 'message', conversation: { key: o.conv, type: o.type, title: null }, author: null,
        mentions_owner: false, badges: [], forwarded: null, attachments: [], invalidated: [] })})`;
    return e?.id ?? '';
  };
  /** A Slack DM from Sam in its own conversation, answered on the page; returns the event and the answer. */
  const answered = async (conv: string) => {
    const ev = await message({ source: 'slack-work', conv, type: 'im', text: 'Did you merge the fix?' });
    const r = await pool.ask({ eventId: ev }, () => {});
    if (!r.ok) throw new Error(`no answer: ${r.reason}`);
    return { ev, answerId: r.answerId, canSend: r.canSend };
  };
  const actions = (conv: string) => db.sql<{ type: string; text: string; draft: string }[]>`
    SELECT a.type, a.params->>'text' AS text, a.params->>'draft_id' AS draft FROM actions a WHERE a.params->>'conversation' = ${conv}`;
  const counts = async (conv: string) => {
    const [c] = await db.sql<{ drafts: number; proposals: number; actions: number }[]>`
      SELECT (SELECT count(*)::int FROM message_drafts WHERE conversation = ${conv}) AS drafts,
             (SELECT count(DISTINCT a.proposal_id)::int FROM actions a WHERE a.params->>'conversation' = ${conv}) AS proposals,
             (SELECT count(*)::int FROM actions a WHERE a.params->>'conversation' = ${conv}) AS actions`;
    return c;
  };

  beforeAll(async () => {
    db = await freshDb();
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('main', 'main', 'agent', '{"workdir": "knowledge"}', ${'0'.repeat(64)})`;
    await db.sql`INSERT INTO sources (id, connector, account_ref, domain, directions, status, authorized_by) VALUES
      ('slack-work', 'slack', 'T01', 'work', ARRAY['in', 'out'], 'active', 'owner'),
      ('telegram-perso', 'telegram_user', 'me', 'work', ARRAY['in', 'out'], 'active', 'owner'),
      ('whatsapp-perso', 'whatsapp', 'me', 'work', ARRAY['in'], 'active', 'owner')`;
    const [p] = await db.sql<{ id: string }[]>`INSERT INTO entities (kind, name) VALUES ('person', 'Sam') RETURNING id::text`;
    sam = p?.id ?? '';
  });
  afterAll(async () => {
    await db.drop();
    rmSync(tmp, { recursive: true, force: true });
  });
  beforeEach(() => {
    rmSync(join(tmp, 'halt'), { recursive: true, force: true });
    pool = createQuickPool({ sql: db.sql, gate, picker, spawn: fake, knowledgeDir: null, warmUp: false });
  });
  afterEach(async () => {
    await pool.close();
  });

  it('two Sends of one answer give one draft, one proposal and one action', async () => {
    const conv = 'slack:T01:D01';
    const a = await answered(conv);
    expect(a.canSend).toBe(true);
    const first = await quickSend(deps(), { answerId: a.answerId });
    expect(first).toMatchObject({ ok: true, outcome: 'sent' });
    expect(await quickSend(deps(), { answerId: a.answerId })).toEqual({ ok: false, reason: 'state:sent' });
    expect(await counts(conv)).toEqual({ drafts: 1, proposals: 1, actions: 1 });
    const [act] = await actions(conv);
    const [d] = await db.sql<{ id: string; review: string; reply_to: string; activation: string; brief: string }[]>`
      SELECT id::text, review, reply_to::text, activation, brief FROM message_drafts WHERE conversation = ${conv}`;
    expect(d).toMatchObject({ review: 'sent', reply_to: a.ev, activation: `quick:${a.answerId}` });
    expect(act).toMatchObject({ type: 'slack.message.reply', text: ANSWER, draft: d?.id });
    // The proposal's idem is the review card's (gate/review.ts): `review:<draft id>`.
    const [p] = await db.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM proposals WHERE dedup_key = ${sha256(`submit|main|review:${d?.id}`)}`;
    expect(p?.n).toBe(1);
    // The owner's sends ran in short sessions, all closed; none of them is left open as a web presence.
    expect(await db.sql`SELECT 1 FROM sessions WHERE origin_channel = 'web' AND closed_at IS NULL`).toEqual([]);
  });

  it('sends the owner\'s edit as written, and records it as an edit', async () => {
    const conv = 'slack:T01:D02';
    const a = await answered(conv);
    expect(await quickSend(deps(), { answerId: a.answerId, text: '  Merged at 9, all green.  ' }))
      .toMatchObject({ ok: true, outcome: 'edited' });
    expect((await actions(conv)).map((x) => x.text)).toEqual(['Merged at 9, all green.']);
    const [l] = await db.sql<{ kind: string; draft_text: string; final_text: string }[]>`
      SELECT kind, draft_text, final_text FROM send_lessons WHERE conversation = ${conv}`;
    expect(l).toEqual({ kind: 'edit', draft_text: ANSWER, final_text: 'Merged at 9, all green.' });
    expect(await quickSend(deps(), { answerId: a.answerId, text: '' })).toEqual({ ok: false, reason: 'empty' });
  });

  it('a newer message in the thread queues nothing', async () => {
    const conv = 'slack:T01:D03';
    const a = await answered(conv);
    await message({ source: 'slack-work', conv, type: 'im', text: 'Actually, wait for my review first.' });
    expect(await quickSend(deps(), { answerId: a.answerId })).toEqual({ ok: false, reason: 'newer_inbound' });
    expect(await counts(conv)).toEqual({ drafts: 0, proposals: 0, actions: 0 });
  });

  it('halted queues nothing; the Send after the resume does', async () => {
    const conv = 'slack:T01:D04';
    const a = await answered(conv);
    mkdirSync(join(tmp, 'halt'), { recursive: true });
    writeFileSync(sentinel, '{"reason":"test"}');
    expect(await quickSend(deps(), { answerId: a.answerId })).toEqual({ ok: false, reason: 'halted' });
    expect(await counts(conv)).toEqual({ drafts: 0, proposals: 0, actions: 0 });
    rmSync(join(tmp, 'halt'), { recursive: true, force: true });
    expect(await quickSend(deps(), { answerId: a.answerId })).toMatchObject({ ok: true, outcome: 'sent' });
    expect(await counts(conv)).toEqual({ drafts: 1, proposals: 1, actions: 1 });
  });

  it('a Telegram DM answer is sent with the account; a WhatsApp one has no Send', async () => {
    const tg = await message({ source: 'telegram-perso', conv: 'telegram:4242', type: 'user', text: 'Are you around tomorrow?',
      objectKey: 'telegram:4242:17' });
    const t = await pool.ask({ eventId: tg }, () => {});
    expect(t).toMatchObject({ ok: true, canSend: true });
    if (!t.ok) throw new Error('no answer');
    expect(await quickSend(deps(), { answerId: t.answerId })).toMatchObject({ ok: true, outcome: 'sent' });
    expect((await actions('telegram:4242')).map((x) => x.type)).toEqual(['telegram.message.send']);

    const wa = await message({ source: 'whatsapp-perso', conv: 'whatsapp:5555', type: 'user', text: 'Dinner Friday?' });
    const w = await pool.ask({ eventId: wa }, () => {});
    expect(w).toMatchObject({ ok: true, canSend: false });
    if (!w.ok) throw new Error('no answer');
    expect(await quickSend(deps(), { answerId: w.answerId })).toEqual({ ok: false, reason: 'no_reply_target' });
    expect(await counts('whatsapp:5555')).toEqual({ drafts: 0, proposals: 0, actions: 0 });
    // A question asked in person has nowhere to go either: Copy only.
    const p = await pool.ask({ text: 'Someone asks when the fix ships' }, () => {});
    expect(p).toMatchObject({ ok: true, canSend: false });
    if (!p.ok) throw new Error('no answer');
    expect(await quickSend(deps(), { answerId: p.answerId })).toEqual({ ok: false, reason: 'no_reply_target' });
  });

  it('a quick draft never becomes a Telegram card', async () => {
    const conv = 'slack:T01:D05';
    const a = await answered(conv);
    const d = await quickDraft(deps(), { answerId: a.answerId }); // stored, not sent yet (a crash before the send)
    expect(d).toMatchObject({ ok: true, edited: false });
    expect(await db.sql`SELECT review FROM message_drafts WHERE conversation = ${conv}`).toEqual([{ review: 'waiting' }]);
    expect(await unpostedCards(db.sql)).toEqual([]);
    expect(await quickDraft(deps(), { answerId: a.answerId })).toEqual(d); // the same draft again
    expect(await quickDraft(deps(), { answerId: '00000000-0000-4000-8000-000000000000' })).toEqual({ ok: false, reason: 'unknown' });
  });

  const sendInChild = (answerId: string, crashAt: string) => new Promise<{ code: number | null; signal: NodeJS.Signals | null;
    err: string }>((resolve) => {
    const proc = spawn(process.execPath, ['--import', 'tsx', CHILD], { cwd: SBRAIN_DIR,
      env: { ...process.env, SBRAIN_ENV: 'dev', SBRAIN_CRASH_AT: crashAt, QUICK_CHILD_DB_URL: db.url, QUICK_CHILD_ANSWER: answerId },
      stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    proc.stderr?.on('data', (b: Buffer) => { err += b.toString('utf8'); });
    proc.once('exit', (code, signal) => resolve({ code, signal, err }));
  });

  for (const point of ['gate.review.before_send', 'gate.review.after_send']) {
    it(`a Send killed at ${point}, then tapped again, queues exactly one action`, async () => {
      const conv = point.endsWith('before_send') ? 'slack:T01:D06' : 'slack:T01:D07';
      const a = await answered(conv);
      const c = await sendInChild(a.answerId, point);
      expect(c.signal, c.err).toBe('SIGKILL');
      expect(c.err).toContain(`sbrain: crash point ${point}:1`);
      expect((await counts(conv))?.actions).toBe(point.endsWith('before_send') ? 0 : 1);
      // The owner taps Send again (or the page retries): one action in the end.
      const again = await quickSend(deps(), { answerId: a.answerId });
      expect(again).toEqual(point.endsWith('before_send') ? expect.objectContaining({ ok: true, outcome: 'sent' })
        : { ok: false, reason: 'state:sent' });
      expect(await counts(conv)).toEqual({ drafts: 1, proposals: 1, actions: 1 });
    }, 60_000);
  }
});
