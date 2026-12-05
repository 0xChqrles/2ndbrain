-- 0021: forget covers the step-2 tables; a halt can stop a case whose reply was executing (ROADMAP §16 step 2, final
-- review; MEMORY.md §8.8, §8.9; ACTIONS.md §9.8; D-284). Forward-only; never edit once applied. Expanding: a wrapper
-- around the existing function under the same name and signature, and one more case edge; older code calls the same
-- memory_forget and never takes the new edge.
--
-- 1. memory_forget also erases what the step-2 tables copied (MEMORY §8.8: after forget the text is in no text or
-- jsonb column of any table). The 0011 body is kept as `memory_forget_core` and called unchanged; the wrapper gathers,
-- before the core wipes them, the scope's ids and the fragments of its texts (and, for a person, their name), then:
--   • heartbeats.digest (commitment texts, card lines, event gists, names): a digest that names an id in the scope or
--     shows one of the fragments is redacted with jsonb_forget (ids, times and statuses stay, so the dedup hash and the
--     tick's window are unchanged);
--   • missions.brief and missions.report (agent-written): those started by a session in the scope, or showing a
--     fragment, are redacted the same way;
--   • notifications of kind `agent` (notify_owner text, no link to a proposal or claim): a body that shows a fragment
--     is redacted, as briefs are matched by fragment (D-212);
--   • runs.output of background sessions (heartbeat, mission, mission review): a heartbeat run of a redacted digest, or
--     an output showing a fragment, is wiped.
ALTER FUNCTION memory_forget(text, text, text, uuid) RENAME TO memory_forget_core;

CREATE FUNCTION memory_forget(p_actor text, p_kind text, p_target text, p_action uuid) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  s jsonb;
  v_ids text[];
  v_sessions uuid[];
  v_frags text[];
  v_heartbeats uuid[];
  v_missions int;
  v_notifs int;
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

  UPDATE missions m SET brief = jsonb_forget(brief), report = jsonb_forget(report)
  WHERE m.created_by_session = ANY(v_sessions)
     OR EXISTS (SELECT 1 FROM unnest(v_frags) f
                WHERE strpos(lower(regexp_replace(m.brief::text || coalesce(m.report::text, ''), '\s+', ' ', 'g')), f) > 0);
  GET DIAGNOSTICS v_missions = ROW_COUNT;

  UPDATE notifications n SET body = jsonb_forget(body)
  WHERE n.kind = 'agent' AND n.body IS NOT NULL
    AND EXISTS (SELECT 1 FROM unnest(v_frags) f WHERE strpos(lower(regexp_replace(n.body::text, '\s+', ' ', 'g')), f) > 0);
  GET DIAGNOSTICS v_notifs = ROW_COUNT;

  UPDATE runs r SET output = NULL
  WHERE r.output IS NOT NULL AND r.trigger_kind IN ('heartbeat', 'mission', 'mission_report')
    AND ((r.trigger_kind = 'heartbeat' AND r.trigger_ref = ANY(v_heartbeats))
         OR EXISTS (SELECT 1 FROM unnest(v_frags) f WHERE strpos(lower(regexp_replace(r.output::text, '\s+', ' ', 'g')), f) > 0));
  GET DIAGNOSTICS v_runs = ROW_COUNT;

  RETURN out || jsonb_build_object('heartbeats', cardinality(v_heartbeats), 'missions', v_missions,
    'agent_notifications', v_notifs, 'background_runs', v_runs);
END $$;

-- 2. A halt that lands while a case's reply is executing, before anything went out (the executor's own halt check,
-- D-268), parks the case `halted` like a bundle the halt cancelled (G6): it becomes `paused` at the resume and the
-- owner restarts or closes it. The case may already be `executing` when that outcome is recorded.
INSERT INTO case_state_edges (from_state, to_state) VALUES ('executing', 'halted') ON CONFLICT DO NOTHING;
