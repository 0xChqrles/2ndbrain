-- 0054: attachments the owner chose not to download, by kind (DECISIONS.md D-443; ARCHITECTURE §7.1 "Attachments").
-- A source's `scope.attachments_skip_kinds` lists MIME top-level types ("video", "audio"): a file of such a type is
-- never downloaded and its row is written with the new status `skipped_kind` (no sha256, the name, MIME type, declared
-- size and link kept). `sbrain source drop-files` turns the source's stored rows of a kind into the same status once
-- their files are removed.
-- Forward-only; never edit once applied. Widening only: every row the previous check accepted is accepted, and the
-- older code never writes the new status, so a code rollback needs no restore (the older readers show the status as
-- text, and treat it as not stored). Names are schema-qualified: a restore runs with an empty search_path.

ALTER TABLE public.attachments DROP CONSTRAINT attachments_status_check;
ALTER TABLE public.attachments ADD CONSTRAINT attachments_status_check
  CHECK (status IN ('stored', 'skipped_too_large', 'skipped_kind', 'failed'));

-- A MIME type's top-level type, lower-case ("Video/MP4" → "video"); null for no type or an empty one. The code's
-- mimeKind (src/core/attachments.ts) is the same rule.
CREATE FUNCTION public.mime_kind(m text) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT NULLIF(pg_catalog.lower(pg_catalog.btrim(pg_catalog.split_part(m, '/', 1))), '')
$$;

-- drop-files reads a source's stored rows of one kind batch after batch, and asks whether another stored row still
-- uses a file (any source, any kind; the forget path asks the same).
CREATE INDEX attachments_kind ON public.attachments (source_id, public.mime_kind(mime)) WHERE status = 'stored';
CREATE INDEX attachments_sha256 ON public.attachments (sha256) WHERE sha256 IS NOT NULL;
