# S04: Telegram private-chat checks for the cockpit (issue #52)

**Date:** 2026-11-30. **Bot:** the owner's dev bot (credentials in `~/.config/2ndbrain/dev.env`, loaded only into the
spike process; never printed or stored). **Code:** `spikes/s04-telegram-private-chat/` (`run.sh probe` for the part
that needs no tap, `run.sh tap-check` for the part that does), using the cockpit's own `telegramBotApi` and
`renderTelegramCard`. **Messages:** 2 test messages sent to the owner's private chat, both marked "sbrain test — no
action needed", and both deleted at the end (two more sends were refused by Telegram, by design, and created nothing).
Only facts were recorded: booleans, counts, entity types and Telegram's error strings. No ids, tokens or text.

Tags: **[R]** observed live in this run; **[R:mock]** exercised against the mock Bot API in `sbrain/test/cockpit.test.ts`
only; **[UNVERIFIED]** not observed, needs the owner (see the last section).

## Findings

### The chat

1. **The configured chat is a private chat with the owner.** `getChat(TELEGRAM_OWNER_CHAT_ID)` returns `type: private`,
   and its id equals `TELEGRAM_OWNER_ID` [R]. The cockpit checks exactly this at start and refuses to run otherwise,
   and `sbrain cockpit` refuses a configured chat id different from the owner id (D-TBD-cockpit-3).
2. **Bot settings:** `can_join_groups: true`, `can_read_all_group_messages: false` (privacy mode on),
   `supports_inline_queries: false` [R]. The bot can be added to groups. The cockpit ignores every chat but the owner's,
   but turning groups off in BotFather (`/setjoingroups` → Disable) removes the case entirely (owner action, optional).
3. **No webhook is set**, so `getUpdates` works (a webhook would make it fail with 409) [R]. **8 updates were queued**
   (3 `my_chat_member`, 5 `message`), all older than the spike [R]. The spike polled without an offset, so it confirmed
   none of them. On its first start the cockpit will see them, act on none (messages older than 10 minutes are
   backlog, D-TBD-cockpit-3; `my_chat_member` updates are ignored) and confirm them.

### Long polling

4. `getUpdates` with `timeout: 3` returned the queued updates at once (47 ms) [R]. The idle case (the request held for
   the full timeout when nothing is queued) was not observed live, because the queue was not empty and the spike
   would not confirm the owner's updates [UNVERIFIED live; R:mock for the cursor and offset handling]. The cursor
   (`update_id + 1`, stored in a file after each update) is sent as `offset` on the next poll, which is what confirms
   updates on Telegram's side [R:mock].

### Callback data

5. **The cockpit's callback data round-trips unchanged at 46 bytes**: `v1:<a|r|n>:<proposal uuid as 32 hex>:<rendered
   hash first 8 hex>`. The returned message carries the same three `callback_data` strings [R].
6. **65 bytes is refused** at send time: `400 Bad Request: BUTTON_DATA_INVALID` [R]. The limit is 64 bytes, and the
   format leaves 18 bytes spare.

### Rendering hygiene (ARCHITECTURE §11.2, red-team R7)

7. **Raw links become entities even with previews off.** A plain-text message (no `parse_mode`) containing
   `https://…`, a bare domain, `@name`, `a@b.com`, an IPv4 address and `tg://…` came back with 6 entities: 4 `url`, 1
   `mention` and 1 `email` [R]. That is one entity per link form; the mapping of the 4 `url` entities to the scheme URL,
   the bare domain, the IP and `tg://` is inferred from the count. So defanging is what keeps links out of a card,
   not the absence of `parse_mode`.
8. **The defanged card produced no link entity**: its entities were 3 × `bold` (ours: the highlighted hosts) and 1 ×
   `hashtag` (from `#general` in "Send to #general") [R]. A hashtag only opens a search in the client, so it is left as is.
9. **Too long is refused:** 4 097 characters → `400 Bad Request: message is too long` [R]. Cards longer than one message
   are split into numbered parts with the buttons on the last one (D-TBD-cockpit-2) [R:mock].

### Edits, second taps and deletes

10. **Editing a card to its outcome** (`editMessageText` with `reply_markup: {inline_keyboard: []}`) sets `edit_date` and
    removes the keyboard [R]. **`editMessageText` without `reply_markup` also removes an existing keyboard** [R], so a
    text edit can never leave live buttons on a decided card by accident.
