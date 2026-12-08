-- 0038: the frozen pack of a thread (DECISIONS.md D-338; plan step 4b commit 10, P1–P5; ARCHITECTURE §5.3, §5.5).
-- Forward-only; never edit once applied. Widening only (new nullable columns), so a code rollback needs no restore.
--   threads.pack         the frozen part of the context (orch/pack.ts buildPack), built once at the thread's first turn
--                        and passed byte for byte on every turn (`--append-system-prompt-file`, D-338)
--   threads.pack_hash    sha256 of `pack`, hex
--   threads.pack_commit  the knowledge/ commit the pack was read at (null: no repository)
--   threads.pack_items   the ids of what the pack holds (file paths, `path#section`, message ids, `commitment:<id>`, …)
-- A host-local cache like engine_session_id: never exported (gate/portability.ts strips it) or imported; an imported
-- thread builds its pack again at its next turn.

ALTER TABLE threads
  ADD COLUMN pack        text,
  ADD COLUMN pack_hash   text CHECK (pack_hash ~ '^[0-9a-f]{64}$'),
  ADD COLUMN pack_commit text CHECK (pack_commit ~ '^[0-9a-f]{40,64}$'),
  ADD COLUMN pack_items  text[],
  ADD CONSTRAINT threads_pack_whole CHECK ((pack IS NULL) = (pack_hash IS NULL) AND (pack IS NULL) = (pack_items IS NULL));
