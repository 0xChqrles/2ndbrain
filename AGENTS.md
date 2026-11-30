# Instructions for coding agents working on this repository

This file is for coding agents (Claude Code, Codex, Cursor, OpenCode, …) working on **this codebase**.
The catalogue of the system's own agents is in `ORGANIZATION.md` (see `DECISIONS.md` D-83).

## Project state

Architecture phase; implementation starts with milestone M0 (`ROADMAP.md` §15.5). Read `STATUS.md` first.

## Ground rules

- **The spec is the contract.** The spec is split across `ARCHITECTURE.md`, `ORGANIZATION.md`, `MEMORY.md`,
  `SECURITY.md`, `INTERFACE.md`, `ROADMAP.md` and `DECISIONS.md`, with global § numbering.
  `docs/founding-brief.md` wins on conflict. If code must deviate from the spec, update the spec and add a decision
  (`D-xx`) in the same change. Never let them drift silently.
- **Security invariants are non-negotiable** (`ARCHITECTURE.md` §13.2, `SECURITY.md` §9 and §14). In particular:
  - Claude Code sessions never get access to sbrain's credentials, config or DB (D-113);
  - every side effect goes through the gate as a typed action;
  - approvals bind to exact hashes and are single-use;
  - no reasoning process has a write path to policy, grants, sources, agent definitions or control flags.
- **Deterministic problems get deterministic code.** Don't add an LLM call where rules, SQL or a state machine
  suffice.
- **No real data.** Use synthetic data and mocked integrations only until `ROADMAP.md` M4 is green and the owner has
  authorized a source. Never commit secrets, tokens, `.env` files or real personal or company content.
- **Stack** (`ARCHITECTURE.md` §2): TypeScript only (Node 24 LTS), pnpm, PostgreSQL 18, raw SQL via `postgres`, no
  ORM.
  - Python only as sidecar containers behind HTTP/CLI contracts.
  - Pin dependencies exactly and install with `--ignore-scripts`.
  - Don't add a dependency without a line in the decision log if it lands in a TCB process. Per `ARCHITECTURE.md`
    §3.2 those are `sbrain-gate`, `sbrain-llmproxy`, `sbrain-egress` (from P2) and PostgreSQL itself (extensions count);
    `sbrain-halt` is TCB-adjacent and stays dependency-free.
- **Evidence discipline in docs:** tag factual claims `[R:<report>]`, `[ASSUMPTION]` or `[UNVERIFIED]` as the
  existing docs do.
- **Tests:** property tests for the policy evaluator and hashing; the replay harness for pipelines. Security
  invariants are zero-tolerance CI failures.
