-- 0014: the gate without capabilities, tiers, step-up, known recipients or labels (ROADMAP §16 step 2, commit 7;
-- ACTIONS §9.2 "Dropped: sessions with capabilities, grants, policy revisions, labels, step-up records"; D-239, D-241;
-- as built: D-256). Forward-only; never edit once applied.
--
-- There is no RLS, no compartment and no sensitivity column to drop: D-113 removed them before 0002 (0002:3-5,
-- 0006:4). The labels that were left are `events.integrity` and `sessions.integrity`; they go here, with the three
-- plpgsql objects that named them (claim_insert, memory_import_rows) or that the v2 memory rules change (l0_directives).
-- Approvals, approval_uses and the card columns stay: approval is still the default path until 0015 (auto-execution).
-- Deploy: stop `sbrain serve` before migrating (an old process would still write the dropped columns).

-- 1. Session capabilities (§9.2): every session may call every tool.
ALTER TABLE sessions DROP COLUMN allowed_actions;

-- 2. The new-recipient floor: no recipient is "new" any more.
DROP TABLE known_recipients;

-- 3. The Telegram lock (removed from the code by D-253): its inert flag row goes.
DELETE FROM system_flags WHERE key = 'telegram_lock';

-- 4. Tiers, policy revisions and step-up decisions. A pending card that needed step-up becomes a plain approval card
-- (its re-render loses the step-up footer, so it no longer matches its rendered_hash and is invalidated on the next
-- tap: nothing executes from it).
ALTER TABLE actions DROP COLUMN tier, DROP COLUMN policy_rev;
UPDATE actions SET decision = 'needs_approval' WHERE decision = 'needs_step_up';
DO $$
DECLARE c text;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint
           WHERE conrelid = 'actions'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%needs_step_up%' LOOP
    EXECUTE format('ALTER TABLE actions DROP CONSTRAINT %I', c);
  END LOOP;
END $$;
ALTER TABLE actions ADD CONSTRAINT actions_decision_check CHECK (decision IN ('allow', 'needs_approval', 'deny'));

-- 5. Labels (ARCHITECTURE §5.4, §7.3): events and sessions lose their integrity label. Event `origin` stays: it is
-- provenance (who wrote it), and claims keep their computed origin (D-239 keeps "claims with provenance").
ALTER TABLE events DROP COLUMN integrity;
ALTER TABLE sessions DROP COLUMN integrity;

-- 6. claim_insert: an agent session's claim starts at origin `agent` and clean, then is lowered by its evidence
-- (an external event or a document makes it `untrusted` and not clean). It used to start from the session's
-- integrity, which was `untrusted` for every session the code opened. Everything else is unchanged from 0006.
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
  IF jsonb_typeof(v_evidence) <> 'array' OR jsonb_array_length(v_evidence) > 20 THEN
    RAISE EXCEPTION 'claim_insert: evidence must be an array of at most 20 items' USING ERRCODE = 'check_violation';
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
                      domain, project_id)
  VALUES (v_id, v_lineage, v_kind, v_status, p->>'text', (p->>'subject_id')::uuid, p->>'predicate', p->'object',
          coalesce(p->'attrs', '{}'::jsonb),
          tstzrange(coalesce((p->>'valid_from')::timestamptz, v_t), NULL), tstzrange(v_t, NULL),
          v_old.id, v_origin, v_clean, v_session, p->>'author', (p->>'confidence')::real,
          coalesce((p->>'salience')::real, 0.5), (p->>'review_after')::timestamptz, p->>'domain', (p->>'project_id')::uuid);
  INSERT INTO claim_evidence (claim_id, event_id, message_id, doc_path, doc_rev, quote, relation, origin)
  SELECT v_id, (e->>'event_id')::uuid, (e->>'message_id')::uuid, e->>'doc_path', e->>'doc_rev', e->>'quote',
         coalesce(e->>'relation', 'supports'), e->>'origin'
  FROM jsonb_array_elements(v_resolved) e;
  INSERT INTO claim_transitions (claim_id, from_status, to_status, actor, reason)
  VALUES (v_id, NULL, v_status, p_actor, NULL);
  PERFORM set_config('sbrain.claims_fn', 'off', true);
  RETURN v_id;
END $$;

