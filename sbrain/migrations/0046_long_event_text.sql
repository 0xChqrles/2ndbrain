-- 0046: an event's text of any length can be stored (DECISIONS.md D-361; ARCHITECTURE §7.4). Bear notes (D-360) run
-- to megabytes, and Postgres refuses a tsvector over 1 MB ("string is too long for tsvector", 54000), so the insert of
-- such an event failed and the note was never stored. The search vector of `events` becomes `text_tsv(text)`: the
-- whole text when it is short (the fast path, the same vector as before), else the longest prefix that fits, found by
-- halving. The text itself is always stored whole; only what full-text search indexes of a very long one is shorter.
-- Forward-only; never edit once applied. Widening only: every row the previous expression accepted gets the same vector,
-- and the older code writes `text` as before, so a code rollback needs no restore. Rewrites `events` (one pass).
-- Names are schema-qualified: a restore runs with an empty search_path.
CREATE FUNCTION public.text_tsv(t text) RETURNS tsvector LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE AS $$
DECLARE
  n int := length(coalesce(t, ''));
BEGIN
  -- Under 100,000 characters the vector is far below the limit (at most a few bytes per character).
  IF n <= 100000 THEN
    RETURN pg_catalog.to_tsvector('pg_catalog.simple', public.unaccent_imm(coalesce(t, '')));
  END IF;
  LOOP
    BEGIN
      RETURN pg_catalog.to_tsvector('pg_catalog.simple', public.unaccent_imm(pg_catalog.left(t, n)));
    EXCEPTION WHEN program_limit_exceeded THEN
      n := n / 2;
    END;
  END LOOP;
END $$;

ALTER TABLE events ALTER COLUMN tsv SET EXPRESSION AS (public.text_tsv(text));
