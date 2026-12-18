-- 0053: a knowledge file's section of any length is indexed (DECISIONS.md D-436; MEMORY §8.6). A line of knowledge/ ends
-- with its citation list (` · evidence <uuid> …`), and a synthesis cites thousands of records: on the owner's memory
-- sections reach megabytes, mostly ids, and Postgres refuses a tsvector over 1 MB ("string is too long for tsvector",
-- 54000), so the reindex of every file failed with the one section. The search vector of `knowledge_files` becomes
-- `knowledge_tsv(text)`: the text without its UUIDs (record ids are not words anyone searches for; memory_get and the
-- explorer find a citation by the stored text, which stays whole), through `text_tsv` (0046), which keeps the longest
-- prefix that fits when even that is too long.
-- Forward-only; never edit once applied. Widening only: every row the previous expression accepted is accepted, and the
-- older code writes `text` as before, so a code rollback needs no restore. A vector loses the ids' fragments (a search
-- for a UUID no longer finds a file section). Rewrites `knowledge_files` (an instance cache) in one pass. The temporary
-- copy orch/rebuild-eval.ts makes (LIKE … INCLUDING ALL) takes the new expression. Names are schema-qualified: a
-- restore runs with an empty search_path.
CREATE FUNCTION public.knowledge_tsv(t text) RETURNS tsvector LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  -- A run of ids (a list) becomes one space.
  SELECT public.text_tsv(pg_catalog.regexp_replace(t,
    '(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12} ?)+', ' ', 'gi'))
$$;

ALTER TABLE public.knowledge_files ALTER COLUMN tsv SET EXPRESSION AS (public.knowledge_tsv(text));
