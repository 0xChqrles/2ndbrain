-- 0002: the M0 core schema (issue #5; ROADMAP.md §15.6). Forward-only; never edit once applied.
--
-- Simplified per D-113 (trusted VPS, no confidentiality machinery): no labels, compartments, sensitivity,
-- payload encryption or per-unit DB roles. One `sbrain` service owns the database (D-119); which module may write
-- which table is enforced in code by test/writers.test.ts, not by Postgres roles.
--
-- What stays, because it guards *actions*: typed actions with exact hashes, approvals bound to bundle_hash and
-- rendered_hash, single use per action (approval_uses), expiry, the outbox (executions), an append-only
-- hash-chained audit log, and the halt flag (SECURITY.md §9.2).

-- Immutable unaccent wrapper so it can be used in generated columns and indexes.
CREATE FUNCTION unaccent_imm(text) RETURNS text
  LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT
  RETURN public.unaccent('public.unaccent'::regdictionary, $1);

-- ───────────────────────────── agents (deploy-owned definitions, §4.1) ─────────────────────────────
CREATE TABLE agents (
  id         text PRIMARY KEY CHECK (id ~ '^[a-z][a-z0-9_.:-]{0,63}$'),   -- 'cos', 'qreader', 'pl:runtime'
  role       text NOT NULL,
  runtime    text NOT NULL CHECK (runtime IN ('step', 'loop', 'harness')),
  def        jsonb NOT NULL,
  def_sha    text NOT NULL CHECK (def_sha ~ '^[0-9a-f]{64}$'),
  status     text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'retired')),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- ───────────────────────────── sources and ingestion (§7.2, §7.3) ─────────────────────────────
CREATE TABLE sources (
  id            text PRIMARY KEY CHECK (id ~ '^[a-z][a-z0-9-]{0,63}$'),     -- 'sim', 'slack-work', 'github'
  connector     text NOT NULL,
  account_ref   text NOT NULL,
  domain        text NOT NULL CHECK (domain IN ('synthetic', 'personal', 'work')),
  directions    text[] NOT NULL CHECK (directions <@ ARRAY['in', 'out']::text[]),
  scope         jsonb NOT NULL DEFAULT '{}',
  status        text NOT NULL CHECK (status IN ('active', 'paused', 'revoked')),
  authorized_by text NOT NULL,                                               -- 'seed' | 'owner'
  authorized_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO sources (id, connector, account_ref, domain, directions, status, authorized_by)
VALUES ('sim', 'sim', 'sim', 'synthetic', ARRAY['in', 'out'], 'active', 'seed');

CREATE TABLE source_cursors (
  source_id  text NOT NULL REFERENCES sources,
  cursor_key text NOT NULL,
  value      text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source_id, cursor_key)
);

CREATE TABLE entities (
  id          uuid PRIMARY KEY DEFAULT uuidv7(),
  kind        text NOT NULL CHECK (kind IN ('person', 'project', 'channel', 'repo', 'org')),
  name        text NOT NULL,
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'unverified', 'archived')),
  attrs       jsonb NOT NULL DEFAULT '{}',
  merged_into uuid REFERENCES entities
);
CREATE TABLE entity_aliases (
  entity_id  uuid NOT NULL REFERENCES entities,
  alias_kind text NOT NULL,                                                  -- 'slack_user', 'email', 'telegram_id', ...
  value      text NOT NULL,
  PRIMARY KEY (alias_kind, value)
);

CREATE TABLE raw_inbound (
  id          uuid PRIMARY KEY DEFAULT uuidv7(),
  source_id   text NOT NULL REFERENCES sources,
  account     text NOT NULL,
  external_id text NOT NULL,                                                 -- delivery-level dedup key
  received_at timestamptz NOT NULL DEFAULT now(),
  payload     jsonb NOT NULL,
  UNIQUE (source_id, account, external_id)
);

