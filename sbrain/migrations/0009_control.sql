-- 0009: owner controls (M3, issue #31; SECURITY.md §9.5 "Revocation", §9.8; D-71; as built: D-195 to D-199).
-- Forward-only; never edit once applied.

-- Halt → resume → restart (S-halt): a hard halt parks every case that had not reached a card in `halted`; the resume
-- brings them back as `paused`, and the owner restarts or closes each one. A restart re-enters where the case
-- stopped: the Lead consult when it never answered, else the CoS (`paused → drafting` exists since 0002).
INSERT INTO case_state_edges (from_state, to_state) VALUES
  ('halted', 'paused'),
  ('paused', 'awaiting_consult')
ON CONFLICT DO NOTHING;

-- The Telegram lock (`sbrain telegram lock`): while set, nothing is decided from Telegram and cards carry no content.
-- Absent or {"locked": false} means unlocked; only the CLI clears it.
INSERT INTO system_flags (key, value, updated_by) VALUES ('telegram_lock', '{"locked": false}', 'seed')
ON CONFLICT (key) DO NOTHING;

-- Revoked sessions are looked up by tree on `sbrain revoke tree`, and by parent for `sbrain revoke session`.
CREATE INDEX IF NOT EXISTS sessions_tree ON sessions (tree_id);
CREATE INDEX IF NOT EXISTS sessions_parent ON sessions (parent_id) WHERE parent_id IS NOT NULL;
