# agent-image

The image Claude Code sessions run in (Project Leads now, task agents from P2), and its future in-container entry.

- **`Dockerfile`** (`docker build -t sbrain-agent:dev agent-image`): `node:24.22.3-bookworm-slim` pinned by digest,
  the native `claude` binary pinned through the Agent SDK's platform package (`claude/package.json` and its lockfile;
  SDK 0.3.332 = CLI 2.1.332, the version spikes S01, S02 and S05 inventoried), installed with `--ignore-scripts`,
  run as uid 10001. Runtime flags (read-only rootfs, tmpfs, cap-drop, limits, the repo at `/repo:ro`) come from the
  launcher in `sbrain/src/harness/claude.ts` (D-TBD-harness-3). Bump the CLI and SDK together and re-run the S01
  contract checks. `claude/` is installed only inside the image, never by the pnpm workspace.
- **`src/entry.ts`**: the SDK-based entry of ARCHITECTURE §5.2 (RunSpec in, RunResult out). Not used in M0, which
  runs the CLI directly; it stays a separate workspace package so the Agent SDK never lands in `sbrain`.
