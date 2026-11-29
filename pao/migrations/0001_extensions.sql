-- 0001: extensions and the migration ledger (ARCHITECTURE.md §2.2). Forward-only; never edit once applied.
-- PostgreSQL 18 provides uuidv7() natively. pgvector is installed on day 1 and used from P1 if the eval says so.
CREATE EXTENSION IF NOT EXISTS vector;      -- pgvector 0.8.x
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS unaccent;
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- WITHOUT OVERLAPS on uuid columns

CREATE TABLE schema_migrations (
  version    int PRIMARY KEY CHECK (version > 0),
  name       text NOT NULL UNIQUE,
  sha256     text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  applied_at timestamptz NOT NULL DEFAULT now()
);
