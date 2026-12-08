-- 0030: scopes `main | project:<slug>` (issue #83, plan commit 2, A2; as built: D-326). Forward-only; never edit once
-- applied. Contracting: the previous code writes `pro` and `perso`, which the new `scope_valid` refuses; deploy stops
-- serve before it runs, and a code rollback past it needs a database restore (D-257).
--
-- One main agent (D-325) covers the owner's work and personal life alike, so the `pro` and `perso` scopes merge into
-- `main`. A project keeps its own scope. A source's domain stays `work | personal | synthetic`, a data label (D-257);
-- it no longer picks a scope: every domain defaults to `main`.

-- 1. The new set. Replacing the function the CHECK constraints call does not recheck stored rows; every `pro` and
-- `perso` row is rewritten below, in this transaction.
CREATE OR REPLACE FUNCTION scope_valid(s text) RETURNS boolean LANGUAGE sql IMMUTABLE STRICT
  RETURN s ~ '^(main|project:[a-z0-9][a-z0-9_-]{0,31})$';
CREATE OR REPLACE FUNCTION domain_scope(d text) RETURNS text LANGUAGE sql IMMUTABLE STRICT
  RETURN 'main';
-- An older row's scope (an export written before this migration): `pro` and `perso` are `main`.
CREATE FUNCTION scope_v2(s text) RETURNS text LANGUAGE sql IMMUTABLE
  RETURN CASE WHEN s IN ('pro', 'perso') THEN 'main' ELSE s END;

-- 2. Rewrite the stored rows. Cases go around their transition trigger, as in 0016 (it would bump updated_at). The
-- claims guard lets `scope` change directly (ranking metadata, not in its compared tuple).
UPDATE events SET scope = 'main' WHERE scope IN ('pro', 'perso');
ALTER TABLE cases DISABLE TRIGGER cases_transition;
UPDATE cases SET scope = 'main' WHERE scope IN ('pro', 'perso');
ALTER TABLE cases ENABLE TRIGGER cases_transition;
UPDATE threads SET scope = 'main' WHERE scope IN ('pro', 'perso');
UPDATE commitments SET scope = 'main' WHERE scope IN ('pro', 'perso');
UPDATE claims SET scope = 'main' WHERE scope IN ('pro', 'perso');
-- A source's default: `main` is every domain's default now, so `pro` and `perso` become "from the domain".
UPDATE sources SET default_scope = NULL WHERE default_scope IN ('pro', 'perso');
-- Conversation rules (`sbrain route set`, attrs.scope on the conversation entity).
UPDATE entities SET attrs = jsonb_set(attrs, '{scope}', '"main"')
WHERE attrs->>'scope' IN ('pro', 'perso')
  AND id IN (SELECT entity_id FROM entity_aliases WHERE alias_kind = 'conversation');

-- 3. Portability: memory_import_rows as in 0017 (sessions without allowed_actions or integrity, events without
-- integrity, `sources.default_scope` and the `scope` of events, threads, claims and commitments, agents' runtime mapped
-- to the v2 names, no threads.engine_session_id), plus an older export's `pro` and `perso`: `main` on events, threads,
-- claims and commitments, NULL on a source's default. Every later replacement of this function must carry the 0014,
-- 0016, 0017 and 0030 changes.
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
      SELECT r.id, r.connector, r.account_ref, r.domain, r.directions,
             CASE WHEN r.default_scope IN ('pro', 'perso') THEN NULL ELSE r.default_scope END, 'paused', 'import'
      FROM jsonb_populate_recordset(NULL::sources, p_rows) r ON CONFLICT (id) DO NOTHING;
    WHEN 'agent' THEN
      INSERT INTO agents (id, role, runtime, def, def_sha, status)
      SELECT r.id, r.role, CASE WHEN r.runtime IN ('harness', 'loop') THEN 'agent' ELSE r.runtime END, r.def, r.def_sha,
             'retired'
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
             r.route_confidence, r.erased_at, r.permalink, scope_v2(r.scope)
      FROM jsonb_populate_recordset(NULL::events, p_rows) r;
    WHEN 'thread' THEN
      INSERT INTO threads (id, agent_id, surface, mode, domain, project_id, opened_at, closed_at, session_id, scope)
      SELECT r.id, r.agent_id, r.surface, r.mode, r.domain, r.project_id, r.opened_at, r.closed_at, r.session_id,
             scope_v2(r.scope)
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
             r.project_id, r.created_at, scope_v2(r.scope)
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
             r.source_event, r.domain, r.idem_key, r.created_at, r.claim_id, r.project_id, r.counterparty_text,
             scope_v2(r.scope)
      FROM jsonb_populate_recordset(NULL::commitments, p_rows) r;
    ELSE
      RAISE EXCEPTION 'memory_import_rows: unknown type %', p_type USING ERRCODE = 'invalid_parameter_value';
  END CASE;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM set_config('sbrain.claims_fn', 'off', true);
  RETURN v_n;
END $$;
