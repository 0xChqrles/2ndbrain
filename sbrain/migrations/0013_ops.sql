-- 0013: operations (M4, issues #33, #35, #36, #37; ARCHITECTURE.md §13.1 "dead-man table", "exactly 4 alerts", §13.4;
-- as built: D-226 to D-235). Forward-only; never edit once applied.

-- Every scheduled ops job records each run here: backup, restore_test, selftest, nightly_live, audit_verify. `ok`
-- false is what alert 4 (and the nightly's alert) looks at. `detail` holds ids, counts, hashes and error names only.
CREATE TABLE system_checks (
  id     bigserial PRIMARY KEY,
  kind   text NOT NULL CHECK (kind ~ '^[a-z][a-z0-9_]{0,31}$'),
  ok     boolean NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}',
  at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX system_checks_kind_at ON system_checks (kind, at DESC);

-- The dead-man table (§13.1). A row is armed by the job's first recorded run (so a laptop that never runs a backup
-- never alerts) or by `sbrain ops arm` on the VPS; from then on, no ok run within `alert_after` is alert 1.
CREATE TABLE cron_expectations (
  job            text PRIMARY KEY CHECK (job ~ '^[a-z][a-z0-9_]{0,31}$'),
  expected_every interval NOT NULL,
  alert_after    interval NOT NULL CHECK (alert_after >= expected_every),
  armed_at       timestamptz NOT NULL DEFAULT now(),
  last_run_at    timestamptz,
  last_ok_at     timestamptz
);

-- The four alerts (§13.1): 1 dead-lettered job or dead-man miss; 2 stale connector; 3 budget halt or freeze;
-- 4 backup, restore-test, selftest, nightly or audit-chain failure. One open row per key (an alert is raised once and
-- stays open while its condition holds); it resolves when the condition clears. Each opening is one notification.
CREATE TABLE alerts (
  id              uuid PRIMARY KEY DEFAULT uuidv7(),
  alert           smallint NOT NULL CHECK (alert BETWEEN 1 AND 4),
  key             text NOT NULL CHECK (length(key) BETWEEN 1 AND 200),
  what            text NOT NULL CHECK (length(what) BETWEEN 1 AND 200),
  opened_at       timestamptz NOT NULL DEFAULT now(),
  last_seen_at    timestamptz NOT NULL DEFAULT now(),
  resolved_at     timestamptz,
  notification_id uuid REFERENCES notifications
);
CREATE UNIQUE INDEX alerts_open_key ON alerts (key) WHERE resolved_at IS NULL;
-- Dead-lettered jobs are told once each: their alert key is `job:<task>:<highest failed job id>`, and the monitor
-- only looks at failed jobs above the highest id already told (system_flags stays the gate's, test/writers.test.ts).
CREATE INDEX alerts_job_keys ON alerts (key) WHERE key LIKE 'job:%';
