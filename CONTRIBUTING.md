# Contributing

Thanks for your interest! 2ndbrain is pre-alpha: the architecture is specified, and implementation is under way
(see [`STATUS.md`](STATUS.md) and the GitHub milestones).

## Before you start

- Read [`AGENTS.md`](AGENTS.md). It holds the ground rules for humans and coding agents alike. The spec docs are the
  contract (global § numbering across `ARCHITECTURE.md`, `ORGANIZATION.md`, `MEMORY.md`, `ACTIONS.md`,
  `INTERFACE.md`, `ROADMAP.md`, `DECISIONS.md`).
- Changes that deviate from the spec update the spec and add a decision (`D-xx`) in the same PR.
- Open an issue before large changes.

## Rules that are never negotiable

- Efficiency first: don't add permission checks, approvals, sandboxes or allowlists on security grounds (D-239).
- Every external effect goes through the outbox as a typed, idempotent action, and happens at most once even across
  crashes (`ACTIONS.md` §9.6). Halt must keep working without the DB.
- Stay inside each vendor's terms: no consumer OAuth token in a third-party harness (D-243).
- No real personal or company data in the repo, tests, fixtures or issues (your own instance is another matter).
- Exact dependency pins.
- PRs touching the outbox, hashing, the proxy or migrations get a maintainer review.

## Development

See the "Development" section of the [README](README.md). CI runs typecheck, lint, tests and build on every PR.
