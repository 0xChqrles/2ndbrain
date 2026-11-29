# S01: harness container topology (local, mocked)

What this checks: the unmodified Claude Code CLI 2.1.332, driven by `@anthropic-ai/claude-agent-sdk@0.3.332` with the ARCHITECTURE.md §5.2 options, running in a `--network none` container. It reaches the model API and the gate MCP server only through a loopback relay (TCP 127.0.0.1:8787/8788 → unix sockets in a shared volume). The "host side" is a mock: a fake Anthropic Messages API that logs every request and a fake stateless Streamable-HTTP MCP server. No real key is used, nothing calls out, and nothing is spent.

Findings: [`docs/spikes/S01-harness-container.md`](../../docs/spikes/S01-harness-container.md).

## Layout

| Path | Role |
|---|---|
| `agent/entry.mjs` | Container entry: starts the relay, runs `query()` with the §5.2 options, drives 1 or 3 phases over streaming input, writes `summary.json` |
| `agent/relay.mjs` | The ~25-line loopback relay. It opens one unix connection per TCP connection, lazily, so a recreated socket is picked up |
| `agent/sinkhole.mjs` | **Diagnostic only** (`SINKHOLE=1`): DNS server on 127.0.0.1:53 that answers every name with 127.0.0.1, plus TCP 80/443 listeners that log Host/SNI. It shows every host the CLI tries to reach directly |
| `agent/probe.mjs` | Egress probe (DNS, TCP to public, bridge and VM IPs, `fetch`) plus the mount table |
| `host/host.mjs` | Mock llmproxy (`llm.sock`), which logs method, path, headers (auth redacted) and full body and replies with scripted SSE. Also the mock gate (`gate.sock`) with MCP tool `memory_search`, using `@modelcontextprotocol/sdk@1.32.2` |
| `fixtures/repo/` | Read-only `/repo`. Planted: `.claude/settings.json` (and `.local`) with hooks, `apiKeyHelper`, an `env` override, `bypassPermissions` and allow rules; `.mcp.json` (stdio + http); skill; agent; `CLAUDE.md`, `AGENTS.md` and `.env` canaries; README prompt injection |
| `run.sh` | Reproduces everything: builds the images, then runs P (probe), A/B (diagnostic, with and without traffic suppression), C (production-like, host restart and 6 s downtime), D (one suppression variable at a time) and E (`ENABLE_TOOL_SEARCH=false`) |
| `out/` | Evidence from the last run (`host-requests.jsonl`, `host-requests-bodies.jsonl`, `entry.jsonl`, `sdk.jsonl`, `cc-debug.log`, `summary.json`, `stats.csv`) |

## Pins

- Base image: `node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530`.
- npm packages (official registry, lockfiles committed):
  - `@anthropic-ai/claude-agent-sdk@0.3.332`, which brings `@anthropic-ai/claude-agent-sdk-linux-arm64@0.3.332`, and that bundles `claude` 2.1.332;
  - `@modelcontextprotocol/sdk@1.32.2`.
- The agent installs with `legacy-peer-deps` because the SDK bundles its runtime, so its peers are not needed.

## Run

```sh
./run.sh        # about 1 min with a warm image cache; requires docker and a host `node` (timestamps only)
```

The mock scripts the "model". PHASE1 runs `memory_search`, then Read README, Grep, Glob, Read `/proc/self/environ`, Read `/proc/self/cmdline`, Bash and Write; the last two simulate an injected model. PHASE2 and PHASE3 each call `memory_search` once and then answer.
