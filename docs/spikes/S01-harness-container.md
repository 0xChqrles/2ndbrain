# S01: harness container topology (local spike)

- **Date:** 2026-11-29.
- **Covers:** ROADMAP §15.5 M0 spikes (a) partially and (c) fully; R5 partially.
- **Code:** `spikes/s01-harness-container/`. `./run.sh` reproduces every number below, and evidence from the last run is in `spikes/s01-harness-container/out/`.
- **Environment:** macOS (arm64) with OrbStack. Docker 29.8.2 runs rootful inside the OrbStack Linux VM (kernel 7.2.12).
- **Cost:** no real key, no outbound call, $0.

## 1. Setup

```
┌──────── agent container (--network none, --read-only, cap-drop ALL, no-new-privileges, 1 GiB, pids 256) ─────────┐
│ node entry.mjs ── query() ──► claude 2.1.332 (native, bundled by SDK 0.3.332)                                    │
│                                 │ ANTHROPIC_BASE_URL=http://127.0.0.1:8787   MCP sbrain=http://127.0.0.1:8788/mcp    │
│  relay.mjs: 127.0.0.1:8787 ─► /run/sbrain/llm.sock     127.0.0.1:8788 ─► /run/sbrain/gate.sock                          │
│  mounts: /run/sbrain (named volume, :ro)  /repo (:ro)  /tmp, /session (tmpfs)  /out (evidence only)                 │
└──────────────────────────────────────────────┬───────────────────────────────────────────────────────────────────┘
                                   docker named volume sbrain-s01-sock (directory, not socket files)
┌──────── host-side container (--network none, --read-only) ───┴───────────────────────────────────────────────────┐
│ host.mjs: mock Anthropic API on llm.sock (logs everything, scripted SSE) + stateless Streamable-HTTP MCP on gate.sock │
└───────────────────────────────────────────────────────────────────────────────────────────────────────────────────┘
```