CREATE TABLE events (
  id               uuid PRIMARY KEY DEFAULT uuidv7(),
  raw_id           uuid REFERENCES raw_inbound ON DELETE CASCADE,
  source_id        text NOT NULL REFERENCES sources,
  domain           text NOT NULL,                                            -- from the sources row, never from content
  direction        text NOT NULL CHECK (direction IN ('in', 'out', 'internal')),
  object_key       text NOT NULL,
  object_version   int NOT NULL CHECK (object_version >= 1),
  occurred_at      timestamptz NOT NULL,
  thread_key       text,
  author_id        uuid REFERENCES entities,
  participants     uuid[] NOT NULL DEFAULT '{}',
  text             text,
  content_hash     bytea NOT NULL,
  origin           text NOT NULL CHECK (origin IN ('owner', 'owner_approved', 'system', 'external')),
  integrity        text NOT NULL CHECK (integrity IN ('owner', 'system', 'untrusted')),  -- untrusted text can't interrupt
  project_id       uuid REFERENCES entities,
  route_method     text,
  route_confidence real,
  erased_at        timestamptz,
  tsv              tsvector GENERATED ALWAYS AS (to_tsvector('simple', unaccent_imm(coalesce(text, '')))) STORED,
  UNIQUE (source_id, object_key, object_version)
);
CREATE INDEX events_thread ON events (thread_key, occurred_at);
CREATE INDEX events_tsv ON events USING gin (tsv);

CREATE TABLE event_stages (                                                  -- stage idempotency (D-72)
  event_id uuid NOT NULL REFERENCES events,
  stage    text NOT NULL,
  result   jsonb NOT NULL DEFAULT '{}',
  at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (event_id, stage)
);

-- ───────────────────────────── cases (§7.8) ─────────────────────────────
CREATE TABLE case_state_edges (
  from_state text NOT NULL,
  to_state   text NOT NULL,
  PRIMARY KEY (from_state, to_state)
);
INSERT INTO case_state_edges (from_state, to_state) VALUES
  ('new', 'investigating'), ('new', 'drafting'),
  ('investigating', 'awaiting_consult'), ('investigating', 'drafting'),
  ('awaiting_consult', 'drafting'),
  ('drafting', 'proposed'), ('drafting', 'failed'),
  ('proposed', 'approved'), ('proposed', 'rejected'), ('proposed', 'expired'), ('proposed', 'superseded'),
  ('proposed', 'drafting'),                                                  -- recheck (invalidated or superseded bundle)
  ('approved', 'executing'), ('approved', 'drafting'),                       -- approval invalidated before execution
  ('executing', 'done'), ('executing', 'failed'),
  ('expired', 'drafting'), ('failed', 'drafting');                           -- recheck: the CoS may re-propose
-- Any live state can be halted, paused or closed silently; halted and paused resume into drafting.
INSERT INTO case_state_edges (from_state, to_state)
SELECT s, t FROM unnest(ARRAY['new', 'investigating', 'awaiting_consult', 'drafting', 'proposed', 'approved']) s,
                 unnest(ARRAY['halted', 'paused', 'closed_silent']) t;
INSERT INTO case_state_edges (from_state, to_state) VALUES
  ('halted', 'drafting'), ('paused', 'drafting'), ('halted', 'closed_silent'), ('paused', 'closed_silent');

CREATE TABLE cases (
  id             uuid PRIMARY KEY DEFAULT uuidv7(),
  domain         text NOT NULL,
  project_id     uuid REFERENCES entities,
  thread_key     text NOT NULL,
  ask_hash       bytea NOT NULL,
  revision       int NOT NULL DEFAULT 0,
  state          text NOT NULL DEFAULT 'new' CHECK (state IN ('new', 'investigating', 'awaiting_consult', 'drafting',
                   'proposed', 'approved', 'executing', 'done', 'rejected', 'expired', 'superseded', 'failed',
                   'halted', 'paused', 'closed_silent')),
  consult_status text NOT NULL DEFAULT 'none' CHECK (consult_status IN ('none', 'pending', 'answered', 'timed_out')),
  respond_by     timestamptz,
  tree_id        uuid NOT NULL DEFAULT uuidv7(),
  sender_id      uuid REFERENCES entities,
  source_event   uuid REFERENCES events,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (thread_key, ask_hash)
);
CREATE TABLE case_transitions (
  id         bigserial PRIMARY KEY,
  case_id    uuid NOT NULL REFERENCES cases,
  from_state text NOT NULL,
  to_state   text NOT NULL,
  by         text NOT NULL,
  at         timestamptz NOT NULL DEFAULT now()
);

