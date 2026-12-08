-- The case pipeline is deleted (DECISIONS.md D-329; plan step 4b commit 4). Contracting: the previous code reads and
-- writes `cases`, `case_transitions`, `content_specs` and the `case_id` columns, and runs the `case.open`, `consult`,
-- `cos.case`, `draft`, `propose` and `notify` jobs; stop serve first (deploy/deploy.sh does). A code rollback past this
-- migration needs a database restore (D-257).
--
-- An inbound session (D-327) replaces a case: what an event produced is reached through runs.trigger_ref → the run's
-- session → its proposals, actions and executions. The `agent_messages.case_id` column stays (without its foreign
-- key) until consults go (plan commit 5).

-- 1. The case jobs: nothing runs them any more.
DELETE FROM jobs WHERE task IN ('case.open', 'consult', 'cos.case', 'draft', 'propose', 'notify');

-- 2. The CoS step and the unbuilt checker: no definition, no route. Sessions, runs and claims name them, so the rows
-- stay, retired.
UPDATE agents SET status = 'retired', updated_at = now() WHERE id IN ('cos', 'checker');

-- 3. forget_scope as in 0031, without cases: an event reaches its inbound sessions, their proposals, actions and consult
-- messages, and the commitments those recorded.
CREATE OR REPLACE FUNCTION forget_scope(p_kind text, p_target text) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE
  v_events uuid[] := '{}';
  v_raw uuid[] := '{}';
  v_people uuid[] := '{}';
  v_sessions uuid[];
  v_proposals uuid[];
  v_actions uuid[];
  v_messages uuid[];
  v_only uuid[];
  v_lineages uuid[];
  v_versions uuid[];
  v_commitments uuid[];
  v_uuid uuid;
