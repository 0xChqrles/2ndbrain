-- 0017: agents v2 (ROADMAP §16 step 2, commit 15; ARCHITECTURE §5.1, §5.5; ORGANIZATION §4.1, §6.1, §10.1; plan A7, A9,
-- G10; as built: D-277). Forward-only; never edit once applied.
--
-- Every agent that is not a step runs as an agent session (runtime `agent`, §5.1; the v1.1 `loop` and `harness` names
-- are gone). The CoS's owner conversations resume one Claude Code session per thread (§5.5). Missions are queued by
-- the `mission_start` MCP tool (§10.1) and run by orch (plan commit 17). Agents tell the owner things through the
-- notifier (`notify_owner`, kind `agent`).
-- Contracting (D-257, D-278): agents.runtime narrows to ('step', 'agent'), and the code before it writes `harness`
-- (orch/agents.ts, orch/projects.ts), so an older serve fails to load its agents on this schema. Deploy: stop
-- `sbrain serve` before migrating; a code rollback past 0017 needs a database restore.

-- 1. agents.runtime: `step` or `agent`. Rows of the agent sessions (`harness`, written until now for project Leads,
-- the CoS, Lead Pro and Lead Perso) become `agent`; an older export's `harness` / `loop` is mapped on import (below).
ALTER TABLE agents DROP CONSTRAINT agents_runtime_check;
UPDATE agents SET runtime = 'agent', updated_at = now() WHERE runtime IN ('harness', 'loop');
ALTER TABLE agents ADD CONSTRAINT agents_runtime_check CHECK (runtime IN ('step', 'agent'));

-- 2. Threads: the resumable engine session of the conversation (Claude Code's `--session-id` / `--resume`, §5.5), a
-- cache of where the transcript is (never exported or imported); and the Telegram surface (agent topics, §5.6).
ALTER TABLE threads ADD COLUMN engine_session_id uuid;
ALTER TABLE threads DROP CONSTRAINT threads_surface_check;
ALTER TABLE threads ADD CONSTRAINT threads_surface_check CHECK (surface IN ('chat', 'attach', 'remote', 'app', 'telegram'));

-- 3. Missions (§10.1, ORGANIZATION §4.3): queued without approval by `mission_start`; one per idempotency key, which
-- the gate derives from the calling activation and the call (a re-run of the activation finds the same mission).
CREATE TABLE missions (
  id                 uuid PRIMARY KEY DEFAULT uuidv7(),
  owner_agent        text NOT NULL REFERENCES agents,                     -- the Lead (or the CoS) it reports to
  created_by_agent   text NOT NULL REFERENCES agents,
  created_by_session uuid REFERENCES sessions,
  brief              jsonb NOT NULL CHECK (jsonb_typeof(brief) = 'object'),
  status             text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'awaiting_owner', 'reviewing',
                                                                      'done', 'failed', 'cancelled')),
  idem_key           text NOT NULL UNIQUE CHECK (length(idem_key) BETWEEN 1 AND 200),
  workdir            text,
  engine_session_id  uuid,
  report             jsonb,
  created_at         timestamptz NOT NULL DEFAULT now(),
  started_at         timestamptz,
  ended_at           timestamptz
);
CREATE INDEX missions_open ON missions (status, created_at) WHERE status IN ('queued', 'running', 'awaiting_owner', 'reviewing');

-- 4. Notifications: an agent's message to the owner (`notify_owner`). The notifier decides its tier like any other.
ALTER TABLE notifications DROP CONSTRAINT notifications_kind;
ALTER TABLE notifications ADD CONSTRAINT notifications_kind CHECK (kind IN (
  'proposal', 'recap', 'claim', 'system', 'consult_late', 'stack', 'collapse', 'brief', 'paused_cases', 'done', 'agent'));

-- 5. Portability: memory_import_rows as in 0016 (sessions without allowed_actions or integrity, events without
-- integrity, `sources.default_scope` and the `scope` of events, threads, claims and commitments), plus agents' runtime
-- mapped to the v2 names (an older export says `harness` or `loop`). threads.engine_session_id is not imported: it
-- names a transcript on the exporting host. Every later replacement of this function must carry the 0014, 0016 and
-- 0017 changes.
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
