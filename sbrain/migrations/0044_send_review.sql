-- 0044: the two send modes, review and auto (DECISIONS.md D-353; issue #83 "Two send modes: review and auto";
-- ACTIONS §9.3, INTERFACE §11.2, MEMORY §8.5). Forward-only; never edit once applied. Widening only (columns, a table,
-- a wider CHECK, an import that reads one more type), so a code rollback needs no restore.
--
-- 1. message_drafts gains the review card's state (gate/review.ts is its only writer, with gate/drafts.ts). In review
--    mode (owner setting `send_mode`, absent = review) message_send does not queue the send: the draft becomes a card
--    (`review = 'waiting'`) the owner decides on in Telegram or the web cockpit. One card per draft:
--      waiting     on the owner (Send, Edit, Redo, Drop); orch posts its notification (kind `send`)
--      redrafting  the Writer writes the next version (the owner's Redo, or a newer inbound message on the thread);
--                  `review_feedback` is what the Writer is told, `review_reason` why
--      superseded  replaced by the next version's card (`replaces` on the new one points back)
--      sent        the owner tapped Send: `send_proposal` queued the Writer's text, once
--      edited      the owner replied with their own text: `final_text` was queued as written, once (`final_hash` binds
--                  it for the executors, as `text_hash` binds the Writer's)
--      dropped     nothing was sent; the main agent's note says so
--    `review_await`: the Telegram button tapped last (Edit or Redo), so the owner's reply to the card is read as such.
ALTER TABLE message_drafts
  ADD COLUMN review text CHECK (review IN ('waiting', 'redrafting', 'superseded', 'sent', 'edited', 'dropped')),
  ADD COLUMN review_await text CHECK (review_await IN ('edit', 'redo')),
  ADD COLUMN review_reason text CHECK (review_reason IN ('redo', 'newer_inbound')),
  ADD COLUMN review_feedback text,
  ADD COLUMN replaces uuid REFERENCES message_drafts ON DELETE SET NULL,
  ADD COLUMN final_text text,
  ADD COLUMN final_hash bytea CHECK (final_hash IS NULL OR length(final_hash) = 32),
  ADD COLUMN send_proposal uuid,
  ADD COLUMN reviewed_at timestamptz,
  ADD COLUMN reviewed_via text CHECK (reviewed_via IN ('telegram', 'web'));
CREATE INDEX message_drafts_review ON message_drafts (review, created_at) WHERE review IN ('waiting', 'redrafting');
-- The notification of a card: one per draft (dedup key `send:<draft id>`).
ALTER TABLE notifications DROP CONSTRAINT notifications_kind;
ALTER TABLE notifications ADD CONSTRAINT notifications_kind CHECK (kind IN (
  'proposal', 'recap', 'claim', 'system', 'consult_late', 'stack', 'collapse', 'brief', 'paused_cases', 'done', 'agent', 'send'));

-- 2. send_lessons: what the owner's reviews teach the Writer. One row per Edit (the Writer's draft and the owner's
--    text), Redo (the draft and the owner's feedback) and Drop (the draft). Memory: exported and imported (type
--    `send_lesson`), forgotten with the events, people and fragments it copies (below and gate/forget.ts). The knowledge
--    curator reads the day's rows to refine STYLE.md and the people/ files (orch/curator.ts).
CREATE TABLE send_lessons (
  id            uuid PRIMARY KEY DEFAULT uuidv7(),
  kind          text NOT NULL CHECK (kind IN ('edit', 'redo', 'drop')),
  draft_id      uuid NOT NULL,                                   -- message_drafts is not exported: no foreign key
  agent_id      text NOT NULL,
  domain        text NOT NULL,
  conversation  text NOT NULL,
  thread_key    text NOT NULL,
  reply_to      uuid,                                            -- the event answered (no foreign key: export)
  recipient_id  uuid REFERENCES entities ON DELETE SET NULL,
  brief         text NOT NULL,
  draft_text    text NOT NULL,
  final_text    text CHECK ((kind = 'edit') = (final_text IS NOT NULL)),
  feedback      text CHECK ((kind = 'redo') = (feedback IS NOT NULL)),
  at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (draft_id, kind)
);
CREATE INDEX send_lessons_at ON send_lessons (at);

-- Forget (§8.8) deletes events: a lesson answering one of them, or in its thread, goes with it (as 0035 does for the
-- drafts). memory_forget is not redefined: the trigger runs on its `DELETE FROM events`.
CREATE FUNCTION send_lessons_forget() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM send_lessons l WHERE l.reply_to = OLD.id OR (OLD.thread_key IS NOT NULL AND l.thread_key = OLD.thread_key);
  RETURN OLD;
END $$;
CREATE TRIGGER events_forget_send_lessons BEFORE DELETE ON events FOR EACH ROW EXECUTE FUNCTION send_lessons_forget();

-- 3. The import refuses a database with rows in the memory tables (0032), now send_lessons too.
CREATE OR REPLACE FUNCTION memory_import_open() RETURNS void LANGUAGE plpgsql AS $$
DECLARE t text; v_any boolean;
BEGIN
  FOREACH t IN ARRAY ARRAY['claims', 'claim_evidence', 'claim_transitions', 'commitments', 'entities', 'entity_aliases',
                           'events', 'threads', 'messages', 'sessions', 'raw_inbound', 'proposals', 'send_lessons'] LOOP
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I)', t) INTO v_any;
    IF v_any THEN
      RAISE EXCEPTION 'memory import needs an empty database: % has rows', t USING ERRCODE = 'object_not_in_prerequisite_state';
    END IF;
  END LOOP;
  PERFORM set_config('sbrain.import', txid_current()::text, true);
