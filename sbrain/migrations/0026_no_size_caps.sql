-- 0026: no size caps (D-319, owner directive 2026-12-07: no limitations, no capping). Forward-only; never edit once
-- applied. Widening only (nothing the previous code writes is refused), so a code rollback needs no restore.
--   1. A proposal's three record lines (what, why, recommend): at least one character, no upper bound.
--   2. A recorded commitment's text: at least one character, no upper bound.
--   3. Consult depth: plain data, no 0..3 ceiling (no depth or fan-out bound on consults any more).
--   4. claim_insert: as in 0016, without the 20-item ceiling on a claim's evidence.

ALTER TABLE proposals DROP CONSTRAINT proposals_what_check,
  ADD CONSTRAINT proposals_what_check CHECK (length(what) >= 1);
ALTER TABLE proposals DROP CONSTRAINT proposals_why_check,
  ADD CONSTRAINT proposals_why_check CHECK (length(why) >= 1);
ALTER TABLE proposals DROP CONSTRAINT proposals_recommend_check,
  ADD CONSTRAINT proposals_recommend_check CHECK (length(recommend) >= 1);

ALTER TABLE commitments DROP CONSTRAINT commitments_text_check,
  ADD CONSTRAINT commitments_text_check CHECK (length(text) >= 1);

ALTER TABLE sessions DROP CONSTRAINT sessions_depth_check,
  ADD CONSTRAINT sessions_depth_check CHECK (depth >= 0);
ALTER TABLE agent_messages DROP CONSTRAINT agent_messages_depth_check,
  ADD CONSTRAINT agent_messages_depth_check CHECK (depth >= 0);

CREATE OR REPLACE FUNCTION claim_insert(p_actor text, p jsonb) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE
  v_status text := p->>'status';
  v_kind text := p->>'kind';
  v_session uuid := (p->>'session_id')::uuid;
  v_session_agent text;
  v_origin text;
  v_clean boolean := true;
  v_ev jsonb;
  v_ev_origin text;
  v_body text;
  v_msg_author text;
  v_evidence jsonb := coalesce(p->'evidence', '[]'::jsonb);
  v_old claims;
  v_lineage uuid;
  v_id uuid := uuidv7();
  v_t timestamptz := clock_timestamp();
  v_resolved jsonb := '[]'::jsonb;
