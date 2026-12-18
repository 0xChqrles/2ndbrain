# src/core

Shared library code, imported by several units. Anything here is reachable from whichever unit imports it,
so the dependency-boundary test follows imports through `core/` too: a module that imports `postgres`
(`db.ts`, `migrate.ts`) must never be imported by `src/runner`, and nothing here may import an AI or provider SDK.

| Module | What |
|---|---|
| `hash.ts` | RFC 8785 canonical JSON + `action_hash`, `bundle_hash`, `idem_key` (`autoIdemKey`) |
| `config.ts` | instance config and systemd credentials (stub) |
| `db.ts` | per-role postgres.js pool (stub) |
| `migrate.ts` | forward-only migration runner |
| `protocol.ts` | zod inter-agent and step schemas: QReadOutput (+ `qreadSchemaFor`), ContentSpec, WriterOutput |
| `clock.ts` | `now()`: wall clock or the dev sim offset (`OffsetClock`, `parseOffset`); pure, no DB |
| `log.ts` | JSON-lines logger (placeholder for pino) |
| `entry.ts` | entrypoint type and unit list |
| `evidence.ts` | long citation lists (D-436): the curator's compact view and its lossless expansion, memory_get's compact form |
