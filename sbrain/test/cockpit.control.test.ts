// The cockpit's side of the owner controls (M3, issue #31; ACTIONS.md §9.5, §9.8; D-196 to D-198), against a mock Bot
// API and a live database: /pause and /unpause, and the paused-cases card's Restart / Close buttons, bound to the card message they were delivered on.

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createCockpit, deliver, type Cockpit, type CockpitDeps } from '../src/cockpit/cockpit.js';
import { caseCallbackData } from '../src/cockpit/control.js';
import { telegramBotApi, type TgUpdate } from '../src/cockpit/telegram.js';
import { m0Registry } from '../src/gate/actions.js';
import type { GateDeps } from '../src/gate/gateway.js';
import { controlLevel } from '../src/gate/halt.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';
import { MOCK_TOKEN, TelegramBotMock } from './support/telegram-bot-mock.js';

const OWNER = 777_000_333;

describe.skipIf(!TEST_DB_URL)('cockpit controls (mock Telegram, live database)', () => {
  let db: FreshDb;
  let tg: TelegramBotMock;
  let cockpit: Cockpit;
  let deps: CockpitDeps;
  const tmp = mkdtempSync(join(tmpdir(), 'sbrain-cockpit-control-'));
  const sentinel = join(tmp, 'halt', 'HALT');
  const gate: GateDeps = { registry: m0Registry(), timeZone: 'Europe/Paris', haltSentinel: sentinel };
  let updateId = 1;

  beforeAll(async () => {
    db = await freshDb();
    await db.sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('cos', 'cos', 'step', '{}', ${'0'.repeat(64)})`;
    tg = new TelegramBotMock(OWNER);
    await tg.start();
    deps = { sql: db.sql, gate, api: telegramBotApi({ token: MOCK_TOKEN, baseUrl: tg.baseUrl }), ownerId: OWNER, ownerChatId: OWNER,
      cursorFile: join(tmp, 'cockpit', 'telegram.offset'), haltSentinel: sentinel, killAll: () => 0, pollTimeoutSec: 0, retryMs: 10 };
    cockpit = createCockpit(deps);
  });
  afterAll(async () => {
    await tg.stop();
    const [row] = await db.sql<{ broken: string | null }[]>`SELECT audit_verify()::text AS broken`;
    expect(row?.broken ?? null).toBeNull();
    await db.drop();
    rmSync(tmp, { recursive: true, force: true });
  });
  beforeEach(async () => {
    tg.clear();
    await db.sql`UPDATE system_flags SET value = '{"level": "none"}' WHERE key = 'halt'`;
  });

  const text = (t: string): TgUpdate => ({ update_id: updateId++,
    message: { message_id: 1, date: Math.floor(Date.now() / 1000), chat: { id: OWNER, type: 'private' }, from: { id: OWNER }, text: t } });
  const tap = (data: string, messageId: number): TgUpdate => ({ update_id: updateId++,
    callback_query: { id: `cq${updateId}`, from: { id: OWNER, first_name: 'x' }, chat_instance: 'ci', data,
      message: { message_id: messageId, date: 1, chat: { id: OWNER, type: 'private' } } } });
  const replies = () => tg.sent('sendMessage').map((p) => String(p['text'] ?? ''));
  const answers = () => tg.sent('answerCallbackQuery').map((p) => String(p['text'] ?? ''));

  it('/pause and /unpause set and clear the soft pause; /status says so', async () => {
    await cockpit.handleUpdate(text('/pause lunch'));
    expect(await controlLevel(db.sql)).toBe('soft');
    await cockpit.handleUpdate(text('/status'));
    await cockpit.handleUpdate(text('/unpause'));
    expect(await controlLevel(db.sql)).toBe('none');
    const r = replies();
    expect(r[0]).toMatch(/^Paused: no new work starts/);
    expect(r[1]).toMatch(/PAUSED: no new work starts; what is queued still runs/);
    expect(r[2]).toBe('Unpaused: new work starts again.');
  });

  it('/halt then /resume from Telegram: the same path as sbrain resume --confirm (D-322)', async () => {
    await cockpit.handleUpdate(text('/halt drill'));
    expect(existsSync(sentinel)).toBe(true);
    expect(await controlLevel(db.sql, sentinel)).toBe('hard');
    await cockpit.handleUpdate(text('/resume drill over'));
    expect(existsSync(sentinel)).toBe(false);
    expect(await controlLevel(db.sql, sentinel)).toBe('none');
    expect(replies()[1]).toMatch(/^Resumed: sbrain runs again\./);
    const [a] = await db.sql<{ actor: string }[]>`SELECT actor FROM audit_log WHERE event = 'system.resume' ORDER BY seq DESC LIMIT 1`;
    expect(a?.actor).toBe('owner:telegram');
  });

  it('/vip add and /vip remove change the interrupt senders (D-322)', async () => {
    await db.sql`DELETE FROM owner_settings WHERE key = 'interrupt_senders'`;
    await cockpit.handleUpdate(text('/vip add alex'));
    await cockpit.handleUpdate(text('/vip add alex'));
    const [s1] = await db.sql<{ value: unknown }[]>`SELECT value FROM owner_settings WHERE key = 'interrupt_senders'`;
    expect(s1?.value).toEqual(['alex']);
    await cockpit.handleUpdate(text('/vip remove alex'));
    const [s2] = await db.sql<{ value: unknown }[]>`SELECT value FROM owner_settings WHERE key = 'interrupt_senders'`;
    expect(s2?.value).toEqual([]);
    expect(replies()).toEqual(['alex may now interrupt you (a deadline under 4 h).', 'alex is already an interrupt sender.',
      'alex no longer interrupts you.']);
  });

  it('the paused-cases card: Restart and Close per case, from the delivered card only', async () => {
    const mk = async () => (await db.sql<{ id: string }[]>`
      INSERT INTO cases (domain, thread_key, ask_hash, state) VALUES ('synthetic', ${`sim:t:${randomBytes(4).toString('hex')}`}, '\\x01', 'paused')
      RETURNING id`)[0]!.id;
    const a = await mk();
    const b = await mk();
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO notifications (kind, tier, delivery, body) VALUES ('paused_cases', 'decide', 'now', '{"what": "2 cases paused"}') RETURNING id`;
    const r = await deliver(deps, row!.id);
    if (r.status !== 'sent') throw new Error('not sent');
    const [card] = tg.sent('sendMessage');
    expect(String(card?.['text'])).toMatch(/^2 cases paused by the halt/);
    const kb = (card as { reply_markup: { inline_keyboard: { text: string; callback_data: string }[][] } }).reply_markup.inline_keyboard;
    expect(kb.map((rw) => rw.map((x) => x.text))).toEqual([['Restart 1', 'Close 1'], ['Restart 2', 'Close 2']]);
    expect(kb[0]?.[0]?.callback_data).toBe(caseCallbackData('r', a));

    await cockpit.handleUpdate(tap(caseCallbackData('r', a), 999_999)); // not the card's message
    expect(answers()).toEqual(['Unknown card. Nothing changed.']);
    const msgId = r.messageIds[0] ?? 0;
    await cockpit.handleUpdate(tap(caseCallbackData('r', a), msgId));
    await cockpit.handleUpdate(tap(caseCallbackData('r', a), msgId)); // twice: the case is no longer paused
    await cockpit.handleUpdate(tap(caseCallbackData('c', b), msgId));
    expect(answers().slice(1)).toEqual(['Restarted: the case picks up where it stopped.', expect.stringMatching(/^Nothing changed \(the case is drafting\)/),
      'Closed.']);
    const states = await db.sql<{ id: string; state: string; revision: number }[]>`SELECT id, state, revision FROM cases WHERE id IN (${a}, ${b})`;
    expect(Object.fromEntries(states.map((s) => [s.id, `${s.state}/${s.revision}`]))).toEqual({ [a]: 'drafting/1', [b]: 'closed_silent/0' });
    expect(String(tg.sent('editMessageText').at(-1)?.['text'])).toBe('Every paused case was restarted or closed.');
  });
});
