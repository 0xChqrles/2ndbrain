-- message_find (D-430; gate/memory.ts findMessages): an agent reads a person's, a conversation's or a source's latest
-- messages in one call. Widening only: four indexes, no row changes; older code neither needs nor notices them, so a code
-- rollback needs no restore.

-- A person by a word of their name (gate/memory.ts peopleByWords, on every owner turn's recall): the same expression.
CREATE INDEX entities_person_words ON entities
  USING gin (to_tsvector('simple', regexp_replace(unaccent_imm(name), '[^[:alnum:]]+', ' ', 'g'))) WHERE kind = 'person';

-- "What did Alice say": a person's messages, newest first (gate/state.ts reads a named subject's latest the same way).
CREATE INDEX events_author_time ON events (author_id, occurred_at DESC);

-- "The last message in #general": the conversation key is in the normalize record only (orch/stages.ts NormalizeStage).
CREATE INDEX event_stages_conversation ON event_stages ((result #>> '{conversation,key}')) WHERE stage = 'normalize';

-- A conversation found by its title: only the records that carry one are read.
CREATE INDEX event_stages_conversation_title ON event_stages ((result #>> '{conversation,title}'))
  WHERE stage = 'normalize' AND result #>> '{conversation,title}' IS NOT NULL;