-- 7. L0 (MEMORY §8.4 v2): the owner's own confirmed directives, without the clean_chain requirement (D-239). An
-- `owner`-origin claim never had untrusted evidence, so the set is unchanged. The 24-hour delay on directives
-- confirmed from Telegram stays until the v2 memory rules land (ROADMAP §16 step 7: it is also on the claim card).
CREATE OR REPLACE VIEW l0_directives AS
  SELECT c.id, c.lineage_id, c.text, c.domain, c.project_id, c.confirmed_by_action, lower(c.recorded) AS since
  FROM claims c
  WHERE c.kind = 'directive' AND c.status = 'confirmed' AND c.origin = 'owner' AND upper_inf(c.recorded)
    AND NOT EXISTS (SELECT 1 FROM claim_transitions t WHERE t.claim_id = c.id AND t.to_status = 'confirmed'
                    AND t.reason LIKE '% via telegram' AND t.at > now() - interval '24 hours');

-- 8. Portability: memory_import_rows as in 0011, except that sessions get no allowed_actions or integrity and events
-- no integrity. The export format is unchanged otherwise (version 1): an older export's `integrity` keys are ignored
-- by jsonb_populate_recordset, so it still imports. Every later replacement of this function must carry this change.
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
      INSERT INTO sources (id, connector, account_ref, domain, directions, status, authorized_by)
      SELECT r.id, r.connector, r.account_ref, r.domain, r.directions, 'paused', 'import'
      FROM jsonb_populate_recordset(NULL::sources, p_rows) r ON CONFLICT (id) DO NOTHING;
    WHEN 'agent' THEN
      INSERT INTO agents (id, role, runtime, def, def_sha, status)
      SELECT r.id, r.role, r.runtime, r.def, r.def_sha, 'retired'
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
                          route_confidence, erased_at, permalink)
      SELECT r.id, r.source_id, r.domain, r.direction, r.object_key, r.object_version, r.occurred_at, r.thread_key,
             r.author_id, r.participants, r.text, r.content_hash, r.origin, r.project_id, r.route_method,
             r.route_confidence, r.erased_at, r.permalink
      FROM jsonb_populate_recordset(NULL::events, p_rows) r;
    WHEN 'thread' THEN
      INSERT INTO threads (id, agent_id, surface, mode, domain, project_id, opened_at, closed_at, session_id)
      SELECT r.id, r.agent_id, r.surface, r.mode, r.domain, r.project_id, r.opened_at, r.closed_at, r.session_id
      FROM jsonb_populate_recordset(NULL::threads, p_rows) r;
    WHEN 'message' THEN
      INSERT INTO messages (id, thread_id, seq, author, text, mode, at)
      SELECT r.id, r.thread_id, r.seq, r.author, r.text, r.mode, r.at FROM jsonb_populate_recordset(NULL::messages, p_rows) r;
    WHEN 'claim' THEN
      INSERT INTO claims (id, lineage_id, kind, status, text, subject_id, predicate, object, attrs, valid, recorded,
                          supersedes, origin, clean_chain, created_session, author, confirmed_by_action, confidence,
                          salience, freshness, review_after, last_verified_at, use_count, domain, project_id, created_at)
      SELECT r.id, r.lineage_id, r.kind, r.status, r.text, r.subject_id, r.predicate, r.object, r.attrs, r.valid,
             r.recorded, r.supersedes, r.origin, r.clean_chain, r.created_session, r.author, r.confirmed_by_action,
             r.confidence, r.salience, r.freshness, r.review_after, r.last_verified_at, r.use_count, r.domain,
             r.project_id, r.created_at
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
                               source_event, domain, idem_key, created_at, claim_id, project_id, counterparty_text)
      SELECT r.id, r.side, r.counterparty_id, r.text, r.due_at, r.dated, r.status, r.followup_at, r.thread_key,
             r.source_event, r.domain, r.idem_key, r.created_at, r.claim_id, r.project_id, r.counterparty_text
      FROM jsonb_populate_recordset(NULL::commitments, p_rows) r;
    ELSE
      RAISE EXCEPTION 'memory_import_rows: unknown type %', p_type USING ERRCODE = 'invalid_parameter_value';
  END CASE;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM set_config('sbrain.claims_fn', 'off', true);
  RETURN v_n;
END $$;

