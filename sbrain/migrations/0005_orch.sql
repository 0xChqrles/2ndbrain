-- 0005: the orchestrator (issues #8, #12; docs/m0-runtime.md "Jobs"). Forward-only; never edit once applied.

-- ───────────────────────────── jobs (own queue, no graphile-worker; D-72) ─────────────────────────────
-- A job is claimed with FOR UPDATE SKIP LOCKED and leased for 60 s; a running job whose lease ran out is claimable
-- again (crash recovery, #17). `attempts` is the fencing token: a worker can only finish, retry or extend the lease
-- of the attempt it claimed. job_key collapses *pending* work only; idempotency comes from domain state
-- (event_stages primary key, guarded case transitions, runs). Leases and run_at use the database clock, never the
-- dev sim clock: fast-forwarding the demo must not make every live lease look expired.
CREATE TABLE jobs (
  id           bigserial PRIMARY KEY,
  task         text NOT NULL CHECK (task ~ '^[a-z][a-z0-9_.]{0,63}$'),
  payload      jsonb NOT NULL DEFAULT '{}',
  job_key      text CHECK (job_key IS NULL OR length(job_key) BETWEEN 1 AND 300),
  run_at       timestamptz NOT NULL DEFAULT now(),
  status       text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed')),
  attempts     int NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts int NOT NULL DEFAULT 5 CHECK (max_attempts BETWEEN 1 AND 100),
  lease_until  timestamptz,
  last_error   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'running') = (lease_until IS NOT NULL))
);
CREATE UNIQUE INDEX jobs_pending_key ON jobs (job_key) WHERE status IN ('queued', 'running');
CREATE INDEX jobs_ready ON jobs (run_at) WHERE status = 'queued';
CREATE INDEX jobs_leased ON jobs (lease_until) WHERE status = 'running';

-- Every raw row a connector stores is normalized: the job is enqueued in the connector's own transaction, so a
-- crash can't lose it (connectors keep writing raw_inbound only; the trigger does the rest). Rows stored before
-- this migration are not backfilled: a backfill of real history would send it all through Q-read at once.
CREATE FUNCTION raw_inbound_enqueue_normalize() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO jobs (task, payload, job_key)
  VALUES ('normalize', jsonb_build_object('raw_id', NEW.id), 'raw:' || NEW.id || ':normalize')
  ON CONFLICT (job_key) WHERE status IN ('queued', 'running') DO NOTHING;
  RETURN NEW;
END $$;
CREATE TRIGGER raw_inbound_normalize AFTER INSERT ON raw_inbound
  FOR EACH ROW EXECUTE FUNCTION raw_inbound_enqueue_normalize();

-- ───────────────────────────── cases: the resolved deadline (§7.6) ─────────────────────────────
-- deadline.ts resolves the ask's due text once; the card, respond_by and commitment.record all read it from here.
ALTER TABLE cases ADD COLUMN deadline timestamptz;
ALTER TABLE cases ADD COLUMN deadline_text text CHECK (deadline_text IS NULL OR length(deadline_text) <= 200);

-- One decision-side notification per proposal and kind (the notify job may run twice).
CREATE UNIQUE INDEX notifications_one_per_proposal ON notifications (proposal_id, kind) WHERE proposal_id IS NOT NULL;

CREATE INDEX events_raw ON events (raw_id);
CREATE INDEX proposals_case ON proposals (case_id, created_at);
CREATE INDEX entities_kind ON entities (kind) WHERE merged_into IS NULL;

-- ───────────────────────────── sim clock (dev only; `sbrain sim clock`) ─────────────────────────────
-- A single row: the offset added to the wall clock in dev, so the demo can fast-forward to a decision window.
CREATE TABLE sim_clock (
  id         boolean PRIMARY KEY DEFAULT true CHECK (id),
  offset_ms  bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);