-- Every state change must follow an edge, and is recorded. The actor comes from `SET LOCAL sbrain.actor`.
CREATE FUNCTION cases_check_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.state IS DISTINCT FROM OLD.state THEN
    IF NOT EXISTS (SELECT 1 FROM case_state_edges WHERE from_state = OLD.state AND to_state = NEW.state) THEN
      RAISE EXCEPTION 'illegal case transition % -> %', OLD.state, NEW.state USING ERRCODE = 'check_violation';
    END IF;
    INSERT INTO case_transitions (case_id, from_state, to_state, by)
    VALUES (NEW.id, OLD.state, NEW.state, coalesce(nullif(current_setting('sbrain.actor', true), ''), 'unknown'));
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER cases_transition BEFORE UPDATE ON cases FOR EACH ROW EXECUTE FUNCTION cases_check_transition();

-- ───────────────────────────── sessions and inter-agent messages (§6.1, §9.2) ─────────────────────────────
CREATE TABLE sessions (                                                      -- one per activation; minted by the gate
  id              uuid PRIMARY KEY DEFAULT uuidv7(),
  tree_id         uuid NOT NULL,
  parent_id       uuid REFERENCES sessions,
  run_id          uuid,
  agent_id        text NOT NULL REFERENCES agents,
  domain          text NOT NULL,
  depth           smallint NOT NULL DEFAULT 0 CHECK (depth BETWEEN 0 AND 3),
  case_id         uuid REFERENCES cases,
  origin_channel  text NOT NULL CHECK (origin_channel IN ('telegram', 'cli', 'web', 'event', 'consult')),
  allowed_actions text[] NOT NULL,                                           -- computed by the gate from the role profile
  token_hash      bytea NOT NULL UNIQUE CHECK (length(token_hash) = 32),     -- sha256(token); the token is never stored
  budget_tokens   bigint NOT NULL CHECK (budget_tokens >= 0),               -- plan-window usage, not dollars (D-104)
  priority        text NOT NULL DEFAULT 'event' CHECK (priority IN ('owner', 'event')),  -- shedding class (D-104)
  expires_at      timestamptz NOT NULL,
  closed_at       timestamptz,
  revoked_at      timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_tree ON sessions (tree_id);

CREATE TABLE agent_messages (
  id           uuid PRIMARY KEY DEFAULT uuidv7(),
  tree_id      uuid NOT NULL,
  corr_id      uuid NOT NULL,
  parent_id    uuid REFERENCES agent_messages,
  kind         text NOT NULL CHECK (kind IN ('consult.request', 'consult.reply', 'mission.brief', 'mission.report',
                                             'note', 'cancel')),
  from_session uuid NOT NULL REFERENCES sessions,
  from_agent   text NOT NULL,
  to_agent     text NOT NULL,
  case_id      uuid REFERENCES cases,
  domain       text NOT NULL,
  hop_path     text[] NOT NULL,
  depth        smallint NOT NULL CHECK (depth BETWEEN 0 AND 3),
  deadline     timestamptz NOT NULL,
  body         jsonb NOT NULL,
  status       text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered', 'timed_out', 'cancelled', 'rejected')),
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- ───────────────────────────── the Action Gateway (§9.2) ─────────────────────────────
CREATE TABLE proposals (
  id          uuid PRIMARY KEY DEFAULT uuidv7(),
  case_id     uuid REFERENCES cases,
  session_id  uuid NOT NULL REFERENCES sessions,
  agent       text NOT NULL,
  what        text NOT NULL CHECK (length(what) BETWEEN 1 AND 200),           -- the 3 card lines
  why         text NOT NULL CHECK (length(why) BETWEEN 1 AND 200),
  recommend   text NOT NULL CHECK (length(recommend) BETWEEN 1 AND 200),
  semantics   text NOT NULL CHECK (semantics IN ('all_or_nothing', 'independent')),
  bundle_hash bytea NOT NULL CHECK (length(bundle_hash) = 32),
  card_text   text NOT NULL,                                                 -- exactly what the owner sees
  rendered_hash bytea NOT NULL CHECK (length(rendered_hash) = 32),           -- sha256(card_text)
  respond_by  timestamptz,                                                   -- copied from the case by the gate
  thread_key  text,
  status      text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'partially_approved', 'rejected',
                'expired', 'superseded', 'invalidated')),
  supersedes  uuid REFERENCES proposals,
  dedup_key   bytea NOT NULL,                                                -- sha256(case_id || revision || agent)
  expires_at  timestamptz NOT NULL,                                          -- pending TTL (§9.5)
  decided_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX one_pending_per_case_rev ON proposals (dedup_key) WHERE status = 'pending';

CREATE TABLE actions (
  id             uuid PRIMARY KEY DEFAULT uuidv7(),
  proposal_id    uuid REFERENCES proposals,
  session_id     uuid NOT NULL REFERENCES sessions,
  type           text NOT NULL,
  type_version   int NOT NULL CHECK (type_version >= 1),
  tier           text NOT NULL CHECK (tier IN ('R0', 'R1', 'R2', 'R3')),
  params         jsonb NOT NULL,                                             -- canonical (RFC 8785)
  derived        jsonb NOT NULL,                                             -- recipients, urls, mentions, commitments
  domain         text NOT NULL,
  policy_rev     text NOT NULL,
  seq            smallint NOT NULL CHECK (seq >= 0),
  action_hash    bytea NOT NULL CHECK (length(action_hash) = 32),
  decision       text NOT NULL CHECK (decision IN ('allow', 'needs_approval', 'needs_step_up', 'deny')),
  decision_trace jsonb NOT NULL,
  status         text NOT NULL CHECK (status IN ('proposed', 'denied', 'awaiting_approval', 'approved', 'executing',
                   'succeeded', 'failed', 'unknown', 'cancelled', 'expired', 'invalidated')),
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (proposal_id, seq)
);

CREATE TABLE approvals (
  id                  uuid PRIMARY KEY DEFAULT uuidv7(),
  proposal_id         uuid NOT NULL REFERENCES proposals,
  bundle_hash         bytea NOT NULL CHECK (length(bundle_hash) = 32),
  approved_action_ids uuid[] NOT NULL CHECK (cardinality(approved_action_ids) >= 1),
  rendered_hash       bytea NOT NULL CHECK (length(rendered_hash) = 32),     -- hash of the exact card text approved
  channel             text NOT NULL CHECK (channel IN ('telegram', 'cli', 'web')),
  channel_ref         text,                                                  -- telegram message id, ssh session id
  decided_at          timestamptz NOT NULL DEFAULT now(),
  expires_at          timestamptz NOT NULL,
  revoked_at          timestamptz,
  CHECK (expires_at > decided_at)
);
CREATE UNIQUE INDEX one_approval_per_proposal ON approvals (proposal_id) WHERE revoked_at IS NULL;

CREATE TABLE approval_uses (                                                 -- single use PER ACTION
  approval_id uuid NOT NULL REFERENCES approvals,
  action_id   uuid NOT NULL UNIQUE REFERENCES actions,
  consumed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (approval_id, action_id)
);

CREATE TABLE executions (                                                    -- outbox + idempotency anchor
  action_id          uuid PRIMARY KEY REFERENCES actions,
  authorization_kind text NOT NULL CHECK (authorization_kind IN ('approval', 'grant', 'builtin')),
  authorization_id   uuid,
  idem_key           bytea NOT NULL UNIQUE CHECK (length(idem_key) = 32),    -- sha256(action_hash || authorization_id)
  status             text NOT NULL CHECK (status IN ('queued', 'executing', 'succeeded', 'failed', 'unknown')),
  external_ref       text,
  result             jsonb,
  error              text,
  queued_at          timestamptz NOT NULL DEFAULT now(),
  started_at         timestamptz,
  finished_at        timestamptz,
  CHECK ((authorization_kind = 'builtin') = (authorization_id IS NULL))
);
CREATE INDEX executions_queued ON executions (queued_at) WHERE status = 'queued';

-- Local sink for the `chat.send` sim executor: what would have been sent (M0 demo, replay tests).
CREATE TABLE sim_outbox (
  id         uuid PRIMARY KEY DEFAULT uuidv7(),
  idem_key   bytea NOT NULL UNIQUE,
  channel    text NOT NULL,
  thread_key text,
  text       text NOT NULL,
  sent_at    timestamptz NOT NULL DEFAULT now()
);

-- Recipients the owner has addressed (owner outbound seen by orch, or a send that succeeded). A recipient not
-- listed here is new, and a first message to it needs a strong confirmation (SECURITY.md §9.1 floors).
CREATE TABLE known_recipients (
  recipient text PRIMARY KEY,
  via       text NOT NULL CHECK (via IN ('owner_outbound', 'approved_send', 'seed')),
  first_at  timestamptz NOT NULL DEFAULT now()
);

-- ───────────────────────────── commitments (R0 `commitment.record`; full model in M2, §8.3) ─────────────────────────────
CREATE TABLE commitments (
  id              uuid PRIMARY KEY DEFAULT uuidv7(),
  side            text NOT NULL CHECK (side IN ('me', 'them')),
  counterparty_id uuid REFERENCES entities,
  text            text NOT NULL CHECK (length(text) BETWEEN 1 AND 500),
  due_at          timestamptz,
  dated           boolean NOT NULL,
  status          text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'dropped', 'overdue')),
  followup_at     timestamptz,
  thread_key      text,
  case_id         uuid REFERENCES cases,
  source_event    uuid REFERENCES events,
  domain          text NOT NULL,
  idem_key        bytea UNIQUE,                                              -- set when written by the executor
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (dated = (due_at IS NOT NULL))
);