END $$;

-- 4. Portability: memory_import_rows as in 0043, plus the `send_lesson` type. Every later replacement of this function
-- must carry the 0014, 0016, 0017, 0030, 0041, 0043 and 0044 changes.
CREATE OR REPLACE FUNCTION memory_import_rows(p_type text, p_rows jsonb) RETURNS int LANGUAGE plpgsql AS $$
DECLARE v_n int;
BEGIN
  IF current_setting('sbrain.import', true) IS DISTINCT FROM txid_current()::text THEN
    RAISE EXCEPTION 'memory_import_rows outside an import transaction' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF jsonb_typeof(p_rows) <> 'array' THEN
    RAISE EXCEPTION 'memory_import_rows: rows must be an array' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_type IN ('claim', 'claim_evidence', 'claim_transition') THEN
    PERFORM set_config('sbrain.claims_fn', 'on', true);   -- the 0006 write guard lets this statement through
  END IF;
  CASE p_type
    WHEN 'source' THEN
      INSERT INTO sources (id, connector, account_ref, domain, directions, default_scope, status, authorized_by,
                           activated_at)
      SELECT r.id, r.connector, r.account_ref, r.domain, r.directions,
             CASE WHEN r.default_scope IN ('pro', 'perso') THEN NULL ELSE r.default_scope END, 'paused', 'import',
             coalesce(r.activated_at, '-infinity')
      FROM jsonb_populate_recordset(NULL::sources, p_rows) r ON CONFLICT (id) DO NOTHING;
    WHEN 'agent' THEN
      INSERT INTO agents (id, role, runtime, def, def_sha, status)
      SELECT r.id, r.role, CASE WHEN r.runtime IN ('harness', 'loop') THEN 'agent' ELSE r.runtime END, r.def, r.def_sha,
             'retired'
      FROM jsonb_populate_recordset(NULL::agents, p_rows) r ON CONFLICT (id) DO NOTHING;
    WHEN 'entity' THEN
      INSERT INTO entities (id, kind, name, status, attrs, merged_into)
      SELECT r.id, r.kind, r.name, r.status, r.attrs, r.merged_into FROM jsonb_populate_recordset(NULL::entities, p_rows) r;
    WHEN 'entity_alias' THEN
      INSERT INTO entity_aliases (entity_id, alias_kind, value)
      SELECT r.entity_id, r.alias_kind, r.value FROM jsonb_populate_recordset(NULL::entity_aliases, p_rows) r;
    WHEN 'session' THEN
      INSERT INTO sessions (id, tree_id, agent_id, domain, depth, origin_channel, token_hash,
                            budget_tokens, priority, expires_at, closed_at, revoked_at, created_at)
      SELECT r.id, r.tree_id, r.agent_id, r.domain, 0, r.origin_channel,
             sha256(convert_to(uuidv7()::text || r.id::text || clock_timestamp()::text, 'UTF8')), 0, 'event',
             r.created_at, r.created_at, r.created_at, r.created_at
      FROM jsonb_populate_recordset(NULL::sessions, p_rows) r;
    WHEN 'event' THEN
      INSERT INTO events (id, source_id, domain, direction, object_key, object_version, occurred_at, thread_key, author_id,
                          participants, text, content_hash, origin, project_id, route_method,
                          route_confidence, erased_at, permalink, scope)
      SELECT r.id, r.source_id, r.domain, r.direction, r.object_key, r.object_version, r.occurred_at, r.thread_key,
             r.author_id, r.participants, r.text, r.content_hash, r.origin, r.project_id, r.route_method,
             r.route_confidence, r.erased_at, r.permalink, scope_v2(r.scope)
      FROM jsonb_populate_recordset(NULL::events, p_rows) r;
    WHEN 'thread' THEN
      INSERT INTO threads (id, agent_id, surface, mode, domain, project_id, opened_at, closed_at, session_id, scope, parts)
      SELECT r.id, r.agent_id, r.surface, r.mode, r.domain, r.project_id, r.opened_at, r.closed_at, r.session_id,
             scope_v2(r.scope), coalesce(r.parts, '[]'::jsonb)
      FROM jsonb_populate_recordset(NULL::threads, p_rows) r;
    WHEN 'message' THEN
      INSERT INTO messages (id, thread_id, seq, author, text, mode, at)
      SELECT r.id, r.thread_id, r.seq, r.author, r.text, r.mode, r.at FROM jsonb_populate_recordset(NULL::messages, p_rows) r;
    WHEN 'claim' THEN
      INSERT INTO claims (id, lineage_id, kind, status, text, subject_id, predicate, object, attrs, valid, recorded,
                          supersedes, origin, clean_chain, created_session, author, confirmed_by_action, confidence,
                          salience, freshness, review_after, last_verified_at, use_count, domain, project_id, created_at,
                          scope)
      SELECT r.id, r.lineage_id, r.kind, r.status, r.text, r.subject_id, r.predicate, r.object, r.attrs, r.valid,
             r.recorded, r.supersedes, r.origin, r.clean_chain, r.created_session, r.author, r.confirmed_by_action,
             r.confidence, r.salience, r.freshness, r.review_after, r.last_verified_at, r.use_count, r.domain,
             r.project_id, r.created_at, scope_v2(r.scope)
      FROM jsonb_populate_recordset(NULL::claims, p_rows) r;
    WHEN 'claim_evidence' THEN
      INSERT INTO claim_evidence (claim_id, event_id, message_id, doc_path, doc_rev, quote, relation, origin)
      SELECT r.claim_id, r.event_id, r.message_id, r.doc_path, r.doc_rev, r.quote, r.relation, r.origin
      FROM jsonb_populate_recordset(NULL::claim_evidence, p_rows) r;
    WHEN 'claim_transition' THEN
      INSERT INTO claim_transitions (id, claim_id, from_status, to_status, actor, action_id, reason, at)
      SELECT r.id, r.claim_id, r.from_status, r.to_status, r.actor, r.action_id, r.reason, r.at
      FROM jsonb_populate_recordset(NULL::claim_transitions, p_rows) r;
    WHEN 'commitment' THEN
      INSERT INTO commitments (id, side, counterparty_id, text, due_at, dated, status, followup_at, thread_key,
                               source_event, domain, idem_key, created_at, claim_id, project_id, counterparty_text, scope)
      SELECT r.id, r.side, r.counterparty_id, r.text, r.due_at, r.dated, r.status, r.followup_at, r.thread_key,
             r.source_event, r.domain, r.idem_key, r.created_at, r.claim_id, r.project_id, r.counterparty_text,
             scope_v2(r.scope)
      FROM jsonb_populate_recordset(NULL::commitments, p_rows) r;
    WHEN 'send_lesson' THEN
      INSERT INTO send_lessons (id, kind, draft_id, agent_id, domain, conversation, thread_key, reply_to, recipient_id, brief,
                                draft_text, final_text, feedback, at)
      SELECT r.id, r.kind, r.draft_id, r.agent_id, r.domain, r.conversation, r.thread_key, r.reply_to, r.recipient_id,
             r.brief, r.draft_text, r.final_text, r.feedback, r.at
      FROM jsonb_populate_recordset(NULL::send_lessons, p_rows) r;
    ELSE
      RAISE EXCEPTION 'memory_import_rows: unknown type %', p_type USING ERRCODE = 'invalid_parameter_value';
  END CASE;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM set_config('sbrain.claims_fn', 'off', true);
  RETURN v_n;
END $$;
