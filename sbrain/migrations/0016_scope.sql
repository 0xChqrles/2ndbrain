-- 0016: scope, every real source triaged, the own-echo join (ROADMAP §16 step 2, commit 9; ARCHITECTURE §7.3, §7.5,
-- §7.7; MEMORY §8.7; plan T3, T4, T8; as built: D-261). Forward-only; never edit once applied. Expanding only: every
-- new column is filled by a default when the code before this migration inserts without it.
--
-- Scope is `pro`, `perso` or `project:<slug>` (the project's alias, the same charset as `sbrain project add` names).
-- It is unguarded ranking and routing metadata, set at insert: a source has a default scope (its own, else work →
-- pro, personal → perso, synthetic → pro), a project match overrides it. Events and cases always have one; claims,
-- commitments and threads may have none (owner-wide items: people, preferences, the CoS's own conversations).

CREATE FUNCTION scope_valid(s text) RETURNS boolean LANGUAGE sql IMMUTABLE STRICT
  RETURN s ~ '^(pro|perso|project:[a-z0-9][a-z0-9_-]{0,31})$';
CREATE FUNCTION domain_scope(d text) RETURNS text LANGUAGE sql IMMUTABLE STRICT
  RETURN CASE d WHEN 'personal' THEN 'perso' ELSE 'pro' END;
-- `project:<slug>` for a project entity, from its `project` alias; NULL for no project.
CREATE FUNCTION project_scope(p uuid) RETURNS text LANGUAGE sql STABLE
  RETURN (SELECT 'project:' || a.value FROM entity_aliases a
          WHERE a.entity_id = p AND a.alias_kind = 'project' AND scope_valid('project:' || a.value)
          ORDER BY a.value LIMIT 1);

-- 1. Sources: an optional default scope (`sbrain source add --scope`); NULL means "from the domain".
ALTER TABLE sources ADD COLUMN default_scope text CHECK (default_scope IS NULL OR scope_valid(default_scope));

-- 2. Events: NOT NULL, filled at insert by normalize (and by this trigger for any other insert, e.g. an older export).
ALTER TABLE events ADD COLUMN scope text CHECK (scope IS NULL OR scope_valid(scope));
UPDATE events e SET scope = coalesce(project_scope(e.project_id),
  (SELECT s.default_scope FROM sources s WHERE s.id = e.source_id), domain_scope(e.domain));
ALTER TABLE events ALTER COLUMN scope SET NOT NULL;
CREATE INDEX events_scope ON events (scope, occurred_at);
CREATE FUNCTION events_default_scope() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.scope IS NULL THEN
    NEW.scope := coalesce(project_scope(NEW.project_id),
      (SELECT s.default_scope FROM sources s WHERE s.id = NEW.source_id), domain_scope(NEW.domain));
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER events_default_scope BEFORE INSERT ON events FOR EACH ROW EXECUTE FUNCTION events_default_scope();

-- 3. Cases: NOT NULL, copied from the source event by case.open (else project, then domain). The backfill does not
-- go through the transition trigger (it would bump updated_at on every case).
ALTER TABLE cases ADD COLUMN scope text CHECK (scope IS NULL OR scope_valid(scope));
ALTER TABLE cases DISABLE TRIGGER cases_transition;
UPDATE cases c SET scope = coalesce(project_scope(c.project_id),
  (SELECT e.scope FROM events e WHERE e.id = c.source_event), domain_scope(c.domain));
ALTER TABLE cases ENABLE TRIGGER cases_transition;
ALTER TABLE cases ALTER COLUMN scope SET NOT NULL;
CREATE FUNCTION cases_default_scope() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.scope IS NULL THEN
    NEW.scope := coalesce(project_scope(NEW.project_id),
      (SELECT e.scope FROM events e WHERE e.id = NEW.source_event), domain_scope(NEW.domain));
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER cases_default_scope BEFORE INSERT ON cases FOR EACH ROW EXECUTE FUNCTION cases_default_scope();

-- 4. Threads and commitments: nullable. Backfill from the project, then (commitments) the source event or the domain.
ALTER TABLE threads ADD COLUMN scope text CHECK (scope IS NULL OR scope_valid(scope));
UPDATE threads SET scope = project_scope(project_id) WHERE project_id IS NOT NULL;
ALTER TABLE commitments ADD COLUMN scope text CHECK (scope IS NULL OR scope_valid(scope));
UPDATE commitments k SET scope = coalesce(project_scope(k.project_id),
  (SELECT e.scope FROM events e WHERE e.id = k.source_event), domain_scope(k.domain));

-- 5. Claims: nullable (owner-wide preferences and directives have none). Not in claims_guard's compared tuple: it is
-- ranking metadata, like use_count. Backfill: project, then the domain, except owner-wide kinds without a project.
ALTER TABLE claims ADD COLUMN scope text CHECK (scope IS NULL OR scope_valid(scope));
UPDATE claims SET scope = coalesce(project_scope(project_id),
  CASE WHEN kind IN ('preference', 'directive') THEN NULL ELSE domain_scope(domain) END);
CREATE INDEX claims_scope ON claims (scope) WHERE upper_inf(recorded);
-- A new version of a claim (owner confirmation of an untrusted claim, a correction, an agent's supersession) keeps
-- its predecessor's scope when it names none. Not during an import, which restores every row as exported.
CREATE FUNCTION claims_inherit_scope() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.scope IS NULL AND NEW.supersedes IS NOT NULL
     AND current_setting('sbrain.import', true) IS DISTINCT FROM txid_current()::text THEN
    NEW.scope := (SELECT c.scope FROM claims c WHERE c.id = NEW.supersedes);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER claims_inherit_scope BEFORE INSERT ON claims FOR EACH ROW EXECUTE FUNCTION claims_inherit_scope();

-- 6. The own-echo join (§7.7, plan T8): an outbound message whose object key is an execution's external_ref is one
-- sbrain sent. The send executors return the connector's object key as external_ref.
CREATE INDEX executions_external_ref ON executions (external_ref) WHERE external_ref IS NOT NULL;

-- 7. claim_insert: as in 0014, plus the scope: the caller's (`p.scope`), else the superseded claim's, else the
-- project's. Everything else is unchanged.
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

-- 8. Portability: memory_import_rows as in 0014 (sessions without allowed_actions or integrity, events without
-- integrity), plus `sources.default_scope` and the `scope` of events, threads, claims and commitments. An older export
-- has no scope keys: its events get the default scope from the trigger above, the rest stay NULL. Every later
-- replacement of this function must carry the 0014 and 0016 changes.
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
      INSERT INTO sources (id, connector, account_ref, domain, directions, default_scope, status, authorized_by)
      SELECT r.id, r.connector, r.account_ref, r.domain, r.directions, r.default_scope, 'paused', 'import'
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
                          route_confidence, erased_at, permalink, scope)
      SELECT r.id, r.source_id, r.domain, r.direction, r.object_key, r.object_version, r.occurred_at, r.thread_key,
             r.author_id, r.participants, r.text, r.content_hash, r.origin, r.project_id, r.route_method,
             r.route_confidence, r.erased_at, r.permalink, r.scope
      FROM jsonb_populate_recordset(NULL::events, p_rows) r;
    WHEN 'thread' THEN
      INSERT INTO threads (id, agent_id, surface, mode, domain, project_id, opened_at, closed_at, session_id, scope)
      SELECT r.id, r.agent_id, r.surface, r.mode, r.domain, r.project_id, r.opened_at, r.closed_at, r.session_id, r.scope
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
             r.project_id, r.created_at, r.scope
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
             r.source_event, r.domain, r.idem_key, r.created_at, r.claim_id, r.project_id, r.counterparty_text, r.scope
      FROM jsonb_populate_recordset(NULL::commitments, p_rows) r;
    ELSE
      RAISE EXCEPTION 'memory_import_rows: unknown type %', p_type USING ERRCODE = 'invalid_parameter_value';
  END CASE;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM set_config('sbrain.claims_fn', 'off', true);
  RETURN v_n;
END $$;
