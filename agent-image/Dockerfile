# sbrain-agent: the image Claude Code sessions run in (Project Leads now, task agents from P2). Recipe from spike S01.
#   docker build -t sbrain-agent:dev agent-image
# The CLI is the unmodified native `claude` binary pinned through the Agent SDK's platform package (CLI 2.1.332, the
# version S01 and S02 inventoried); bump both together and re-run the S01 contract checks. Installed with
# --ignore-scripts (AGENTS.md). The harness launcher (sbrain/src/harness/claude.ts) adds the runtime flags:
# --read-only, tmpfs /tmp and /session, --cap-drop ALL, no-new-privileges, pids and memory limits, the repo at /repo:ro.

# node:24.22.3-bookworm-slim (multi-arch index digest, pulled 2026-11-29)
FROM node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530

# ripgrep is bundled with the CLI (Grep works on a read-only rootfs, S01 claim 12); nothing else is installed.
WORKDIR /opt/claude
COPY claude/package.json claude/package-lock.json claude/.npmrc ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force \
 && arch="$(dpkg --print-architecture | sed 's/amd64/x64/')" \
 && ln -s "/opt/claude/node_modules/@anthropic-ai/claude-agent-sdk-linux-${arch}/claude" /usr/local/bin/claude \
 && claude --version

# Unprivileged user; HOME and CLAUDE_CONFIG_DIR live on the /session tmpfs the launcher mounts.
RUN useradd --uid 10001 --user-group --no-create-home --home-dir /session sbrain-agent
USER 10001:10001
WORKDIR /repo
CMD ["claude", "--version"]
