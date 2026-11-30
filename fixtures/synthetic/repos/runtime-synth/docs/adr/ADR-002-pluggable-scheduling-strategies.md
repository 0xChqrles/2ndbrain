# ADR-002: Pluggable scheduling strategies

- **Status:** confirmed
- **Date:** 2026-10-14 (synthetic)
- **Deciders:** the owner (runtime tech lead), Alex (runtime PM), Sam (engineer)

## Context

The first scheduler hard-coded FIFO. Tenants asked for fairness, and the demo roadmap lists more policies
(priority, deadline-aware, weighted). Each new policy meant editing the scheduler core.

## Decision

Scheduling order lives behind one interface, `Strategy` (`scheduler/strategy.ts`): `enqueue`, `dequeue`, `size`.
Strategies register by name in a registry; a `Scheduler` is created with a strategy name. A new strategy is one
class, one `registerStrategy` call and its tests. The scheduler core does not change.

## Consequences

- Adding a strategy is small (about a day with tests) as long as it needs no new job fields.
- A strategy that needs data the job doesn't carry (a deadline, a weight) needs a `Job` change first.
- There is no performance benchmark: a strategy's cost is unmeasured until one exists.
