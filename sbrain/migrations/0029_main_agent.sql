-- 0029: one main agent (issue #83, plan commit 1, A1; as built: D-325). Forward-only; never edit once applied.
-- Contracting: the previous code reads `cos.heartbeat` jobs, the `cos`, `lead:pro` and `lead:perso` topics and those
-- agents' threads; `deploy/deploy.sh` stops serve before it runs, and a code rollback past it needs a database restore
-- (D-257).
--
-- The main agent (`main`, system/agents/main.md) replaces the CoS agent session, Lead Pro and Lead Perso. The `cos` row
-- stays, as the case step's agent (a step since this change; retired with the case pipeline). `lead:pro` and
-- `lead:perso` are retired, not deleted: sessions, runs and claims name them. Their open work moves to `main`: threads,
-- the missions they own, undelivered notifications in their topics and the queued heartbeat jobs. A fresh database (no
-- such agent) gets no `main` row here: serve's boot loads it from its definition, as it does every agent.

-- 1. The main agent's row, before anything points at it. Serve's boot overwrites its definition (orch/agents.ts).
INSERT INTO agents (id, role, runtime, def, def_sha, status)
SELECT 'main', 'main', 'agent',
       '{"id": "main", "role": "main", "scope": null, "runtime": "agent", "workdir": "knowledge", "default_mode": "discuss", "file": "system/agents/main.md"}',
       repeat('0', 64), 'active'
WHERE EXISTS (SELECT 1 FROM agents WHERE id IN ('cos', 'lead:pro', 'lead:perso'))
ON CONFLICT (id) DO NOTHING;

-- 2. Threads move whole. Their engine session is dropped (a cache, never exported): it was recorded with the old
-- charter, so the next turn starts a fresh session seeded with the conversation so far (harness/session.ts).
UPDATE threads SET agent_id = 'main', engine_session_id = NULL, engine_lane = NULL
WHERE agent_id IN ('cos', 'lead:pro', 'lead:perso');

-- 3. Missions report to the main agent; who created them stays as it was.
UPDATE missions SET owner_agent = 'main' WHERE owner_agent IN ('cos', 'lead:pro', 'lead:perso');

-- 4. Notifications not yet delivered go to the Main topic; delivered ones keep where they went.
UPDATE notifications SET topic = 'main' WHERE delivered_at IS NULL AND topic IN ('cos', 'lead:pro', 'lead:perso');

-- 5. Telegram topics: the CoS topic becomes Main (same forum topic, its Telegram title unchanged); the Pro and Perso
-- topics are forgotten (left in the forum for the owner to delete; a message there now reaches the main agent).
UPDATE telegram_topics t SET key = 'main' WHERE t.key = 'cos'
  AND NOT EXISTS (SELECT 1 FROM telegram_topics m WHERE m.chat_id = t.chat_id AND m.key = 'main');
DELETE FROM telegram_topics WHERE key IN ('cos', 'lead:pro', 'lead:perso');

-- 6. Pending heartbeat wakes keep their key (`heartbeat:<id>`) under the new task name.
UPDATE jobs SET task = 'heartbeat', updated_at = now() WHERE task = 'cos.heartbeat' AND status IN ('queued', 'running');

-- 7. The retired agents; the CoS row becomes the case step's (serve's boot writes its definition).
UPDATE agents SET status = 'retired', updated_at = now() WHERE id IN ('lead:pro', 'lead:perso');
UPDATE agents SET role = 'step', runtime = 'step', updated_at = now() WHERE id = 'cos';
