-- The door's database login (D-449): peer login over the local socket, SELECT on what its three tools read, nothing else.
-- Run as postgres by deploy/door/install.sh at every deploy (a restore drops grants). -v db=<database> -v owner=<owner role>
\set ON_ERROR_STOP 1
SELECT 'CREATE ROLE sbrain_door' WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sbrain_door') \gexec
BEGIN;
ALTER ROLE sbrain_door LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD NULL CONNECTION LIMIT 6;
ALTER ROLE sbrain_door SET default_transaction_read_only = on;
ALTER ROLE sbrain_door SET statement_timeout = '60s';
ALTER ROLE sbrain_door SET temp_file_limit = '1GB';
-- What PUBLIC may do by default and a taken-over door could fill the disk with: temporary tables and large objects.
REVOKE TEMPORARY ON DATABASE :"db" FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION pg_catalog.lo_create(oid), pg_catalog.lo_creat(integer), pg_catalog.lo_from_bytea(oid, bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pg_catalog.lo_create(oid), pg_catalog.lo_creat(integer), pg_catalog.lo_from_bytea(oid, bytea) TO :"owner";
DROP OWNED BY sbrain_door;
GRANT SELECT ON public.door_owner_zone TO sbrain_door;
GRANT SELECT (id, raw_id, source_id, domain, direction, object_key, object_version, occurred_at, thread_key, author_id, text, origin,
  erased_at, permalink, tsv) ON public.events TO sbrain_door;
GRANT SELECT (event_id, stage, result) ON public.event_stages TO sbrain_door;
GRANT SELECT (id, connector, domain, status) ON public.sources TO sbrain_door;
GRANT SELECT (id, kind, name, attrs, merged_into) ON public.entities TO sbrain_door;
GRANT SELECT (entity_id, alias_kind, value) ON public.entity_aliases TO sbrain_door;
GRANT SELECT (id, raw_id, ordinal, name, mime, size, status, sha256) ON public.attachments TO sbrain_door;
GRANT SELECT (path, section, heading, text, commit, changed_at) ON public.knowledge_files TO sbrain_door;
COMMIT;
