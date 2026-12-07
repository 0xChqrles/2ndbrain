-- 0022: the engine pool's lanes in the schema (ROADMAP §16 step 4, plan commit 2; ARCHITECTURE §12; plan L1, L2, L9,
-- L11, L12; as built: D-287). Forward-only; never edit once applied.
--
-- Contracting (D-257): plan_windows is dropped and recreated with the key (lane, account, window_name), and the code
-- before this migration writes it ON CONFLICT (provider, window_name), so an older serve's proxy fails every plan
-- observation on this schema (logged and ignored, but shedding then reads nothing). Deploy: stop `sbrain serve` before
-- migrating (deploy.sh does); a code rollback past 0022 needs a database restore. Every other change is expanding: new
-- nullable columns with no writer in the older code.

-- 1. Lane names (plan L1, ARCHITECTURE §12.1): a closed set, so a misspelt lane fails at the write instead of being
-- invisible to the picker. A new lane is one `ALTER DOMAIN lane_name ... CHECK` in a migration.
CREATE DOMAIN lane_name AS text CHECK (VALUE IN ('claude-a', 'claude-b', 'claude-api', 'codex', 'gemini-api'));

-- 2. plan_windows (L2): the latest provider signal per lane, account and window, a cache rebuilt from the next response
-- headers (Claude) or the next rate-limit poll (Codex). It is not exported, not backed up as a counted table, so it is
-- dropped and recreated rather than migrated. `account` is a config label (`a`, `b`, a codex home name), never an email
-- or an id. Window names: '5h' and '7d' for both vendors (Codex windows mapped by duration), 'overall' for Claude's
-- top-level unified status.
DROP TABLE plan_windows;
CREATE TABLE plan_windows (
  lane           lane_name NOT NULL,
  account        text NOT NULL CHECK (length(account) BETWEEN 1 AND 64),
  provider       text NOT NULL,                                              -- 'anthropic', 'openai', 'google'
  window_name    text NOT NULL,                                              -- '5h', '7d', 'overall'
  status         text,                                                       -- 'allowed', 'allowed_warning', 'rejected', ...
  utilization    real CHECK (utilization >= 0),                              -- 0..1
  resets_at      timestamptz,
  representative boolean NOT NULL DEFAULT false,                             -- the window that currently binds
  observed_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (lane, account, window_name)
);

-- 3. ledger (L11): which lane and account served the call, and its cost in micro-dollars on the API lanes (null on
-- the plans, where the unit is the weighted token). Older rows keep null: they were all plan A's or Gemini's.
ALTER TABLE ledger ADD COLUMN lane lane_name;
ALTER TABLE ledger ADD COLUMN account text CHECK (account IS NULL OR length(account) BETWEEN 1 AND 64);
ALTER TABLE ledger ADD COLUMN usd_micros bigint CHECK (usd_micros IS NULL OR usd_micros >= 0);

-- 4. sessions (L8): the lane picked when the session was opened; the proxy admits and sheds by it. Null: picked
-- before the pool, or a session that makes no model call.
ALTER TABLE sessions ADD COLUMN lane lane_name;

-- 5. threads (L9): the lane the conversation's engine session lives on (its transcript is resumed only there). A cache
-- of this host like engine_session_id: never exported (gate/portability.ts strips it) or imported.
ALTER TABLE threads ADD COLUMN engine_lane lane_name;

-- 6. missions (M2): the engine, lane and model pinned when the mission starts running, so a resume or a report knows
-- where it ran. Null while queued.
ALTER TABLE missions ADD COLUMN engine text CHECK (engine IS NULL OR engine IN ('claude', 'codex'));
ALTER TABLE missions ADD COLUMN lane lane_name;
ALTER TABLE missions ADD COLUMN model text;

-- runs.engine, runs.model and runs.tokens exist since 0002 (L12): runs.engine will hold the lane that served the run.