-- ───────────────────────────── control, attention, observability ─────────────────────────────
CREATE TABLE system_flags (
  key        text PRIMARY KEY,
  value      jsonb NOT NULL,
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO system_flags (key, value, updated_by) VALUES ('halt', '{"level": "none"}', 'seed');

CREATE TABLE owner_settings (                                                -- attention keys only (allowlist in code)
  key               text PRIMARY KEY,
  value             jsonb NOT NULL,
  updated_by_action uuid REFERENCES actions,
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE notifications (
  id              uuid PRIMARY KEY DEFAULT uuidv7(),
  proposal_id     uuid REFERENCES proposals,
  kind            text NOT NULL,
  tier            text NOT NULL CHECK (tier IN ('interrupt', 'decide', 'brief', 'silent')),  -- decided by the notifier
  delivery        text NOT NULL,
  deliver_at      timestamptz,
  delivered_at    timestamptz,
  telegram_msg_id bigint,
  topic           text,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE runs (                                                          -- every activation (§13.1)
  id                uuid PRIMARY KEY DEFAULT uuidv7(),
  session_id        uuid REFERENCES sessions,
  agent_id          text NOT NULL,
  runtime           text NOT NULL,
  engine            text,
  trigger_kind      text NOT NULL,
  trigger_ref       uuid NOT NULL,
  tree_id           uuid NOT NULL,
  parent_run        uuid REFERENCES runs,
  mode              text,
  model             text,
  prompt_bundle_sha text NOT NULL,
  context_manifest  jsonb NOT NULL,
  status            text NOT NULL CHECK (status IN ('queued', 'running', 'ok', 'failed', 'cancelled', 'timed_out')),
  attempt           smallint NOT NULL DEFAULT 0,
  tokens            jsonb,
  output            jsonb,
  error             text,
  started_at        timestamptz NOT NULL DEFAULT now(),
  ended_at          timestamptz
);
CREATE UNIQUE INDEX one_live_run ON runs (agent_id, trigger_kind, trigger_ref) WHERE status IN ('queued', 'running', 'ok');

CREATE TABLE ledger (                                                        -- metering proxy (§9.10, D-104)
  id         uuid PRIMARY KEY DEFAULT uuidv7(),
  session_id uuid REFERENCES sessions,
  run_id     uuid REFERENCES runs,
  provider   text NOT NULL,
  model      text,
  kind       text NOT NULL CHECK (kind IN ('reserve', 'settle', 'release')),
  tokens     bigint NOT NULL CHECK (tokens >= 0),                           -- weighted plan units (llmproxy/usage.ts)
  usage      jsonb,                                                          -- raw provider usage fields
  incomplete boolean NOT NULL DEFAULT false,                                 -- stream ended without final usage
  status     int,                                                            -- upstream HTTP status
  at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ledger_session ON ledger (session_id);
CREATE INDEX ledger_at ON ledger (at);

-- Latest plan-window signal per window, from the `anthropic-ratelimit-unified-*` response headers (spike S02).
CREATE TABLE plan_windows (
  provider       text NOT NULL,
  window_name    text NOT NULL,                                              -- '5h', '7d', 'overall'
  status         text,                                                       -- 'allowed', 'allowed_warning', 'rejected', ...
  utilization    real CHECK (utilization >= 0),
  resets_at      timestamptz,
  representative boolean NOT NULL DEFAULT false,                             -- the window that currently binds
  observed_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, window_name)
);

-- ───────────────────────────── audit log: append-only, hash-chained (§9.12) ─────────────────────────────
-- The trigger takes an advisory lock, then assigns seq and reads the head, so the chain order equals the seq order
-- and cannot fork under concurrent writers (the lock is held to commit). Rows carry ids and hashes, not content.
CREATE SEQUENCE audit_seq AS bigint;
CREATE TABLE audit_log (
  seq          bigint PRIMARY KEY,
  at           timestamptz NOT NULL,
  actor        text NOT NULL,
  session_id   uuid,
  event        text NOT NULL,
  ref          uuid,
  payload_hash bytea,
  payload      jsonb,
  prev_hash    bytea NOT NULL CHECK (length(prev_hash) = 32),
  hash         bytea NOT NULL CHECK (length(hash) = 32)
);

-- The hashed preimage. Times are hashed as integer microseconds since the epoch so verification does not depend
-- on the session time zone; jsonb text output is deterministic for a given value.
CREATE FUNCTION audit_row_hash(prev bytea, seq bigint, at timestamptz, actor text, session_id uuid, event text,
                               ref uuid, payload_hash bytea, payload jsonb) RETURNS bytea
  LANGUAGE sql STABLE PARALLEL SAFE
  RETURN sha256(prev || convert_to(jsonb_build_object(
    'seq', seq, 'at_us', (extract(epoch FROM at) * 1000000)::bigint, 'actor', actor, 'session_id', session_id,
    'event', event, 'ref', ref, 'payload_hash', encode(payload_hash, 'hex'), 'payload', payload)::text, 'UTF8'));

CREATE FUNCTION audit_chain() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE prev bytea;
BEGIN
  PERFORM pg_advisory_xact_lock(1885431140);                                 -- 'paud'
  NEW.seq := nextval('audit_seq');
  NEW.at := clock_timestamp();
  SELECT a.hash INTO prev FROM audit_log a ORDER BY a.seq DESC LIMIT 1;
  NEW.prev_hash := coalesce(prev, '\x0000000000000000000000000000000000000000000000000000000000000000'::bytea);
  NEW.hash := audit_row_hash(NEW.prev_hash, NEW.seq, NEW.at, NEW.actor, NEW.session_id, NEW.event, NEW.ref,
                             NEW.payload_hash, NEW.payload);
  RETURN NEW;
END $$;
CREATE TRIGGER audit_chain BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION audit_chain();

CREATE FUNCTION audit_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only' USING ERRCODE = 'insufficient_privilege';
END $$;
CREATE TRIGGER audit_no_update BEFORE UPDATE OR DELETE ON audit_log FOR EACH ROW EXECUTE FUNCTION audit_immutable();
CREATE TRIGGER audit_no_truncate BEFORE TRUNCATE ON audit_log FOR EACH STATEMENT EXECUTE FUNCTION audit_immutable();

-- Returns the first seq whose link or hash is wrong, or NULL when the whole chain verifies.
CREATE FUNCTION audit_verify() RETURNS bigint LANGUAGE plpgsql STABLE AS $$
DECLARE r record; prev bytea := '\x0000000000000000000000000000000000000000000000000000000000000000'::bytea;
BEGIN
  FOR r IN SELECT * FROM audit_log ORDER BY seq LOOP
    IF r.prev_hash <> prev OR r.hash <> audit_row_hash(r.prev_hash, r.seq, r.at, r.actor, r.session_id, r.event,
                                                         r.ref, r.payload_hash, r.payload) THEN
      RETURN r.seq;
    END IF;
    prev := r.hash;
  END LOOP;
  RETURN NULL;
END $$;
