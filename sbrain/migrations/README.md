# Migrations

Numbered, forward-only SQL files (`NNNN_snake_name.sql`, contiguous from `0001`), applied by `sbrain migrate`
(`src/core/migrate.ts`) in order, one transaction each, under an advisory lock. Each applied file is recorded in
`schema_migrations` with the SHA-256 of its text; editing an applied file makes the next run fail. Schema
changes follow expand/contract (ARCHITECTURE.md §13.4) where they can. A contracting migration (one that drops or
narrows what the previous code writes, like 0014, 0017 and 0022) says so in its header; `deploy/deploy.sh` stops serve before every
migrate, and a code rollback past such a migration needs a database restore (D-257). Statements that cannot run inside a transaction
(`CREATE INDEX CONCURRENTLY`) are not supported yet.
