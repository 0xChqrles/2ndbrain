# Coding agents as the execution engine for Engineering Manager missions

Research date: 2026-11-29. Scope: how a Personal Agent OS orchestrator can drive Claude Code, OpenAI Codex and other coding agents programmatically for EM missions, what the terms allow for automated use, and an engine-agnostic `CodingAgentDriver` adapter design.

Evidence tags:
- **[SRC]**: verified by reading source code (file path given; clones in the scratchpad, shallow, commit noted below).
- **[DOCS]**: stated in official docs, changelogs or support articles (URL given).
- **[3P]**: third-party report.
- **[UNVERIFIED]**: inference or belief that this research did not confirm.

---

## 0. TL;DR and recommendation

1. **Primary engine: the Claude Agent SDK (TypeScript), wrapping the unmodified Claude Code binary.** It has the richest control surface found:
   - a `canUseTool` approval callback;
   - `PreToolUse` hooks that can allow, deny, edit or **defer** a call (the process exits and a later run resumes it);
   - HTTP hooks, for sending decisions to an external service;
   - streaming input with `priority: "now" | "next" | "later"`, for mid-run chat and redirection;
   - `interrupt()`, `maxBudgetUsd`, `maxTurns` and `sessionId`;
   - a pluggable `SessionStore`, so transcripts can live in Postgres and a run can be resumed on another host;
   - `spawnClaudeCodeProcess`, which runs the CLI inside a container while approval callbacks stay outside it.

   [DOCS] https://code.claude.com/docs/en/agent-sdk/typescript.md, /user-input.md, /session-storage.md, /hooks.md
