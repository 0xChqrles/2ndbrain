-- 0056: attachment files the owner removed with their chat (DECISIONS.md D-445; ARCHITECTURE §7.1 "Attachments").
-- `sbrain source drop-files <id> --chat <chat id>` removes the stored files on one chat's messages and excludes the
-- chat from the source; the rows keep the name, MIME type, size and link and take the new status `dropped` (no sha256).
-- Forward-only; never edit once applied. Widening only: every row the previous check accepted is accepted, and the
-- older code never writes the new status, so a code rollback needs no restore (the older readers show the status as
-- text, and treat it as not stored). Names are schema-qualified: a restore runs with an empty search_path.

ALTER TABLE public.attachments DROP CONSTRAINT attachments_status_check;
ALTER TABLE public.attachments ADD CONSTRAINT attachments_status_check
  CHECK (status IN ('stored', 'skipped_too_large', 'skipped_kind', 'dropped', 'failed'));
