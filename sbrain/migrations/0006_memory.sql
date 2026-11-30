-- 0006: the claim model and Lead threads (M2, issues #23, #29; MEMORY.md §8.3–8.4, ARCHITECTURE.md §5.5–5.7).
-- Forward-only; never edit once applied.
--
-- Simplified per D-113: no compartments, sensitivity, labels or RLS (those served confidentiality). What stays is
-- memory quality: provenance (evidence), epistemic status, origin and clean_chain computed by code, world and belief
-- time, supersession instead of overwrite (D-21, D-58, D-67).
--
-- The status rules are enforced here, not in prompts (§8.4): rows of `claims` and `claim_evidence` are written only
-- by claim_insert() and claim_transition(), which check the actor and compute origin themselves. A direct INSERT, or
-- an UPDATE of a belief column, is refused by trigger. Under D-119 one service owns the database, so the actor is a
-- checked argument rather than a Postgres role; which module may pass which actor is enforced by
-- test/writers.test.ts, like every other table.

-- ───────────────────────────── sessions: integrity (§5.4, D-67) ─────────────────────────────
-- The least-trusted thing a session has read at open: a session triggered by an external message, or that mounts a
-- repo (§5.4: `/repo` is untrusted), is `untrusted`. Claims an agent session writes are lowered to it. The default is
-- the fail-safe value; the gate sets `owner` or `system` only when the caller can say so.
ALTER TABLE sessions ADD COLUMN integrity text NOT NULL DEFAULT 'untrusted'
  CHECK (integrity IN ('owner', 'system', 'untrusted'));

-- ───────────────────────────── threads and messages (§5.5, D-12) ─────────────────────────────
-- One thread per owner conversation with an agent (`sbrain chat`, `sbrain attach`, a Remote Control session). Our
-- tables are canonical; the Claude Code transcript is a cache. Owner turns are what the owner typed (chat: our own
-- REPL; attach / Remote Control: harvested from the transcript, see D-174).
CREATE TABLE threads (
  id         uuid PRIMARY KEY DEFAULT uuidv7(),
  agent_id   text NOT NULL REFERENCES agents,
  surface    text NOT NULL CHECK (surface IN ('chat', 'attach', 'remote')),
  mode       text NOT NULL DEFAULT 'discuss' CHECK (mode ~ '^[a-z]{1,32}$'),
  domain     text NOT NULL,
  project_id uuid REFERENCES entities,
  opened_at  timestamptz NOT NULL DEFAULT now(),
  closed_at  timestamptz
);
CREATE TABLE messages (
  id        uuid PRIMARY KEY DEFAULT uuidv7(),
  thread_id uuid NOT NULL REFERENCES threads,
  seq       int NOT NULL CHECK (seq >= 1),
  author    text NOT NULL CHECK (author IN ('owner', 'agent')),
  text      text NOT NULL CHECK (length(text) BETWEEN 1 AND 100000),
  run_id    uuid REFERENCES runs,
  mode      text,
  at        timestamptz NOT NULL DEFAULT now(),
  tsv       tsvector GENERATED ALWAYS AS (to_tsvector('simple', unaccent_imm(left(text, 20000)))) STORED,
  UNIQUE (thread_id, seq)
);
CREATE INDEX messages_tsv ON messages USING gin (tsv);

-- ───────────────────────────── claims (§8.3) ─────────────────────────────
CREATE TABLE claims (
  id                  uuid PRIMARY KEY DEFAULT uuidv7(),
  lineage_id          uuid NOT NULL,
  kind                text NOT NULL CHECK (kind IN ('fact', 'preference', 'directive', 'assumption', 'decision',
                        'commitment', 'request', 'question', 'risk', 'procedure', 'learning', 'note', 'correction')),
  status              text NOT NULL CHECK (status IN ('observed', 'inferred', 'proposed', 'confirmed', 'rejected',
                        'superseded', 'retracted')),
  text                text NOT NULL CHECK (length(text) BETWEEN 1 AND 1000),
  subject_id          uuid REFERENCES entities,
  predicate           text,
  object              jsonb,
  attrs               jsonb NOT NULL DEFAULT '{}',                -- due_at, side, counterparty_id, corrects, ...
  valid               tstzrange NOT NULL,                         -- world time
  recorded            tstzrange NOT NULL,                         -- belief time; closed on supersession
  supersedes          uuid REFERENCES claims,
  origin              text NOT NULL CHECK (origin IN ('owner', 'owner_confirmed', 'system', 'agent', 'untrusted')),
  clean_chain         boolean NOT NULL,                           -- no untrusted evidence, creating session not untrusted
  created_session     uuid REFERENCES sessions,
  author              text NOT NULL,                              -- agent id | 'owner' | 'rule:<id>'
  confirmed_by_action uuid,                                       -- approval id or memory.confirm id
  confidence          real CHECK (confidence IS NULL OR confidence BETWEEN 0 AND 1),
  salience            real NOT NULL DEFAULT 0.5 CHECK (salience BETWEEN 0 AND 1),
  freshness           text NOT NULL DEFAULT 'fresh' CHECK (freshness IN ('fresh', 'due', 'stale_suspect', 'stale')),
  review_after        timestamptz,
  last_verified_at    timestamptz,
  use_count           int NOT NULL DEFAULT 0,
  domain              text NOT NULL,
  project_id          uuid REFERENCES entities,
  created_at          timestamptz NOT NULL DEFAULT now(),
  tsv                 tsvector GENERATED ALWAYS AS (to_tsvector('simple', unaccent_imm(text))) STORED,
  CONSTRAINT claims_lineage_recorded EXCLUDE USING gist (lineage_id WITH =, recorded WITH &&),
  CHECK (NOT isempty(recorded) AND NOT isempty(valid)),
  CHECK ((status = 'confirmed') <= (confirmed_by_action IS NOT NULL))
);
CREATE INDEX claims_tsv ON claims USING gin (tsv);
CREATE INDEX claims_current ON claims (kind, status) WHERE upper_inf(recorded);
CREATE INDEX claims_project ON claims (project_id) WHERE upper_inf(recorded);

CREATE TABLE claim_evidence (
  claim_id   uuid NOT NULL REFERENCES claims ON DELETE CASCADE,
  event_id   uuid REFERENCES events ON DELETE CASCADE,
  message_id uuid REFERENCES messages ON DELETE CASCADE,
  doc_path   text,
  doc_rev    text,
  quote      text CHECK (quote IS NULL OR length(quote) BETWEEN 1 AND 1000),
  relation   text NOT NULL DEFAULT 'supports' CHECK (relation IN ('supports', 'contradicts')),
  origin     text NOT NULL CHECK (origin IN ('owner', 'owner_confirmed', 'system', 'agent', 'untrusted')),  -- computed
  CHECK (num_nonnulls(event_id, message_id, doc_path) = 1)
);
CREATE INDEX claim_evidence_claim ON claim_evidence (claim_id);

CREATE TABLE claim_transitions (
  id          bigserial PRIMARY KEY,
  claim_id    uuid NOT NULL REFERENCES claims,
  from_status text,
  to_status   text NOT NULL,
  actor       text NOT NULL,
  action_id   uuid,
  reason      text,
  at          timestamptz NOT NULL DEFAULT now()
);

-- Bound claims (D-58): commitment claims the gate derived from a proposal's commitment.record members. Approving
-- and executing the member confirms its claim.
CREATE TABLE proposal_claims (
  proposal_id uuid NOT NULL REFERENCES proposals,
  action_id   uuid NOT NULL UNIQUE REFERENCES actions,
  claim_id    uuid NOT NULL REFERENCES claims,
  PRIMARY KEY (proposal_id, action_id)
);

-- The ContentSpec a reply proposal was written from, as the gate checked it (D-38 call site b, issue #24): the
-- spec, and what containment allowed beyond it (thread texts and authors, people, recipient, resolved dates).
CREATE TABLE content_specs (
  id          uuid PRIMARY KEY DEFAULT uuidv7(),
  proposal_id uuid NOT NULL UNIQUE REFERENCES proposals,
  session_id  uuid NOT NULL REFERENCES sessions,
  case_id     uuid REFERENCES cases,
  spec        jsonb NOT NULL,
  spec_hash   bytea NOT NULL CHECK (length(spec_hash) = 32),
  allowance   jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE commitments ADD COLUMN claim_id uuid REFERENCES claims;
ALTER TABLE commitments ADD COLUMN project_id uuid REFERENCES entities;
ALTER TABLE commitments ADD COLUMN counterparty_text text CHECK (counterparty_text IS NULL OR length(counterparty_text) <= 200);
CREATE UNIQUE INDEX commitments_claim ON commitments (claim_id) WHERE claim_id IS NOT NULL;

-- ───────────────────────────── origin helpers (D-67) ─────────────────────────────
-- owner > owner_confirmed > system > agent > untrusted
CREATE FUNCTION origin_rank(o text) RETURNS int LANGUAGE sql IMMUTABLE STRICT
  RETURN CASE o WHEN 'owner' THEN 5 WHEN 'owner_confirmed' THEN 4 WHEN 'system' THEN 3 WHEN 'agent' THEN 2
                WHEN 'untrusted' THEN 1 END;
CREATE FUNCTION origin_min(a text, b text) RETURNS text LANGUAGE sql IMMUTABLE STRICT
  RETURN CASE WHEN origin_rank(a) <= origin_rank(b) THEN a ELSE b END;
-- Event origins map to claim origins: an approved send was drafted by a model, so it is `agent` (D-67).
CREATE FUNCTION event_claim_origin(o text) RETURNS text LANGUAGE sql IMMUTABLE STRICT
  RETURN CASE o WHEN 'owner' THEN 'owner' WHEN 'system' THEN 'system' WHEN 'owner_approved' THEN 'agent' ELSE 'untrusted' END;
-- Quotes are compared after the same normalization the resolve step uses (support.ts normalizeForQuote): case,
-- unicode quotes and whitespace runs don't matter; the words must.
CREATE FUNCTION quote_norm(s text) RETURNS text LANGUAGE sql IMMUTABLE STRICT
  RETURN btrim(regexp_replace(translate(lower(normalize(s, NFKC)), '‘’ʼ`“”«»', repeat(chr(39), 4) || '""""'), '\s+', ' ', 'g'));
CREATE FUNCTION quote_in(quote text, body text) RETURNS boolean LANGUAGE sql IMMUTABLE STRICT
  RETURN length(quote_norm(quote)) > 0 AND strpos(quote_norm(body), quote_norm(quote)) > 0;

-- ───────────────────────────── write guard ─────────────────────────────
-- Rows are written only inside claim_insert / claim_transition, which raise the transaction-local flag around their
-- own statements. Usage counters and freshness may change directly (they are not beliefs).
CREATE FUNCTION claims_guard_strict() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('sbrain.claims_fn', true) IS NOT DISTINCT FROM 'on' THEN
    RETURN coalesce(NEW, OLD);
  END IF;
  RAISE EXCEPTION '% on % only through claim_insert / claim_transition', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'insufficient_privilege';
END $$;
CREATE FUNCTION claims_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('sbrain.claims_fn', true) IS NOT DISTINCT FROM 'on' THEN
    RETURN coalesce(NEW, OLD);
  END IF;
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION '% on claims only through claim_insert / claim_transition', TG_OP USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (NEW.lineage_id, NEW.kind, NEW.status, NEW.text, NEW.subject_id, NEW.predicate, NEW.object, NEW.attrs,
          NEW.valid, NEW.recorded, NEW.supersedes, NEW.origin, NEW.clean_chain, NEW.created_session, NEW.author,
          NEW.confirmed_by_action, NEW.domain, NEW.project_id, NEW.confidence)
         IS NOT DISTINCT FROM
         (OLD.lineage_id, OLD.kind, OLD.status, OLD.text, OLD.subject_id, OLD.predicate, OLD.object, OLD.attrs,
          OLD.valid, OLD.recorded, OLD.supersedes, OLD.origin, OLD.clean_chain, OLD.created_session, OLD.author,
          OLD.confirmed_by_action, OLD.domain, OLD.project_id, OLD.confidence) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION '% on % only through claim_insert / claim_transition', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'insufficient_privilege';
END $$;
CREATE TRIGGER claims_guard BEFORE INSERT OR UPDATE OR DELETE ON claims FOR EACH ROW EXECUTE FUNCTION claims_guard();
CREATE TRIGGER claim_evidence_guard BEFORE INSERT OR UPDATE OR DELETE ON claim_evidence
  FOR EACH ROW EXECUTE FUNCTION claims_guard_strict();
CREATE TRIGGER claim_transitions_guard BEFORE INSERT OR UPDATE OR DELETE ON claim_transitions
  FOR EACH ROW EXECUTE FUNCTION claims_guard_strict();

-- ───────────────────────────── claim_insert (§8.4) ─────────────────────────────
-- p: {session_id?, author, kind, status, text, domain, project_id?, subject_id?, predicate?, object?, attrs?,
--     confidence?, salience?, review_after?, valid_from?, supersedes?,
--     evidence: [{event_id | message_id | doc_path (+doc_rev), quote?, relation?}]}
-- Actors (who may pass which is enforced in code, test/writers.test.ts):
--   orch:dispatch  `observed`, only from owner-authored events whose text contains every quote (§7.4: code verified
--                  the author through provider fields); origin `owner`.
--   orch:capture   `proposed`, from thread messages; every quote must be in its message; origin `owner` only when
--                  every quote is in an owner turn, else the least origin (an agent turn is `agent`) (§5.7, D-21).
--   gate:agent     `inferred` | `proposed`, written by an agent session through the gate; never above `agent`, lowered
--                  to `untrusted` with the session's integrity. May supersede only its own agent's open proposals.
--   gate:bound     `proposed` `commitment`, derived by the gate from a proposal's commitment.record (D-58).
CREATE FUNCTION claim_insert(p_actor text, p jsonb) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE
  v_status text := p->>'status';
  v_kind text := p->>'kind';
  v_session uuid := (p->>'session_id')::uuid;
  v_integrity text;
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
    SELECT s.integrity, s.agent_id INTO v_integrity, v_session_agent FROM sessions s WHERE s.id = v_session;
    IF v_integrity IS NULL THEN RAISE EXCEPTION 'claim_insert: unknown session' USING ERRCODE = 'check_violation'; END IF;
    v_origin := CASE v_integrity WHEN 'untrusted' THEN 'untrusted' ELSE 'agent' END;
    v_clean := v_integrity <> 'untrusted';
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

-- ───────────────────────────── claim_transition (§8.4) ─────────────────────────────
-- Only `gate:owner` (the gate executing an owner action: a card approval, a recap or memory tap) sets confirmed,
-- rejected or retracted, and only with the action's id. An untrusted-origin claim is never confirmed in place: a new
-- `owner_confirmed` claim supersedes it, keeps its evidence and has clean_chain = false (SEC-16). Returns the id of
-- the claim that now holds the status (the same one, or the new one).
CREATE FUNCTION claim_transition(p_actor text, p_claim uuid, p_to text, p_action uuid, p_reason text) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE
  c claims;
  v_t timestamptz := clock_timestamp();
  v_new uuid;
BEGIN
  IF p_actor <> 'gate:owner' OR p_action IS NULL THEN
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
  IF p_to = 'retracted' AND c.status <> 'confirmed' THEN
    RAISE EXCEPTION 'claim_transition: only confirmed claims are retracted' USING ERRCODE = 'check_violation';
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
                        salience, review_after, domain, project_id)
    VALUES (v_new, c.lineage_id, c.kind, 'confirmed', c.text, c.subject_id, c.predicate, c.object, c.attrs, c.valid,
            tstzrange(v_t, NULL), c.id, 'owner_confirmed', false, c.created_session, c.author, p_action, c.confidence,
            c.salience, c.review_after, c.domain, c.project_id);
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

-- ───────────────────────────── L0 purity (§8.4) ─────────────────────────────
-- Standing context for every agent: only the owner's own, confirmed, clean directives. Everything else confirmed is
-- L2 retrieval with citations, never standing context.
-- A directive confirmed from Telegram takes effect 24 h later (§5.7, SEC-11): a takeover of the chat can't plant a
-- standing instruction at once. Confirmed from the CLI, it takes effect at once.
CREATE VIEW l0_directives AS
  SELECT c.id, c.lineage_id, c.text, c.domain, c.project_id, c.confirmed_by_action, lower(c.recorded) AS since
  FROM claims c
  WHERE c.kind = 'directive' AND c.status = 'confirmed' AND c.origin = 'owner' AND c.clean_chain AND upper_inf(c.recorded)
    AND NOT EXISTS (SELECT 1 FROM claim_transitions t WHERE t.claim_id = c.id AND t.to_status = 'confirmed'
                    AND t.reason LIKE '% via telegram' AND t.at > now() - interval '24 hours');

-- ───────────────────────────── recap cards (§5.7) ─────────────────────────────
-- One card per closed thread that produced captures. Taps are bound to rendered_hash like proposal cards.
CREATE TABLE recaps (
  id            uuid PRIMARY KEY DEFAULT uuidv7(),
  thread_id     uuid NOT NULL UNIQUE REFERENCES threads,
  claim_ids     uuid[] NOT NULL,
  card_text     text NOT NULL,
  rendered_hash bytea NOT NULL CHECK (length(rendered_hash) = 32),
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'discarded', 'expired')),
  decided_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE notifications ADD COLUMN recap_id uuid REFERENCES recaps;
ALTER TABLE notifications ADD COLUMN claim_id uuid REFERENCES claims;
CREATE UNIQUE INDEX notifications_one_per_recap ON notifications (recap_id, kind) WHERE recap_id IS NOT NULL;
CREATE UNIQUE INDEX notifications_one_per_claim ON notifications (claim_id, kind) WHERE claim_id IS NOT NULL;
