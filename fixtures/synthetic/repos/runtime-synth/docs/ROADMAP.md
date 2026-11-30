# runtime-synth roadmap (synthetic)

## Next: the demo (week of 30 Nov 2026)

- **New scheduling strategy: `priority`.** Highest `Job.priority` runs first; FIFO among equal priorities. It uses
  the `priority` field jobs already carry, so it needs no `Job` change (ADR-002). Wanted for the demo by Alex (PM).
  Status: planned, not started.

## Later

- Deadline-aware strategy (SLA jobs first). Needs a `deadline` field on `Job` first.
- Weighted fair share across tenants. Needs per-tenant weights in the scheduler config.
- A performance benchmark for strategies (none exists yet).