BEGIN
  IF p_kind IN ('event', 'claim', 'person') THEN
    IF p_target !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RAISE EXCEPTION 'forget: % needs a uuid', p_kind USING ERRCODE = 'invalid_parameter_value';
    END IF;
    v_uuid := p_target::uuid;
  END IF;
  CASE p_kind
    WHEN 'event' THEN
      SELECT coalesce(array_agg(e.id ORDER BY e.id), '{}') INTO v_events FROM events e
      WHERE (e.source_id, e.object_key) IN (SELECT source_id, object_key FROM events WHERE id = v_uuid);
      IF cardinality(v_events) = 0 THEN RAISE EXCEPTION 'forget: event not found' USING ERRCODE = 'no_data_found'; END IF;
    WHEN 'source' THEN
      IF NOT EXISTS (SELECT 1 FROM sources WHERE id = p_target) THEN
        RAISE EXCEPTION 'forget: source not found' USING ERRCODE = 'no_data_found';
      END IF;
      SELECT coalesce(array_agg(id ORDER BY id), '{}') INTO v_events FROM events WHERE source_id = p_target;
      SELECT coalesce(array_agg(id ORDER BY id), '{}') INTO v_raw FROM raw_inbound WHERE source_id = p_target;
    WHEN 'person' THEN
      IF NOT EXISTS (SELECT 1 FROM entities WHERE id = v_uuid AND kind = 'person') THEN
        RAISE EXCEPTION 'forget: person not found' USING ERRCODE = 'no_data_found';
      END IF;
      SELECT array_agg(id ORDER BY id) INTO v_people FROM entities WHERE id = v_uuid OR merged_into = v_uuid;
      SELECT coalesce(array_agg(id ORDER BY id), '{}') INTO v_events FROM events WHERE author_id = ANY(v_people);
    WHEN 'claim' THEN
      IF NOT EXISTS (SELECT 1 FROM claims WHERE id = v_uuid) THEN
        RAISE EXCEPTION 'forget: claim not found' USING ERRCODE = 'no_data_found';
      END IF;
    ELSE
      RAISE EXCEPTION 'forget: unknown kind %', p_kind USING ERRCODE = 'invalid_parameter_value';
  END CASE;

  SELECT coalesce(array_agg(DISTINCT r ORDER BY r), '{}') INTO v_raw
  FROM (SELECT unnest(v_raw) AS r UNION SELECT raw_id FROM events WHERE id = ANY(v_events) AND raw_id IS NOT NULL) x;
  -- The sessions an event led to: its inbound sessions' (D-327: runs.trigger_ref is the event).
  SELECT coalesce(array_agg(DISTINCT session_id ORDER BY session_id), '{}') INTO v_sessions FROM runs
  WHERE trigger_kind = 'inbound' AND trigger_ref = ANY(v_events) AND session_id IS NOT NULL;
  SELECT coalesce(array_agg(id ORDER BY id), '{}') INTO v_proposals FROM proposals WHERE session_id = ANY(v_sessions);
  SELECT coalesce(array_agg(id ORDER BY id), '{}') INTO v_actions FROM actions
  WHERE proposal_id = ANY(v_proposals) OR session_id = ANY(v_sessions);
  SELECT coalesce(array_agg(id ORDER BY id), '{}') INTO v_messages FROM agent_messages WHERE from_session = ANY(v_sessions);

  -- Claim versions whose every supporting evidence row is an erased event.
  SELECT coalesce(array_agg(claim_id ORDER BY claim_id), '{}') INTO v_only FROM (
    SELECT claim_id FROM claim_evidence WHERE relation = 'supports' GROUP BY claim_id
    HAVING count(*) FILTER (WHERE event_id = ANY(v_events)) > 0
       AND count(*) FILTER (WHERE event_id = ANY(v_events)) = count(*)) x;
  SELECT coalesce(array_agg(DISTINCT lineage_id ORDER BY lineage_id), '{}') INTO v_lineages FROM (
    -- the latest version of a lineage stood only on erased events
    SELECT h.lineage_id FROM (SELECT DISTINCT ON (lineage_id) id, lineage_id FROM claims
                              ORDER BY lineage_id, lower(recorded) DESC, id DESC) h
    WHERE h.id = ANY(v_only)
    UNION SELECT lineage_id FROM claims WHERE p_kind = 'claim' AND id = v_uuid
    UNION SELECT lineage_id FROM claims
          WHERE p_kind = 'person' AND (subject_id = ANY(v_people) OR (attrs->>'counterparty_id') = ANY(v_people::text[]))) x;
  SELECT coalesce(array_agg(id ORDER BY id), '{}') INTO v_versions FROM claims
  WHERE lineage_id = ANY(v_lineages) OR id = ANY(v_only);
  SELECT coalesce(array_agg(id ORDER BY id), '{}') INTO v_commitments FROM commitments
  WHERE claim_id = ANY(v_versions) OR source_event = ANY(v_events)
     OR counterparty_id = ANY(v_people)
     -- a commitment an inbound session recorded (commitment.record keys the row on its execution's idempotency key)
     OR idem_key IN (SELECT x.idem_key FROM executions x WHERE x.action_id = ANY(v_actions) AND x.idem_key IS NOT NULL);

  RETURN jsonb_build_object('kind', p_kind, 'target', p_target, 'events', to_jsonb(v_events), 'raw', to_jsonb(v_raw),
    'people', to_jsonb(v_people), 'sessions', to_jsonb(v_sessions),
    'proposals', to_jsonb(v_proposals), 'actions', to_jsonb(v_actions), 'agent_messages', to_jsonb(v_messages),
    'lineages', to_jsonb(v_lineages), 'versions', to_jsonb(v_versions), 'commitments', to_jsonb(v_commitments));
END $$;

-- 4. memory_forget_core as in 0011 (0021 wraps it as memory_forget, last replaced in 0031), without cases and
-- content_specs.
CREATE OR REPLACE FUNCTION memory_forget_core(p_actor text, p_kind text, p_target text, p_action uuid) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  s jsonb := forget_scope(p_kind, p_target);
  v_events uuid[] := jsonb_uuids(s->'events');
  v_raw uuid[] := jsonb_uuids(s->'raw');
  v_people uuid[] := jsonb_uuids(s->'people');
  v_sessions uuid[] := jsonb_uuids(s->'sessions');
  v_proposals uuid[] := jsonb_uuids(s->'proposals');
  v_actions uuid[] := jsonb_uuids(s->'actions');
  v_messages uuid[] := jsonb_uuids(s->'agent_messages');
  v_lineages uuid[] := jsonb_uuids(s->'lineages');
  v_versions uuid[] := jsonb_uuids(s->'versions');
  v_commitments uuid[] := jsonb_uuids(s->'commitments');
  v_event_texts text[];
  v_frags text[];
  v_notifs uuid[];
  v_recaps uuid[];
  v_briefs uuid[];
  v_files text[];
  v_retracted int := 0;
  v_residue int;
  v_n int;
  h record;
  v_t timestamptz;
  out jsonb := '{}'::jsonb;
BEGIN
  IF p_actor <> 'gate:owner' OR p_action IS NULL THEN
    RAISE EXCEPTION 'only the gate, executing an owner action, forgets' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF EXISTS (SELECT 1 FROM proposals p WHERE p.id = ANY(v_proposals) AND forget_live_proposal(p.id)) THEN
    RAISE EXCEPTION 'memory_forget: invalidate the live proposals first' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  PERFORM set_config('sbrain.actor', 'owner:forget', true);

  -- The texts whose copies in briefs and recap cards are matched line by line, gathered before anything is wiped.
  SELECT coalesce(array_agg(text), '{}') INTO v_event_texts FROM events WHERE id = ANY(v_events) AND text IS NOT NULL;
  SELECT coalesce(array_agg(n.id), '{}') INTO v_notifs FROM notifications n
  WHERE n.proposal_id = ANY(v_proposals) OR n.claim_id = ANY(v_versions)
     OR n.dedup_key = ANY(v_messages::text[]) OR n.recap_id IN (SELECT id FROM recaps WHERE claim_ids && v_versions);
  v_frags := forget_fragments(v_event_texts
    || ARRAY(SELECT x FROM proposals p, LATERAL unnest(ARRAY[p.what, p.why, p.recommend]) x WHERE p.id = ANY(v_proposals))
    || ARRAY(SELECT text FROM commitments WHERE id = ANY(v_commitments))
    || ARRAY(SELECT text FROM claims WHERE id = ANY(v_versions))
    || ARRAY(SELECT a->>'text' FROM event_stages st, LATERAL jsonb_array_elements(
               CASE WHEN jsonb_typeof(st.result->'asks') = 'array' THEN st.result->'asks' ELSE '[]'::jsonb END) a
             WHERE st.event_id = ANY(v_events))
    || ARRAY(SELECT x FROM notifications n, LATERAL jsonb_each_text(coalesce(n.body, '{}'::jsonb)) b(k, x) WHERE n.id = ANY(v_notifs)));

  -- 1. Claims: retract the lineages, wipe the versions, drop the erased events' evidence (inside the write guard).
  PERFORM set_config('sbrain.claims_fn', 'on', true);
  FOR h IN SELECT DISTINCT ON (lineage_id) id, status, recorded FROM claims WHERE lineage_id = ANY(v_lineages)
           ORDER BY lineage_id, lower(recorded) DESC, id DESC LOOP
    IF upper_inf(h.recorded) AND h.status <> 'retracted' THEN
      v_t := greatest(clock_timestamp(), lower(h.recorded) + interval '1 microsecond');
      UPDATE claims SET status = 'retracted', recorded = tstzrange(lower(recorded), v_t) WHERE id = h.id;
      INSERT INTO claim_transitions (claim_id, from_status, to_status, actor, action_id, reason)
      VALUES (h.id, h.status, 'retracted', p_actor, p_action, 'forgotten');
      v_retracted := v_retracted + 1;
    END IF;
  END LOOP;
  UPDATE claims SET text = forgotten_text(), predicate = NULL, object = NULL,
                    attrs = CASE WHEN attrs ? 'corrects' THEN jsonb_build_object('corrects', attrs->'corrects') ELSE '{}'::jsonb END
                            || '{"forgotten": true}'::jsonb
  WHERE id = ANY(v_versions);
  UPDATE claim_evidence SET quote = NULL WHERE claim_id = ANY(v_versions) AND quote IS NOT NULL;
  DELETE FROM claim_evidence WHERE event_id = ANY(v_events);
  PERFORM set_config('sbrain.claims_fn', 'off', true);
  out := out || jsonb_build_object('claims_retracted', v_retracted, 'claim_versions_wiped', cardinality(v_versions));

  -- 2. Commitments: wiped and dropped (an open commitment whose words are gone can't be followed up).
  UPDATE commitments SET text = forgotten_text(), counterparty_text = NULL,
                         status = CASE WHEN status IN ('open', 'overdue') THEN 'dropped' ELSE status END,
                         source_event = CASE WHEN source_event = ANY(v_events) THEN NULL ELSE source_event END
  WHERE id = ANY(v_commitments);
  out := out || jsonb_build_object('commitments', cardinality(v_commitments));

  -- 3. What the sessions produced: proposals, actions, sends, consults, run outputs, notifications.
  UPDATE proposals SET what = forgotten_text(), why = forgotten_text(), recommend = forgotten_text(),
                       card_text = forgotten_text()
  WHERE id = ANY(v_proposals);
  UPDATE actions SET params = jsonb_forget(params), derived = jsonb_forget(derived) WHERE id = ANY(v_actions);
  UPDATE executions SET result = jsonb_forget(result) WHERE action_id = ANY(v_actions) AND result IS NOT NULL;
  UPDATE sim_outbox SET text = forgotten_text()
  WHERE idem_key IN (SELECT idem_key FROM executions WHERE action_id = ANY(v_actions));
  UPDATE agent_messages SET body = jsonb_forget(body),
                            status = CASE WHEN status = 'open' THEN 'cancelled' ELSE status END
  WHERE id = ANY(v_messages);
  UPDATE runs SET output = NULL
  WHERE output IS NOT NULL AND (trigger_ref = ANY(v_events) OR session_id = ANY(v_sessions));
  UPDATE sessions SET revoked_at = now() WHERE id = ANY(v_sessions) AND revoked_at IS NULL AND closed_at IS NULL;
  SELECT count(*)::int INTO v_residue FROM notifications WHERE id = ANY(v_notifs) AND telegram_msg_id IS NOT NULL;
  UPDATE notifications SET body = jsonb_forget(body) WHERE id = ANY(v_notifs) AND body IS NOT NULL;
  out := out || jsonb_build_object('proposals', cardinality(v_proposals), 'actions', cardinality(v_actions),
    'agent_messages', cardinality(v_messages), 'notifications', cardinality(v_notifs), 'telegram_residue', v_residue);

  -- 4. Jobs not yet running for the erased events and raw rows.
  DELETE FROM jobs WHERE status <> 'running'
    AND ((payload->>'event_id') = ANY(v_events::text[]) OR (payload->>'raw_id') = ANY(v_raw::text[]));

  -- 5. Briefs and recap cards: the lines that show erased text; a changed card gets its new hash, so a button on the
  -- old one is a stale tap.
  SELECT coalesce(array_agg(DISTINCT b.id), '{}') INTO v_briefs FROM briefs b
  WHERE EXISTS (SELECT 1 FROM brief_items i WHERE i.brief_id = b.id
                  AND (i.proposal_id = ANY(v_proposals) OR i.claim_id = ANY(v_versions) OR i.commitment_id = ANY(v_commitments)
                       OR i.event_id = ANY(v_events)))
     OR redact_lines(b.card_text, v_frags) IS DISTINCT FROM b.card_text;
  UPDATE briefs SET card_text = redact_lines(card_text, v_frags), counts = jsonb_forget(counts)
  WHERE id = ANY(v_briefs);
  UPDATE briefs SET rendered_hash = sha256(convert_to(card_text, 'UTF8')) WHERE id = ANY(v_briefs);
  DELETE FROM brief_items WHERE event_id = ANY(v_events);
  SELECT coalesce(array_agg(id), '{}') INTO v_recaps FROM recaps WHERE claim_ids && v_versions;
  UPDATE recaps SET card_text = redact_lines(card_text, v_frags),
                    status = CASE WHEN status = 'pending' THEN 'expired' ELSE status END
  WHERE id = ANY(v_recaps);
  UPDATE recaps SET rendered_hash = sha256(convert_to(card_text, 'UTF8')) WHERE id = ANY(v_recaps);
  out := out || jsonb_build_object('briefs', cardinality(v_briefs), 'recaps', cardinality(v_recaps));

  -- 6. A person: the directory entry keeps its id (other rows point at it) and loses its name, attributes and aliases.
  IF p_kind = 'person' THEN
    UPDATE entities SET name = forgotten_text(), attrs = '{}'::jsonb, status = 'archived' WHERE id = ANY(v_people);
    DELETE FROM entity_aliases WHERE entity_id = ANY(v_people);
  END IF;
  -- A source: revoked, so nothing ingests from it again until the owner authorizes it anew (its cursors stay, so a
  -- re-authorized connector doesn't re-read the erased history).
  IF p_kind = 'source' THEN
    UPDATE sources SET status = 'revoked' WHERE id = p_target;
  END IF;

  -- 7. Hard delete: the stage records, the normalized events, then the raw rows (attachments cascade).
  DELETE FROM event_stages WHERE event_id = ANY(v_events);
  DELETE FROM events WHERE id = ANY(v_events);
  SELECT coalesce(array_agg(DISTINCT sha256), '{}') INTO v_files FROM attachments WHERE raw_id = ANY(v_raw) AND sha256 IS NOT NULL;
  DELETE FROM raw_inbound WHERE id = ANY(v_raw);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  out := out || jsonb_build_object('events', cardinality(v_events), 'raw', v_n, 'files', to_jsonb(v_files));
  RETURN out;
END $$;

-- 5. The import refuses a database with rows in the memory tables (0011), now without `cases`.
CREATE OR REPLACE FUNCTION memory_import_open() RETURNS void LANGUAGE plpgsql AS $$
DECLARE t text; v_any boolean;
BEGIN
  FOREACH t IN ARRAY ARRAY['claims', 'claim_evidence', 'claim_transitions', 'commitments', 'entities', 'entity_aliases',
                           'events', 'threads', 'messages', 'sessions', 'raw_inbound', 'proposals'] LOOP
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I)', t) INTO v_any;
    IF v_any THEN
      RAISE EXCEPTION 'memory import needs an empty database: % has rows', t USING ERRCODE = 'object_not_in_prerequisite_state';
    END IF;
  END LOOP;
  PERFORM set_config('sbrain.import', txid_current()::text, true);
END $$;

-- 6. The tables and columns.
DROP TABLE content_specs;
ALTER TABLE sessions DROP COLUMN case_id;
ALTER TABLE proposals DROP COLUMN case_id;
ALTER TABLE commitments DROP COLUMN case_id;
ALTER TABLE agent_messages DROP CONSTRAINT agent_messages_case_id_fkey;
DROP TABLE case_transitions;
DROP TABLE cases;
DROP TABLE case_state_edges;
DROP FUNCTION cases_check_transition();
DROP FUNCTION cases_default_scope();
