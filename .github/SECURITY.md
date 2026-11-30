# Reporting a vulnerability

2ndbrain holds credentials and acts on its owner's behalf, so we take security reports seriously.

- **Do not open a public issue.** Use GitHub's private vulnerability reporting: the **Security** tab, then **Report a
  vulnerability**.
- Include affected version/commit, a description, reproduction steps and impact. Proof-of-concepts must use synthetic
  data only.
- Expect an acknowledgement within 72 hours. Fixes to the trusted core (`sbrain/src/gate`, `sbrain/src/llmproxy`, policy,
  hashing, migrations) are prioritized.

The project's security *architecture* (threat model, Action Gateway, approvals, sandboxing) is documented in
[`SECURITY.md`](../SECURITY.md) at the repository root.
