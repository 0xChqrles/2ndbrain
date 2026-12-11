-- 0049: the ledger and statuses (life-context design step 1, docs/design/life-context.md §1, §3, §6 row 1; DECISIONS.md
-- D-373 to D-380; MEMORY §8.10). Forward-only; never edit once applied. Widening only: wider CHECKs, new nullable
-- columns, new tables, functions replaced under the same signature that accept everything they accepted before. A code
-- rollback needs no restore; serve need not stop first.
--
--  1. Kinds: claims gain `episode` (a timeline entry) and `identity_link` (two person entities likely the same);
--     entities gain `place` and `situation`.
--  2. Tasks (commitments): states `candidate` and `not_a_task`; `rev` (bumped by trigger on every change of what the
--     task says), `why`, `look_again_at` and its reason, `belief` (observed | inferred | confirmed; NULL for rows
--     written before the ledger). `overdue` stays allowed until step 2 stops reading it (nothing writes it).
--     `commitment_revisions` keeps every revision, so "what did we believe on the 10th" stays answerable for tasks too.
--  3. The ledger `derived_from`: what each derived item rests on (sources: raw items; basis: other derived items).
--  4. The correction walk: `revision_log` (each revision, retraction, keep or forget of an item under a cause, with its
--     why), `suspects` (the suspect flag: one row per item and cause; NULL outcome = suspect now) and `recheck_queue`
--     (one row per home and cause, enqueue only: the recheck handlers come in later steps). ledger_revise and
--     ledger_keep are the deterministic part (§3.5).
--  5. `record_calls`: the `record` MCP tool's idempotency, one row per call key (the activation's, D-277).
--  6. claim_insert: `gate:agent` may write `observed` when every evidence item is quoted from a stored event or message,
--     may supersede any current claim that is not `confirmed` (a revision, §3.5; the owner's word ends an argument), and
--     any caller may give `valid_to` (an episode's span). claim_transition: `gate:agent` may retract a current claim that
--     is not `confirmed`, with the record call's id as its action.
--  7. Export version 3 (gate/portability.ts): memory_import_open and memory_import_rows know the new tables and columns.

-- ───────────────────────────── 1. kinds ─────────────────────────────
ALTER TABLE claims DROP CONSTRAINT claims_kind_check,
  ADD CONSTRAINT claims_kind_check CHECK (kind IN ('fact', 'preference', 'directive', 'assumption', 'decision',
    'commitment', 'request', 'question', 'risk', 'procedure', 'learning', 'note', 'correction', 'episode', 'identity_link'));
ALTER TABLE entities DROP CONSTRAINT entities_kind_check,
  ADD CONSTRAINT entities_kind_check CHECK (kind IN ('person', 'project', 'channel', 'repo', 'org', 'place', 'situation'));

-- ───────────────────────────── 2. tasks ─────────────────────────────
ALTER TABLE commitments DROP CONSTRAINT commitments_status_check,
  ADD CONSTRAINT commitments_status_check CHECK (status IN ('candidate', 'open', 'done', 'dropped', 'not_a_task', 'overdue'));
ALTER TABLE commitments
  ADD COLUMN rev int NOT NULL DEFAULT 1 CHECK (rev >= 1),
  ADD COLUMN why text CHECK (why IS NULL OR length(why) >= 1),
  ADD COLUMN look_again_at timestamptz,
  ADD COLUMN look_again_why text CHECK (look_again_why IS NULL OR length(look_again_why) >= 1),
  ADD COLUMN belief text CHECK (belief IN ('observed', 'inferred', 'confirmed'));
CREATE INDEX commitments_look_again ON commitments (look_again_at) WHERE look_again_at IS NOT NULL;

CREATE TABLE commitment_revisions (
  commitment_id   uuid NOT NULL REFERENCES commitments ON DELETE CASCADE,
  rev             int NOT NULL CHECK (rev >= 1),
  status          text NOT NULL,
  side            text NOT NULL,
  text            text NOT NULL,
  due_at          timestamptz,
  counterparty_id uuid,
  why             text,
  look_again_at   timestamptz,
  look_again_why  text,
  belief          text,
  actor           text,                                   -- `sbrain.actor` of the writing transaction, when set
  at              timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (commitment_id, rev)
);

-- Every writer gets a revision: a change of what the task says bumps `rev` (before) and stores the new revision
-- (after). Not during an import, which carries the rows as they were.
CREATE FUNCTION commitments_bump_rev() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('sbrain.import', true) IS NOT DISTINCT FROM txid_current()::text THEN RETURN NEW; END IF;
  IF (NEW.status, NEW.side, NEW.text, NEW.due_at, NEW.counterparty_id, NEW.why, NEW.look_again_at, NEW.look_again_why, NEW.belief)
     IS DISTINCT FROM
     (OLD.status, OLD.side, OLD.text, OLD.due_at, OLD.counterparty_id, OLD.why, OLD.look_again_at, OLD.look_again_why, OLD.belief) THEN
    NEW.rev := OLD.rev + 1;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER commitments_bump_rev BEFORE UPDATE ON commitments FOR EACH ROW EXECUTE FUNCTION commitments_bump_rev();

CREATE FUNCTION commitments_store_rev() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('sbrain.import', true) IS NOT DISTINCT FROM txid_current()::text THEN RETURN NULL; END IF;
  IF TG_OP = 'INSERT' OR NEW.rev <> OLD.rev THEN
    INSERT INTO commitment_revisions (commitment_id, rev, status, side, text, due_at, counterparty_id, why, look_again_at,
                                      look_again_why, belief, actor)
    VALUES (NEW.id, NEW.rev, NEW.status, NEW.side, NEW.text, NEW.due_at, NEW.counterparty_id, NEW.why, NEW.look_again_at,
            NEW.look_again_why, NEW.belief, nullif(current_setting('sbrain.actor', true), ''))
    ON CONFLICT (commitment_id, rev) DO NOTHING;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER commitments_store_rev AFTER INSERT OR UPDATE ON commitments FOR EACH ROW EXECUTE FUNCTION commitments_store_rev();

-- The rows written before the ledger: their first revision.
INSERT INTO commitment_revisions (commitment_id, rev, status, side, text, due_at, counterparty_id, at)
SELECT id, rev, status, side, text, due_at, counterparty_id, created_at FROM commitments;

-- ───────────────────────────── 3. the ledger (§3.2) ─────────────────────────────
-- Ids are text so a file section (`path#n`) and a document path fit; the others are uuids (checked). No foreign keys:
-- the ledger names items across tables and survives export, and forget deletes the rows that name an erased event.
CREATE FUNCTION ledger_uuid_kind(k text) RETURNS boolean LANGUAGE sql IMMUTABLE STRICT
  RETURN k IN ('claim', 'task', 'action', 'event', 'message', 'owner_act');
CREATE TABLE derived_from (
  item_kind text NOT NULL CHECK (item_kind IN ('claim', 'task', 'file', 'action')),
  item_id   text NOT NULL,
  on_kind   text NOT NULL CHECK (on_kind IN ('event', 'message', 'doc', 'claim', 'task', 'file', 'owner_act')),
  on_id     text NOT NULL,
  role      text NOT NULL CHECK (role IN ('source', 'basis')),
  run_id    uuid,                                  -- the reading that asserted it; NULL for code (the indexer) and owner acts
  PRIMARY KEY (item_kind, item_id, on_kind, on_id, role),
  CHECK (NOT ledger_uuid_kind(item_kind) OR item_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  CHECK (NOT ledger_uuid_kind(on_kind) OR on_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  CHECK (length(item_id) >= 1 AND length(on_id) >= 1),
  CHECK (NOT (item_kind = on_kind AND item_id = on_id))
);
CREATE INDEX derived_from_on ON derived_from (on_kind, on_id);

-- A node of the walk is current when nothing superseded it: a claim version whose belief range is open; any other item.
CREATE FUNCTION ledger_current(p_kind text, p_id text) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN p_kind = 'claim' THEN EXISTS (SELECT 1 FROM claims WHERE id = p_id::uuid AND upper_inf(recorded)) ELSE true END
$$;
-- The ids a dependency on an item may name: for a claim, every version of its lineage (a basis names the version it read).
CREATE FUNCTION ledger_ids(p_kind text, p_id text) RETURNS text[] LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN p_kind = 'claim'
    THEN coalesce((SELECT array_agg(c.id::text) FROM claims c
                   WHERE c.lineage_id = (SELECT lineage_id FROM claims WHERE id = p_id::uuid)), ARRAY[p_id])
    ELSE ARRAY[p_id] END
$$;
-- Who re-reads an item when its support changes (§3.5): the reader of its conversation (`conv:<thread key>`), else the
-- day pass of its day (`day:<YYYY-MM-DD>`, UTC until the owner's zone is threaded through), a knowledge file's curator
-- run (`curator:<path>`), the effects session for an action (§3.8).
CREATE FUNCTION ledger_home(p_kind text, p_id text) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE p_kind
    WHEN 'file' THEN 'curator:' || regexp_replace(p_id, '#[0-9]+$', '')
    WHEN 'action' THEN 'effects'
    WHEN 'claim' THEN coalesce(
      (SELECT 'conv:' || e.thread_key FROM claim_evidence ce JOIN events e ON e.id = ce.event_id
       WHERE ce.claim_id = p_id::uuid AND e.thread_key IS NOT NULL ORDER BY e.occurred_at, e.id LIMIT 1),
      (SELECT 'day:' || to_char(lower(c.valid) AT TIME ZONE 'UTC', 'YYYY-MM-DD') FROM claims c
       WHERE c.id = p_id::uuid AND NOT lower_inf(c.valid) AND isfinite(lower(c.valid))),
      'day:unknown')
    WHEN 'task' THEN coalesce(
      (SELECT 'conv:' || k.thread_key FROM commitments k WHERE k.id = p_id::uuid AND k.thread_key IS NOT NULL),
      (SELECT 'day:' || to_char(k.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') FROM commitments k WHERE k.id = p_id::uuid),
      'day:unknown')
    ELSE 'main' END
$$;

-- ───────────────────────────── 4. the correction walk (§3.5) ─────────────────────────────
-- A cause is one revision of the memory: an agent's revision or retraction through `record`, an owner's correction or
-- rejection, a forget. Every item it changed directly is logged under it; what rests on them is suspect under it.
CREATE TABLE revision_log (
  cause     uuid NOT NULL,
  item_kind text NOT NULL CHECK (item_kind IN ('claim', 'task', 'file', 'action', 'event', 'message')),
  item_id   text NOT NULL,
  change    text NOT NULL CHECK (change IN ('revised', 'retracted', 'forgotten', 'kept')),
  new_id    text,                                  -- a claim's new version; NULL otherwise
  actor     text NOT NULL,                         -- agent id | 'owner' | 'forget'
  run_id    uuid,
  why       text CHECK (why IS NULL OR length(why) >= 1),
  at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (cause, item_kind, item_id)
);
CREATE INDEX revision_log_item ON revision_log (item_kind, item_id);

CREATE TABLE suspects (
  item_kind  text NOT NULL CHECK (item_kind IN ('claim', 'task', 'file', 'action')),
  item_id    text NOT NULL,
  cause      uuid NOT NULL,
  home       text NOT NULL,
  since      timestamptz NOT NULL DEFAULT now(),
  outcome    text CHECK (outcome IN ('kept', 'revised', 'cut')),   -- NULL: suspect now
  settled_at timestamptz,
  CHECK ((outcome IS NULL) = (settled_at IS NULL)),
  PRIMARY KEY (item_kind, item_id, cause)
);
CREATE INDEX suspects_open ON suspects (cause, home) WHERE outcome IS NULL;
CREATE INDEX suspects_item_open ON suspects (item_kind, item_id) WHERE outcome IS NULL;

CREATE TABLE recheck_queue (
  home        text NOT NULL,
  cause       uuid NOT NULL,
  enqueued_at timestamptz NOT NULL DEFAULT now(),
  done_at     timestamptz,
  PRIMARY KEY (home, cause)
);
CREATE INDEX recheck_queue_open ON recheck_queue (enqueued_at) WHERE done_at IS NULL;

-- An item changed under a cause (revised, retracted, forgotten): logged, its own suspect row (if a recheck revised it)
-- settled, every current item reachable from it through the ledger marked suspect at once (one statement; a cycle ends
-- because a set is built), and the home of every item it marked queued for a recheck (coalesced per home and cause, so
-- every item suspect now has a recheck waiting). An item already changed under the cause is neither marked again nor
-- walked through (it is never re-read under the same cause); one a recheck kept, or a keep cut off, is suspect again
-- (its support just changed). So the walk ends: each item changes at most once per cause, and only a change re-opens
-- anything. Returns the number of items marked.
CREATE FUNCTION ledger_revise(p_kind text, p_id text, p_new_id text, p_change text, p_cause uuid, p_actor text,
  p_run uuid, p_why text) RETURNS int LANGUAGE plpgsql AS $$
DECLARE v_n int;
BEGIN
  IF p_change NOT IN ('revised', 'retracted', 'forgotten') THEN
    RAISE EXCEPTION 'ledger_revise: % is not a change', p_change USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO revision_log (cause, item_kind, item_id, change, new_id, actor, run_id, why)
  VALUES (p_cause, p_kind, p_id, p_change, p_new_id, p_actor, p_run, p_why)
  ON CONFLICT (cause, item_kind, item_id) DO UPDATE SET change = EXCLUDED.change, new_id = EXCLUDED.new_id,
    actor = EXCLUDED.actor, run_id = EXCLUDED.run_id, why = EXCLUDED.why, at = EXCLUDED.at;
  UPDATE suspects SET outcome = 'revised', settled_at = clock_timestamp()
  WHERE item_kind = p_kind AND item_id = p_id AND cause = p_cause AND outcome IS DISTINCT FROM 'revised';

  WITH RECURSIVE reach(kind, id) AS (
    SELECT d.item_kind, d.item_id FROM derived_from d WHERE d.on_kind = p_kind AND d.on_id = ANY(ledger_ids(p_kind, p_id))
    UNION
    SELECT d.item_kind, d.item_id FROM reach r JOIN derived_from d ON d.on_kind = r.kind AND d.on_id = ANY(ledger_ids(r.kind, r.id))
    WHERE ledger_current(r.kind, r.id)
      AND NOT EXISTS (SELECT 1 FROM revision_log l WHERE l.cause = p_cause AND l.item_kind = r.kind AND l.item_id = r.id
                      AND l.change <> 'kept')),
  marked AS (
    INSERT INTO suspects AS s (item_kind, item_id, cause, home)
    SELECT r.kind, r.id, p_cause, ledger_home(r.kind, r.id) FROM reach r
    WHERE ledger_current(r.kind, r.id)
      AND NOT EXISTS (SELECT 1 FROM revision_log l WHERE l.cause = p_cause AND l.item_kind = r.kind AND l.item_id = r.id
                      AND l.change <> 'kept')
    ON CONFLICT (item_kind, item_id, cause) DO UPDATE SET outcome = NULL, settled_at = NULL, since = clock_timestamp()
      WHERE s.outcome IN ('kept', 'cut')
    RETURNING s.home),
  queued AS (
    INSERT INTO recheck_queue AS q (home, cause)
    SELECT DISTINCT home, p_cause FROM marked
    ON CONFLICT (home, cause) DO UPDATE SET done_at = NULL, enqueued_at = clock_timestamp() WHERE q.done_at IS NOT NULL
    RETURNING 1)
  SELECT count(*)::int INTO v_n FROM marked;
  RETURN v_n;
END $$;

-- A recheck kept an item: its flag for the cause is cleared, logged, and the walk stops there (early cutoff): every
-- item still suspect under the cause that is no longer reachable from what the cause changed, through items still
-- suspect, is settled `cut`. Returns the number cut, or -1 when the item was not suspect under the cause.
CREATE FUNCTION ledger_keep(p_kind text, p_id text, p_cause uuid, p_actor text, p_run uuid, p_why text) RETURNS int
LANGUAGE plpgsql AS $$
DECLARE v_n int;
BEGIN
  UPDATE suspects SET outcome = 'kept', settled_at = clock_timestamp()
  WHERE item_kind = p_kind AND item_id = p_id AND cause = p_cause AND outcome IS NULL;
  IF NOT FOUND THEN RETURN -1; END IF;
  INSERT INTO revision_log (cause, item_kind, item_id, change, actor, run_id, why)
  VALUES (p_cause, p_kind, p_id, 'kept', p_actor, p_run, p_why)
  ON CONFLICT (cause, item_kind, item_id) DO UPDATE SET change = 'kept', new_id = NULL, actor = EXCLUDED.actor,
    run_id = EXCLUDED.run_id, why = EXCLUDED.why, at = EXCLUDED.at;
  WITH RECURSIVE reach(kind, id) AS (
    SELECT d.item_kind, d.item_id FROM revision_log l JOIN derived_from d ON d.on_kind = l.item_kind
      AND d.on_id = ANY(ledger_ids(l.item_kind, l.item_id))
    WHERE l.cause = p_cause AND l.change <> 'kept'
    UNION
    SELECT d.item_kind, d.item_id FROM reach r
      JOIN suspects s ON s.item_kind = r.kind AND s.item_id = r.id AND s.cause = p_cause AND s.outcome IS NULL
      JOIN derived_from d ON d.on_kind = r.kind AND d.on_id = ANY(ledger_ids(r.kind, r.id)))
  UPDATE suspects s SET outcome = 'cut', settled_at = clock_timestamp()
  WHERE s.cause = p_cause AND s.outcome IS NULL
    AND NOT EXISTS (SELECT 1 FROM reach r WHERE r.kind = s.item_kind AND r.id = s.item_id);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END $$;

-- ───────────────────────────── 5. record calls ─────────────────────────────
CREATE TABLE record_calls (
  id         uuid PRIMARY KEY DEFAULT uuidv7(),
  idem_key   text NOT NULL UNIQUE,
  session_id uuid NOT NULL REFERENCES sessions,
  agent_id   text NOT NULL,
  result     jsonb,                                -- ids only, never content
  at         timestamptz NOT NULL DEFAULT now()
);

-- ───────────────────────────── 6. claim_insert and claim_transition ─────────────────────────────
-- claim_insert as in 0026, plus: `gate:agent` writes `observed` with every evidence item quoted from a stored event or
-- message; it supersedes any current claim but a confirmed one (a revision, life-context §3.5); `valid_to` closes the
-- world-time range (an episode's span).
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
  v_from timestamptz;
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
    IF v_status NOT IN ('observed', 'inferred', 'proposed') THEN
      RAISE EXCEPTION 'agent sessions write observed, inferred or proposed claims only' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF v_status = 'observed' AND jsonb_array_length(v_evidence) = 0 THEN
      RAISE EXCEPTION 'observed claims need a quoted source' USING ERRCODE = 'check_violation';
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
    IF (p_actor IN ('orch:dispatch', 'orch:capture') OR (p_actor = 'gate:agent' AND v_status = 'observed'))
       AND (NOT v_ev ? 'quote' OR v_body IS NULL) THEN
      RAISE EXCEPTION '% needs a quote from a stored event or message', CASE WHEN p_actor = 'gate:agent' THEN 'an observed claim' ELSE p_actor END
        USING ERRCODE = 'check_violation';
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
    IF p_actor = 'gate:agent' AND v_old.status NOT IN ('observed', 'inferred', 'proposed') THEN
      RAISE EXCEPTION 'agents revise only claims the owner has not confirmed' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF p_actor NOT IN ('gate:agent') THEN
      RAISE EXCEPTION '% cannot supersede', p_actor USING ERRCODE = 'insufficient_privilege';
    END IF;
    v_lineage := v_old.lineage_id;
  ELSE
    v_lineage := v_id;
  END IF;

  v_from := coalesce((p->>'valid_from')::timestamptz, v_t);
  IF p->>'valid_to' IS NOT NULL AND (p->>'valid_to')::timestamptz <= v_from THEN
    RAISE EXCEPTION 'claim_insert: valid_to must be after valid_from' USING ERRCODE = 'check_violation';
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
          tstzrange(v_from, (p->>'valid_to')::timestamptz), tstzrange(v_t, NULL),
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

-- claim_transition as in 0006, plus `gate:agent` retracting a current claim the owner has not confirmed (a reading the
-- agent now knows was wrong), with the record call's id as its action.
CREATE OR REPLACE FUNCTION claim_transition(p_actor text, p_claim uuid, p_to text, p_action uuid, p_reason text) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE
  c claims;
  v_t timestamptz := clock_timestamp();
  v_new uuid;
BEGIN
  IF p_action IS NULL OR p_actor NOT IN ('gate:owner', 'gate:agent') OR (p_actor = 'gate:agent' AND p_to <> 'retracted') THEN
    RAISE EXCEPTION 'only the gate, executing an owner action, changes a claim''s status' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_to NOT IN ('confirmed', 'rejected', 'retracted') THEN
    RAISE EXCEPTION 'claim_transition: % is not an owner transition', p_to USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO c FROM claims WHERE id = p_claim FOR UPDATE;
  IF NOT FOUND OR NOT upper_inf(c.recorded) THEN
    RAISE EXCEPTION 'claim_transition: claim not found or not current' USING ERRCODE = 'check_violation';
  END IF;
  IF p_to IN ('confirmed', 'rejected') AND c.status NOT IN ('observed', 'inferred', 'proposed') THEN
    IF c.status = p_to THEN RETURN c.id; END IF;   -- idempotent re-run
    RAISE EXCEPTION 'claim_transition: % -> % not allowed', c.status, p_to USING ERRCODE = 'check_violation';
  END IF;
  IF p_to = 'retracted' AND p_actor = 'gate:owner' AND c.status <> 'confirmed' THEN
    RAISE EXCEPTION 'claim_transition: only confirmed claims are retracted' USING ERRCODE = 'check_violation';
  END IF;
  IF p_to = 'retracted' AND p_actor = 'gate:agent' AND c.status NOT IN ('observed', 'inferred', 'proposed') THEN
    RAISE EXCEPTION 'agents retract only claims the owner has not confirmed' USING ERRCODE = 'insufficient_privilege';
  END IF;

  PERFORM set_config('sbrain.claims_fn', 'on', true);
  IF p_to = 'confirmed' AND c.origin = 'untrusted' THEN
    v_new := uuidv7();
    IF v_t <= lower(c.recorded) THEN v_t := lower(c.recorded) + interval '1 microsecond'; END IF;
    UPDATE claims SET status = 'superseded', recorded = tstzrange(lower(recorded), v_t) WHERE id = c.id;
    INSERT INTO claim_transitions (claim_id, from_status, to_status, actor, action_id, reason)
    VALUES (c.id, c.status, 'superseded', p_actor, p_action, 'confirmed by the owner as ' || v_new);
    INSERT INTO claims (id, lineage_id, kind, status, text, subject_id, predicate, object, attrs, valid, recorded,
                        supersedes, origin, clean_chain, created_session, author, confirmed_by_action, confidence,
                        salience, review_after, domain, project_id, scope)
    VALUES (v_new, c.lineage_id, c.kind, 'confirmed', c.text, c.subject_id, c.predicate, c.object, c.attrs, c.valid,
            tstzrange(v_t, NULL), c.id, 'owner_confirmed', false, c.created_session, c.author, p_action, c.confidence,
            c.salience, c.review_after, c.domain, c.project_id, c.scope);
    INSERT INTO claim_evidence (claim_id, event_id, message_id, doc_path, doc_rev, quote, relation, origin)
    SELECT v_new, event_id, message_id, doc_path, doc_rev, quote, relation, origin FROM claim_evidence WHERE claim_id = c.id;
    INSERT INTO claim_transitions (claim_id, from_status, to_status, actor, action_id, reason)
    VALUES (v_new, NULL, 'confirmed', p_actor, p_action, p_reason);
  ELSE
    v_new := c.id;
    UPDATE claims SET status = p_to,
                      confirmed_by_action = CASE WHEN p_to = 'confirmed' THEN p_action ELSE confirmed_by_action END,
                      recorded = CASE WHEN p_to = 'retracted' THEN tstzrange(lower(recorded), greatest(v_t, lower(recorded) + interval '1 microsecond'))
                                      ELSE recorded END
    WHERE id = c.id;
    INSERT INTO claim_transitions (claim_id, from_status, to_status, actor, action_id, reason)
    VALUES (c.id, c.status, p_to, p_actor, p_action, p_reason);
  END IF;
  PERFORM set_config('sbrain.claims_fn', 'off', true);
  RETURN v_new;
END $$;

-- ───────────────────────────── 7. export version 3 ─────────────────────────────
CREATE OR REPLACE FUNCTION memory_import_open() RETURNS void LANGUAGE plpgsql AS $$
DECLARE t text; v_any boolean;
BEGIN
  FOREACH t IN ARRAY ARRAY['claims', 'claim_evidence', 'claim_transitions', 'commitments', 'entities', 'entity_aliases',
                           'events', 'threads', 'messages', 'sessions', 'raw_inbound', 'proposals', 'send_lessons',
                           'revision_log', 'suspects', 'recheck_queue'] LOOP
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I)', t) INTO v_any;
    IF v_any THEN
      RAISE EXCEPTION 'memory import needs an empty database: % has rows', t USING ERRCODE = 'object_not_in_prerequisite_state';
    END IF;
  END LOOP;
  PERFORM set_config('sbrain.import', txid_current()::text, true);
END $$;

-- memory_import_rows as in 0044, plus the commitments' new columns (absent from a version 1 or 2 file: rev 1, NULLs) and
-- the types `commitment_revision`, `derived_from`, `revision`, `suspect` and `recheck`. The ledger rows of knowledge
-- files are rebuilt by the indexer, never exported; an import after the index ran keeps the existing row. Every later
-- replacement of this function must carry the 0014, 0016, 0017, 0030, 0041, 0043, 0044 and 0049 changes.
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
      INSERT INTO sources (id, connector, account_ref, domain, directions, default_scope, status, authorized_by,
                           activated_at)
      SELECT r.id, r.connector, r.account_ref, r.domain, r.directions,
             CASE WHEN r.default_scope IN ('pro', 'perso') THEN NULL ELSE r.default_scope END, 'paused', 'import',
             coalesce(r.activated_at, '-infinity')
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
      INSERT INTO threads (id, agent_id, surface, mode, domain, project_id, opened_at, closed_at, session_id, scope, parts)
      SELECT r.id, r.agent_id, r.surface, r.mode, r.domain, r.project_id, r.opened_at, r.closed_at, r.session_id,
             scope_v2(r.scope), coalesce(r.parts, '[]'::jsonb)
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
                               source_event, domain, idem_key, created_at, claim_id, project_id, counterparty_text, scope,
                               rev, why, look_again_at, look_again_why, belief)
      SELECT r.id, r.side, r.counterparty_id, r.text, r.due_at, r.dated, r.status, r.followup_at, r.thread_key,
             r.source_event, r.domain, r.idem_key, r.created_at, r.claim_id, r.project_id, r.counterparty_text,
             scope_v2(r.scope), coalesce(r.rev, 1), r.why, r.look_again_at, r.look_again_why, r.belief
      FROM jsonb_populate_recordset(NULL::commitments, p_rows) r;
    WHEN 'commitment_revision' THEN
      INSERT INTO commitment_revisions (commitment_id, rev, status, side, text, due_at, counterparty_id, why, look_again_at,
                                        look_again_why, belief, actor, at)
      SELECT r.commitment_id, r.rev, r.status, r.side, r.text, r.due_at, r.counterparty_id, r.why, r.look_again_at,
             r.look_again_why, r.belief, r.actor, r.at
      FROM jsonb_populate_recordset(NULL::commitment_revisions, p_rows) r;
    WHEN 'send_lesson' THEN
      INSERT INTO send_lessons (id, kind, draft_id, agent_id, domain, conversation, thread_key, reply_to, recipient_id, brief,
                                draft_text, final_text, feedback, at)
      SELECT r.id, r.kind, r.draft_id, r.agent_id, r.domain, r.conversation, r.thread_key, r.reply_to, r.recipient_id,
             r.brief, r.draft_text, r.final_text, r.feedback, r.at
      FROM jsonb_populate_recordset(NULL::send_lessons, p_rows) r;
    WHEN 'derived_from' THEN
      INSERT INTO derived_from (item_kind, item_id, on_kind, on_id, role, run_id)
      SELECT r.item_kind, r.item_id, r.on_kind, r.on_id, r.role, r.run_id
      FROM jsonb_populate_recordset(NULL::derived_from, p_rows) r ON CONFLICT DO NOTHING;
    WHEN 'revision' THEN
      INSERT INTO revision_log (cause, item_kind, item_id, change, new_id, actor, run_id, why, at)
      SELECT r.cause, r.item_kind, r.item_id, r.change, r.new_id, r.actor, r.run_id, r.why, r.at
      FROM jsonb_populate_recordset(NULL::revision_log, p_rows) r;
    WHEN 'suspect' THEN
      INSERT INTO suspects (item_kind, item_id, cause, home, since, outcome, settled_at)
      SELECT r.item_kind, r.item_id, r.cause, r.home, r.since, r.outcome, r.settled_at
      FROM jsonb_populate_recordset(NULL::suspects, p_rows) r;
    WHEN 'recheck' THEN
      INSERT INTO recheck_queue (home, cause, enqueued_at, done_at)
      SELECT r.home, r.cause, r.enqueued_at, r.done_at FROM jsonb_populate_recordset(NULL::recheck_queue, p_rows) r;
    ELSE
      RAISE EXCEPTION 'memory_import_rows: unknown type %', p_type USING ERRCODE = 'invalid_parameter_value';
  END CASE;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM set_config('sbrain.claims_fn', 'off', true);
  RETURN v_n;
END $$;
