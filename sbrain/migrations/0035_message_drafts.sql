-- Writer drafts (DECISIONS.md D-333; plan step 4b commit 6, W1, W2). Expanding: a new table and a trigger; serve need
-- not stop first.
--
-- One row per draft the Writer wrote for an agent's `message_draft` call (gate/drafts.ts, the only writer). A slot is
-- (agent, activation, slot key): the slot key hashes the conversation, the message replied to and the caller's idem, so
-- a re-run of a crashed activation finds the draft the first attempt stored instead of making a second one. `redo_of`
-- makes the next version of the same slot. `text_hash` is sha256 of the text as the Writer wrote it: the send path
-- (plan commit 7) binds a message to a person to its draft by it. `seen_at` is the newest inbound message of the thread
-- when the draft was made. Operational state, like proposals: not exported (§8.2).
CREATE TABLE message_drafts (
  id           uuid PRIMARY KEY,                                   -- derived from the slot and the version (gate/drafts.ts)
  session_id   uuid NOT NULL REFERENCES sessions,
  agent_id     text NOT NULL REFERENCES agents,
  activation   text NOT NULL,
  slot         text NOT NULL,
  version      int NOT NULL CHECK (version >= 1),
  conversation text NOT NULL,                                      -- the connector's conversation key
  thread_key   text NOT NULL,
  reply_to     uuid REFERENCES events,                             -- the message answered, or null for a new message
  brief        text NOT NULL,
  feedback     text,                                               -- why the previous version was redone (version > 1)
  text         text NOT NULL,
  text_hash    bytea NOT NULL CHECK (length(text_hash) = 32),
  seen_at      timestamptz,
  run_id       uuid REFERENCES runs,                               -- the Writer's run (agent writer, trigger draft)
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (agent_id, activation, slot, version)
);
CREATE INDEX message_drafts_thread ON message_drafts (thread_key, created_at);

-- Forget (§8.8) deletes events; a draft answering one of them, written in its thread or by one of its inbound sessions
-- goes with it, and so does the Writer run's output (the text). memory_forget_core is not redefined for this: the
-- trigger runs on its `DELETE FROM events`.
CREATE FUNCTION message_drafts_forget() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_drafts uuid[];
BEGIN
  WITH gone AS (
    DELETE FROM message_drafts d
    WHERE d.reply_to = OLD.id
       OR (OLD.thread_key IS NOT NULL AND d.thread_key = OLD.thread_key)
       OR d.session_id IN (SELECT r.session_id FROM runs r
                           WHERE r.trigger_kind = 'inbound' AND r.trigger_ref = OLD.id AND r.session_id IS NOT NULL)
    RETURNING d.id)
  SELECT coalesce(array_agg(id), '{}') INTO v_drafts FROM gone;
  IF cardinality(v_drafts) > 0 THEN
    UPDATE runs SET output = NULL WHERE trigger_kind = 'draft' AND trigger_ref = ANY(v_drafts) AND output IS NOT NULL;
  END IF;
  RETURN OLD;
END $$;
CREATE TRIGGER events_forget_drafts BEFORE DELETE ON events FOR EACH ROW EXECUTE FUNCTION message_drafts_forget();
