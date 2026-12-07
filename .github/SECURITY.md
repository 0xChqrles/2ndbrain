# Reporting a vulnerability

2ndbrain holds credentials and acts on its owner's behalf, so we want to hear about bugs that could hurt an owner.

- **Do not open a public issue.** Use GitHub's private vulnerability reporting: the **Security** tab, then **Report a
  vulnerability**.
- Include affected version/commit, a description, reproduction steps and impact. Proof-of-concepts must use synthetic
  data only.
- Expect an acknowledgement within 72 hours. Bugs that break a reliability invariant come first: an external effect
  that can happen twice, an `unknown` execution retried without reconciliation, a halt that does not stop everything
  within a second without the database, or an export that does not import back (`ACTIONS.md` §9.6, §9.8;
  `ARCHITECTURE.md` §13.2). The core for these is the outbox and executors (`sbrain/src/gate`), the halt path
  (`sbrain/src/halt`, `sbrain/src/core`), the metering proxy (`sbrain/src/llmproxy`), hashing and migrations.

The project is efficiency first (`DECISIONS.md` D-239): agents run with full tools and act without approval unless an
owner rule says `ask`, so the design has no permission layer to bypass. How actions, the outbox, halt and the accepted
risks work is documented in [`ACTIONS.md`](../ACTIONS.md) at the repository root (it replaced v1.1's `SECURITY.md`,
archived in `docs/design-history/spec-v1.1/`).
