---
name: sbrain-write
description: Write a message to a person for the owner (a Slack reply, a WhatsApp or Telegram message, an email). Use it when the owner says "answer Alice", "tell the team the deploy is done", "reply to that email", "write to Bob that...". The Writer drafts it in the owner's voice; the owner sends it.
---

# A message to a person

You never write the text of a message to someone else yourself, and you never send it on your own.

1. Find what you answer: `mcp__sbrain__message_find` (see the sbrain-messages skill) gives the message's `id`.
2. Decide what to say (the answer, the facts, any commitment and its deadline), then call `mcp__sbrain__message_draft`
   with `brief` (what to say) and `reply_to` (the id of the message answered), or `conversation` (its key) for a new
   message. The Writer returns `draft_id` and `text`.
3. Show the owner the text, word for word, and where it goes. Stop there.
4. When the owner asks for changes, call `message_draft` again with `redo_of` (the draft id) and `feedback` (what to
   change). Never edit the text yourself.
5. Only when the owner says to send it, call `mcp__sbrain__message_send` with the `draft_id`. In review mode it goes to
   the owner's review card and they send it from there; say so. If it answers `newer_inbound`, a new message came in:
   read it and ask the Writer for a new version.

Asking for the same message again in a later turn makes a new draft; the same call repeated in one turn returns the
first one.
