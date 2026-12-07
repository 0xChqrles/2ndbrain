-- 0020: missions that cannot end on their own (ROADMAP §16 step 2, review of commit 17; ARCHITECTURE §10.1; D-282).
-- Forward-only; never edit once applied. Expanding: one more status value and an index; older code never writes the
-- value (it fails a `mission.report` job on such a row as permanent).
--
-- 1. `unreviewed`: the mission ended and reported, but the agent that owns it never reviewed the report (its session
-- failed or was interrupted, or its job ran out of attempts, for example a Project Lead whose project has no repo).
-- The owner is told in the mission's topic; the report stays in `missions.report`. Before this, such a mission was
-- set `done` as if it had been reviewed.
ALTER TABLE missions DROP CONSTRAINT missions_status_check;
ALTER TABLE missions ADD CONSTRAINT missions_status_check CHECK (status IN ('queued', 'running', 'awaiting_owner', 'reviewing',
  'unreviewed', 'done', 'failed', 'cancelled'));

-- 2. The minute sweep (orch/missions.ts missionSweep) looks up the jobs of open missions by key, in every state: a
-- mission whose `mission.run` (or `mission.report`) job ended without ending it is failed (or marked unreviewed).
CREATE INDEX jobs_mission_key ON jobs (job_key) WHERE task IN ('mission.run', 'mission.report');
