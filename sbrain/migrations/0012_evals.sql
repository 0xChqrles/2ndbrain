-- 0012: eval runs (M4; ARCHITECTURE.md §13.1 DDL, §13.3; as built: D-221 to D-225). Forward-only; never edit once
-- applied.
--
-- `sbrain eval <suite>` stores one row per suite run: the whole report (gates, metrics, per-item outcomes, the LLM
-- mode, the eval's settings and the summed step usage) in `results`, for diffing runs over prompt, model and route
-- changes. `prompt_bundle_sha` is the SHA-256 of the Q-reader's charter, route target and output schema. Cost is in
-- plan tokens (D-104), so `cost_usd` stays NULL for subscription runs; the tokens are in `results.usage`.

CREATE TABLE eval_runs (
  id                uuid PRIMARY KEY DEFAULT uuidv7(),
  suite             text NOT NULL CHECK (suite ~ '^[a-z][a-z0-9_-]{0,39}$'),
  engine            text,
  route             text,
  prompt_bundle_sha text CHECK (prompt_bundle_sha ~ '^[0-9a-f]{64}$'),
  results           jsonb NOT NULL,
  cost_usd          numeric(10,5),
  at                timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX eval_runs_suite_at ON eval_runs (suite, at DESC);