11. **Editing to identical content is refused** (`400 … message is not modified`) [R]. The cockpit edits a card once, on
    the decision; a later tap is refused before any edit [R:mock], so this error does not occur in normal use.
12. **Second tap on a decided card.** After the edit there is no button left to tap [R: keyboard removed, item 10]. A
    second tap that lands before the edit (a fast double tap) or a replayed update reaches the gate, which refuses it
    (`status:approved`); the cockpit answers "Already decided (approved). Nothing changed." and does not edit [R:mock].
    What the owner's client shows for a fast double tap is [UNVERIFIED].
13. **Answering an unknown or expired callback query** fails with `400 … query is too old and response timeout expired
    or query ID is invalid` [R]. The cockpit logs this and moves on: the decision is already recorded by then.
14. **Deleted messages:** `deleteMessage` returned `true` for both test messages, and editing a deleted message fails
    with `400 … message to edit not found` [R]. The cockpit logs a failed edit and changes nothing else.

### Can a forwarded or quoted card be taken for a decision?

15. **No.** Three independent reasons, each enough on its own:
    - **Text is never an approval** (D-121). A forwarded card, a quote of a card or a reply to it arrives as a `message`
      update, which the cockpit answers with a help line at most [R:mock]. Forwarded messages are not even read as
      commands, so a forwarded `/halt` does nothing [R:mock].
    - **Only a `callback_query` can decide**, and it counts only when `from.id` is the owner, the message's chat is the
      owner's private chat, **and the message is the one recorded in `notifications.telegram_msg_id` for that
      proposal** [R:mock]. A copy of the buttons on any other message, in any chat, is answered "Unknown card" and
      changes nothing, whatever its `callback_data` says.
    - **The hash binds the content**: the 8-hex `rendered_hash` prefix must match the gate's current card, so data from
      an older version of a card is refused as stale [R:mock].

    Whether Telegram keeps callback buttons on a forwarded copy at all, and what a tap there sends (a message in another
    chat, an inaccessible message, or nothing), is [UNVERIFIED]; any of those outcomes is refused by the checks above.
    The Bot API documentation also warns that a client can send callback data that matches no button on the message
    [UNVERIFIED: from memory of the docs]; the message-id and hash checks hold against that too.

### Not tested here

16. **Burst rate limits.** The two-message budget rules out a burst. Telegram documents roughly one message per second
    per chat, with `429` and `retry_after` beyond that [UNVERIFIED]. The poll loop honours `retry_after`, and `deliver()`
    throws on a 429 so orch's job retries [R:mock for the error path, not for a real 429].
17. **A non-owner tap** cannot be produced in a private chat without a second account. It is refused in the mock
    tests (stranger `from.id`, group chat, private-looking chat with the wrong id) [R:mock].

## What needs one tap from the owner

Run `spikes/s04-telegram-private-chat/run.sh tap-check 5`. It sends one test card ("sbrain test — no action needed")
and prints, as booleans, what each tap or message looks like to the cockpit. It decides nothing and deletes what it
sent. Then:

| # | Owner action | Confirms | Expected line |
|---|---|---|---|
| 1 | Tap **Approve** once | a real tap carries the owner's `from.id`, the private chat, the card's message id and our data intact | `fromIsOwner, chatIsOwnerPrivate, messageIsTheCard, dataMatches: true`, `dataBytes: 46`; then "card edited, keyboard removed" |
| 2 | Tap **Approve** twice quickly, before the edit lands | what a double tap looks like (one or two callbacks) | one or two `callback` lines; the cockpit refuses the second at the gate |
| 3 | Forward the card to Saved Messages; tap a button on the copy if there is one | whether forwarded copies keep callback buttons, and what a tap there sends | no line (no buttons), or a `callback` line with `messageIsTheCard: false` or `messagePresent: false` |
| 4 | Reply "yes" to the card | a reply or quote is a plain message | `kind: message, isReplyToCard: true`, then the help answer |
| 5 | Send `/status` | commands arrive as messages from the owner in the private chat | `kind: message, isCommand: true` |

Row 1 is the only one the M0 demo depends on; rows 2 and 3 close the [UNVERIFIED] items above.