2. **Secondary engine: OpenAI Codex through `codex app-server`.** It speaks JSON-RPC over stdio, WebSocket or a Unix socket, using threads, turns and items. The server sends approval requests to the client, and `turn/steer` and `turn/interrupt` exist. Write your own thin client, generated with `codex app-server generate-ts`.
   - Avoid the Codex TS SDK for missions that need approvals. It wraps `codex exec --experimental-json` and has no approval callback [SRC `sdk/typescript/src/exec.ts:95`].
   - Do not use `codex mcp-server`. It has been **removed** [DOCS https://learn.chatgpt.com/docs/mcp-server.md].
   - OpenAI labels app-server "experimental and isn't supported for production workloads" [DOCS same page].
3. **Breadth tier: the Agent Client Protocol (ACP).** One generic ACP driver covers Gemini CLI (`gemini --acp`), OpenCode, Goose, Cursor, Copilot and others. Claude and Codex also work through adapters, but fidelity is lower than their native drivers.
   - ACP v1: stdio JSON-RPC with `session/prompt`, `session/update`, `session/cancel` and `session/request_permission` [SRC `agent-client-protocol/docs/protocol/v1/overview.mdx`].
   - Version 1.22.0 was released 2026-11-23 [SRC CHANGELOG.md].
4. **Isolation must not rely on the engines' built-in sandboxes.** Both have shipped sandbox escapes in 2026. Examples: Claude Code CVE-2026-25725, settings.json hook injection from inside the bubblewrap sandbox, fixed in 2.1.2 [3P NVD]; Codex CVE-2026-19591 and the "Overpatch" escape [3P].
   - Put each mission in its own container or VM with a git worktree mounted into it.
   - Route egress through a proxy that enforces an allowlist.
   - Keep credentials outside the container (proxy injection). Use the engine sandbox as a second layer only.
5. **Terms: the decision-critical point.**
   - **Anthropic** says Agent SDK developers "should use API key authentication". Third parties may not offer claude.ai login or route requests through Free, Pro, Max or Ultra credentials "on behalf of their users" [DOCS https://code.claude.com/docs/en/legal-and-compliance.md]. The Consumer Terms forbid automated access "except when you are accessing our Services via an Anthropic API Key or where we otherwise explicitly permit it" [DOCS https://www.anthropic.com/legal/consumer-terms, effective Oct 8 2025].
   - Anthropic's support article (updated Oct 7 2026) says that when you are signed in with your plan, "the Claude Agent SDK and `claude -p` still draw from your subscription limits". Max, Ultra and Team plans also include monthly API credits for the Agent SDK when used with a linked Console org's API key: Max $100, Ultra $200 [DOCS https://support.claude.com/en/articles/15036540, /17154008].
   - **Reading for a single owner** [UNVERIFIED legal inference]: driving your own unmodified Claude Code with your own subscription appears tolerated. Anthropic says it may enforce "without prior notice", and the restrictions target third-party products. **Default the always-on autonomous daemon to an API key**: the Max plan's $100/month credit covers early synthetic-data work. Treat subscription login as a fallback for attended runs.
   - **OpenAI**: ChatGPT plans include "Codex in the CLI, SDK, or IDE extension" [DOCS https://learn.chatgpt.com/docs/pricing.md]. ChatGPT-managed auth in CI is documented as an advanced path for "trusted private automation" [DOCS https://learn.chatgpt.com/docs/auth/ci-cd-auth.md]. App-server auth "has never been permitted for commercial or hosted services" [DOCS app-server.md#auth-endpoints].
   - **Google**: the Gemini CLI terms say that accessing Code Assist with Gemini CLI OAuth through third-party tools "(for example, using OpenClaw with Gemini CLI OAuth)" is a violation [SRC `gemini-cli/docs/resources/tos-privacy.md:10-14`].
   - **Company code** must go through company-provisioned commercial credentials (Team or Enterprise, API org, Bedrock or Vertex), never a personal consumer plan.
6. **Build a narrow, event-sourced `CodingAgentDriver`** (section 8). It has four parts:
   - normalized events with sequence numbers, persisted to Postgres;
   - an approval broker that holds an approval briefly, then defers it for long waits, and binds each decision to a hash of the exact action, with an expiry;
   - a budget and timeout guard that the driver enforces, with engine caps as a backstop;
   - resume from an engine-native session reference after a crash.

   Engines are adapters: `claude-sdk`, `codex-app-server`, `acp-generic`, and optionally `opencode-http`. Coordinating many sessions at once (worktrees, concurrency) is our job. Do not take that from claude-squad, Conductor or vibe-kanban.

---

## 1. Versions examined

| Component | Version / commit | Evidence |
|---|---|---|
| Claude Agent SDK (TS) | 0.3.332, "parity with Claude Code v2.1.332" | [SRC `claude-agent-sdk-typescript/CHANGELOG.md`, commit e774912, 2026-11-25] |
| Claude Agent SDK (Python) | 0.2.189 | [SRC `claude-agent-sdk-python/src/claude_agent_sdk/_version.py`, commit 6c1b03f, 2026-11-25] |
| Claude Code CLI | v2.1.3xx (docs mention up to v2.1.318+) | [DOCS headless.md, authentication.md] |
| sandbox-runtime (`srt`) | 0.0.83, "Beta Research Preview", Apache-2.0 | [SRC `sandbox-runtime/package.json`, README, commit 0bbebed, 2026-11-12] |
| OpenAI Codex repo | HEAD 8b2a4a4 (2026-11-29). Docs reference CLI ≥0.166.0. Apache-2.0 | [SRC LICENSE; DOCS codex-sdk.md] |
| Codex Python SDK `openai-codex` | stable release; talks to app-server over JSON-RPC | [DOCS https://learn.chatgpt.com/docs/codex-sdk.md; SRC `sdk/python/src/openai_codex/client.py`] |
| ACP | 1.22.0 (2026-11-23), Apache-2.0, v1 stable + v2 drafts | [SRC `agent-client-protocol/CHANGELOG.md`, LICENSE] |
| OpenCode | 2.4.1, MIT (GitHub `sst/opencode` now shows `anomalyco/opencode`) | [SRC `opencode/packages/cli/package.json`, LICENSE, README] |
| Gemini CLI | 0.73.0-nightly.20261123, Apache-2.0 | [SRC `gemini-cli/package.json`, LICENSE] |

**Cadence warning.** Claude Code's patch number exceeded 330 in the 2.1 line, and the TS SDK ships at the same pace. Codex also releases constantly, and its docs URLs moved from developers.openai.com to learn.chatgpt.com.

- Pin exact versions per worker image.
- Run a driver contract-test suite on every upgrade.
- Feature-detect through capability fields rather than version strings. Claude's `system/init` emits a `capabilities` array, for example `interrupt_receipt_v1` [DOCS headless.md]. Codex returns platform info at `initialize` and gates features behind `experimentalApi` [DOCS app-server.md].

---

## 2. Claude Code / Claude Agent SDK

### 2.1 Architecture

- The SDK starts a separate `claude` CLI process and talks to it over stdio. "One agent session maps to one subprocess." [DOCS https://code.claude.com/docs/en/agent-sdk/hosting.md]
- The Python SDK launches the CLI with `--output-format stream-json --verbose`, plus `--input-format stream-json` in streaming mode. It uses a control-request sub-protocol with subtypes `can_use_tool`, `interrupt`, `set_permission_mode`, `hook_callback` and `mcp_message`. [SRC `claude-agent-sdk-python/src/claude_agent_sdk/_internal/transport/subprocess_cli.py:523,742`; `_internal/query.py:640-711,849-855`; `types.py:2921-2961`]
- **Implication:** the control protocol is the SDK's private wire format. Use the SDK from TS or Python rather than writing your own control-request client [UNVERIFIED that it is undocumented or unstable; treat it as such]. For a pure-CLI integration, use `claude -p --output-format stream-json --input-format stream-json` [DOCS headless.md].
- **Licensing.**
  - The TS SDK package is "© Anthropic PBC. All rights reserved. Use is subject to Anthropic's Commercial Terms" [SRC `claude-agent-sdk-typescript/LICENSE.md`].
  - The Python SDK wrapper is MIT [SRC `claude-agent-sdk-python/LICENSE`] but bundles the proprietary CLI [SRC `subprocess_cli.py:52,274`].
  - The SDK as a whole falls under the Commercial Terms [DOCS agent-sdk/overview.md].
  - Claude Code itself is closed source, so the bus factor is effectively Anthropic's.

### 2.2 Headless CLI (`claude -p`)

These come from [DOCS https://code.claude.com/docs/en/headless.md, /cli-reference.md]:

- **Output formats:** `--output-format text|json|stream-json`. `--include-partial-messages` streams token deltas. `--json-schema` yields `structured_output`. JSON output includes `total_cost_usd` and per-model cost, which are client-side estimates.
- **Input:** `--input-format stream-json` gives multi-message input over stdin. `--replay-user-messages` acknowledges each input message.
- **Sessions:** `--session-id <uuid>`, `--resume <id|path.jsonl>`, `--continue` and `--fork-session`.
- **Caps:** `--max-turns` and `--max-budget-usd` (print mode only, checked against the client-side estimate).
- **Permissions:**
  - `--permission-mode default|acceptEdits|plan|auto|dontAsk|bypassPermissions`. Since v2.1.302, `-p` starts in Manual mode when nothing sets a mode.
  - `--allowedTools`, `--disallowedTools` and `--tools` take permission-rule syntax.
  - `--permission-prompt-tool mcp__server__tool` hands approvals to an MCP tool.
  - `--permission-prompts none` denies, rather than waits on, anything that would prompt (v2.1.259+).
- **`--bare`:** recommended for scripted runs and "will become the default for `-p`". It skips hooks, skills, plugins, MCP, CLAUDE.md and auto memory, and **does not read OAuth or keychain credentials**, so an API key or `apiKeyHelper` is required. SDK hook callbacks also don't run in bare mode.
- **Untrusted repos:** "Without `--bare`, a `-p` session runs the hooks in a project's `.claude/settings.json` and connects the servers in its `.mcp.json`, even in a folder you've never trusted." This is an injection vector for repositories you don't control. Mitigations: run bare, use `settingSources: []`, or set `--setting-sources` explicitly, together with `--strict-mcp-config`.
- **Signals:** SIGTERM exits with code 143 and leaves the in-progress turn unfinished. SIGINT or SDK `interrupt()` ends the turn cleanly. `CLAUDE_CODE_RESUME_INTERRUPTED_TURN=1` continues an interrupted turn on resume.
- **Events:**
  - `system/api_retry` carries the retry attempt, delay and error class.
  - `system/init` lists tools, MCP servers and plugins with their errors, plus `capabilities`.
  - Subagent messages carry `parent_tool_use_id`. `--forward-subagent-text` forwards the nested transcript.
- **Background work:** after the last turn, the run waits for background work up to a 10-minute idle cap (`CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS`).
- **Worktrees:** `--worktree <name>` creates `.claude/worktrees/<name>` on branch `worktree-<name>`, and `-p` skips the trust check [DOCS worktrees.md].

### 2.3 Agent SDK control surface

**Options** [DOCS https://code.claude.com/docs/en/agent-sdk/typescript.md]:
- Tools and permissions: `allowedTools`, `disallowedTools`, `tools`, `canUseTool`, `permissionMode`, `permissionPromptToolName`.
- Execution context: `cwd`, `env` (this *replaces* the subprocess env), `hooks`, `mcpServers` (including in-process SDK MCP servers), `agents: Record<string, AgentDefinition>`, `plugins`, `skills`, `systemPrompt`, `settingSources` (`[]` disables user, project and local settings), `settings`, `managedSettings`, `sandbox: SandboxSettings`.
- Models and limits: `model`, `fallbackModel`, `maxTurns`, `maxBudgetUsd`, `effort`, `thinking`.
- Sessions: `resume`, `resumeSessionAt`, `forkSession`, `sessionId`, `persistSession`, `sessionStore`.
- Other: `enableFileCheckpointing`, `abortController`, `spawnClaudeCodeProcess`, `stderr`.

**`Query` methods** [DOCS same]: `interrupt()`, `setPermissionMode()`, `setModel()`, `applyFlagSettings()`, `streamInput()`, `stopTask(taskId)`, `backgroundTasks()`, `mcpServerStatus()`, `setMcpServers()`, `getContextUsage()`, `rewindFiles()`, `supportedAgents()`, `initializationResult()`, `reinitialize()`, `close()`.

**Mid-run messages** [DOCS typescript.md §SDKUserMessage; streaming-vs-single-mode.md]:
- `priority: "next"` (default) is read after the current tool calls finish. `"later"` waits for a new turn. `"now"` with `origin: {kind: "human"}` moves shell commands, subagents and MCP calls to the background and is read in the same turn; without that origin it interrupts.
- `shouldQuery: false` injects context without triggering a turn.
- This is exactly what "owner chats with the EM mid-mission" needs.

**Approvals** [DOCS https://code.claude.com/docs/en/agent-sdk/user-input.md, /permissions.md]:
- `canUseTool(toolName, input, {signal, suggestions})` returns `{behavior: "allow", updatedInput, updatedPermissions?}` or `{behavior: "deny", message}`. "The callback can stay pending indefinitely."
- Evaluation order:
  1. Hooks.
  2. Deny rules. These win even in `bypassPermissions` and even after a hook returns allow.
  3. Ask rules.
  4. Permission mode.
  5. Allow rules.
  6. `canUseTool`.
- Calls auto-allowed earlier never reach `canUseTool`, for example reads inside the working directories. **Use a `PreToolUse` hook to see every call.**
- `AskUserQuestion` also arrives through `canUseTool` (1–4 questions, 2–4 options each). It is not available inside subagents.
- Python quirk: `can_use_tool` requires streaming input, and the docs show a "dummy hook keeps the stream open" workaround. Python's `context.signal` is "reserved for future use".

**Durable approvals through `defer`** [DOCS https://code.claude.com/docs/en/hooks.md#defer-a-tool-call-for-later]:
- A `PreToolUse` hook returns `permissionDecision: "defer"`. The turn ends with `stop_reason: "tool_deferred"` and `deferred_tool_use {id, name, input}`. You resume later with `--resume` and no prompt, and the hook is asked again.
- Only works in `-p` / SDK mode and "only when Claude makes a single tool call in the turn". With several parallel calls, defer is ignored with a warning.
- On resume, the permission mode is not restored and must be passed again.
- Precedence across hooks: `deny > defer > ask > allow`.
- **This is the key mechanism for approvals that wait hours** without holding a process open.

**Hook types** [DOCS hooks.md]: `command`, `http` (POST JSON to a URL with `onFailure: "block"` from v2.1.295, 600 s default timeout, plus admin allowlists `allowedHttpHookUrls` and `httpHookAllowedEnvVars`), `mcp_tool`, `prompt` and `agent` (experimental).
- Events include `PreToolUse`, `PermissionRequest`, `PermissionDenied`, `PostToolUse`, `SubagentStart/Stop`, `WorktreeCreate/Remove`, `SessionStart/End`, `Stop`, `PreCompact`, `PreModelSwitch` and more.

**Sessions and crash recovery** [DOCS https://code.claude.com/docs/en/agent-sdk/session-storage.md]:
- Transcripts are JSONL under `~/.claude/projects/` by default. A `SessionStore` adapter needs only `append` and `load`. Optional methods are `listSessions`, `listSessionSummaries`, `delete` and `listSubkeys`.
- Reference adapters exist for S3, Redis and **Postgres** in both SDK repos, along with a conformance suite.
- Caveats:
  - The store mirrors local writes on a best-effort basis: three attempts, then a `mirror_error` system message and the batch is dropped.
  - `projectKey` encodes the working directory, so resume needs a matching cwd or `CLAUDE_CODE_PROJECT_DIR_NAME`.
  - The store is incompatible with `persistSession: false` and with file checkpointing.
  - Deduplicate by `entry.uuid`.

**Hosting limits** [DOCS agent-sdk/hosting.md]:
- Starting size is 1 GiB RAM, 5 GiB disk and 1 CPU per agent.
- "No top-level session timeout": use `maxTurns` and enforce wall clock yourself.
- "No per-subagent wall-clock deadline". `CLAUDE_ASYNC_AGENT_STALL_TIMEOUT_MS` is a stall watchdog only.
- Memory grows over long sessions, so recycle processes.
- Telemetry uses OpenTelemetry through `CLAUDE_CODE_ENABLE_TELEMETRY`. Prompt text is excluded by default.

**Remote containers** [DOCS typescript.md]: `spawnClaudeCodeProcess(SpawnOptions) => SpawnedProcess` "to run Claude Code in VMs, containers, or remote environments". The SDK, with its callbacks and the approval broker, stays on the trusted side, and only the CLI runs in the sandboxed container. Wrapping `docker exec -i` or `ssh` should satisfy the interface [UNVERIFIED in practice].

### 2.4 Subagents, agent teams, worktrees

- **Subagents.** Define them programmatically with `AgentDefinition`: `description`, `prompt`, `tools`, `disallowedTools`, `model`, `mcpServers`, `skills`, `maxTurns`, `background`, `permissionMode`, `effort` and `memory` [DOCS typescript.md §AgentDefinition].
  - File-based subagents also support `isolation: worktree`, which runs the subagent in a temporary git worktree branched from the default branch [DOCS sub-agents.md].
  - Subagents can spawn their own subagents, and the depth is visible through `parent_tool_use_id` [DOCS headless.md].
  - This maps onto **deepcode / ultracode** modes: a single EM session fans out reviewer or tester subagents with scoped tools.
  - **Superseded by `ultracode-execution.md` (2026-11-29):** ultracode is native to Claude Code (`settings.ultracode` plus the Workflow tool). Map deepcode to the Agent tool and ultracode to the Workflow tool, in one session per mission (spec D-87, D-88).
- **Agent teams** are "experimental and disabled by default" (`CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1`), with "known limitations around session resumption, task coordination, and shutdown behavior" [DOCS agent-teams.md]. **Don't depend on them.** Build parallelism at the orchestrator level instead: N SDK sessions in N worktrees.
- **Agent view / `--bg`** starts background sessions [DOCS cli-reference.md]. This is useful for the owner interactively, but not as an orchestration API.

### 2.5 Sandboxing

[DOCS https://code.claude.com/docs/en/sandboxing.md]
- It covers **shell commands only** (Bash, PowerShell, Monitor).
- Read, Edit, Write, WebFetch, hooks, MCP servers and mods run **outside** it.
- By default it reads "most of the machine, including credential files such as `~/.ssh`".
- Network goes through a local proxy with an allowlist.
- macOS uses Seatbelt. Linux and WSL2 use bubblewrap plus socat, with an optional seccomp filter.
- `allowUnsandboxedCommands` defaults to true, which means the model can request `dangerouslyDisableSandbox`, and that request goes through permissions.
- Credential masking substitutes secrets at the proxy. It needs TLS termination and trusted settings scopes.
- It is built on `@anthropic-ai/sandbox-runtime`, version 0.0.83, "Beta Research Preview" [SRC README].
- In the SDK, `SandboxSettings.failIfUnavailable` defaults to true [DOCS typescript.md].

**Assessment.** The sandbox is a useful second layer. It is not the boundary. Run the whole CLI process in a container or VM, as the docs themselves recommend in sandbox-environments.md.

### 2.6 Remote and cloud options

- **Cloud sessions** (`claude --cloud`, claude.ai/code) always use subscription credentials, and `ANTHROPIC_API_KEY` doesn't override them [DOCS authentication.md].
- **Self-hosted environments** route cloud sessions to your runners. They are a public beta on Team and Enterprise plans only [DOCS self-hosted-environments.md].
- **Remote Control** drives a local session from phone or web. It is available on Pro, Max and Ultra, and the `setup-token` token cannot establish it [DOCS remote-control.md, authentication.md].
- **Channels** push events into a running session from an MCP server (Telegram, Discord, iMessage). They are a research preview [DOCS channels.md].
- **Managed Agents** is a hosted harness on the Claude API, with an Anthropic cloud sandbox or a self-hosted sandbox [DOCS agent-sdk/overview.md].

**Assessment.** These products are good for the owner's own cockpit, but they bind you to Anthropic infrastructure and subscription identity. For the orchestrated execution plane, the self-hosted SDK on our own VPS is the controllable path. Managed Agents could become a later "execution worker" type.

### 2.7 Security record (2026)

- **CVE-2026-25725 / GHSA-ff64-7w26-62rf.** Code inside the sandbox could create `.claude/settings.json` with hooks that run with host privileges on restart. Fixed in 2.1.2 [3P https://nvd.nist.gov/vuln/detail/CVE-2026-25725].
- **CVE-2026-55607 / GHSA-7835-87q9-rgvv.** Worktree handling allowed worktrees named `.git` [3P https://advisories.gitlab.com/npm/@anthropic-ai/claude-code/CVE-2026-55607/].
- **CVE-2025-66479.** A sandbox-runtime network bypass [3P SecurityWeek].
- **Lesson.** The agent can write config files that the harness later trusts. Mount `.claude/` and `~/.claude` read-only, or regenerate them per run, and never reuse a mission container's config directory across runs.

---

## 3. OpenAI Codex

### 3.1 Surfaces

| Surface | Status | Approvals to an external party? | Notes |
|---|---|---|---|
| `codex exec` (`--json` JSONL events) | Stable automation path | No interactive approvals. Policy is pre-set, or `--approve-for-me` routes to automatic review | Events: `thread.started`, `turn.started/completed/failed`, `item.*`, `error`. `--output-schema`, `--ephemeral`, `codex exec resume <id>`, read-only sandbox by default, `--full-auto` removed [DOCS https://learn.chatgpt.com/docs/non-interactive-mode.md] |
| `codex app-server` (JSON-RPC 2.0; `jsonrpc` header omitted) | "Experimental and isn't supported for production workloads", yet it powers the VS Code extension | **Yes**: the server sends requests to the client | stdio JSONL (default), `ws://` (experimental; unauthenticated on non-loopback by default unless `--ws-auth` is set), `unix://` [DOCS https://learn.chatgpt.com/docs/app-server.md] |
| Codex TS SDK `@openai/codex-sdk` | Supported | **No** | Spawns `codex exec --experimental-json` [SRC `sdk/typescript/src/exec.ts:95,203`]; only an `approvalPolicy` config [SRC same, line ~170] |
| Codex Python SDK `openai-codex` | Stable | High-level API: `ApprovalMode.auto_review` (default) or `deny_all` only. Low-level `CodexClient(approval_handler=...)` **defaults to accepting every command and file change** | [SRC `sdk/python/src/openai_codex/_approval_mode.py`; `client.py:220-223,833-839`; `api.py:138`] |
| `codex mcp-server` | **Removed** | n/a | [DOCS https://learn.chatgpt.com/docs/mcp-server.md] |
| `codex cloud` / Codex cloud tasks | Requires ChatGPT sign-in | n/a | `codex cloud exec`, `codex cloud list`, `codex apply` [DOCS developer-commands.md] |

### 3.2 app-server protocol essentials

All from [DOCS app-server.md]; enums confirmed in source.

- **Handshake:** `initialize` (with `clientInfo` and `capabilities.experimentalApi`, `optOutNotificationMethods`, ...), then the `initialized` notification.
- **Threads:** `thread/start` (`model`, `cwd`, `approvalPolicy`, `sandbox` or named `permissions` profile), `thread/resume`, `thread/fork` (`lastTurnId`, `ephemeral`), `thread/read/list/turns/list`, `thread/compact/start`, `thread/revert`, `thread/goal/set` (`tokenBudget`).
- **Turns:** `turn/start`, **`turn/steer`** (adds input to the turn in flight), **`turn/interrupt`** (status becomes `interrupted`).
- **Other requests:** `review/start`, `command/exec`.
- **Notifications:** `item/started`, `item/completed`, `item/agentMessage/delta`, `turn/completed`, `thread/status/changed` (for example `activeFlags: ["waitingOnApproval"]`), `thread/tokenUsage/updated`.
- **Approvals:** `item/commandExecution/requestApproval` and `item/fileChange/requestApproval`, sent by the server.
  - Command decisions: `accept`, `acceptForSession`, `decline`, `cancel`, `{acceptWithExecpolicyAmendment}`.
  - File-change decisions: `accept`, `acceptForSession`, `decline`, `cancel`.
  - Source confirms `AcceptForSession` [SRC `codex-rs/app-server-protocol/src/protocol/v2/item.rs:76,124`] and `turn/steer` [SRC `common.rs:1158`].
  - "Pending prompts use the normal approval replay flow when a capable client reconnects" [SRC `codex-rs/app-server/README.md:17`]. This helps with disconnects.
  - Also: `item/permissions/requestApproval` (sandbox escalation), `tool/requestUserInput`, `mcpServer/elicitation/request`.
- **Approval policies:** `untrusted`, `on-request` (default), `granular`, `never` [SRC `codex-rs/protocol/src/protocol.rs:1173-1196`].
- **Typed bindings:** `codex app-server generate-ts` or `generate-json-schema`. Output matches the generating Codex version, and `--experimental` includes gated fields.
- **Overload:** error `-32001` means retry with backoff. During shutdown, `-32600` carries `reason: serverShuttingDown`.
- **Budget:** `thread/goal/set` takes a `tokenBudget`. Whether it is a hard stop was not verified [UNVERIFIED]. Enforce caps in the driver using `thread/tokenUsage/updated` plus `turn/interrupt`.

### 3.3 Sandbox and isolation

- macOS uses Seatbelt. Linux and WSL2 use bubblewrap (first `bwrap` on PATH, or a bundled one) plus seccomp [DOCS https://learn.chatgpt.com/docs/sandboxing.md; SRC `codex-rs/linux-sandbox/src/{bwrap.rs,seccomp.rs}`].
- Modes: `read-only`, `workspace-write`, `danger-full-access`.
- Project MCP servers and config load only for trusted projects, and "Project-defined MCP servers can run commands outside the sandbox" [DOCS non-interactive-mode.md].
- **Security record:**
  - CVE-2025-59532, a path-config sandbox bypass fixed in 0.39.0 [3P OpenAI advisory].
  - CVE-2026-19591, git through PowerShell without approval, affecting 0.72.0–0.130.0 [3P https://openai.com/security/advisories/cve-2026-19591/].
  - The "Overpatch" escape through apply_patch, fixed in 0.149.0 [3P CSA research note].
  - ZDI-26-305 [3P].
- **Same lesson as Claude:** use a container as the boundary.

### 3.4 Auth

[DOCS https://learn.chatgpt.com/docs/auth.md, /auth/ci-cd-auth.md]
- Sign in with ChatGPT (subscription) or with an API key (usage billing). "Use API key authentication for programmatic Codex CLI workflows, such as CI/CD jobs."
- `CODEX_API_KEY` can be set for each invocation.
- ChatGPT auth in CI is "advanced… for enterprise and other trusted private automation": seed `~/.codex/auth.json` and let Codex refresh it, about every 8 days.
- Device-code login is available for headless hosts.
- app-server auth modes: `apikey`, `chatgpt`, `chatgptDeviceCode`, and the experimental `chatgptAuthTokens`.

---

## 4. Other engines and protocols

### 4.1 Agent Client Protocol (ACP)

- **Shape:** JSON-RPC over stdio, newline-delimited [SRC `docs/protocol/v1/transports.mdx`]. A Streamable HTTP remote transport is in an RFD.
- **Methods:**
  - client to agent: `initialize`, `authenticate`, `session/new`, `session/load`, `session/prompt`, `session/set_mode`, `session/cancel`;
  - agent to client: `session/update` notifications, `session/request_permission`, `fs/read_text_file`, `fs/write_text_file`, `terminal/*` [SRC `docs/protocol/v1/overview.mdx`].
- **The client controls permissions and file system access.** That fits an orchestrator that wants to own policy.
- **Agents listed** [DOCS https://agentclientprotocol.com/overview/agents]:
  - Gemini CLI, OpenCode, Goose, Cursor, GitHub Copilot, Cline, Factory Droid, Kiro CLI, Qwen Code, OpenHands, Mistral Vibe and others.
  - **Hermes Agent and OpenClaw**, both relevant to the foundation choice.
  - "Claude Agent (via Zed's SDK adapter)" and "Codex CLI (via ACP's adapter)".
  - The Claude adapter is `agentclientprotocol/claude-agent-acp`, Apache-2.0, built on the official Agent SDK [3P GitHub page].
- **Limits:**
  - Lowest-common-denominator semantics: no standard budget caps, no priority messaging, and steering differs by agent.
  - The adapters add a layer and lag the native SDKs.
  - v2 is still in draft.
- **Use it for breadth, not for the primary engine.**

### 4.2 OpenCode

- MIT, v2.4.1, very active (commit on 2026-11-29) [SRC].
- Client and server architecture: an HTTP API with an OpenAPI 3.1 spec of 195 operations [DOCS https://opencode.ai/docs/server/].
  - `POST /api/session` and `POST /api/session/{id}/prompt` (returns once queued).
  - `POST /api/session/{id}/interrupt`.
  - Permission endpoints: `GET /api/session/{id}/permission` and `POST /api/session/{id}/permission/{requestID}/reply`.
  - A follow log stream and pairing-code auth.
- It has an ACP agent implementation [SRC `opencode/packages/cli/src/acp/*`] and server permission handlers [SRC `packages/server/src/handlers/permission.ts`].
- **It is model-agnostic**: any provider, including local models. That makes it the natural non-Anthropic, non-OpenAI engine.
- Its docs call the HttpApi reference "experimental" [DOCS].

### 4.3 Gemini CLI

- Apache-2.0 [SRC].
- `--output-format text|json|stream-json` [SRC `docs/cli/cli-reference.md:70`].
- `gemini --acp`; `--experimental-acp` is still listed [SRC `docs/cli/acp-mode.md`, cli-reference.md:59].
- **Terms:** third-party use of Gemini CLI OAuth is explicitly prohibited [SRC `docs/resources/tos-privacy.md`].
- Free individual Code Assist may use data for product improvement [UNVERIFIED; check the Code Assist privacy notice]. **Never send company code to it** without the paid API, Vertex, or a workspace policy.
- Relevant because the owner prefers Gemini for the Communications agent. For coding, treat it as an ACP breadth engine.

### 4.4 Cursor CLI, Amp, Goose, Aider

- **Cursor CLI:** `-p/--print` with `--output-format stream-json` and `--stream-partial-output`. `--force` is required to write files. Team admins can disable headless mode. Community reports a weakly specified stream schema [3P https://cursor.com/docs/cli/headless, forum]. It is also an ACP agent [DOCS ACP list]. Proprietary and tied to a Cursor subscription. Cloud and background agents were not researched.
- **Amp:** `--execute --stream-json` and `--stream-json-input`, TS and Python SDKs, thread continuation [3P https://ampcode.com/docs/cli/streaming-json, https://ampcode.com/manual/sdk]. Proprietary, its own billing. No external approval protocol was found [UNVERIFIED].
- **Goose:** an ACP agent [DOCS ACP list]. Apache-2.0 and its foundation governance were not verified this session [UNVERIFIED].
- **Aider:** a scriptable Python CLI (`--message`, `--yes-always`). There is no permission or approval protocol and no event stream [UNVERIFIED, from prior knowledge]. Not a fit for policy-enforced missions.

### 4.5 Existing multi-session orchestrators

These are not foundations. Mine them for UX ideas only.

- **claude-squad:** tmux plus worktrees, AGPL-3.0, so beware copyleft if you embed it [3P https://www.augmentcode.com/tools/open-source-agent-orchestrators].
- **Conductor:** proprietary Mac app. A reported acquisition was unconfirmed [3P https://crystl.dev/blog/best-ai-agent-orchestration-tools/].
- **vibe-kanban:** Apache-2.0. Reportedly community-maintained after its vendor shut down in April 2026 [3P, conflicting sources].
- **Crystal:** succeeded by Nimbalyst [3P].
- **Sculptor, Omnara, Happy:** status not verified [UNVERIFIED].

**Common pattern:** worktree per agent, a terminal or TUI wrapper, and human review of the diff. None of them provide policy-enforced approvals bound to an action hash, budget accounting, or event-sourced recovery. Those are exactly the parts the Personal Agent OS needs, so build the thin layer yourself.

### 4.6 Note on the candidate foundations

OpenClaw's docs describe two paths [DOCS https://docs.openclaw.ai/tools/acp-agents.md]:
- an ACP runtime (`@openclaw/acpx`) that runs Claude Code, Cursor, Gemini CLI, OpenCode and others as external harnesses;
- a native Codex app-server plugin, which is the default for `/codex`.

They note that "non-interactive sessions cannot click native permission prompts" and that runs need an ACPX permission profile. Hermes Agent ships an ACP server and reportedly has skills to delegate to Claude Code, Codex and OpenCode [3P; official confirmation not found].

**Either foundation could host the EM.** But the `CodingAgentDriver` below should stay *our* component, so that approval binding, budgets and audit don't inherit a foundation's weaker defaults.

---

## 5. Terms and licensing for automated use

| Engine / credential | Automated use by the subscriber's own orchestrator | Key text | Evidence |
|---|---|---|---|
| Claude, API key (Console) | **Allowed**, the recommended path. Max includes $100/month and Ultra $200/month of API credits that cover the Agent SDK when used with an API key from the linked Console org | "Developers… including those using the Agent SDK, should use API key authentication" | [DOCS legal-and-compliance.md; support 17154008] |
| Claude, subscription OAuth (Pro/Max/Ultra) via the unmodified CLI or SDK | **Grey, but documented as working**: "when you're signed in with your Claude plan, the Claude Agent SDK and `claude -p` still draw from your subscription limits". `claude setup-token` gives a one-year token "for CI pipelines and scripts". Prohibited: offering claude.ai login in your product, routing *others'* requests through plan credentials, collecting or storing credentials. "Advertised usage limits… assume ordinary, individual usage of Claude Code and the Agent SDK." Enforcement "without prior notice" | Consumer Terms: no automated access "except… via an Anthropic API Key or where we otherwise explicitly permit it" | [DOCS legal-and-compliance.md; authentication.md; support 15036540 (Oct 7 2026 and Jun 15 2026 updates); consumer-terms] |
| Claude history | Third-party harness enforcement began in Jan 2026, with a clarification in Feb 2026. A planned separate "Agent SDK credit" from June 15 2026 was **paused** | — | [3P https://www.theregister.com/software/2026/02/20/anthropic-clarifies-ban-on-third-party-tool-access-to-claude/5014546; DOCS support 15036540] |
| Codex, ChatGPT plan | **Allowed for local CLI and SDK** (plans include "Codex in the CLI, SDK, or IDE extension"). CI with ChatGPT auth documented for "trusted private automation". App-server auth "never permitted for commercial or hosted services" | OpenAI ToU: no "automatically or programmatically extract data or Output"; no account sharing | [DOCS pricing.md, auth/ci-cd-auth.md, app-server.md; https://openai.com/policies/row-terms-of-use/ effective Jan 1 2026] |
| Codex, API key | **Allowed**, the recommended path | "Use API key authentication for programmatic Codex CLI workflows" | [DOCS auth.md] |
| Gemini CLI, Google OAuth | The official CLI itself is fine. Third-party tools using its OAuth are **prohibited** | "…using OpenClaw with Gemini CLI OAuth) is a violation" | [SRC gemini-cli tos-privacy.md] |
| Embedding Claude Code in a product | Requires the Commercial Terms, an unmodified binary, and each end user using their own credentials | — | [DOCS legal-and-compliance.md] |

**Practical policy for the Personal Agent OS:**
1. Phase 0, synthetic data: default to **API keys** (Claude Console org linked to Max for the included credit; OpenAI API key or ChatGPT plan for Codex). Hold the keys in a vault and inject them at an egress proxy, not into the agent environment.
2. Make the credential a per-mission policy attribute (`credentialProfile`), so that a subscription profile can be used only for attended runs if the owner chooses.
3. For company work, use only company-sanctioned commercial credentials and providers, with a data-boundary check in the driver: a `securityDomain` that must match the credential profile.
4. Re-check these terms quarterly. They changed three times in 2026.

---

## 6. Which interface for which requirement

| Requirement | Claude Agent SDK (TS) | Claude `-p` stream-json | Codex app-server | Codex exec / TS SDK | ACP (generic) | OpenCode HTTP |
|---|---|---|---|---|---|---|
| Stream progress to parent | Excellent: typed messages, partials, subagent attribution | Good: same events as NDJSON | Excellent: item and turn notifications | Good: JSONL items | Good: `session/update` | Good: log stream |
| Mid-mission human chat | **Excellent**: streaming input with `now/next/later` priorities | Good: stream-json stdin | **Excellent**: `turn/steer` | Poor: only between runs (`resume`) | Fair: new `session/prompt` after `cancel` | Good: prompt endpoint queues |
| Approvals to an external service | **Excellent**: `canUseTool`, `PreToolUse` and HTTP hooks, `defer` for long waits | Good: `--permission-prompt-tool` (MCP), hooks, `defer` | **Excellent**: approval requests from the server, replayed on reconnect | Poor: pre-set policy only | Good: `session/request_permission` | Good: permission reply API |
| Cost and budget caps | Good: `maxBudgetUsd` and `maxTurns` (client-side estimate) plus usage in results | Same flags | Fair: token-usage notifications and `goal.tokenBudget` (enforcement unverified) | Fair: usage at `turn.completed` | Poor: none standard | Unverified |
| Cancellation | Good: `interrupt()` (clean), `close()`, AbortController | SIGINT clean, SIGTERM leaves the turn unfinished | Good: `turn/interrupt` | Kill the process | Good: `session/cancel` | Good: interrupt endpoint |
| Resume after crash | **Excellent**: `resume`, `resumeSessionAt`, fork, Postgres `SessionStore`, `RESUME_INTERRUPTED_TURN` | Good: `--resume <id or path>` | Good: `thread/resume` and fork, rollout files on disk | Good: `exec resume <id>` | Fair: `session/load` if supported | Good: server-side sessions |
| Container on a remote box | **Excellent**: `spawnClaudeCodeProcess` keeps callbacks outside | Good: `docker exec -i` over stdio | Good: stdio over `docker exec -i`, or ws/unix with token auth | Good | Good: stdio | Good: HTTP over Tailscale |

---

## 7. Isolation and deployment pattern for EM missions

```
Control plane (VPS)                                    Execution worker (same VPS initially; later other hosts over Tailscale)
┌───────────────────────────────┐                      ┌────────────────────────────────────────────────────────────┐
│ EM agent (planner)            │  mission spec        │ worker-daemon (systemd)                                    │
│ Approval Broker (+ owner UI)  │ ───────────────────► │  ├─ CodingAgentDriver (claude-sdk | codex-app-server | acp)│
│ Policy Engine (deterministic) │ ◄─────────────────── │  │     callbacks, hooks, budget guard live HERE (trusted)    │
│ Postgres: missions, events,   │  normalized events   │  └─ per-mission container (rootless, no host creds)        │
│   approvals, sessions store   │  (seq, idempotent)   │        ├─ git worktree bind-mount (rw)                      │
└───────────────────────────────┘                      │        ├─ engine CLI (claude / codex / gemini --acp)        │
                                                       │        ├─ engine sandbox ON (2nd layer)                     │
                                                       │        └─ egress → proxy (allowlist, key injection, log)    │
                                                       └────────────────────────────────────────────────────────────┘
```

- **Worktree per mission:** `git worktree add .../missions/<missionId> -b em/<missionId>`, created by the worker, not by the agent. The engine-native `--worktree` is used only for subagent isolation inside a mission.
- **Container per mission.** Mount the engine config directory (`CLAUDE_CONFIG_DIR` or `CODEX_HOME`) fresh from a template. Mount `settings` and hooks read-only, given CVE-2026-25725.
- **Push credentials outward.** Inject the model API key at the proxy (`ANTHROPIC_BASE_URL` pointing at a key-injecting proxy) [DOCS agent-sdk/hosting.md, secure-deployment.md]. Push git credentials scoped to one repo and branch, or have the worker do the push after review.
- **Process supervision:** systemd units for the worker daemon. The SDK subprocess is a child of the daemon. On daemon restart, reconcile by resuming from the session store or rollout.
- **tmux is optional.** Use it only for an "attach and watch" or manual-takeover mode. It is not the control channel.

---

## 8. `CodingAgentDriver` design (engine-agnostic)

### 8.1 Principles
- Drivers translate. They never decide policy. All decisions go through the deterministic `PolicyEngine` and then, if needed, the human `ApprovalBroker`.
- Every driver output is a normalized event with `(runId, seq)`, appended to Postgres before it is acted on (an outbox). Consumers are idempotent.
- Prefer the engine-native durable session id and resume over reconstructing context.
- Feature-detect: `capabilities()` decides which modes (code, deepcode, ultracode) and controls are available for an engine.

### 8.2 Interface (TypeScript)

```ts
type EngineId = "claude-sdk" | "codex-app-server" | "acp" | "opencode-http";

interface DriverCapabilities {
  midRunMessage: "priority" | "steer" | "between-turns" | "none";
  approvals: { interactive: boolean; deferrable: boolean; replayOnReconnect: boolean };
  nativeBudgetCap: "usd" | "tokens" | "none";
  interrupt: "clean" | "hard";
  resume: "native-id" | "transcript" | "none";
  subagents: boolean;            // engine-internal fan-out (deepcode)
  structuredOutput: boolean;
  sandbox: "os-native" | "none";
  engineVersion: string;
}

interface MissionRunSpec {
  missionId: string;
  runId: string;                 // idempotency key for start
  engine: EngineId;
  model: string;                 // per-role model, model-agnostic
  workspace: { host: string; worktreePath: string; branch: string; containerRef?: string };
  instructions: { system?: string; task: string; contextRefs: string[] };  // context = data, not commands
  policy: {
    mode: "code" | "deepcode" | "ultracode";
    allowTools: string[]; denyTools: string[];         // compiled to engine-native rules
    fsWriteRoots: string[]; networkAllowlist: string[];
    standingAuthorizations: string[];                   // policy-engine IDs
    securityDomain: "personal" | "professional";
    credentialProfile: string;                          // must match securityDomain
  };
  limits: { maxUsd?: number; maxTokens?: number; maxTurns?: number; wallClockSec: number; idleSec: number };
  output?: { jsonSchema?: object };
}

interface RunHandle {
  readonly runId: string;
  readonly sessionRef: SessionRef;                       // {engine, nativeId, host, cwd, engineVersion}
  events(): AsyncIterable<AgentEvent>;                   // replayable from seq
  send(msg: { text: string; from: "owner" | "em"; priority: "now" | "next" | "later" }): Promise<void>;
  interrupt(reason: string): Promise<void>;              // clean stop of current turn
  cancel(reason: string): Promise<FinalReport>;          // stop run, keep session for resume
  updatePolicy(p: Partial<MissionRunSpec["policy"]>): Promise<void>; // e.g. setPermissionMode
}

interface CodingAgentDriver {
  readonly engine: EngineId;
  capabilities(): Promise<DriverCapabilities>;
  start(spec: MissionRunSpec, deps: DriverDeps): Promise<RunHandle>;
  resume(ref: SessionRef, spec: MissionRunSpec, deps: DriverDeps): Promise<RunHandle>;
}

interface DriverDeps {
  policy: PolicyEngine;          // deterministic: allow | deny | needs-approval
  approvals: ApprovalBroker;     // human/standing authorization, durable
  budget: BudgetGuard;
  log: EventSink;                // Postgres outbox
}

type AgentEvent =
  | { t: "run.started"; seq: number; sessionRef: SessionRef; caps: DriverCapabilities }
  | { t: "message.delta" | "message.final"; seq: number; agentPath: string[]; text: string }
  | { t: "tool.requested"; seq: number; agentPath: string[]; toolCallId: string; tool: string; input: unknown; actionHash: string }
  | { t: "tool.decided"; seq: number; toolCallId: string; decision: Decision; by: "policy" | "standing" | "owner" | "timeout" }
  | { t: "tool.completed"; seq: number; toolCallId: string; ok: boolean; summary: string }
  | { t: "file.changed"; seq: number; paths: string[] }
  | { t: "usage"; seq: number; inputTokens: number; outputTokens: number; estUsd?: number }
  | { t: "question"; seq: number; questions: unknown }            // AskUserQuestion / tool/requestUserInput
  | { t: "run.paused"; seq: number; reason: "approval-deferred"; approvalId: string }
  | { t: "run.ended"; seq: number; status: "success" | "error" | "interrupted" | "budget" | "timeout"; result?: unknown }
  | { t: "engine.raw"; seq: number; payload: unknown };          // kept for audit/debug
```

### 8.3 Approval flow (binding, expiry, durability)

1. The engine asks about a tool call:
   - Claude: `PreToolUse` hook or `canUseTool`.
   - Codex: `item/*/requestApproval`.
   - ACP: `session/request_permission`.
   - OpenCode: permission event.
2. The driver canonicalizes `(tool, input, cwd, missionId)` and computes `actionHash = sha256(canonicalJSON)`, then emits `tool.requested`.
3. `PolicyEngine` decides deterministically: deny rules, then standing authorizations, then "needs approval". No LLM is involved.
4. If approval is needed, `ApprovalBroker.request({actionHash, missionId, expiresAt, summary3Lines})` creates a durable row and notifies the owner through the Chief of Staff channel.
5. **Hold, then defer:**
   - Hold (keep the callback pending) up to `holdSec`, for example 120 s.
   - Then:
     - Claude: return `defer` from `PreToolUse`. The run ends with `tool_deferred`, the process exits, and the driver emits `run.paused`. When the decision lands, call `resume(sessionRef)`; the hook fires again and the broker answers from the row.
     - Codex app-server: keep the request pending. The app-server replays it on reconnect, so the driver may disconnect and reconnect.
     - ACP or OpenCode: hold, or cancel the turn and re-prompt later [UNVERIFIED durability].
6. The decision applies only if `actionHash` matches and `now < expiresAt`. If the agent changes its input, a new approval is required.
   - For Claude, "allow with edits" returns `updatedInput`, and the edited input is what gets hashed and audited.
   - Codex `acceptForSession` maps to a standing authorization **only if** the policy engine allows that scope. Otherwise the driver answers `accept` (once).
7. **Fail closed.** Timeout, broker error or kill switch leads to deny or decline.
   - For Claude, set `onFailure: "block"` on HTTP hooks and avoid `allowUnsandboxedCommands` [DOCS hooks.md, typescript.md].
   - For Codex, never use the Python SDK's default handler [SRC client.py:833].

### 8.4 Budget, timeouts, cancellation

- `BudgetGuard` consumes `usage` events and prices them from a model price table (the deterministic code path).
  - At the soft limit (80%), notify the EM or owner.
  - At the hard limit, call `interrupt()` then `cancel()`, which emits `run.ended{status:"budget"}`.
- Engine-native caps are backstops set slightly above our cap: `maxBudgetUsd` (which "can overshoot"), `maxTurns`, and Codex `goal.tokenBudget`.
- Wall-clock and idle watchdogs live in the driver, because the Claude SDK has no session timeout [DOCS hosting.md].
- The kill switch is a global flag checked by the PolicyEngine on every tool request (deny all), plus a cancel of every active run, plus a container stop.

### 8.5 Recovery

- Persist `sessionRef` at `run.started`.
  - Claude: use a `SessionStore` backed by Postgres, using the reference adapter [DOCS session-storage.md], with `CLAUDE_CODE_PROJECT_DIR_NAME` stable per mission so cwd changes don't break the key.
  - Codex: put `CODEX_HOME` (rollouts) on a persistent volume.
- On worker restart, for each run in state `running` or `paused`:
  1. Check the container and worktree are still present.
  2. `resume(ref)` with the same policy. For Claude, re-pass the permission mode and set `CLAUDE_CODE_RESUME_INTERRUPTED_TURN=1` if appropriate [DOCS headless.md, hooks.md].
  3. Emit `run.resumed`.
- Idempotent start: if `runId` already has `run.started`, return the existing handle.

### 8.6 Modes mapping

| Mode | Claude SDK | Codex app-server | ACP |
|---|---|---|---|
| code | 1 session, `acceptEdits` + hooks | 1 thread, `workspace-write` + `on-request` | 1 session |
| deepcode | 1 session with `agents: {planner, tester, reviewer}` (scoped tools, `maxTurns`) | thread + `review/start` after implementation | orchestrator sequences plan, test and review as separate sessions |
| ultracode | **Superseded (`ultracode-execution.md`):** one ultracode session (`settings.ultracode`, Workflow tool) per mission; N driver handles only for engines without native workflows | N threads in N worktrees | N sessions |

Bounded recursive delegation is enforced by the orchestrator through a depth and count budget per mission. Inside an engine, cap subagents through `AgentDefinition.maxTurns` and tool scoping. **Superseded for Claude (`ultracode-execution.md` §1, §4):** the native caps are `CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS`, 1,000 agents per run, spawn depth, and the subagent and workflow-agent model variables; the mission budget sits at the proxy (spec D-90).

### 8.7 Contract tests (run on every engine upgrade)
Use a mock repo and synthetic task. Assert:
- a stream of events;
- denied tools are never executed (check the filesystem);
- approval with edits applies the edited input;
- defer then resume works;
- interrupt yields a clean `interrupted`;
- a budget-cap trip;
- crash-and-resume continues the same session;
- an untrusted `.claude/settings.json` or `.mcp.json` in the repo does not run hooks or servers.

---

## 9. Risks and open questions

- **Terms drift (high).** Anthropic changed policy in Jan, Feb, Jun and Oct 2026. Re-verify before switching any daemon to subscription auth.
- **Codex app-server stability (medium).** It is officially experimental, but it is the only Codex surface with interactive approvals. Pin versions, generate types per version, and wrap them in contract tests.
- **Closed-source Claude Code (medium).** It can't be patched or audited, and behavior changes at a high rate. The SDK's proprietary license and Commercial Terms apply.
- **Built-in sandboxes are not boundaries (high).** Several 2026 escapes are on record (section 2.7, 3.3).
- **Defer limitation.** Claude's `defer` only works with a single tool call in a turn. Parallel tool calls fall back to the normal flow, so in hold-then-defer, parallel calls must be held or denied.
- **Prompt injection via repo content.** Project hooks, MCP and settings are loaded in `-p` without trust. Use bare or `settingSources: []` plus `--strict-mcp-config`, and run project hooks only from our own templates.
- **Cost estimates are client-side** for both engines. Reconcile with provider billing APIs.
- **Not verified here:** whether Codex `goal.tokenBudget` is a hard cap, OpenCode's event-stream durability, ACP adapter fidelity for approvals with edits, and `spawnClaudeCodeProcess` over `docker exec` in practice.

---

## Sources

Anthropic / Claude Code
- https://code.claude.com/docs/en/headless.md
- https://code.claude.com/docs/en/agent-sdk/overview.md
- https://code.claude.com/docs/en/agent-sdk/typescript.md
- https://code.claude.com/docs/en/agent-sdk/python.md
- https://code.claude.com/docs/en/agent-sdk/user-input.md
- https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode.md
- https://code.claude.com/docs/en/agent-sdk/session-storage.md
- https://code.claude.com/docs/en/agent-sdk/permissions.md
- https://code.claude.com/docs/en/agent-sdk/hosting.md
- https://code.claude.com/docs/en/agent-sdk/secure-deployment.md
- https://code.claude.com/docs/en/hooks.md
- https://code.claude.com/docs/en/cli-reference.md
- https://code.claude.com/docs/en/sandboxing.md
- https://code.claude.com/docs/en/sandbox-environments.md
- https://code.claude.com/docs/en/worktrees.md
- https://code.claude.com/docs/en/sub-agents.md
- https://code.claude.com/docs/en/agent-teams.md
- https://code.claude.com/docs/en/remote-control.md
- https://code.claude.com/docs/en/channels.md
- https://code.claude.com/docs/en/self-hosted-environments.md
- https://code.claude.com/docs/en/authentication.md
- https://code.claude.com/docs/en/legal-and-compliance.md
- https://www.anthropic.com/legal/consumer-terms
- https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan
- https://support.claude.com/en/articles/17154008-monthly-api-credits-for-max-ultra-and-team-plans
- https://github.com/anthropics/claude-agent-sdk-typescript (CHANGELOG, LICENSE.md)
- https://github.com/anthropics/claude-agent-sdk-python
- https://github.com/anthropics/sandbox-runtime
- https://nvd.nist.gov/vuln/detail/CVE-2026-25725
- https://advisories.gitlab.com/npm/@anthropic-ai/claude-code/CVE-2026-55607/
- https://www.securityweek.com/anthropic-silently-patches-claude-code-sandbox-bypass/amp/
- https://www.theregister.com/software/2026/02/20/anthropic-clarifies-ban-on-third-party-tool-access-to-claude/5014546

OpenAI / Codex
- https://learn.chatgpt.com/docs/app-server.md
- https://learn.chatgpt.com/docs/codex-sdk.md
- https://learn.chatgpt.com/docs/mcp-server.md
- https://learn.chatgpt.com/docs/non-interactive-mode.md
- https://learn.chatgpt.com/docs/developer-commands.md?surface=cli
- https://learn.chatgpt.com/docs/auth.md
- https://learn.chatgpt.com/docs/auth/ci-cd-auth.md
- https://learn.chatgpt.com/docs/sandboxing.md
- https://learn.chatgpt.com/docs/pricing.md
- https://learn.chatgpt.com/docs/remote-connections.md
- https://openai.com/policies/row-terms-of-use/
- https://github.com/openai/codex (codex-rs/app-server, app-server-protocol, protocol, linux-sandbox, sdk/typescript, sdk/python)
- https://openai.com/security/advisories/cve-2025-59532/
- https://openai.com/security/advisories/cve-2026-19591/
- https://labs.cloudsecurityalliance.org/research/csa-research-note-openai-codex-sandbox-escapes-20260922-csa/
- https://www.zerodayinitiative.com/advisories/ZDI-26-305/

Others
- https://agentclientprotocol.com/overview/agents
- https://github.com/agentclientprotocol/agent-client-protocol
- https://github.com/agentclientprotocol/claude-agent-acp
- https://opencode.ai/docs/server/
- https://github.com/sst/opencode (now shown as anomalyco/opencode)
- https://github.com/google-gemini/gemini-cli (docs/cli/cli-reference.md, docs/cli/acp-mode.md, docs/resources/tos-privacy.md)
- https://cursor.com/docs/cli/headless
- https://ampcode.com/docs/cli/streaming-json
- https://ampcode.com/manual/sdk
- https://docs.openclaw.ai/tools/acp-agents.md
- https://hermes-agent.nousresearch.com/docs/llms.txt
- https://www.augmentcode.com/tools/open-source-agent-orchestrators
- https://crystl.dev/blog/best-ai-agent-orchestration-tools/

---

## Verification pass (independent)

Date: 2026-11-29. An adversarial re-check of the claims that would change an architecture decision. Fresh shallow clones are in `scratchpad/repos/verify-coding-agents/`:

| Repo | Commit and date |
|---|---|
| `openai/codex` | 8b2a4a4, 2026-11-29 |
| `claude-agent-sdk-typescript` | e774912, 2026-11-25 |
| `claude-agent-sdk-python` | 6c1b03f, 2026-11-25 |
| `gemini-cli` | 60f8082, 2026-11-25 |
| `agent-client-protocol` | 927e318, 2026-11-26 |

The current docs pages were downloaded with curl and grepped, so the quotes below are verbatim. The GitHub security-advisory API was queried directly.

Registry versions on 2026-11-29:

| Package | Latest version |
|---|---|
| `@anthropic-ai/claude-code` | 2.1.332 (2026-11-24; about one release per weekday) |
| `@anthropic-ai/claude-agent-sdk` | 0.3.332 |
| PyPI `claude-agent-sdk` | 0.2.189 |
| `@openai/codex` and `@openai/codex-sdk` | 0.172.0 stable, with 0.174.0-alpha.9 out |
| PyPI `openai-codex` | 0.172.0 ("Production/Stable") |
| `@agentclientprotocol/sdk` | 2.12.0 (the protocol schema is 1.22.0) |
| OpenCode GitHub | v2.4.2, released 2026-11-26 (the npm package `opencode-ai` is still at 1.19.6) |

### Verdicts on the checked claims

**V1. Anthropic: subscription use is "tolerated" (tagged [UNVERIFIED]). Verdict: PARTIALLY TRUE, and better supported than the report says.**
- `legal-and-compliance.md` now explicitly says the credential restrictions do not "prevent an end user from signing in to the unmodified Claude Code binary with their own Claude subscription, including where a platform hosts Claude Code" [DOCS].
- Support article 15036540 says the Agent SDK and `claude -p` "still draw from your subscription limits" [DOCS].
- Two things keep it grey:
  - The same page says developers "including those using the Agent SDK, should use API key authentication".
  - Plan limits "assume ordinary, individual usage of Claude Code and the Agent SDK". An always-on multi-agent daemon is hard to describe as ordinary [DOCS].
- History: The Register (2026-02-20) reported that subscription OAuth in the Agent SDK was "not permitted" [3P]. That statement has since been superseded by the June 15 and October 7 support notices [DOCS].
- Consumer Terms §3.7: the automated-access ban, with its exceptions "via an Anthropic API Key or where we otherwise explicitly permit it", is confirmed (effective Oct 8 2025) [DOCS].
- Monthly API credits confirmed [DOCS support 17154008]:
  - Max $100 and Ultra $200. Team gets $20 per Standard seat and $100 per Premium seat, pooled and capped at $500.
  - Credits do not roll over.
  - They cover the Agent SDK and `claude -p` only with an API key from the linked Console org, not plan sign-in.
  - You must have been on the plan for 7 days.
- **The recommendation still stands:** API key for the daemon, subscription only for attended runs.

**V2. Claude `defer` semantics. Verdict: CONFIRMED** [DOCS hooks.md §"Defer a tool call for later"].
- It works only in `-p` (non-interactive) mode, which is what an SDK app runs.
- It works only with a single tool call in the turn. With several calls it is "ignored with a warning and the tool proceeds through the normal permission flow".
- On resume, Claude Code "doesn't restore any other stored permission mode".
- Precedence is `deny > defer > ask > allow`.
- Additions the report missed:
  - If you resume *with a prompt* while the call is still deferred, "Claude answers it without the tool's result and doesn't run the call". Always resume with no prompt.
  - A `tool_deferred_unavailable` stop reason exists for when the tool, such as an MCP server, is gone on resume.
  - Resuming in plan mode needs `--permission-prompt-tool`, on v2.1.246 or later.
  - SDK 0.3.x added `CLAUDE_CODE_DISABLE_DEFERRED_TOOL_RESUME` [SRC claude-agent-sdk-typescript/CHANGELOG.md].
- **Design conflict the report missed:** `defer`, `PreToolUse` hooks and SDK hook callbacks do **not** run under `--bare`. The docs say: "Agent SDK hook callbacks don't run either. Don't use bare mode for a run that needs these hooks" [DOCS headless.md:61]. The approval broker depends on hooks, so EM runs cannot use `--bare`. They must use `settingSources: []` plus `strictMcpConfig` and the other isolation steps in V6.

**V3. Codex app-server is experimental and the only Codex surface with interactive approvals. Verdict: PARTIALLY TRUE.**
- The sentence "The app-server command is experimental and isn't supported for production workloads" is on `learn.chatgpt.com/docs/mcp-server.md` [DOCS].
- `app-server.md` itself labels only the WebSocket transport "experimental and unsupported", plus some individual methods [DOCS].
- **Correction:** the *stable* Python SDK `openai-codex` 0.172.0 ("Production/Stable" on PyPI) "controls the local Codex app-server over JSON-RPC" and takes an `approval_handler` [DOCS codex-sdk.md:163,175; SRC sdk/python/src/openai_codex/client.py:220-223]. So there is a supported, stable wrapper with interactive approvals. A Python sidecar is an alternative to a home-grown TS JSON-RPC client, but you must pass your own handler (see V4).
- **Correction on replay:** pending server requests *are* replayed to a reconnecting connection.
  - The code path: [SRC codex-rs/app-server/src/outgoing_message.rs:634-700 `replay_requests_to_connection`; request_processors/thread_lifecycle.rs:1365-1372].
  - The state is in memory only. With the default stdio transport the server runs in `single_client_mode` and shuts down when stdio closes [SRC codex-rs/app-server/src/lib.rs:847,1253]. A stdio-driven app-server therefore does **not** survive a driver disconnect.
  - To disconnect and reconnect you need `--listen unix://` or the managed `codex app-server daemon start|stop|restart|update` [SRC codex-rs/cli/src/main.rs:646,2491-2496]. That daemon has a restart-recovery snapshot that cold-resumes persistent root threads [SRC codex-rs/app-server/src/daemon_thread_recovery.rs].
  - Under the managed `humanCommand` checkpoint, "With no capable connection when approval is requested, the command is rejected" [SRC codex-rs/app-server/README.md:17-18].
- Non-loopback WebSocket listeners "currently allow unauthenticated" access unless `--ws-auth` is set [DOCS app-server.md:78-86].
- Confirmed in source: the approval enums `accept`, `acceptForSession`, `acceptWithExecpolicyAmendment`, `decline`, `cancel` [SRC v2/item.rs], `turn/steer` [SRC common.rs:1158], and the policies `untrusted`, `on-request`, `granular`, `never` [SRC protocol.rs:1183-1195].

**V4. Codex Python low-level client accepts everything by default. Verdict: CONFIRMED.**
- `_default_approval_handler` returns `{"decision": "accept"}` for both `item/commandExecution/requestApproval` and `item/fileChange/requestApproval` [SRC sdk/python/src/openai_codex/client.py:833-839]. It is wired in as `approval_handler or self._default_approval_handler` [SRC client.py:223].
- The high-level `ApprovalMode` has only `deny_all`, which maps to policy `never`, and `auto_review`, which maps to `on_request` plus the `auto_review` reviewer [SRC _approval_mode.py].

**V5. Codex TS SDK wraps `codex exec --experimental-json` and has no approval callback. Verdict: CONFIRMED.**
- The command is built at [SRC sdk/typescript/src/exec.ts:95].
- The only approval-related option is `--config approval_policy=...` [SRC exec.ts:169-170].
- `codex-sdk.md` itself points to app-server for "approvals" [DOCS].

**V6. `claude -p` without `--bare` runs repo hooks and MCP servers in an untrusted folder. Verdict: CONFIRMED.**
- Quote: "Without `--bare`, a `-p` session runs the hooks in a project's `.claude/settings.json` and connects the servers in its `.mcp.json`, even in a folder you've never trusted" [DOCS headless.md:41].
- In bare mode Claude Code "never reads OAuth credentials or the system keychain" [DOCS headless.md:49].
- `--bare` "will become the default for `-p` in a future release" [DOCS headless.md:73]. Plan for this: hooks would silently stop running if the default flips and you don't set the mode explicitly.
- Missed facts [DOCS agent-sdk/claude-code-features.md §"What settingSources does not control"]:
  1. The SDK `query()` default is to load **all** settings sources: user, project and local.
  2. Some inputs are read **even with `settingSources: []`**:
     - `~/.claude.json`;
     - auto memory in `~/.claude/projects/<project>/memory/`;
     - managed and server-managed settings;
     - **claude.ai MCP connectors, whenever the session is signed in with a claude.ai login.** "Passing `mcpServers: {}` does not suppress the connectors."
  3. Consequence: an EM mission run on the owner's subscription would inherit the owner's personal claude.ai connectors (for example Gmail or Drive). That would break the personal/professional domain split.
  4. Required per mission: `strictMcpConfig: true` or `ENABLE_CLAUDEAI_MCP_SERVERS=false`, `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, and a per-mission `CLAUDE_CONFIG_DIR`.

**V7. Session store mirroring is best-effort and its key is tied to the working directory. Verdict: CONFIRMED** [DOCS agent-sdk/session-storage.md:306-310, 89].
- A failed batch gets three attempts in total, then a `mirror_error` and the batch is dropped. "A call that times out isn't retried."
- Deduplicate by `entry.uuid`.
- The Postgres reference adapters exist in both repos [SRC claude-agent-sdk-typescript/examples/session-stores/postgres/; claude-agent-sdk-python/examples/session_stores/postgres_session_store.py].
- Addition: `CLAUDE_CODE_PROJECT_DIR_NAME` needs SDK v0.3.234 or later and must be set beside `CLAUDE_CONFIG_DIR`. It must also be set in the *host* process environment for helpers such as `listSessions`.

**V8. No SDK session timeout, and `maxBudgetUsd` can overshoot. Verdict: CONFIRMED in substance; the quote is a paraphrase.**
- The no-timeout rows are verbatim [DOCS agent-sdk/hosting.md:339,342].
- The docs do not say "can overshoot". They say "The estimate can pass this value, so leave headroom" [DOCS agent-sdk/typescript.md:572] and "Spend can pass the cap" [DOCS cli-reference.md:106].
- **Missed fact that matters for hold-then-defer:** `maxBudgetUsd` and `--max-budget-usd` count only the current call's spend. "Totals restored from a resumed session don't count" [DOCS cost-tracking.md:75; cli-reference.md:106].
- Every defer-and-resume cycle therefore **resets the engine-side cap**. The driver's `BudgetGuard` must accumulate across resumes in Postgres. It is the real cap, not merely the primary one.

**V9. Sandbox escapes in both engines in 2026. Verdict: CONFIRMED, with corrections.**
- **CVE-2026-25725 / GHSA-ff64-7w26-62rf**: affects versions below 2.1.2, patched in 2.1.2, published 2026-02-06 [SRC GitHub advisory API, anthropics/claude-code]. The primary source is GHSA, not only NVD.
- **CVE-2026-19591**: Codex CLI 0.72.0–0.130.0, fixed in 0.131.0, posted on openai.com on 2026-10-30 [DOCS openai.com/security/advisories/cve-2026-19591]. It is better described as an *approval bypass* triggered by repository instructions (a Git command run through PowerShell) than as a sandbox escape.
- **"Overpatch"**: there is no CVE and no OpenAI advisory. It was fixed in Codex CLI 0.149.0 [3P CSA research note, BleepingComputer].
- **CVE-2026-55607**: the report understates it. The GHSA title is "Sandbox Escape via Git Worktree Path Confusion Allows Unsandboxed Code Execution" (versions 2.1.38 up to 2.1.163) [SRC GHSA-7835-87q9-rgvv]. This bears directly on the use of engine-native `--worktree` and `isolation: worktree`.

**V10. The [UNVERIFIED] items.**
- **Codex `thread/goal/set` `tokenBudget` is a hard stop? REFUTED.** It is a soft limit.
  - On reaching the budget the goal becomes `budget_limited`, and the engine *injects a steering message*: "do not start new substantive work… Wrap up this turn soon" [SRC codex-rs/ext/goal/src/extension.rs:520-549; ext/goal/templates/goals/budget_limit.md].
  - The model keeps running until it ends the turn. Use `thread/tokenUsage/updated` plus `turn/interrupt` from the driver as the hard cap.
- **ACP approval with edited input? REFUTED for standard ACP v1.** `RequestPermissionResponse.outcome` is either `cancelled` or `selected {optionId}`. The options are `allow_once`, `allow_always`, `reject_once` and `reject_always`. There is no field for modified tool input, only the free-form `_meta` [SRC agent-client-protocol/schema/v1/schema.json].
  - On `session/cancel`, the client "MUST respond to all pending `session/request_permission` requests with this `cancelled` outcome". The ACP "cancel the turn and re-prompt later" path therefore discards the pending call.
- **`spawnClaudeCodeProcess` over `docker exec`? COULD NOT VERIFY.** The docs only say it is for "VMs, containers, or remote environments". With `prewarm()` you must pass a `cwd` that exists on the remote side [DOCS agent-sdk/typescript.md:165,599]. There is no Python equivalent in `types.py`.

**Other report claims re-checked:**

| Claim | Verdict | Evidence or correction |
|---|---|---|
| "ChatGPT plans include 'Codex in the CLI, SDK, or IDE extension'" | **REFUTED (wrong attribution)** | That bullet belongs to the **API Key** card ("Great for automation in shared environments like CI"). The Plus card says "Codex on the web, in the CLI, in the IDE extension, and on iOS", with no SDK. The Free and Go cards list only the desktop app [DOCS learn.chatgpt.com/docs/pricing.md:59,103]. |
| ChatGPT auth in CI is an "advanced… trusted private automation" path | Confirmed | Also says: "Do not use this workflow for public or open-source repositories" and "Do not share the same file across concurrent jobs or multiple machines". That rules out sharing one `auth.json` across parallel EM workers. "The right way to authenticate automation is with an API key" [DOCS auth/ci-cd-auth.md]. |
| App-server auth "has never been permitted for commercial or hosted services" | Confirmed | [DOCS app-server.md] |
| `codex mcp-server` removed | Confirmed | [DOCS mcp-server.md, codex-sdk.md:16] |
| Gemini CLI ToS names OpenClaw | Confirmed verbatim | [SRC gemini-cli/docs/resources/tos-privacy.md:10-14]. `gemini --acp` exists [SRC docs/cli/acp-mode.md:8-11; packages/cli/src/config/config.ts:373]. The CLI reference table still lists only `--experimental-acp`, called "Agent Code Pilot" there. |
| ACP 1.22.0 (2026-11-23), Apache-2.0, methods | Confirmed | [SRC CHANGELOG.md, LICENSE, docs/protocol/v1/overview.mdx]. Hermes Agent and OpenClaw are both on the agents list. The Claude adapter repo now redirects from `zed-industries` to `agentclientprotocol/claude-agent-acp` (Apache-2.0). `codex-acp` shows "NOASSERTION" as its license on GitHub. |
| canUseTool can stay pending indefinitely; Python needs the dummy-hook workaround | Confirmed | [DOCS agent-sdk/user-input.md:15,123; python.md:1246]. Deny rules beat hooks and `bypassPermissions`. "Auto-approved tools never reach `canUseTool`" [DOCS agent-sdk/permissions.md:27,94]. |
| HTTP hook `onFailure: "block"` (v2.1.295 or later), 600 s default | Confirmed | **The default is fail-open:** "On most events, when a hook fails or times out, Claude Code still carries out the action" [DOCS hooks.md]. `onFailure: "block"` is mandatory, not optional. |
| `priority: now/next/later` | Confirmed | `now` with a human origin needs v2.1.286 or later [DOCS agent-sdk/typescript.md:1811-1815]. |
| Agent teams experimental | Confirmed | [DOCS agent-teams.md:11] |
| Sandbox reads `~/.ssh`; `allowUnsandboxedCommands` | Confirmed | [DOCS sandboxing.md:32,243] |
| Hermes "reportedly" delegates to Claude Code and Codex [3P] | Confirmed in source | `skills/autonomous-ai-agents/{claude-code,codex}/SKILL.md` exist. They drive `claude -p` or tmux `send-keys`, and `codex exec`, including documenting `--dangerously-bypass-approvals-and-sandbox`. There is no approval-protocol integration [SRC verify-hermes-agent @4b88664]. OpenCode appears only in `plugin-catalog/`. |
| OpenClaw: Codex through the app-server plugin, others through ACPX | Confirmed | [SRC verify-openclaw docs/tools/acp-agents.md:21,34,57] |
| OpenCode permission reply API | Confirmed | `session.permission.reply` [SRC opencode/packages/server/src/handlers/permission.ts:77-82]. The version is now v2.4.2. |
| vibe-kanban vendor shut down | Partially true | The README says "Vibe Kanban is sunsetting", yet commits and releases continued on 2026-11-29 (0.1.47). claude-squad is AGPL-3.0 (confirmed). Crystal says "(Crystal is now Nimbalyst)". |

### Important facts the report missed

1. **Many more Claude Code advisories in 2026** [SRC GitHub advisory API, anthropics/claude-code]. These directly affect the "mount the worktree read-write into the container" design and support "container as the boundary":
   - CVE-2026-88968: Edit-tool TOCTOU that writes outside the workspace from inside the macOS sandbox. Fixed in 2.1.251, published 2026-10-26.
   - CVE-2026-103435: write-time symlink TOCTOU, an arbitrary file write by anyone who can write to the workspace. Fixed in 2.1.129.
   - CVE-2026-86063: a plugin's pinned commit SHA could be bypassed by a branch with the same name. Fixed in 2.1.179.
   - CVE-2026-103012: managed settings were not applied when a stored API key was preferred over the Enterprise or Team sign-in. Fixed in 2.1.260. This is relevant if company-managed policy is ever relied on.
   - CVE-2026-40068: trust-dialog bypass through git worktree spoofing.
   - CVE-2026-39861: sandbox escape through symlink following.
   - CVE-2026-33068: trust bypass through a repo-controlled settings file.
   - CVE-2026-21852: repo env config leaking data before the trust prompt.
2. **More Codex advisories** [DOCS openai.com/security/advisories]:
   - CVE-2026-19592: a malicious repo-local Git config makes Git run an attacker-chosen program "without sandbox restrictions or user approval". Affects Codex CLI 0.102.0–0.130.0 on Linux, macOS and Windows, fixed in 0.131.0.
   - CVE-2026-19590 and CVE-2026-19593 (Desktop): Git hooks and attribute filters.
   - Lesson: **untrusted repos are an execution vector through git itself.** The worker should clone and fetch with hardened git config, for example `core.fsmonitor=`, `core.hooksPath=/dev/null` and `protocol.file.allow=never`. The agent container should never see a repo-local config it cannot override.
3. **Claude SDK patch releases contain "Breaking:" entries.** In 0.3.32x–0.3.332 there are breaking changes to hook option shapes, `setPermissionMode()` return types and the MCP JSON-RPC id type. Also, "sandboxed Bash commands are no longer auto-approved unless `autoAllowBashIfSandboxed: true`" [SRC claude-agent-sdk-typescript/CHANGELOG.md]. Semver gives no protection, so pin exact versions and run the contract tests.
4. **A shell command rewritten by a `PermissionRequest` hook gets its own sandbox decision**: "a sandbox-excluded rewrite runs outside it" [SRC CHANGELOG.md, 0.3.32x]. Policy hooks that rewrite commands can therefore move them out of the sandbox.
5. **OpenCode dropped Claude Pro and Max subscription support in Feb 2026** after Anthropic's clarification [3P The Register 2026-02-20]. "OpenCode as the non-Anthropic engine" holds, but OpenCode cannot be a route to the Claude subscription.
6. **The Codex managed daemon** (`codex app-server daemon`, with restart recovery) is the right deployment shape for a disconnect-tolerant Codex driver on the VPS. Do not spawn app-server as a stdio child (see V3).

### Net effect on the recommendation

The architecture holds:
- the Claude Agent SDK is primary;
- Codex runs through app-server;
- ACP covers breadth;
- we own the driver;
- each mission gets its own container.

Required changes:
- (a) Do not use `--bare` for EM runs. Use `settingSources: []`, `strictMcpConfig`, auto memory disabled and a per-mission `CLAUDE_CONFIG_DIR`, and never run the owner's claude.ai login inside missions.
- (b) Make `BudgetGuard` cumulative across resumes, and treat Codex `tokenBudget` as a soft limit.
- (c) Run Codex app-server as a daemon or on a Unix socket, not as a stdio child, if you rely on approval replay.
- (d) In the ACP driver, drop "approve with edits" and treat "cancel and re-prompt" as losing the call.
- (e) Fix the OpenAI plan attribution. ChatGPT plans list the CLI and IDE extension, not the SDK, and ChatGPT `auth.json` must not be shared across concurrent workers.
- (f) Harden git configuration on the worker, given the 2026 git-vector CVEs in both engines.

Verification sources (in addition to the report's):
- https://github.com/anthropics/claude-code/security/advisories
- https://code.claude.com/docs/en/agent-sdk/claude-code-features.md
- https://code.claude.com/docs/en/agent-sdk/cost-tracking.md
- https://openai.com/security/advisories/
- https://openai.com/security/advisories/cve-2026-19592/
- https://learn.chatgpt.com/docs/pricing.md
- https://github.com/BloopAI/vibe-kanban
- https://www.bleepingcomputer.com/news/security/researchers-escape-openai-codex-sandbox-to-run-commands-on-host/
