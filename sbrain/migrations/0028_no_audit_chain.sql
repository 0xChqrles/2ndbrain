-- 0028: the audit log has no hash chain and is not append-only (D-323, owner directive 2026-12-07: no security
-- features). Forward-only; never edit once applied. Contracting: it drops `prev_hash` and `hash`, which the previous
-- code reads (`sbrain audit verify|head`, the monitor's daily check, the backup manifest's head), so a code rollback
-- past it needs a database restore (D-257). Rows keep their ids and hashes-only payloads (forget relies on that).
-- `seq` and `at` become column defaults (the trigger used to assign them).

DROP TRIGGER audit_chain ON audit_log;
DROP TRIGGER audit_no_update ON audit_log;
DROP TRIGGER audit_no_truncate ON audit_log;
DROP FUNCTION audit_chain();
DROP FUNCTION audit_immutable();
DROP FUNCTION audit_verify();
DROP FUNCTION audit_row_hash(bytea, bigint, timestamptz, text, uuid, text, uuid, bytea, jsonb);
ALTER TABLE audit_log DROP COLUMN prev_hash, DROP COLUMN hash;
ALTER TABLE audit_log ALTER COLUMN seq SET DEFAULT nextval('audit_seq'), ALTER COLUMN at SET DEFAULT clock_timestamp();
ALTER SEQUENCE audit_seq OWNED BY audit_log.seq;

-- The daily audit-chain check is gone: its dead-man row would otherwise go overdue (alert 1) forever, and its last
-- failed run would hold alert 4 open.
DELETE FROM cron_expectations WHERE job = 'audit_verify';
UPDATE alerts SET resolved_at = now() WHERE resolved_at IS NULL AND key = 'check:audit_verify';
