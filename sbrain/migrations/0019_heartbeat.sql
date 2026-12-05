-- 0019: the CoS heartbeat and the mission runner (ROADMAP §16 step 2, commit 17; ORGANIZATION §4.2, §4.3; ARCHITECTURE
-- §10.1; D-245; plan A8, A9; as built: D-281). Forward-only; never edit once applied. Expanding: a new table and a
-- nullable column, nothing older code reads or writes changes.
--
-- 1. Every heartbeat tick that was due leaves one row: the deterministic digest it computed (new triaged events, due
-- commitments, cases and proposals waiting on someone), the hash of its standing items (all but the new events), and
-- whether it woke the CoS. An empty digest, or one with no new event whose standing items hash like the last wake's,
-- wakes nothing (no model call). A row that woke the CoS is written in the same transaction as its `cos.heartbeat`
-- job. Instance state, not memory: never exported or imported.
CREATE TABLE heartbeats (
  id         uuid PRIMARY KEY DEFAULT uuidv7(),
  slot       timestamptz NOT NULL UNIQUE,                      -- the tick's time on the injected clock (one row per tick)
  since      timestamptz NOT NULL,                             -- the database time the digest's new events start after
  digest     jsonb NOT NULL CHECK (jsonb_typeof(digest) = 'object'),
  digest_sha bytea NOT NULL CHECK (length(digest_sha) = 32),
  items      int NOT NULL CHECK (items >= 0),                  -- how many items the digest lists (0: empty)
  woke       boolean NOT NULL,
  reason     text NOT NULL CHECK (reason IN ('empty', 'unchanged', 'woke')),
  created_at timestamptz NOT NULL DEFAULT now()                -- database time: the next digest's `since`
);
CREATE INDEX heartbeats_woke ON heartbeats (slot) WHERE woke;

-- 2. A mission's workspace as the runner prepared it ({kind: worktree|scratch, dir, branch, commit}): the report names
-- the branch and the commit the mission started from. Instance state like the rest of `missions` (not exported).
ALTER TABLE missions ADD COLUMN workspace jsonb CHECK (workspace IS NULL OR jsonb_typeof(workspace) = 'object');
