-- 0015: actions execute by default (ROADMAP §16 step 2, commit 8; ACTIONS §9.2, §9.6; D-241; as built: D-258).
-- Forward-only; never edit once applied.
--
-- A proposal is approved by the gate at once and its members are queued with `authorization_kind = 'auto'`: no
-- approval row, an idempotency key anchored on the proposal's dedup key (the case revision, or the caller's idem), and
-- the same outbox, at-most-once claim and reconcile path as an approved action. `ask: true` keeps the card and the
-- single-use, hash-bound approval (§9.2). Expanding only: the code before this migration writes nothing it refuses.

-- 1. Grants were never built; `auto` takes their place. An `approval` execution names its approval; `auto` and
-- `builtin` (an internal action the gate ran itself) name none.
ALTER TABLE executions DROP CONSTRAINT executions_authorization_kind_check;
ALTER TABLE executions ADD CONSTRAINT executions_authorization_kind_check
  CHECK (authorization_kind IN ('approval', 'auto', 'builtin'));
DO $$
DECLARE c text;
BEGIN
  -- The unnamed table CHECK of 0002 (`(authorization_kind = 'builtin') = (authorization_id IS NULL)`).
  FOR c IN SELECT conname FROM pg_constraint
           WHERE conrelid = 'executions'::regclass AND contype = 'c'
             AND pg_get_constraintdef(oid) LIKE '%builtin%authorization_id%' LOOP
    EXECUTE format('ALTER TABLE executions DROP CONSTRAINT %I', c);
  END LOOP;
END $$;
ALTER TABLE executions ADD CONSTRAINT executions_authorization_id
  CHECK ((authorization_kind = 'approval') = (authorization_id IS NOT NULL));

-- 2. The dedup slot of a case revision survives auto-approval: a crash re-run of `propose` for the same revision (or
-- the same caller idem) finds the live proposal instead of making a second one. An approved proposal keeps the slot
-- for good (it is the record of what ran); a dead one (invalidated, expired, superseded, rejected) frees it.
DROP INDEX one_pending_per_case_rev;
CREATE UNIQUE INDEX one_live_per_case_rev ON proposals (dedup_key) WHERE status IN ('pending', 'approved');

-- 3. "What was done" (INTERFACE §11 v2): the notification an auto-executed case reply produces once every member has
-- finished, one per proposal (notifications_one_per_proposal).
ALTER TABLE notifications DROP CONSTRAINT notifications_kind;
ALTER TABLE notifications ADD CONSTRAINT notifications_kind CHECK (kind IN (
  'proposal', 'recap', 'claim', 'system', 'consult_late', 'stack', 'collapse', 'brief', 'paused_cases', 'done'));
