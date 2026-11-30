// Spike S04 (#52), tap check: the part that needs the owner's thumb. Sends ONE test card (fake proposal, marked
// "no action needed") with the cockpit's buttons, then long-polls for N minutes and reports, as booleans only, what each
// tap or message looks like to the cockpit's checks. It decides nothing (no DB, no gate). Deletes what it sent at the end.
// Run with ./run.sh tap-check [minutes]. Polling with an offset confirms (drops) any backlog the bot has queued.
import { readFileSync } from 'node:fs';
import { parseCallbackData, plainMessage, renderTelegramCard } from '../../sbrain/src/cockpit/render.ts';
import { telegramBotApi, TelegramError, type TgMessage, type TgUpdate } from '../../sbrain/src/cockpit/telegram.ts';

const env: Record<string, string> = {};
for (const line of readFileSync('/secrets/dev.env', 'utf8').split('\n')) {
  const m = /^\s*(?:export\s+)?([A-Z_]+)=(.*)$/.exec(line);
  if (m && ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_OWNER_ID', 'TELEGRAM_OWNER_CHAT_ID'].includes(m[1]!)) env[m[1]!] = m[2]!.trim().replace(/^["']|["']$/g, '');
}
const api = telegramBotApi({ token: env['TELEGRAM_BOT_TOKEN']! });
const owner = Number(env['TELEGRAM_OWNER_ID']);
const chatId = Number(env['TELEGRAM_OWNER_CHAT_ID']);
const minutes = Number(process.argv[2] ?? 5);
const err = (e: unknown) => (e instanceof TelegramError ? `${e.code} ${e.description}` : String(e));
const pid = '00000000-0000-7000-8000-000000000504';
const hash = '5b04'.repeat(16);
const card = renderTelegramCard({
  text: 'sbrain test — no action needed (spike S04)\nWhy: checks what your taps look like to the cockpit; nothing is decided\n'
    + 'Recommend: 1) tap Approve twice quickly  2) forward this card to Saved Messages and tap a button there, if it has any  '
    + '3) reply "yes" to this card  4) send /status',
  renderedHash: hash,
}, pid)[0]!;

const sent = await api.call<TgMessage>('sendMessage', { chat_id: chatId, ...card });
console.log(`test card sent; listening ${minutes} min`);
const until = Date.now() + minutes * 60_000;
const extra: number[] = [];
let offset: number | undefined;
let edited = false;
try {
  while (Date.now() < until) {
    const ups = await api.call<TgUpdate[]>('getUpdates', { ...(offset ? { offset } : {}), timeout: 20,
      allowed_updates: ['message', 'callback_query'] }, { timeoutMs: 35_000 });
    for (const u of ups) {
      offset = u.update_id + 1;
      const q = u.callback_query;
      if (q) {
        const cb = parseCallbackData(q.data);
        console.log(JSON.stringify({
          kind: 'callback', fromIsOwner: q.from.id === owner, messagePresent: q.message !== undefined,
          messageInaccessible: q.message?.date === 0,
          chatIsOwnerPrivate: q.message?.chat.id === chatId && q.message?.chat.type === 'private',
          messageIsTheCard: q.message?.message_id === sent.message_id, inlineMessageId: 'inline_message_id' in q,
          dataParses: cb !== null, dataMatches: cb?.proposalId === pid && cb?.hash8 === hash.slice(0, 8),
          dataBytes: Buffer.byteLength(q.data ?? ''), action: cb?.action ?? null,
        }));
        try {
          await api.call('answerCallbackQuery', { callback_query_id: q.id, text: 'sbrain test: nothing decided' });
        } catch (e) {
          console.log(JSON.stringify({ answer: err(e) }));
        }
        if (!edited && cb?.action === 'a' && q.message?.message_id === sent.message_id) {
          edited = true;
          const out = renderTelegramCard({ text: 'sbrain test — no action needed (spike S04)', renderedHash: hash }, pid,
            { outcome: '✅ Approved (test: nothing was decided)' })[0]!;
          try {
            await api.call('editMessageText', { chat_id: chatId, message_id: sent.message_id, ...out });
            console.log('card edited, keyboard removed');
          } catch (e) {
            console.log(JSON.stringify({ edit: err(e) }));
          }
        }
      } else if (u.message) {
        const m = u.message;
        console.log(JSON.stringify({
          kind: 'message', fromIsOwner: m.from?.id === owner, chatIsOwnerPrivate: m.chat.id === chatId && m.chat.type === 'private',
          isForward: m.forward_origin !== undefined, isReplyToCard: m.reply_to_message?.message_id === sent.message_id,
          hasQuote: m.quote !== undefined, carriesKeyboard: m.reply_markup !== undefined, isCommand: /^\//.test(m.text ?? ''),
        }));
        if (m.chat.id === chatId) {
          const r = await api.call<TgMessage>('sendMessage', { chat_id: chatId, ...plainMessage('sbrain test: messages never approve anything.') });
          extra.push(r.message_id);
        }
      }
    }
  }
} finally {
  for (const id of [sent.message_id, ...extra]) {
    await api.call('deleteMessage', { chat_id: chatId, message_id: id }).catch((e: unknown) => console.log(JSON.stringify({ delete: err(e) })));
  }
  console.log('test messages deleted');
}
