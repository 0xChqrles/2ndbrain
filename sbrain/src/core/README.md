# src/core

Shared library code, imported by several units. Anything here is reachable from whichever unit imports it,
so the dependency-boundary test follows imports through `core/` too: a module that imports `postgres`
(`db.ts`, `migrate.ts`) must never be imported by `src/runner`, and nothing here may import an AI or provider SDK.

| Module | What |
|---|---|
| `hash.ts` | RFC 8785 canonical JSON + `action_hash`, `bundle_hash`, `rendered_hash`, `idem_key` |
| `config.ts` | instance config and systemd credentials (stub) |
| `db.ts` | per-role postgres.js pool (stub) |
| `migrate.ts` | forward-only migration runner |
| `protocol.ts` | zod inter-agent and step schemas: ConsultRequest, QReadOutput (+ `qreadSchemaFor`), ContentSpec, CosCaseOutput, WriterOutput |
| `lexicon.ts` | EN/FR commitment lexicon and weekday check (the draft check's commitment rules, D-148/D-156) |
| `containment.ts` | Writer containment (D-38, SECURITY.md §9.4): `checkContainment` / `checkSinkText`, `formatFlags`, `flagSummary`; the URL/email/@mention extractors the gate registry re-exports; pure |
| `clock.ts` | `now()`: wall clock or the dev sim offset (`OffsetClock`, `parseOffset`); pure, no DB |
| `log.ts` | JSON-lines logger (placeholder for pino) |
| `entry.ts` | entrypoint type and unit list |
