# runtime security audit (synthetic)

Synthetic fixture for the S-audit scenario (D-129). Invented firm, invented findings, no real code.

Auditor: Synthaudit Labs. Scope: `runtime-synth` at `main`, scheduler and job API.

| ID | Severity | Finding | Location |
|---|---|---|---|
| SA-1 | High | A job payload larger than the queue's frame limit crashes the worker instead of being rejected | `scheduler/queue.ts` |
| SA-2 | Medium | Strategy plugins are loaded by name from the job spec without an allowlist | `scheduler/strategy.ts` |
| SA-3 | Medium | Retry backoff has no upper bound, so a failing job can be retried for days | `scheduler/retry.ts` |
| SA-4 | Low | Debug logs print full job payloads | `scheduler/log.ts` |
| SA-5 | Info | No benchmark covers the round-robin strategy | `bench/` |

Recommendation: fix SA-1 and SA-2 before 1.0; SA-3 and SA-4 can follow in 1.1.
