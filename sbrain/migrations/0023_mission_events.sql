-- 0023: mission_events, missions.review, forget coverage (ROADMAP §16 step 4, plan commit 13; plan M3, M4; ARCHITECTURE
-- §10.3, §13.1; MEMORY.md §8.8; as built: D-308). Forward-only; never edit once applied. Expanding: a new table, a new
-- nullable column, and memory_forget replaced under the same name and signature (its result gains one key, which the
-- older code ignores); the older code writes neither.

-- 1. mission_events (plan M3): what a mission's session did, as metadata only: the driver events (harness/driver.ts)
-- of its run, one row each, in the order the engine reported them. Ids, the engine's item type, tool names, statuses,
-- models and token counts; never a prompt, an argument, a command, an output or a message. Every value is a typed,
-- bounded column (no free text, no jsonb), so the table cannot carry content by accident. Written best-effort by
-- orch/missionevents.ts (buffered, a failed write is logged and dropped, never fails the mission); the trace and the
-- cross-vendor review read it. Operational state like runs: not exported (gate/portability.ts), not in COUNTED_TABLES,
-- not kept after the mission's run row (cascade). Kinds:
--   started    the turn began: `model` the engine runs
--   tool_call  a tool call: `tool` its name (Claude's MCP naming for MCP tools, `shell`, `apply_patch`, …), `item_type`
--              the engine's item (`tool_use` for Claude; `commandExecution`, `mcpToolCall`, `fileChange`, … for Codex)
--   rerouted   Codex served another model (a floor event, plan C6): `from_model` → `model`, `status` the reason
--   finished   the turn ended: `status` the engine's (Codex `completed` / `interrupted` / `failed`; Claude's result
--              subtype, `success`, `error_max_turns`, …), `is_error`
--   usage      the session's tokens as the engine reported them, once after the turn (the ledger stays the authority)
CREATE TABLE mission_events (
  run_id             uuid NOT NULL REFERENCES runs ON DELETE CASCADE,
  seq                int NOT NULL CHECK (seq >= 1),
  mission_id         uuid NOT NULL REFERENCES missions ON DELETE CASCADE,
  kind               text NOT NULL CHECK (kind IN ('started', 'tool_call', 'rerouted', 'finished', 'usage')),
  item_type          text CHECK (length(item_type) BETWEEN 1 AND 64),
  tool               text CHECK (length(tool) BETWEEN 1 AND 200),
  status             text CHECK (length(status) BETWEEN 1 AND 64),
  is_error           boolean,
  model              text CHECK (length(model) BETWEEN 1 AND 100),
  from_model         text CHECK (length(from_model) BETWEEN 1 AND 100),
  input_tokens       bigint CHECK (input_tokens >= 0),
  output_tokens      bigint CHECK (output_tokens >= 0),
  cache_read_tokens  bigint CHECK (cache_read_tokens >= 0),
  cache_write_tokens bigint CHECK (cache_write_tokens >= 0),
  at                 timestamptz NOT NULL,
  PRIMARY KEY (run_id, seq)
);
CREATE INDEX mission_events_mission ON mission_events (mission_id, run_id, seq);

-- 2. missions.review (plan M4): the cross-vendor review's notes on a mission that committed code (§10.7), written by
-- the `mission.xreview` job (plan commit 14). Agent-written text: redacted by forget like the brief and the report.
ALTER TABLE missions ADD COLUMN review jsonb CHECK (review IS NULL OR jsonb_typeof(review) = 'object');

-- 3. memory_forget as in 0021, with missions.review and mission_events covered (MEMORY §8.8: after forget the text is
-- in no text or jsonb column of any table). A mission is in the scope when a session in the scope started it or its
-- brief, report or review shows a fragment; its brief, report and review are redacted with jsonb_forget, and its
-- mission_events rows are deleted (what the forgotten work did, tool by tool; nothing to keep once its texts are gone).
-- A mission_events row of another mission whose values show a fragment (a tool or model name; none should) is deleted
-- too. The runs of a redacted mission (its session's and its review's: the report text, again) lose their output, as a
-- redacted digest's heartbeat run does; 0021 wiped them only when they showed a fragment, so a mission redacted because
-- a session in the scope started it kept its report in runs.output. Result: 0021's keys plus `mission_events`.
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

  UPDATE notifications n SET body = jsonb_forget(body)
  WHERE n.kind = 'agent' AND n.body IS NOT NULL
    AND EXISTS (SELECT 1 FROM unnest(v_frags) f WHERE strpos(lower(regexp_replace(n.body::text, '\s+', ' ', 'g')), f) > 0);
  GET DIAGNOSTICS v_notifs = ROW_COUNT;

  UPDATE runs r SET output = NULL
  WHERE r.output IS NOT NULL AND r.trigger_kind IN ('heartbeat', 'mission', 'mission_report')
    AND ((r.trigger_kind = 'heartbeat' AND r.trigger_ref = ANY(v_heartbeats))
         OR (r.trigger_kind IN ('mission', 'mission_report') AND r.trigger_ref = ANY(v_missions))
         OR EXISTS (SELECT 1 FROM unnest(v_frags) f WHERE strpos(lower(regexp_replace(r.output::text, '\s+', ' ', 'g')), f) > 0));
  GET DIAGNOSTICS v_runs = ROW_COUNT;

  RETURN out || jsonb_build_object('heartbeats', cardinality(v_heartbeats), 'missions', cardinality(v_missions),
    'mission_events', v_mission_events, 'agent_notifications', v_notifs, 'background_runs', v_runs);
END $$;
