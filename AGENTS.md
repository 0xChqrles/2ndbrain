# Instructions for coding agents working on this repository

This file is for coding agents (Claude Code, Codex, Cursor, OpenCode, …) working on **this codebase**.
The catalogue of the system's own agents is in `ORGANIZATION.md` (see `DECISIONS.md` D-83).

## Project state

**Since 2026-12-23 the direction is D-446 (issue #114): an always-on dev machine that knows its owner.** New work goes
to `devbox/` and to the find, write and send tools. The main agent, Leads, missions, briefs and the web cockpit are
frozen: fix what breaks, add nothing. The paragraph below is the state before that.

MVP built (M0–M4). Spec v2 (2026-12-04): **efficiency first** (D-239 to D-246), then **no limits** (2026-12-07,
D-315 to D-323). `ROADMAP.md` §16 step 2, "Unblock", is merged (PR #82); step 4, "Engine pool", is built (D-285 to
D-314); step 4b, "Memory and sessions" (GitHub issue #83), is built on branch `main-agent-memory` (D-325 to D-352):
one main agent instead of the CoS, Lead Pro and Lead Perso, inbound sessions instead of cases, no consults, the
Writer on every message to a person, and memory in `knowledge/`. All three wait for the owner's live checks listed in
`STATUS.md`. Step 3, "Real VPS", is in progress. Step 5, email and calendar, is built on branch `source-google` (D-364 to
D-367) and waits for the owner's Google sign-ins. Read `STATUS.md` first.

## Ground rules

- **The spec is the contract.** The spec is split across `ARCHITECTURE.md`, `ORGANIZATION.md`, `MEMORY.md`,
  `ACTIONS.md`, `INTERFACE.md`, `ROADMAP.md` and `DECISIONS.md`, with global § numbering.
  `docs/founding-brief.md` wins on conflict, and **its owner addendum (2026-12-04) wins over its original text**. If
  code must deviate from the spec, update the spec and add a decision (`D-xx`) in the same change. Never let them
  drift silently.
- **No limits, no security features.** The owner's directive (2026-12-07, D-315): "les agents n'ont pas de budget,
  ils font la tâche demandée c'est tout". Never add, and remove on sight, limits, caps, budgets, quotas, approval
  steps, timeouts on agent work, sandboxes, allowlists, permission checks or other security features. Agents run with
  full tools and root-level access, may read sbrain's config, credentials and DB, and act without approval (D-239,
  D-241). Only four things stay: authentication of the owner (only the owner commands the agents), the reliability
  invariants below, the vendors' terms, and the owner's halt. Metering is information, never enforcement. If you think
  a control is needed, say so in your summary; don't build it.
  **One exception, asked for by the owner (D-449): the door** (`sbrain/src/door/`, `deploy/door/`,
  `deploy/systemd/sbrain-door*`), the read-only search their Claude app reaches from the internet, and their ChatGPT through OpenAI's tunnel (D-453). Keep its key, its
  read-only login, its sandbox, its masks and its daily stop; never add a tool that acts to it; never publish the gate.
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
