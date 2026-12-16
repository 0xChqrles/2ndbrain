-- The dated view of a situation (issue #105, D-422; MEMORY.md §8.6): gate/state.ts reads each source's last record as
-- of a date on every owner turn. Without this index that is a scan of `events` per source. Widening only: no row
-- changes, and older code neither needs nor notices it, so a code rollback needs no restore.
CREATE INDEX events_source_time ON events (source_id, occurred_at DESC);

-- What was forgotten, by id (gate/forget.ts): a pinned file that still cites one is not evidence any more.
CREATE INDEX audit_log_forgotten ON audit_log (seq) WHERE event = 'memory.forget';
