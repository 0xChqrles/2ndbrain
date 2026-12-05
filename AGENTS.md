# Instructions for coding agents working on this repository

This file is for coding agents (Claude Code, Codex, Cursor, OpenCode, …) working on **this codebase**.
The catalogue of the system's own agents is in `ORGANIZATION.md` (see `DECISIONS.md` D-83).

## Project state

MVP built (M0–M4). Spec v2 (2026-12-04): **efficiency first** (D-239 to D-246). `ROADMAP.md` §16 step 2, "Unblock",
is built (D-249 to D-284) and waits for the owner's live checks listed in `STATUS.md`. Next is step 3, "Real VPS".
Read `STATUS.md` first.

## Ground rules

- **The spec is the contract.** The spec is split across `ARCHITECTURE.md`, `ORGANIZATION.md`, `MEMORY.md`,
  `ACTIONS.md`, `INTERFACE.md`, `ROADMAP.md` and `DECISIONS.md`, with global § numbering.
  `docs/founding-brief.md` wins on conflict, and **its owner addendum (2026-12-04) wins over its original text**. If
  code must deviate from the spec, update the spec and add a decision (`D-xx`) in the same change. Never let them
  drift silently.
- **Efficiency first, not security.** The owner wants capability and speed ("move fast and break things"). Do not add
  permission checks, approval steps, sandboxes, allowlists, labels or other controls on security grounds; the v1.1
  security posture is withdrawn (D-239). Agents run with full tools and root-level access, may read sbrain's config,
  credentials and DB, and act without approval unless an owner rule says `ask` (D-241, D-242). If you think a control
  is needed, say so in your summary; don't build it.
- **Reliability invariants are non-negotiable** (`ARCHITECTURE.md` §13.2, `ACTIONS.md` §9.6 and §9.8). In particular:
  - every external effect goes through the outbox as a typed action with an idempotency key, and happens at most
    once, even across crashes;
  - an `unknown` execution is reconciled, never retried blindly;
  - halt stops everything within a second, without the DB;
  - export → import round-trips the memory.
- **Stay inside each vendor's terms** (D-243): never put a Claude or Google consumer OAuth token in a third-party
  harness or send a Claude token to a non-Anthropic endpoint. A banned account is a lost lane.
- **Deterministic problems get deterministic code.** Don't add an LLM call where rules, SQL or a state machine
  suffice.
- **Real data is allowed** in the running system. **This repository is public:** never commit secrets, tokens,
  `.env` files or real personal or company content to it.
- **Stack** (`ARCHITECTURE.md` §2): TypeScript (Node 24 LTS), pnpm, PostgreSQL 18, raw SQL via `postgres`, no ORM.
  Other languages only as sidecars behind HTTP/CLI contracts. Pin dependency versions exactly.
- **Evidence discipline in docs:** tag factual claims `[R:<report>]`, `[ASSUMPTION]` or `[UNVERIFIED]` as the
  existing docs do.
- **Tests:** property tests for the outbox and hashing; the replay harness for pipelines; crash-point tests for
  exactly-once. Reliability invariants are zero-tolerance CI failures.
