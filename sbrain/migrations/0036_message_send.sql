-- message_send (DECISIONS.md D-334, D-335; plan step 4b commit 7). Expanding: two indexes; serve need not stop first.
--
-- A message to a person carries the Writer draft its text comes from (`params.draft_id`, gate/drafts.ts): message_send
-- looks up the proposal of a draft already sent (a crashed activation's re-run) by it. The outbox tick looks for the
-- sends that ended failed or unknown, to tell the owner once each (orch/inbound.ts sendOutcomes).
CREATE INDEX actions_draft ON actions ((params->>'draft_id')) WHERE params ? 'draft_id';
CREATE INDEX executions_bad ON executions (finished_at) WHERE status IN ('failed', 'unknown');
