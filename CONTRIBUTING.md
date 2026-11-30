# Contributing

Thanks for your interest! 2ndbrain is pre-alpha: the architecture is specified, and implementation is under way
(see [`STATUS.md`](STATUS.md) and the GitHub milestones).

## Before you start

- Read [`AGENTS.md`](AGENTS.md). It holds the ground rules for humans and coding agents alike. The spec docs are the
  contract (global § numbering across `ARCHITECTURE.md`, `ORGANIZATION.md`, `MEMORY.md`, `SECURITY.md`,
  `INTERFACE.md`, `ROADMAP.md`, `DECISIONS.md`).
- Changes that deviate from the spec update the spec and add a decision (`D-xx`) in the same PR.
- Open an issue before large changes.

## Rules that are never negotiable

- Claude Code sessions get no access to sbrain's credentials, config or DB. Every side effect goes through the gate
  as a typed action and needs an approval or an explicit standing grant (D-113).
- No real personal or company data in the repo, tests, fixtures or issues (your own instance is another matter).
- No third-party skills, plugins or MCP servers in the control plane. Connectors and executors are contributed as
  reviewed code.
- Exact dependency pins, `--ignore-scripts`. New dependencies in TCB processes need a decision entry.
- PRs touching `sbrain/src/gate`, `sbrain/src/llmproxy`, policy, hashing or migrations get the `security-critical` label
  and a maintainer review.

## Development

See the "Development" section of the [README](README.md). CI runs typecheck, lint, tests (including the
dependency-boundary test) and build on every PR.