BEGIN
  IF jsonb_typeof(v_evidence) <> 'array' THEN
    RAISE EXCEPTION 'claim_insert: evidence must be an array' USING ERRCODE = 'check_violation';
  END IF;
  IF p->>'scope' IS NOT NULL AND NOT scope_valid(p->>'scope') THEN
    RAISE EXCEPTION 'claim_insert: scope must be pro, perso or project:<slug>' USING ERRCODE = 'check_violation';
  END IF;
  IF p_actor = 'orch:dispatch' THEN
    IF v_status <> 'observed' THEN RAISE EXCEPTION 'orch:dispatch writes observed claims only' USING ERRCODE = 'check_violation'; END IF;
    IF jsonb_array_length(v_evidence) = 0 THEN RAISE EXCEPTION 'observed claims need owner evidence' USING ERRCODE = 'check_violation'; END IF;
  ELSIF p_actor = 'orch:capture' THEN
    IF v_status <> 'proposed' THEN RAISE EXCEPTION 'orch:capture writes proposed claims only' USING ERRCODE = 'check_violation'; END IF;
    IF jsonb_array_length(v_evidence) = 0 THEN RAISE EXCEPTION 'captures need quotes' USING ERRCODE = 'check_violation'; END IF;
  ELSIF p_actor = 'gate:agent' THEN
    IF v_status NOT IN ('inferred', 'proposed') THEN
      RAISE EXCEPTION 'agent sessions write inferred or proposed claims only' USING ERRCODE = 'insufficient_privilege';
    END IF;
  ELSIF p_actor = 'gate:bound' THEN
    IF v_status <> 'proposed' OR v_kind <> 'commitment' THEN
      RAISE EXCEPTION 'bound claims are proposed commitments' USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    RAISE EXCEPTION 'claim_insert: unknown actor %', p_actor USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF p_actor IN ('gate:agent', 'gate:bound') THEN
    SELECT s.agent_id INTO v_session_agent FROM sessions s WHERE s.id = v_session;
    IF NOT FOUND THEN RAISE EXCEPTION 'claim_insert: unknown session' USING ERRCODE = 'check_violation'; END IF;
    v_origin := 'agent';   -- lowered by the evidence below; the session no longer carries an integrity label
  ELSIF p_actor = 'orch:dispatch' THEN
    v_origin := 'owner';
  ELSE
    v_origin := 'owner';   -- lowered by the evidence below
  END IF;

  -- Evidence: resolve each item, check its quote, and compute its origin (D-67).
  FOR v_ev IN SELECT * FROM jsonb_array_elements(v_evidence) LOOP
    v_body := NULL; v_msg_author := NULL;
    IF v_ev ? 'event_id' THEN
      SELECT e.text, event_claim_origin(e.origin) INTO v_body, v_ev_origin
      FROM events e WHERE e.id = (v_ev->>'event_id')::uuid AND e.erased_at IS NULL;
      IF NOT FOUND THEN RAISE EXCEPTION 'claim_insert: evidence event not found' USING ERRCODE = 'foreign_key_violation'; END IF;
    ELSIF v_ev ? 'message_id' THEN
      SELECT m.text, m.author INTO v_body, v_msg_author FROM messages m WHERE m.id = (v_ev->>'message_id')::uuid;
      IF NOT FOUND THEN RAISE EXCEPTION 'claim_insert: evidence message not found' USING ERRCODE = 'foreign_key_violation'; END IF;
      v_ev_origin := CASE v_msg_author WHEN 'owner' THEN 'owner' ELSE 'agent' END;
    ELSIF v_ev ? 'doc_path' THEN
      v_ev_origin := 'untrusted';   -- repository and document text is external content (§5.4)
    ELSE
      RAISE EXCEPTION 'claim_insert: evidence needs event_id, message_id or doc_path' USING ERRCODE = 'check_violation';
    END IF;
    IF v_ev ? 'quote' AND v_body IS NOT NULL AND NOT quote_in(v_ev->>'quote', v_body) THEN
      RAISE EXCEPTION 'claim_insert: quote not found in its evidence' USING ERRCODE = 'check_violation';
    END IF;
    IF p_actor IN ('orch:dispatch', 'orch:capture') AND (NOT v_ev ? 'quote' OR v_body IS NULL) THEN
      RAISE EXCEPTION '% needs a quote from a stored event or message', p_actor USING ERRCODE = 'check_violation';
    END IF;
    IF p_actor = 'orch:dispatch' AND v_ev_origin <> 'owner' THEN
      RAISE EXCEPTION 'observed claims need owner-authored evidence' USING ERRCODE = 'insufficient_privilege';
    END IF;
    v_origin := origin_min(v_origin, v_ev_origin);
    IF v_ev_origin = 'untrusted' THEN v_clean := false; END IF;
    v_resolved := v_resolved || jsonb_build_array(v_ev || jsonb_build_object('origin', v_ev_origin));
  END LOOP;
  IF p_actor IN ('gate:agent', 'gate:bound') THEN v_origin := origin_min(v_origin, 'agent'); END IF;

  -- Supersession: closes the old belief; the new claim continues its lineage.
  IF p->>'supersedes' IS NOT NULL THEN
    SELECT * INTO v_old FROM claims WHERE id = (p->>'supersedes')::uuid FOR UPDATE;
    IF NOT FOUND OR NOT upper_inf(v_old.recorded) THEN
      RAISE EXCEPTION 'claim_insert: superseded claim not found or not current' USING ERRCODE = 'check_violation';
    END IF;
    IF p_actor = 'gate:agent' AND (v_old.status NOT IN ('inferred', 'proposed') OR v_old.created_session IS NULL
        OR (SELECT agent_id FROM sessions WHERE id = v_old.created_session) IS DISTINCT FROM v_session_agent) THEN
      RAISE EXCEPTION 'agents supersede only their own open proposals' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF p_actor NOT IN ('gate:agent') THEN
      RAISE EXCEPTION '% cannot supersede', p_actor USING ERRCODE = 'insufficient_privilege';
    END IF;
    v_lineage := v_old.lineage_id;
  ELSE
    v_lineage := v_id;
  END IF;

  PERFORM set_config('sbrain.claims_fn', 'on', true);
  IF v_old.id IS NOT NULL THEN
    IF v_t <= lower(v_old.recorded) THEN v_t := lower(v_old.recorded) + interval '1 microsecond'; END IF;
    UPDATE claims SET status = 'superseded', recorded = tstzrange(lower(recorded), v_t) WHERE id = v_old.id;
    INSERT INTO claim_transitions (claim_id, from_status, to_status, actor, reason)
    VALUES (v_old.id, v_old.status, 'superseded', p_actor, 'superseded by ' || v_id);
  END IF;
  INSERT INTO claims (id, lineage_id, kind, status, text, subject_id, predicate, object, attrs, valid, recorded,
                      supersedes, origin, clean_chain, created_session, author, confidence, salience, review_after,
                      domain, project_id, scope)
  VALUES (v_id, v_lineage, v_kind, v_status, p->>'text', (p->>'subject_id')::uuid, p->>'predicate', p->'object',
          coalesce(p->'attrs', '{}'::jsonb),
          tstzrange(coalesce((p->>'valid_from')::timestamptz, v_t), NULL), tstzrange(v_t, NULL),
          v_old.id, v_origin, v_clean, v_session, p->>'author', (p->>'confidence')::real,
          coalesce((p->>'salience')::real, 0.5), (p->>'review_after')::timestamptz, p->>'domain', (p->>'project_id')::uuid,
          coalesce(p->>'scope', v_old.scope, project_scope((p->>'project_id')::uuid)));
  INSERT INTO claim_evidence (claim_id, event_id, message_id, doc_path, doc_rev, quote, relation, origin)
  SELECT v_id, (e->>'event_id')::uuid, (e->>'message_id')::uuid, e->>'doc_path', e->>'doc_rev', e->>'quote',
         coalesce(e->>'relation', 'supports'), e->>'origin'
  FROM jsonb_array_elements(v_resolved) e;
  INSERT INTO claim_transitions (claim_id, from_status, to_status, actor, reason)
  VALUES (v_id, NULL, v_status, p_actor, NULL);
  PERFORM set_config('sbrain.claims_fn', 'off', true);
  RETURN v_id;
END $$;
