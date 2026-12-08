-- 0037: messages and knowledge/ files in memory_search (DECISIONS.md D-336; plan step 4b commit 8, S1–S3, F10).
-- Forward-only; never edit once applied. Widening only (nothing the previous code writes is refused), so a code
-- rollback needs no restore.
--   1. `messages`: no length check, and the search vector covers the whole text (D-319 missed both: a long turn's end
--      was never found). Same as `events.tsv`.
--   2. `knowledge_files`: the sections of the files in `knowledge/` at HEAD, split at `##` headings by code
--      (orch/knowledge.ts reindex), for memory_search. An instance cache, rebuilt from the repository: not exported,
--      not counted by the backup. `knowledge_index` holds the commit it was built from (one row).

ALTER TABLE messages DROP CONSTRAINT messages_text_check,
  ADD CONSTRAINT messages_text_check CHECK (length(text) >= 1);
ALTER TABLE messages ALTER COLUMN tsv SET EXPRESSION AS (to_tsvector('simple', unaccent_imm(text)));

CREATE TABLE knowledge_files (
  path       text NOT NULL,                       -- relative to the repository root
  section    int NOT NULL CHECK (section >= 0),   -- 0: the text before the first `##` heading
  heading    text,                                -- the `##` line's title; null for section 0
  text       text NOT NULL,                       -- the section, heading line included
  entity_id  uuid,                                -- a person's file: its `sbrain-entity: <uuid>` first line (no FK: a cache)
  scope      text NOT NULL CHECK (scope_valid(scope)),  -- `project:<slug>` under projects/<slug>/, else `main`
  commit     text NOT NULL CHECK (commit ~ '^[0-9a-f]{40,64}$'),  -- the HEAD it was read at
  changed_at timestamptz NOT NULL,                -- that commit's time
  tsv        tsvector GENERATED ALWAYS AS (to_tsvector('simple', unaccent_imm(text))) STORED,
  PRIMARY KEY (path, section)
);
CREATE INDEX knowledge_files_tsv ON knowledge_files USING gin (tsv);
CREATE INDEX knowledge_files_entity ON knowledge_files (entity_id) WHERE entity_id IS NOT NULL;

CREATE TABLE knowledge_index (
  id   boolean PRIMARY KEY DEFAULT true CHECK (id),
  head text NOT NULL,
  at   timestamptz NOT NULL DEFAULT now()
);
