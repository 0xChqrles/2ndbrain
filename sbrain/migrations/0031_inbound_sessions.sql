-- Inbound sessions replace cases on the dispatch path (DECISIONS.md D-327, D-328; plan step 4b commit 3). Expanding:
-- nothing is dropped (the case tables go in a later migration); serve need not stop first.
--
-- The inbound items a halt stopped (runs of trigger `inbound` that ended `halted`) are looked up every outbox tick
-- after a resume (orch/inbound.ts stoppedByHalt) and by the heartbeat's digest: a partial index keeps that lookup
-- cheap, as the set is almost always empty.
CREATE INDEX runs_halted_inbound ON runs (trigger_ref) WHERE trigger_kind = 'inbound' AND status = 'failed' AND error = 'halted';

-- Forget reaches what an inbound session did (§8.8): forget_scope as in 0011, plus the sessions of an event's inbound
-- runs (runs.trigger_ref), their proposals and actions, and the commitments those actions recorded. The case path
-- stays until the case tables go.
CREATE OR REPLACE FUNCTION forget_scope(p_kind text, p_target text) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE
  v_events uuid[] := '{}';
  v_raw uuid[] := '{}';
  v_people uuid[] := '{}';
  v_cases uuid[];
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
  SELECT coalesce(array_agg(id ORDER BY id), '{}') INTO v_cases FROM cases WHERE source_event = ANY(v_events);
  -- The sessions an event led to: its case's, and its inbound sessions' (D-327: runs.trigger_ref is the event).
  SELECT coalesce(array_agg(DISTINCT id ORDER BY id), '{}') INTO v_sessions FROM (
    SELECT id FROM sessions WHERE case_id = ANY(v_cases)
    UNION SELECT session_id FROM runs WHERE trigger_kind = 'inbound' AND trigger_ref = ANY(v_events) AND session_id IS NOT NULL) x;
  SELECT coalesce(array_agg(id ORDER BY id), '{}') INTO v_proposals FROM proposals
  WHERE case_id = ANY(v_cases) OR session_id = ANY(v_sessions);
  SELECT coalesce(array_agg(id ORDER BY id), '{}') INTO v_actions FROM actions
  WHERE proposal_id = ANY(v_proposals) OR session_id = ANY(v_sessions);
  SELECT coalesce(array_agg(id ORDER BY id), '{}') INTO v_messages FROM agent_messages WHERE case_id = ANY(v_cases);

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
  WHERE claim_id = ANY(v_versions) OR case_id = ANY(v_cases) OR source_event = ANY(v_events)
     OR counterparty_id = ANY(v_people)
     -- a commitment an inbound session recorded (commitment.record keys the row on its execution's idempotency key)
     OR idem_key IN (SELECT x.idem_key FROM executions x WHERE x.action_id = ANY(v_actions) AND x.idem_key IS NOT NULL);

  RETURN jsonb_build_object('kind', p_kind, 'target', p_target, 'events', to_jsonb(v_events), 'raw', to_jsonb(v_raw),
    'people', to_jsonb(v_people), 'cases', to_jsonb(v_cases), 'sessions', to_jsonb(v_sessions),
    'proposals', to_jsonb(v_proposals), 'actions', to_jsonb(v_actions), 'agent_messages', to_jsonb(v_messages),
    'lineages', to_jsonb(v_lineages), 'versions', to_jsonb(v_versions), 'commitments', to_jsonb(v_commitments));
END $$;

-- memory_forget as in 0023, plus what an inbound session left (D-327): its notes to the owner (notify_owner records the
-- writing session in the body) and its run's output; a delivered note counts as Telegram residue.
CREATE OR REPLACE FUNCTION memory_forget(p_actor text, p_kind text, p_target text, p_action uuid) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  s jsonb;
  v_ids text[];
  v_sessions uuid[];
  v_frags text[];
  v_heartbeats uuid[];
  v_missions uuid[];
  v_mission_events int;
  v_notifs int;
  v_residue int;
  v_runs int;
  out jsonb;
BEGIN
  IF p_actor <> 'gate:owner' OR p_action IS NULL THEN
    RAISE EXCEPTION 'only the gate, executing an owner action, forgets' USING ERRCODE = 'insufficient_privilege';
  END IF;
  s := forget_scope(p_kind, p_target);
  v_sessions := jsonb_uuids(s->'sessions');
  SELECT coalesce(array_agg(DISTINCT x), '{}') INTO v_ids FROM (
    SELECT jsonb_array_elements_text(coalesce(s->k, '[]'::jsonb)) AS x
    FROM unnest(ARRAY['events', 'people', 'cases', 'proposals', 'commitments', 'versions']) k) i;
  v_frags := forget_fragments(
       ARRAY(SELECT text FROM events WHERE id = ANY(jsonb_uuids(s->'events')) AND text IS NOT NULL)
    || ARRAY(SELECT text FROM commitments WHERE id = ANY(jsonb_uuids(s->'commitments')))
    || ARRAY(SELECT text FROM claims WHERE id = ANY(jsonb_uuids(s->'versions')))
    || ARRAY(SELECT x FROM proposals p, LATERAL unnest(ARRAY[p.what, p.why, p.recommend]) x
             WHERE p.id = ANY(jsonb_uuids(s->'proposals')))
    || ARRAY(SELECT name FROM entities WHERE p_kind = 'person' AND id = ANY(jsonb_uuids(s->'people'))));

  out := memory_forget_core(p_actor, p_kind, p_target, p_action);

  SELECT coalesce(array_agg(h.id), '{}') INTO v_heartbeats FROM heartbeats h
  WHERE EXISTS (SELECT 1 FROM unnest(v_ids) i WHERE strpos(h.digest::text, i) > 0)
     OR EXISTS (SELECT 1 FROM unnest(v_frags) f WHERE strpos(lower(regexp_replace(h.digest::text, '\s+', ' ', 'g')), f) > 0);
  UPDATE heartbeats SET digest = jsonb_forget(digest) WHERE id = ANY(v_heartbeats);

  SELECT coalesce(array_agg(m.id), '{}') INTO v_missions FROM missions m
  WHERE m.created_by_session = ANY(v_sessions)
     OR EXISTS (SELECT 1 FROM unnest(v_frags) f
                WHERE strpos(lower(regexp_replace(m.brief::text || coalesce(m.report::text, '') || coalesce(m.review::text, ''),
                                                  '\s+', ' ', 'g')), f) > 0);
  UPDATE missions SET brief = jsonb_forget(brief), report = jsonb_forget(report), review = jsonb_forget(review)
  WHERE id = ANY(v_missions);

  DELETE FROM mission_events e
  WHERE e.mission_id = ANY(v_missions)
     OR EXISTS (SELECT 1 FROM unnest(v_frags) f
                WHERE strpos(lower(concat_ws(' ', e.item_type, e.tool, e.status, e.model, e.from_model)), f) > 0);
  GET DIAGNOSTICS v_mission_events = ROW_COUNT;

  -- An agent's note: one a session in the scope wrote (body.session, D-327), or one that shows a fragment. A delivered
  -- one is Telegram residue like a card.
  WITH wiped AS (
    UPDATE notifications n SET body = jsonb_forget(body)
    WHERE n.kind = 'agent' AND n.body IS NOT NULL
      AND (n.body->>'session' = ANY(v_sessions::text[])
           OR EXISTS (SELECT 1 FROM unnest(v_frags) f WHERE strpos(lower(regexp_replace(n.body::text, '\s+', ' ', 'g')), f) > 0))
    RETURNING n.telegram_msg_id)
  SELECT count(*)::int, count(telegram_msg_id)::int INTO v_notifs, v_residue FROM wiped;

  UPDATE runs r SET output = NULL
  WHERE r.output IS NOT NULL AND r.trigger_kind IN ('heartbeat', 'inbound', 'mission', 'mission_report')
    AND ((r.trigger_kind = 'heartbeat' AND r.trigger_ref = ANY(v_heartbeats))
         OR (r.trigger_kind = 'inbound' AND r.trigger_ref = ANY(jsonb_uuids(s->'events')))
         OR (r.trigger_kind IN ('mission', 'mission_report') AND r.trigger_ref = ANY(v_missions))
         OR EXISTS (SELECT 1 FROM unnest(v_frags) f WHERE strpos(lower(regexp_replace(r.output::text, '\s+', ' ', 'g')), f) > 0));
  GET DIAGNOSTICS v_runs = ROW_COUNT;

  RETURN out || jsonb_build_object('telegram_residue', coalesce((out->>'telegram_residue')::int, 0) + v_residue,
    'heartbeats', cardinality(v_heartbeats), 'missions', cardinality(v_missions),
    'mission_events', v_mission_events, 'agent_notifications', v_notifs, 'background_runs', v_runs);
END $$;
