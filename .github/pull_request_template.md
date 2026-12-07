## What & why

## Spec impact
- [ ] No spec change, or the spec docs and a `D-xx` decision are updated in this PR
- [ ] Touches the outbox, executors, halt, hashing, the proxy or migrations → the reliability invariants still hold
      (at most once with an idem key, `unknown` reconciled, halt within 1 s without the DB, export → import round trip,
      every crash point reached) and a maintainer reviews it

## Checks
- [ ] `pnpm typecheck && pnpm lint && pnpm test` pass
- [ ] Synthetic data only; no secrets
