-- 0040: a closed thread leaves a note (DECISIONS.md D-343; plan step 4b commit 14, N3, N4; ARCHITECTURE §5.7, MEMORY §8.1).
-- Forward-only; never edit once applied. Widening only (a new nullable column), so a code rollback needs no restore.
--   threads.note_committed_at  when the thread's note (`notes/<owner-local date>/thread-<id>.md`, or under
--                              `projects/<slug>/` for a Project Lead's thread) was committed to knowledge/ by the `note`
--                              job (orch/notes.ts); null until then, and for a thread with nothing to note (no recap)
-- A fact about this host's knowledge repository, like threads.pack: never exported (gate/portability.ts strips it) or
-- imported.

ALTER TABLE threads ADD COLUMN note_committed_at timestamptz;
