-- 0004: attachments (D-128, issue #55). Forward-only; never edit once applied.
--
-- One row per file attached to an inbound message version. The row points at the raw_inbound row, not at an event:
-- connectors write raw_inbound and attachments together, before orch exists to turn the raw row into an event.
-- Orch reaches a message's files through events.raw_id → attachments.raw_id, and a re-normalized event finds the
-- same files. The bytes live outside the database, content-addressed at <data dir>/files/<sha256> (D-128), so the
-- same file attached twice (or seen again in an edit) is stored once.

CREATE TABLE attachments (
  id            uuid PRIMARY KEY DEFAULT uuidv7(),
  raw_id        uuid NOT NULL REFERENCES raw_inbound ON DELETE CASCADE,
  source_id     text NOT NULL REFERENCES sources,
  ordinal       int NOT NULL CHECK (ordinal >= 0),                         -- position among the message's files
  file_key      text NOT NULL,                                             -- provider file id: Slack `F…`, Telegram `doc:<id>`
  name          text,
  mime          text,
  size          bigint CHECK (size IS NULL OR size >= 0),                  -- bytes: stored size, else the size the provider declared
  sha256        text CHECK (sha256 IS NULL OR sha256 ~ '^[0-9a-f]{64}$'),
  status        text NOT NULL CHECK (status IN ('stored', 'skipped_too_large', 'failed')),
  original_link text CHECK (original_link IS NULL OR original_link ~ '^https://'),
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (raw_id, ordinal),
  CHECK ((status = 'stored') = (sha256 IS NOT NULL))
);
-- A file seen again (an edited message, the same file re-shared) is not downloaded twice.
CREATE INDEX attachments_file_key ON attachments (source_id, file_key) WHERE status = 'stored';
