-- 0042: forget reaches notes and drafts (DECISIONS.md D-347; plan step 4b commit 18, Q7; MEMORY §8.8). Forward-only;
-- never edit once applied. A function replaced under the same name and signature (its result gains two keys), so a code
-- rollback needs no restore.
--
-- memory_forget as in 0031, plus:
--   1. Writer drafts (message_drafts, D-333) whose brief, text or feedback shows a forgotten fragment are deleted with
--      their Writer run's output. The 0035 trigger already deletes the drafts answering a forgotten event, written in
--      its thread or by its inbound sessions; this catches the copies elsewhere (a draft quoting a forgotten claim or
--      a forgotten person's name).
--   2. The result carries `fragments`: the normalized fragments the forget matched copies by (forget_fragments, D-212),
--      the asks the Q-reader quoted included. gate/forget.ts uses them to redact the lines of the knowledge
--      repository's notes that copy forgotten text (redactNotes) and drops them before the audit row: they are never
--      stored.
-- memory_import_rows is unchanged: export version 2 (D-347) carries more messages and threads, in the same columns.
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
  v_drafts uuid[];
  out jsonb;
BEGIN
  IF p_actor <> 'gate:owner' OR p_action IS NULL THEN
    RAISE EXCEPTION 'only the gate, executing an owner action, forgets' USING ERRCODE = 'insufficient_privilege';
  END IF;
  s := forget_scope(p_kind, p_target);
  v_sessions := jsonb_uuids(s->'sessions');
  SELECT coalesce(array_agg(DISTINCT x), '{}') INTO v_ids FROM (
    SELECT jsonb_array_elements_text(coalesce(s->k, '[]'::jsonb)) AS x
    FROM unnest(ARRAY['events', 'people', 'proposals', 'commitments', 'versions']) k) i;
  v_frags := forget_fragments(
       ARRAY(SELECT text FROM events WHERE id = ANY(jsonb_uuids(s->'events')) AND text IS NOT NULL)
    || ARRAY(SELECT text FROM commitments WHERE id = ANY(jsonb_uuids(s->'commitments')))
    || ARRAY(SELECT text FROM claims WHERE id = ANY(jsonb_uuids(s->'versions')))
    || ARRAY(SELECT x FROM proposals p, LATERAL unnest(ARRAY[p.what, p.why, p.recommend]) x
             WHERE p.id = ANY(jsonb_uuids(s->'proposals')))
    || ARRAY(SELECT a->>'text' FROM event_stages st, LATERAL jsonb_array_elements(
               CASE WHEN jsonb_typeof(st.result->'asks') = 'array' THEN st.result->'asks' ELSE '[]'::jsonb END) a
             WHERE st.event_id = ANY(jsonb_uuids(s->'events')))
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

  WITH wiped AS (
    UPDATE notifications n SET body = jsonb_forget(body)
    WHERE n.kind = 'agent' AND n.body IS NOT NULL
      AND (n.body->>'session' = ANY(v_sessions::text[])
           OR EXISTS (SELECT 1 FROM unnest(v_frags) f WHERE strpos(lower(regexp_replace(n.body::text, '\s+', ' ', 'g')), f) > 0))
    RETURNING n.telegram_msg_id)
  SELECT count(*)::int, count(telegram_msg_id)::int INTO v_notifs, v_residue FROM wiped;

  -- 1. The drafts that copy a fragment, and their Writer runs' output (trigger `draft`, the draft id).
  WITH gone AS (
    DELETE FROM message_drafts d
    WHERE EXISTS (SELECT 1 FROM unnest(v_frags) f
                  WHERE strpos(lower(regexp_replace(concat_ws(' ', d.brief, d.text, d.feedback), '\s+', ' ', 'g')), f) > 0)
    RETURNING d.id)
  SELECT coalesce(array_agg(id), '{}') INTO v_drafts FROM gone;
  UPDATE runs SET output = NULL WHERE trigger_kind = 'draft' AND trigger_ref = ANY(v_drafts) AND output IS NOT NULL;

  UPDATE runs r SET output = NULL
  WHERE r.output IS NOT NULL AND r.trigger_kind IN ('heartbeat', 'inbound', 'mission', 'mission_report')
    AND ((r.trigger_kind = 'heartbeat' AND r.trigger_ref = ANY(v_heartbeats))
         OR (r.trigger_kind = 'inbound' AND r.trigger_ref = ANY(jsonb_uuids(s->'events')))
         OR (r.trigger_kind IN ('mission', 'mission_report') AND r.trigger_ref = ANY(v_missions))
         OR EXISTS (SELECT 1 FROM unnest(v_frags) f WHERE strpos(lower(regexp_replace(r.output::text, '\s+', ' ', 'g')), f) > 0));
  GET DIAGNOSTICS v_runs = ROW_COUNT;

  -- 2. The fragments, for the notes (gate/forget.ts redactNotes): never stored.
  RETURN out || jsonb_build_object('telegram_residue', coalesce((out->>'telegram_residue')::int, 0) + v_residue,
    'heartbeats', cardinality(v_heartbeats), 'missions', cardinality(v_missions),
    'mission_events', v_mission_events, 'agent_notifications', v_notifs, 'background_runs', v_runs,
    'drafts', cardinality(v_drafts), 'fragments', to_jsonb(v_frags));
END $$;
