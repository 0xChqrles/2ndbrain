-- 0052: forget reaches the quick answers (D-428; MEMORY §8.8). Widening only: one new function, no row or schema
-- change; older code never calls it, so a code rollback needs no restore.
--
-- A quick answer (orch/quick.ts) is one runs row, trigger `quick` with a fresh uuidv7 ref, so memory_forget's rules,
-- which find a run by its trigger ref (heartbeat, inbound, mission, draft), never reach it. The message it answers is
-- named in its manifest (`event_id`), and the owner's question is kept there (`question`) next to the text in
-- `output`. gate/forget.ts calls this in the forget's transaction, after memory_forget, with the scope's event ids and
-- the fragments memory_forget returned: an answer to a forgotten message, or one whose text or question shows a
-- fragment (forget_shows, as the feedback rows are matched), loses its text and its question. Its ids, tokens and
-- timings stay: they are not content. Returns the number of answers wiped; a second call finds none.
CREATE FUNCTION forget_quick_answers(p_events text[], p_frags text[]) RETURNS int
LANGUAGE plpgsql AS $$
DECLARE
  n int;
BEGIN
  UPDATE runs r SET output = NULL, context_manifest = r.context_manifest || jsonb_build_object('question', forgotten_text())
  WHERE r.trigger_kind = 'quick'
    AND (r.output IS NOT NULL OR r.context_manifest->>'question' IS DISTINCT FROM forgotten_text())
    AND (r.context_manifest->>'event_id' = ANY(p_events)
         OR forget_shows(concat_ws(' ', r.output->>'text', r.context_manifest->>'question'), p_frags));
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;
