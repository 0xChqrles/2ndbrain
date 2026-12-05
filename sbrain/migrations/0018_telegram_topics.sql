-- 0018: Telegram topics (ROADMAP §16 step 2, commit 16; ARCHITECTURE §5.6; INTERFACE §11; plan A10; as built: D-279).
-- Forward-only; never edit once applied. Expanding: a new table only, nothing older code reads or writes changes.
--
-- The cockpit's forum supergroup (the owner and the bot) has one topic per agent (`cos`, `lead:pro`, `lead:perso`,
-- each `pl:<project>`) and one for system alerts (`system`). `sbrain topics setup` creates them through the Bot API
-- and records them here; the cockpit reads the table to route an owner message in a topic to its agent and to post
-- an agent's notifications in its topic. Instance state, not memory: never exported or imported (the chat and its
-- topics exist only on this instance's Telegram).
CREATE TABLE telegram_topics (
  chat_id    bigint NOT NULL,                                         -- the forum's Bot API chat id (-100…)
  key        text NOT NULL CHECK (key = 'system' OR key ~ '^[a-z][a-z0-9_.:-]{0,63}$'),  -- an agent id, or `system`
  thread_id  integer NOT NULL CHECK (thread_id > 0),                  -- the topic's message_thread_id
  title      text NOT NULL CHECK (length(title) BETWEEN 1 AND 128),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (chat_id, key),
  UNIQUE (chat_id, thread_id)
);
