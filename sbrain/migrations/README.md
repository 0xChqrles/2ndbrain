# Migrations

Numbered, forward-only SQL files (`NNNN_snake_name.sql`, contiguous from `0001`), applied by `sbrain migrate`
(`src/core/migrate.ts`) in order, one transaction each, under an advisory lock. Each applied file is recorded in
`schema_migrations` with the SHA-256 of its text; editing an applied file makes the next run fail. Schema
changes follow expand/contract (ARCHITECTURE.md §13.4). Statements that cannot run inside a transaction
(`CREATE INDEX CONCURRENTLY`) are not supported yet.
