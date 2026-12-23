-- Messages the owner keeps for themselves (D-451): out of every reader's reach, not deleted. `event_set_aside` moves an
-- event's text and what the stages said of it into `set_aside`, and marks the event erased: every reader already leaves
-- out an erased event, and the search vector (generated from the text) empties with it. The raw delivery stays: only the
-- connectors read it, to know what they already have (an emptied one would be fetched again).
-- `event_put_back` is the exact inverse. The rows are never served by a tool, and the door's login cannot read them.
CREATE TABLE set_aside (
  event_id uuid PRIMARY KEY REFERENCES events ON DELETE CASCADE,  -- forget takes it too
  reason   text NOT NULL,                                         -- the owner's own label (a number of their list)
  at       timestamptz NOT NULL DEFAULT now(),
  text     text,
  stages   jsonb NOT NULL                                         -- {stage: result} as they were
);
CREATE INDEX set_aside_reason ON set_aside (reason);

-- What a stage's result says of the message itself: its conversation's title (an AI chat's sums it up), what was
-- understood of it, the answers drafted for it. The keys that route it stay.
CREATE FUNCTION stage_without_words(p_result jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT (p_result - '{asks,output,owner_message,unquoted,document,forwarded,recorded,dated}'::text[]) #- '{conversation,title}'
$$;

CREATE FUNCTION event_set_aside(p_ids uuid[], p_reasons text[]) RETURNS int LANGUAGE plpgsql AS $$
DECLARE v_ids uuid[];
BEGIN
  IF cardinality(p_ids) IS DISTINCT FROM cardinality(p_reasons) THEN RAISE EXCEPTION 'one reason per id'; END IF;
  PERFORM 1 FROM events WHERE id = ANY(p_ids) ORDER BY id FOR UPDATE;
  WITH t AS (SELECT DISTINCT ON (id) id, reason FROM unnest(p_ids, p_reasons) AS u(id, reason) ORDER BY id, reason),
  ins AS (
    INSERT INTO set_aside (event_id, reason, text, stages)
    SELECT e.id, t.reason, e.text,
      coalesce((SELECT jsonb_object_agg(s.stage, s.result) FROM event_stages s WHERE s.event_id = e.id), '{}'::jsonb)
    FROM t JOIN events e ON e.id = t.id
    WHERE e.erased_at IS NULL
    ON CONFLICT (event_id) DO NOTHING RETURNING event_id)
  SELECT coalesce(array_agg(event_id), '{}') INTO v_ids FROM ins;
  UPDATE event_stages SET result = stage_without_words(result)
  WHERE event_id = ANY(v_ids) AND result IS DISTINCT FROM stage_without_words(result);
  UPDATE events SET text = NULL, erased_at = now() WHERE id = ANY(v_ids);
  RETURN cardinality(v_ids);
END $$;

CREATE FUNCTION event_put_back(p_ids uuid[]) RETURNS int LANGUAGE plpgsql AS $$
DECLARE v_n int;
BEGIN
  PERFORM 1 FROM events WHERE id = ANY(p_ids) ORDER BY id FOR UPDATE;
  UPDATE event_stages s SET result = a.stages -> s.stage FROM set_aside a
  WHERE a.event_id = ANY(p_ids) AND s.event_id = a.event_id AND a.stages ? s.stage;
  UPDATE events e SET text = a.text, erased_at = NULL FROM set_aside a WHERE a.event_id = ANY(p_ids) AND e.id = a.event_id;
  DELETE FROM set_aside WHERE event_id = ANY(p_ids);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END $$;

-- What serve keeps in memory (a warm conversation) is dropped after a set-aside as after a forget (gate/forget.ts, lastForget).
CREATE INDEX audit_log_set_aside ON audit_log (seq) WHERE event = 'memory.set_aside';
