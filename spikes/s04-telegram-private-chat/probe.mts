// Spike S04 (#52), probe: live checks against the real bot that need no tap. Sends 2 messages and deletes them.
// Prints facts only: never the token, ids or message text. Run with ./run.sh probe.
import { readFileSync } from 'node:fs';
import { callbackData, renderTelegramCard } from '../../sbrain/src/cockpit/render.ts';
import { telegramBotApi, TelegramError, type TgMessage, type TgChat, type TgUpdate } from '../../sbrain/src/cockpit/telegram.ts';

const env: Record<string, string> = {};
for (const line of readFileSync('/secrets/dev.env', 'utf8').split('\n')) {
  const m = /^\s*(?:export\s+)?([A-Z_]+)=(.*)$/.exec(line);
  if (m && ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_OWNER_ID', 'TELEGRAM_OWNER_CHAT_ID'].includes(m[1]!)) env[m[1]!] = m[2]!.trim().replace(/^["']|["']$/g, '');
}
const api = telegramBotApi({ token: env['TELEGRAM_BOT_TOKEN']! });
const owner = Number(env['TELEGRAM_OWNER_ID']);
const chatId = Number(env['TELEGRAM_OWNER_CHAT_ID']);
const out: Record<string, unknown> = {};
const err = (e: unknown) => (e instanceof TelegramError ? `${e.code} ${e.description}` : String(e));
const sentIds: number[] = [];

try {
  out.chatIdEqualsOwnerId = chatId === owner;
  const me = await api.call<{ is_bot: boolean; can_join_groups: boolean; can_read_all_group_messages: boolean; supports_inline_queries: boolean }>('getMe', {});
  out.getMe = { is_bot: me.is_bot, can_join_groups: me.can_join_groups, can_read_all_group_messages: me.can_read_all_group_messages, supports_inline_queries: me.supports_inline_queries };
  const chat = await api.call<TgChat>('getChat', { chat_id: chatId });
  out.getChat = { type: chat.type, idEqualsOwner: chat.id === owner };
  const wh = await api.call<{ url: string; pending_update_count: number }>('getWebhookInfo', {});
  out.webhook = { set: wh.url !== '', pending_update_count: wh.pending_update_count };

  // Long polling: no offset, so nothing is confirmed (the owner's queued updates stay queued).
  const t0 = Date.now();
  const ups = await api.call<TgUpdate[]>('getUpdates', { timeout: 3, allowed_updates: ['message', 'callback_query'] }, { timeoutMs: 15_000 });
  out.longPoll = { returnedAfterMs: Date.now() - t0, updates: ups.length, kinds: ups.map((u) => Object.keys(u).filter((k) => k !== 'update_id').join('+')) };

  // Callback data at the limit.
  const pid = '01937a2b-4c5d-7e8f-9a0b-1c2d3e4f5a6b';
  const hash = 'a1b2c3d4'.repeat(8);
  const card = renderTelegramCard({
    text: 'sbrain test — no action needed\nWhy: cockpit spike S04 (#52); this message is deleted in a minute\nRecommend: ignore it\n\n'
      + '1. Send to #general:\n> see https://status.example.com/incident?id=1 and docs.example.org, ping @alice or bob@example.com',
    renderedHash: hash,
  }, pid);
  const tooLong = `v1:a:${pid.replaceAll('-', '')}:${hash.slice(0, 8)}${'x'.repeat(64 - 46 + 1)}`; // 65 bytes
  try {
    await api.call('sendMessage', { chat_id: chatId, text: 'sbrain test — no action needed (65-byte callback)', reply_markup: { inline_keyboard: [[{ text: 'x', callback_data: tooLong }]] } });
    out.callback65 = 'accepted (unexpected)';
  } catch (e) { out.callback65 = { bytes: Buffer.byteLength(tooLong), refused: err(e) }; }
  try {
    await api.call('sendMessage', { chat_id: chatId, text: 'x'.repeat(4097), link_preview_options: { is_disabled: true } });
    out.text4097 = 'accepted (unexpected)';
  } catch (e) { out.text4097 = { refused: err(e) }; }

  // Message 1: the card as the cockpit renders it.
  const m1 = await api.call<TgMessage & { link_preview_options?: unknown }>('sendMessage', { chat_id: chatId, ...card[0] });
  sentIds.push(m1.message_id);
  const rm = m1.reply_markup?.inline_keyboard.flat() ?? [];
  out.card = {
    entityTypes: (m1.entities ?? []).map((e) => e.type),
    callbackDataRoundTrip: rm.map((b) => b.callback_data) .join(',') === (card[0]?.reply_markup?.inline_keyboard.flat() ?? []).map((b) => b.callback_data).join(','),
    callbackBytes: rm.map((b) => Buffer.byteLength(b.callback_data)),
    textEcho: m1.text === card[0]?.text,
    linkPreviewOptionsEcho: m1.link_preview_options ?? null,
  };

  // Message 2: the same content NOT defanged, to see what Telegram would link on its own.
  const m2 = await api.call<TgMessage>('sendMessage', { chat_id: chatId, text: 'sbrain test — no action needed (raw links, previews off): https://status.example.com/x docs.example.org @durov bob@example.com 10.0.0.1 tg://resolve?domain=durov', link_preview_options: { is_disabled: true } });
  sentIds.push(m2.message_id);
  out.rawEntityTypes = (m2.entities ?? []).map((e) => e.type);

  // Edit message 1 to the outcome, keyboard removed (what the cockpit does after a decision).
  const decided = renderTelegramCard({ text: 'sbrain test — no action needed', renderedHash: hash }, pid, { outcome: '✅ Approved in Telegram. (test)' })[0]!;
  const e1 = await api.call<TgMessage>('editMessageText', { chat_id: chatId, message_id: m1.message_id, ...decided });
  out.edit = { hasEditDate: typeof e1.edit_date === 'number', keyboardAfterEdit: e1.reply_markup ?? null };
  try {
    await api.call('editMessageText', { chat_id: chatId, message_id: m1.message_id, ...decided });
    out.editSame = 'accepted';
  } catch (e) { out.editSame = { refused: err(e) }; }
  // Edit without reply_markup on a message that has a keyboard: does the keyboard go? (use m2 after adding one)
  await api.call('editMessageReplyMarkup', { chat_id: chatId, message_id: m2.message_id, reply_markup: { inline_keyboard: [[{ text: 'test', callback_data: card[0]!.reply_markup!.inline_keyboard[0]![1]!.callback_data }]] } });
  const e2 = await api.call<TgMessage>('editMessageText', { chat_id: chatId, message_id: m2.message_id, text: 'sbrain test — no action needed (edited, no reply_markup passed)', link_preview_options: { is_disabled: true } });
  out.editWithoutReplyMarkupKeepsKeyboard = e2.reply_markup !== undefined;

  // A callback answer for a query that does not exist.
  try {
    await api.call('answerCallbackQuery', { callback_query_id: '1234567890', text: 'x' });
    out.answerUnknownQuery = 'accepted';
  } catch (e) { out.answerUnknownQuery = { refused: err(e) }; }
} catch (e) {
  out.fatal = err(e);
} finally {
  const del: unknown[] = [];
  for (const id of sentIds) {
    try { del.push(await api.call('deleteMessage', { chat_id: chatId, message_id: id })); } catch (e) { del.push(err(e)); }
  }
  out.deleted = del;
  try {
    await api.call('editMessageText', { chat_id: chatId, message_id: sentIds[0] ?? 0, text: 'after delete', link_preview_options: { is_disabled: true } });
    out.editAfterDelete = 'accepted';
  } catch (e) { out.editAfterDelete = { refused: err(e) }; }
  console.log(JSON.stringify(out, null, 2));
}