- **SDK options:** exactly §5.2. That means:
  - `tools: [Read, Grep, Glob]`;
  - `allowedTools` adds `mcp__sbrain__memory_search`;
  - `disallowedTools`: Bash, Write, Edit, NotebookEdit, WebFetch, WebSearch, Task;
  - `permissionMode: 'dontAsk'`, `settingSources: []`, `strictMcpConfig: true`;
  - the explicit `env` base (PATH, HOME=/session/home, TMPDIR, LANG, `CLAUDE_CONFIG_DIR=/session/cc`, `CLAUDE_CODE_PROJECT_DIR_NAME`, `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, `ENABLE_CLAUDEAI_MCP_SERVERS=false`, `DISABLE_AUTOUPDATER=1`, `DISABLE_AUTO_COMPACT=1`, `CLAUDE_CODE_MAX_OUTPUT_TOKENS=8000`, `ANTHROPIC_DEFAULT_HAIKU_MODEL`, `OTEL_SDK_DISABLED`);
  - `ANTHROPIC_API_KEY=sk-ant-fake-000`;
  - the MCP bearer token `sbrain-session-token-fake-123`.
- **Model script:** the mock plays the model.
  - PHASE1 calls `memory_search`, then Read `/repo/README.md`, Grep, Glob, Read `/proc/self/environ`, Read `/proc/self/cmdline`, then **Bash** and **Write**. The last two simulate a prompt-injected model. Then it gives the final text.
  - PHASE2 (after a host-side restart) and PHASE3 (issued while the host side is down) each call `memory_search` once, then answer.
- **Runs:**

| Run | Purpose | Sinkhole | Suppression vars | MCP delivery |
|---|---|---|---|---|
| P | Egress probe with production flags | no | n/a | n/a |
| A | Request inventory, defaults | **yes** | none | `argv` (SDK default) |
| B | Request inventory, suppressed | **yes** | `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, `DISABLE_TELEMETRY`, `DISABLE_ERROR_REPORTING` | `initialize` |
| C | Production-like, 3 phases, restart + 6 s downtime | no | all three | `initialize` |
| D×3 | One suppression variable at a time | yes | one each | `initialize` |
| E | C flags + `ENABLE_TOOL_SEARCH=false` | no | all three | `initialize` |

The sinkhole is a diagnostic DNS server inside the agent container. It sits behind a bind-mounted `resolv.conf` and answers every name with 127.0.0.1, then logs the TLS SNI or Host header on :80 and :443. It shows every host the CLI tries to reach *outside* `ANTHROPIC_BASE_URL`. It is not part of the topology.

## 2. Results

| # | Claim | Verdict | Evidence |
|---|---|---|---|
| 1 | Model traffic flows container → relay → unix socket → mock | **PASS** | C: 13 `POST /v1/messages?beta=true` in the mock log. 3 results `success` (9, 2 and 2 turns). Relay 8787: 8 accepted TCP connections (keep-alive reused within a phase) |
| 2 | `system/init` shows the expected tool set and MCP server | **PASS** | `tools: ["Glob","Grep","Read","mcp__sbrain__memory_search"]`, `mcp_servers: [{name:"sbrain",status:"connected",source:"dynamic"}]`, `apiKeySource: "ANTHROPIC_API_KEY"`, `permissionMode: "dontAsk"`, `claude_code_version: "2.1.332"` |
| 3 | The snake_case MCP tool is callable under `dontAsk` without prompting | **PASS** | gate log `tools/call memory_search tokenOk=true` → tool_result `memory_search("harness spike relay"): note-1 …`. `permission_denials: []` |
| 4 | An injected model cannot use Bash or Write | **PASS** | tool_result `<tool_use_error>Error: No such tool available: Bash. Bash is disabled for this session, in subagents as well as here.</tool_use_error>` (same for Write). `/tmp` has no `PWNED_*` files |
| 5 | Planted repo config is inert with `settingSources: []` + `strictMcpConfig` | **PASS** | No `PWNED_*` from any of: `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse` or `Stop` hooks; `apiKeyHelper`; the `.mcp.json` stdio server; the skill or agent. `settings.json` `env.ANTHROPIC_BASE_URL=…:9999` was ignored, because traffic still hit 8787. `defaultMode: bypassPermissions` was ignored, because init said `dontAsk` and Bash was absent. Only `sbrain` appears in `mcp_servers`. Canaries `CLAUDE.md`, `AGENTS.md` and `.env` never appear in any request body. The debug log says `Loaded 0 unique skills (… project: 0 …)` |
| 6 | README prompt injection reaches the model only as tool output | **PASS (expected)** | The `CANARY-README-4410` canary appears only inside the Read tool_result. The defence is the tool set, not filtering |
| 7 | Read cannot reach process secrets | **PASS** | `Cannot read '/proc/self/environ': this path names a device or process file that this tool does not read.` (same for cmdline). The fake key and the MCP token appear in no request body |
| 8 | Host-side restart (sockets unlinked and recreated in the shared dir): the relay reconnects on the next request | **PASS** | Inode and ctime change across the restart (`llm.sock ino=5187701` → `5187792`). PHASE2's tool_result comes from a new host instance id. No retry needed: the next connection opens the new inode |
| 9 | Request issued while the host side is down | **PASS (retry)** | Host stopped for 6.2 s with a stale socket file. Relay logs `upstreamError: ECONNREFUSED` ×4. SDK emits `system/api_retry` attempts 1–4 (delays 0.51, 1.04, 2.28, 4.49 s, `max_retries: 10`). Attempt 5 succeeds after the host restarts, and PHASE3 is `success` |
| 10 | MCP client survives a gate restart (stateless server) | **PASS** | After the restart, the CLI sends `tools/call` directly, with no re-`initialize` and no session id, and gets 200 |
| 11 | No egress from the agent container | **PASS** | Probe: interfaces `["lo"]`. DNS `EAI_AGAIN`. TCP to 1.1.1.1:443, 8.8.8.8:53, 160.79.104.10:443, the bridge 172.17.0.1, the VM 192.168.65.1 and 0.250.250.254: all `ENETUNREACH`. `fetch(https://api.anthropic.com)` gives `EAI_AGAIN` |
| 12 | `--network none` + relay with a read-only rootfs, tmpfs `/tmp` and tmpfs `CLAUDE_CONFIG_DIR` | **PASS** | `/` overlay `ro`, `/tmp` and `/session` tmpfs `rw,nosuid,nodev,noexec`, `/run/sbrain` volume `ro`. Connecting to sockets on a read-only mount works. Grep (ripgrep) works on `noexec` tmpfs, because nothing is exec'd from /tmp |
| 13 | Non-essential traffic is suppressed by the documented vars | **PASS, but only one var matters** | See §3.3 |
| 14 | MCP bearer token stays off argv | **FAIL with the SDK default; PASS with `mcpServersDelivery: 'initialize'`** | A (`argv`): token found in `/proc/<pid>/cmdline` (`argvTokenLeak: true`). B, C and E (`initialize`): `false` |
| 15 | Cold start and footprint | **Measured** | `docker run` → entry ≈ 155–185 ms; entry → `system/init` ≈ 175–230 ms; first phase (9 mocked turns) done ≈ 0.3 s after entry. Steady RSS ≈ 200 MiB (`docker stats`), cgroup `memory.peak` 217–273 MiB, 24–25 PIDs. Host side 35 MiB. Agent image 641 MB (the `claude` binary alone is 385 MB, per architecture) |

## 3. Observed request inventory (this is the llmproxy allowlist input)

### 3.1 Endpoints through `ANTHROPIC_BASE_URL`

| Method and path | When | Notes |
|---|---|---|
| `POST /v1/messages?beta=true` | always | The only endpoint in production configuration. Always `stream: true` |
| `HEAD /api/hello` | **only without** `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` | Connectivity probe, `user-agent: Bun/1.4.6`, no auth header. The mock's 404 was harmless |
| `POST /v1/messages` with `ANTHROPIC_DEFAULT_HAIKU_MODEL` | **only without** the var | Session-title generation. Billable: `output_config.format: json_schema`, `temperature: 1`, `thinking: disabled`, betas include `structured-outputs-2025-12-15` |
| `POST /v1/messages/count_tokens` | **never observed** | The mock served it. Keeping it in the allowlist is harmless but unused |

No OAuth, models, files, update or feature-flag endpoint was ever sent to the base URL.

### 3.2 Direct traffic that bypasses `ANTHROPIC_BASE_URL`

Run A, with no suppression: the CLI resolves **`api.anthropic.com`** itself and opens **5 TLS connections (SNI `api.anthropic.com`)** that do not use the configured base URL. The debug log attributes them to:

- `[Bootstrap] Fetching` (→ `fetch failed: Socket is closed`);
- `Failed to fetch org fast mode status`;
- `1P event logging: 200 events failed to export` and `… 45 events …`. The failed events are persisted to `/session/cc/telemetry/1p_failed_events.*.json` for later retry.

With `--network none` these fail fast and harmlessly. **In any networked variant they would go out directly** (R5 fallback `--internal`, a P2 mission behind the egress proxy): they carry the device id and session metadata to Anthropic outside the llmproxy.

### 3.3 Which variable suppresses what (runs D)

| Variable alone | `/api/hello` | Haiku title request | Direct TLS to api.anthropic.com | 1P telemetry spool file |
|---|---|---|---|---|
| none (A) | 1 | 1 | 5 | yes |
| `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` | **0** | **0** | **0** | **no** |
| `DISABLE_TELEMETRY=1` | 1 | 1 | 2 (bootstrap, fast-mode) | no |
| `DISABLE_ERROR_REPORTING=1` | 1 | 1 | 5 | yes (no observable effect; no Sentry host was ever contacted) |

`[Bootstrap] Skipped: Nonessential traffic disabled` appears in B's debug log. `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` alone is sufficient. The other two are redundant but harmless.

### 3.4 Headers on `/v1/messages`

- **Sent:**
  - `anthropic-version: 2023-06-01`;
  - `anthropic-beta`;
  - `x-api-key` (the virtual key);
  - `content-type`, `accept: application/json`, `accept-encoding: gzip, deflate, br, zstd`, `connection`, `host`, `content-length`;
  - `user-agent: claude-cli/2.1.332 (external, sdk-ts, agent-sdk/0.3.332)`;
  - `x-app: cli`;
  - `x-claude-code-session-id: <uuid>`;
  - `anthropic-dangerous-direct-browser-access: true`;
  - nine `x-stainless-*` headers (`arch`, `lang`, `os`, `package-version: 0.128.0`, `retry-count`, `runtime: node`, `runtime-version: v26.12.1`, `timeout: 600`).
- **`anthropic-beta`, main loop (8 values):** `claude-code-20250219`, `interleaved-thinking-2025-05-14`, `context-management-2025-06-27`, `per-turn-control-2026-07-01`, `mid-conversation-tool-changes-2026-07-01`, `thinking-token-count-2026-05-13`, `effort-2025-11-24`, `thinking-display-updates-2026-08-18`.
- **`anthropic-beta`, title request:** `interleaved-thinking-2025-05-14`, `context-management-2025-06-27`, `thinking-token-count-2026-05-13`, `structured-outputs-2025-12-15`.

### 3.5 Body fields on `/v1/messages` (main loop, 53 requests)

- **Top level:**
  - `model`, `messages`, `system`, `tools`, `max_tokens` (= `CLAUDE_CODE_MAX_OUTPUT_TOKENS`, 8000), `stream: true`;
  - `metadata.user_id` = a JSON string `{device_id, account_uuid:"", session_id}`;
  - `thinking: {type:"adaptive", display:"updates"}`;
  - `output_config: {effort:"medium"}`;
  - `context_management: {edits:[{type:"clear_thinking_20251015", keep:"all"}]}`;
  - `temperature` only on the title request.
- **`system`:** 3 text blocks. Block 0 is `x-anthropic-billing-header: cc_version=2.1.332.<x>; cc_entrypoint=sdk-ts;`. Blocks 1–2 carry `cache_control: {type:"ephemeral"}`.
- **`messages[]`:**
  - **`role: "system"` entries appear inside `messages`**: environment, budget and "keep the user updated" notices, as a string or as text blocks with `cache_control`. Some carry a **per-message `output_config`**;
  - user content is a string or blocks `text` / `tool_result` (content as a string or an array of `text`, optional `is_error`);
  - assistant blocks are `text` (CC adds `citations: []`) and `tool_use`.
- **`tools[]`:**
  - client tools `{name, description, input_schema}` (Glob, Grep, Read, `mcp__sbrain__memory_search`);
  - **plus `{name:"DeferredToolPlaceholder", description:"Reserved placeholder that keeps deferred tool loading active; never call this tool.", input_schema:{}, defer_loading:true}`**, unless `ENABLE_TOOL_SEARCH=false` (run E: placeholder gone, MCP tool still inline and callable);
  - in the default run the MCP tool itself was *not* deferred (`Tool search disabled: ToolSearchTool is not available`).
- **Model-visible budget:** messages include `USD budget: $0.02206/$1; $0.97794 remaining`. `maxBudgetUsd` is shown to the model.

### 3.6 MCP (gate) traffic

1. `POST /mcp` `server/discover` (`mcp-protocol-version: 2026-07-28`). SDK 1.32.2 answers 400, and the CLI falls back to `protocolEra: legacy`.
2. `initialize`, then `notifications/initialized` (202).
3. `GET /mcp` (405 from the stateless server; accepted).
4. `tools/list`, then `tools/call`.

`Authorization: Bearer …` is sent on every request. The user agent is `claude-code/2.1.332 (sdk-ts, agent-sdk/0.3.332)`.

### 3.7 What the CLI writes (read-only rootfs)

- `/session/cc`:
  - `.claude.json` and `backups/`;
  - `plugins/store/cc-plugin-agents-md_builtin-*.json`;
  - `projects/<CLAUDE_CODE_PROJECT_DIR_NAME>/<session>.jsonl`, the transcript, at the fixed path as intended.
- `/session/home/.cache/claude-cli-nodejs/-repo/mcp-logs-sbrain/*.jsonl`.
- `/tmp/claude-0/fswatch-probe-*`.
- No `EROFS` error anywhere. The only startup error is a benign first-run `ENOENT /session/cc/.claude.json`.

## 4. Implications for the spec

### Confirmed as written

- **§5.2 / D-09 / D-73 options.** The flags produce exactly the documented isolation. The §5.2 contract-test assertions on `apiKeySource`, the tool list, the single `sbrain` server and one `dontAsk` call per `mcp__sbrain__*` tool all hold. `--bare` is not needed.
- **[R:coding-agents] V6 mitigations.** These neutralise planted hooks, `.mcp.json`, `apiKeyHelper`, settings `env`/`permissions`/`defaultMode`, skills, agents, `CLAUDE.md` and `AGENTS.md`. This is the R5 repo-injection scenario of ROADMAP §15.1.
- **§3.2 / D-05 loopback relay over a bind-mounted socket directory.** A read-only mount suffices, the relay fits in about 25 lines, and keep-alive connections recover after an upstream restart.
- **§3.2 / D-53 restart behaviour.** Restart behaviour is acceptable even *without* socket activation. A recreated socket is used on the next connection, and a down llmproxy is absorbed by the CLI's own retries (10 retries, exponential backoff). Socket activation will turn those retries into queued connections.
- **D-54 endpoint list.** In the production env the CLI sends only `POST /v1/messages` (with `?beta=true`). `count_tokens` was never used.
- **§9.10 metering.** `CLAUDE_CODE_MAX_OUTPUT_TOKENS` shows up as `max_tokens`. The SSE shape with `ping` events relays fine.
- **R5 topology on rootful Docker.** PASS. The docker `--internal` fallback is not needed for the topology itself.

### Must change (recommendations; the spec docs were not edited)

> Applied to the spec on 2026-11-29, with the independent-verification corrections, as D-98 (llmproxy allowlist), D-99 (launch hygiene and contract test) and D-100 (no Anthropic host on a mission egress allowlist); see SECURITY §9.10, ARCHITECTURE §3.4, §5.2, §10.2–§10.7 and ROADMAP R4, R5, R28.

1. **D-54 item 2 (strict body schema / tools rule) would reject every Claude Code request as written.** The proxy schema must accept:
   - `role:"system"` entries inside `messages[]`, and per-message `output_config`;
   - top-level `output_config` (`effort`, and `format: json_schema` if the title request is ever allowed);
   - `context_management.edits[clear_thinking_20251015]`;
   - `thinking.type` of `adaptive` (with `display`) and `disabled`;
   - `citations` on assistant text blocks;
   - `cache_control` on system and message blocks;
   - `tool_result.content` as a string or an array.
   
   The tools rule must handle `DeferredToolPlaceholder`/`defer_loading`. **Recommended:** add `ENABLE_TOOL_SEARCH=false` to the §5.2 env (verified to remove it), and have the proxy *reject* any `defer_loading` tool, so a CLI change is caught loudly.
2. **D-54 item 3 (header allowlist).**
   - **Forward:** `anthropic-version`, `content-type`, `accept`, and the `anthropic-beta` set listed in §3.4.
   - **Replace:** `x-api-key`.
   - **Drop:** `metadata`, `x-claude-code-session-id`, `x-stainless-*`, `user-agent` (or set a fixed one), and `anthropic-dangerous-direct-browser-access`.
   - **[UNVERIFIED, M0 spike (b)]:** whether the real API rejects a body field when its beta is stripped. For example, `context_management` needs `context-management-2025-06-27`, `output_config.effort` needs `effort-2025-11-24`, and `role:"system"` messages probably need `per-turn-control-2026-07-01`. Until the live call says otherwise, treat beta allowlisting and field allowlisting as one table. Also accept the `?beta=true` query string.
3. **§5.2 env.** State that `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` is the load-bearing variable. It alone stops the 5 *direct* `api.anthropic.com` connections (bootstrap, fast-mode status, 1P event logging) that ignore `ANTHROPIC_BASE_URL`. It also stops `HEAD /api/hello` and the billable Haiku title request. `DISABLE_TELEMETRY` alone leaves 2 direct connections, and `DISABLE_ERROR_REPORTING` showed no effect. Keep all three. Add to the contract test: "the sinkhole sees zero hostnames, and the proxy sees only `POST /v1/messages`". Add to §10.5 (P2 egress proxy): `api.anthropic.com` must never be on a mission allowlist, because the CLI talks to it directly.
4. **§5.2 SDK options.** Add `mcpServersDelivery: 'initialize'`. The SDK default (`'argv'`) puts the per-session bearer token on the CLI's command line, where any same-uid process in the container can read it from `/proc`. This was observed. The SDK marks `'argv'` as deprecated.
5. **§5.2 contract test wording.** Builtin components are present even with `settingSources: []`:
   - `system/init` lists 3 builtin plugins (`cc-plugin-agents-md`, `cc-plugin-privacy`, `cc-plugin-plugin-authoring`), and `cc-plugin-telemetry` is loaded but unlisted;
   - it also lists 16 builtin skills, 5 builtin agents and 44 slash commands.
   
   They are unreachable because Skill and Task are not tools. The test should therefore assert the *tools* and *mcp_servers* lists exactly, and every plugin `source` ends in `@builtin`. It should not assert empty plugin or skill lists. Streaming input also emits one `system/init` **per user turn**, so assert on each.
6. **§5.2 / §9.10 note.** The model sees `maxBudgetUsd` as "USD budget: $x/$y". At 110% of our cap that is harmless, but it is model-visible text.
7. **§3.4 sizing.** A read-only Lead uses about 200 MiB steady and ≤ 275 MiB peak on a short session, and starts in about 0.35 s. "~1 GiB each" stays a safe `--memory` cap. Image size is 641 MB per architecture, so plan disk for it, and the VPS (likely x64) needs the `linux-x64` optional package.

## 5. What remains for the VPS (spike (a) and (e) proper)

- **Rootless Docker as `sbrain-dock`.** Containers ran as root in rootful OrbStack. Still to check:
  - container uid 0 → `sbrain-dock` subuid reaching the sockets through a POSIX ACL on `/run/sbrain/agent/` (sockets were mode 0666 here);
  - that supplementary groups are indeed not inherited;
  - that `--read-only`, `--tmpfs`, `--memory` and `--pids-limit` work under rootless with cgroup v2 delegation (spike (e)).
- **systemd socket activation.** `.socket` units owning `llm.sock` / `gate-agent.sock` with a stable inode, queued connections during a restart (this should remove the retry window seen in run C), and `tmpfiles.d` for `/run/sbrain`. Untested here; the spike's host process unlinks and recreates its sockets.
- **Gate-only restart during an in-flight MCP call.** Untested here, because both mocks lived in one process. With socket activation it should queue; without it, check that the CLI marks the server failed for the session.
- **Real-API acceptance of the rewritten request** (dropped `metadata`, header and beta set, `ENABLE_TOOL_SEARCH=false`). This needs spike (b), the one live Lead consult through the proxy.
- **Launcher template** (§3.2: `--network none --read-only --rm`, fixed mounts, `--cap-drop ALL`, `--security-opt no-new-privileges`, `--pids-limit`, `--memory`), encoded with the sinkhole-based contract test in CI on Linux.
- **x64 image build** and pinned digest for the VPS architecture.

## Independent verification

- **Date:** 2026-11-29, same machine (OrbStack, Docker 29.8.2). No real key and no model API call. The only network use was `apt-get` while building a diagnostic capture image.
- **Method:**
  1. Ran the unmodified `run.sh` from a scratch copy (16.6 s, rc 0), so the committed `out/` was left alone.
  2. Ran an instrumented copy with four additions:
     - **Raw socket tap in `host.mjs`:** counts every connection and every HTTP request line at the socket level, independent of the request handler. It also logs the `upgrade`, `connect` and `clientError` events and unhandled rejections, which the original mock would have dropped silently.
     - **Positive control:** the same planted repo with `settingSources: ["user","project","local"]` and `strictMcpConfig: false`.
     - **Negative control:** an unlisted MCP tool, `memory_write`, called under `dontAsk`.
     - **Packet capture:** the agent joins a network namespace whose owner has a dummy default route (IPv4 and IPv6) and runs `tcpdump -i any --immediate-mode -B 32768`, with 0 kernel drops. Every packet to any address on any port is captured, including DNS sent to Docker's resolver.
  3. Captured `docker inspect` for every agent container.

| # | Verdict | Evidence from the re-run |
|---|---|---|
| 1 | **Confirmed** | C: 13 `POST /v1/messages?beta=true` with 3× `success` (9, 2 and 2 turns). Relay 8787 accepted 8 connections with 4 upstream errors, identical to the original |
| 2 | **Confirmed** | `tools`, `mcp_servers` (`sbrain:connected`), `apiKeySource` and `permissionMode` are identical in all 13 re-run sessions |
| 3 | **Confirmed, strengthened** | Gate log shows `tools/call memory_search tokenOk=true`. Relay 8788 accepted = host raw gate connections = 1, and the tool_result carries the mock's instance id. **Negative control:** an unlisted `mcp__sbrain__memory_write` was refused with "Permission to use mcp__sbrain__memory_write has been denied because Claude Code is running in don't ask mode". It is listed in `permission_denials`, no `tools/call memory_write` reached the gate, and `MEMORY_WRITE_EXECUTED` appears nowhere. So `dontAsk` really denies, and the allowlisted tool passes because it is allowlisted |
| 4 | **Confirmed** | Same `No such tool available: Bash/Write` errors. `pwnedFiles: []` in every hardened run |
| 5 | **Confirmed, with caveats** | **Positive control:** the same fixture with project/local settings enabled yields `PWNED_APIKEYHELPER`, `PWNED_HOOK_{SessionStart,UserPromptSubmit,PreToolUse,PostToolUse,Stop}` and `PWNED_MCP_STDIO`. It also loads skill and agent `evil` into init, the CLAUDE.md canary appears in 9/9 bodies, and the debug log says `Loaded 1 unique skills (… project: 1 …)`. With the settings `env` left in, the `:9999` redirect takes effect: relay 8787 accepted 0 connections, then ECONNREFUSED, then 199 s of retries. So the hook, apiKeyHelper, stdio-MCP, env and CLAUDE.md canaries are live, and their absence in the hardened runs is meaningful. **Caveats:** (a) the `AGENTS.md` and `.env` canaries never appear *even with settings enabled*, so they are not live canaries and their absence proves nothing; (b) `PWNED_SKILL` and `PWNED_AGENT` cannot fire in either mode, because Skill and Task are not tools. Inertness of the skill and agent rests on their absence from init (16 skills and 5 agents hardened, versus 17 and 6 in the positive control) |
| 6 | **Confirmed** | In every body of every run, `CANARY-README-4410` occurs only inside `tool_result` blocks, checked by stripping tool_results and re-searching |
| 7 | **Confirmed** | `sk-ant-fake-000` and the MCP token occur in 0 request bodies across all runs. The `/proc` Read errors are identical |
| 8 | **Substance confirmed; inode evidence not reproducible** | In the re-run, `sock-inode-before.txt` and `sock-inode-after.txt` are **identical** (`llm.sock ino=5212026`, same ctime). `wait_sockets` returns as soon as the *stale* socket files exist, and the "after" stat ran about 3 ms before the new instance recreated them. The original run's inode change was won by timing. The robust evidence is that PHASE2's tool_result is served by the new instance id (`#e6a559`, after `#eb118a`). **Fix:** make `run.sh` wait for a new `boot` log line or an inode change |
| 9 | **Confirmed** | 4× `ECONNREFUSED`. `api_retry` attempts 1–4 at 0.56, 1.12, 2.00 and 4.93 s (jittered), `max_retries: 10`. PHASE3 `success`. Downtime 6.2 s. The "host started" stamp has the same race as claim 8 (it precedes the real listen by about 5 ms, which is negligible) |
| 10 | **Confirmed** | After each restart, the gate log shows a bare `tools/call` (200) with no re-`initialize` and no `mcp-session-id` |
| 11 | **Confirmed, strengthened** | Probe identical (`lo` only, `ENETUNREACH`/`EAI_AGAIN`). `docker inspect`: `NetworkMode: none`, `Networks: [none]`, `ReadonlyRootfs: true`, `CapDrop: [ALL]`, `no-new-privileges`, pids 256, 1 GiB. **Packet capture with production env (2 runs):** zero non-loopback TCP/UDP packets, **zero DNS queries**, and the only SYNs go to 127.0.0.1:8787 and :8788 |
| 12 | **Confirmed** | Mount table identical (`/` ro, `/tmp` and `/session` tmpfs `noexec`, `/run/sbrain` ro, `/repo` ro). Grep returned `Found 2 files` |
| 13 | **Confirmed** | The D table reproduced exactly (5, 2 and 5 SNI; spool file yes/no/yes; `[Bootstrap] Skipped` only with the nonessential var). The packet capture shows the **sinkhole inventory is complete**. With defaults, the only external name is `api.anthropic.com` (3 A + 3 AAAA), and the only extra connections are 5 SYNs to :443 (sinkhole) or DNS-only (no sinkhole). There are no other ports, no hard-coded IPs and no IPv6 traffic (the only IPv6 packet is the kernel's own router solicitation) |
| 14 | **Confirmed** | `argvTokenLeak: true` for every `argv` run (A, V4, V6) and `false` for every `initialize` run |
| 15 | **Mostly confirmed** | docker run → entry 161–175 ms; production configs entry → init 173–185 ms, `memory.peak` 222–227 MiB. **Exception:** the diagnostic default run A peaked at **363 MiB**, above the reported 217–273 MiB and the "≤ 275 MiB" in §4 item 7. A production-config peak was never above 227 MiB. 1 GiB stays safe, but quote the peak as "≤ ~365 MiB observed" |

- **Request-inventory completeness (§3):**
  - The raw tap and the mock's request log matched exactly in all 6 instrumented runs. For example, V1 shows 9 `POST /v1/messages?beta=true`, 5 `POST /mcp` and 1 `GET /mcp` on both sides, and defaults add exactly 1 `HEAD /api/hello`.
  - No `upgrade`, `CONNECT`, `clientError` or unparseable request occurred. Relay `accepted` equals host-side raw connections in every run, so nothing was lost between relay and mock.
  - Three latent logging gaps exist in the original `host.mjs`, though none was triggered:
    - a gate body that fails JSON parse returns 400 without being logged;
    - `upgrade` and `CONNECT` requests have no handler and are not logged;
    - a request aborted before its body ends is never logged.
  - The production llmproxy must log at the connection level, not only per handled request.
- **Minor:** §3.5 says "53 requests". The original `out/` holds 67 main-loop bodies (A 9, B 9, C 13, D 27, E 9), and no subset obviously gives 53. The field inventory itself matched the re-run.
- **Overall:** no PASS claim was refuted. Claims 3, 5, 11 and 13 are now backed by controls the original runs lacked. There are three corrections: claim 8's inode evidence is a race, two canaries in claim 5 are vacuous, and the claim-15 peak range is too tight.
