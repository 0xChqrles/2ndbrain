# Claude Code ultracode sessions as the execution plane

Research date: 2026-11-29. Scope: whether and how Claude Code sessions in `code`, `deepcode` and `ultracode` modes can serve as the execution plane for task-agent missions, where Claude Code's own Workflow tool and Agent tool (subagents) run the multi-agent part instead of our orchestrator. This report merges two independent investigations: one based on docs, one based on inspecting the package and binary. Where they disagree, the disagreement is stated and the primary evidence wins.

**No session was started and no model call was made.** All findings come from the installed CLI binary, the SDK package, and the official docs. Every runtime behaviour therefore stays [UNVERIFIED] until a live spike runs (§12). A live spike needs an API key and real spend, so it needs the owner's approval.

**Evidence tags** (the same as `coding-agents.md`):
- **[SRC]**: read from the binary's strings or from the SDK package's type and source files.
- **[DOCS]**: official docs at `code.claude.com/docs/en/…`, the support center, or the pricing page.
- **[3P]**: a third-party source.
- **[UNVERIFIED]**: inferred, not confirmed.

**Versions and artifacts**
- CLI 2.1.332, a native Bun Mach-O arm64 binary at `~/.local/share/claude/versions/2.1.332`.
- `@anthropic-ai/claude-agent-sdk@0.3.332`. Its `manifest.json` pins CLI 2.1.332, and the binary sizes match, so the CLI and the SDK are the same build.
- The binary strings and the unpacked SDK are in the session scratchpad. They are listed in §13.

---

## 0. TL;DR

1. **The owner's model matches the software.** Ultracode is a built-in Claude Code setting. With it on, the session writes JavaScript workflow scripts (`agent()`, `parallel()`, `pipeline()`, `phase()`, `log()`), and a runtime inside the CLI runs them as background tasks [SRC, DOCS workflows.md]. We should not build subagent orchestration. Our system should:
   - choose the mode;
   - set the guardrails: settings, permissions, hooks, env caps and the proxy budget;
   - watch the event stream.
2. **"deepcode" is not a Claude Code feature.** It appears 0 times in the binary, the docs and the SDK types [SRC]. It is our label. We map it to a plain session at high effort that may use the Agent tool for subagents but not workflows.
3. **Ultracode is a setting, not an effort level.** Turn it on with `settings.ultracode: true` (through `options.settings` or `--settings`), with `--effort ultracode` (which also sets `xhigh`), or with `applyFlagSettings` [SRC, DOCS]. The `ultracode` keyword works only in text a human typed; it never fires in `-p` prompts or in SDK prompts without a human stamp [DOCS workflows.md].
4. **Headless works, but with sharp edges:**
   - `Workflow` must be explicitly allowed.
   - One-shot `-p` runs kill workflows after 10 minutes of idle time once input has closed.
   - `interrupt()` kills background workflows unless the client declares `perTaskStopAffordance: true`.

   Use streaming-input mode [SRC, DOCS headless.md].
5. **Governance works at the session boundary:**
   - Subagents and workflow agents run inside the same CLI process. They use the same `ANTHROPIC_BASE_URL` and key, the same tool pool (narrowed, never wider except as noted), the same deny rules and the same container.
   - So our llmproxy sees and caps every call, and halt or `docker kill` stops all of them [SRC-inferred, high confidence].
   - Workflow agents cannot spawn agents or workflows [SRC].
6. **Native caps:**
   - Workflow concurrency is `min(16, max(2, CPUs−2))` by default and can be set from 1 to 256 with `CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS`.
   - Each workflow run is limited to 1,000 agents. The limit is fixed.
   - Agent-tool subagents nest to depth 3 by default.
   - The Agent tool's limit of 20 concurrent subagents **is not enforced while ultracode is on** [SRC].
7. **Cost is the largest unknown.** The two investigations differ by a factor of about 10 on the same anchor data (§9). The package-inspection reading is better supported [SRC]: about $10 per 1M "reported subagent tokens" on Opus 5.5 and about $5 on Sonnet 5.5, so a typical ultracode mission costs $25–80 on Opus. Measure it before fixing budgets.
8. **Terms:** an always-on orchestrator must use an API key. That is our existing D-32 [DOCS legal-and-compliance.md].

---

## 1. Ultracode, effort and the Workflow tool

**Effort levels**
- The levels are `low | medium | high | xhigh | max`, plus `auto`, which clears the saved level [SRC `sdk.d.ts:762`].
- Default levels: `medium` on Opus 5.5, Sonnet 5.5, Haiku 5.5 and Fable 5.2; `xhigh` on Opus 4.7 [DOCS model-config.md].
- `max` lasts only for the session unless it comes from `CLAUDE_CODE_EFFORT_LEVEL`.
- The effort level is resolved in this order [SRC]:
  1. the `CLAUDE_CODE_EFFORT_LEVEL` env var;
  2. a level chosen in the session (`/effort` or `applyFlagSettings`);
  3. `--effort`;
  4. settings (`effortLevel`, `modelSettings`);
  5. the model's default.
- Related caps and variables:
  - `maxEffortLevel` caps effort on the client [SRC];
  - `CLAUDE_CODE_SUBAGENT_EFFORT` sets subagent effort [SRC env list];
  - `CLAUDE_EFFORT` is exposed to hooks and Bash [SRC `sdk.d.ts:213`].

**Ultracode** is "standing dynamic-workflow orchestration at any effort level" [SRC `sdk.d.ts:10011`]. The reminder injected into the model reads: "Ultracode is on: optimize for the most exhaustive, correct answer — not the fastest or cheapest. Use the Workflow tool on every substantive task; token cost is not a constraint…" [SRC]. **Only our caps restrain it.**

| Way to turn it on | Effect | Use from an orchestrator? |
|---|---|---|
| The keyword `ultracode` in a prompt | Turns on the Workflow tool for that one turn. It works only in human-typed input: the TUI, the IDE, Remote Control, or an SDK message stamped `origin:{kind:"human"}`. It does not work in `-p`, unstamped SDK prompts, scheduled prompts or webhooks. `workflowKeywordTriggerEnabled:false` disables it [DOCS workflows.md; SRC `sdk.d.ts:8189`] | **No.** Never stamp machine text, or relayed chat text, as human |
| `/effort ultracode [on\|off]` | Session only; the effort level is unchanged [DOCS] | Interactive only |
| `--effort ultracode` | Ultracode on and the level set to `xhigh`. The binary maps `{ultracode:"xhigh"}`; `--help` doesn't list the value [SRC] | Yes, as a CLI flag |
| Settings `"ultracode": true` | Session scoped. In the SDK, pass it in `options.settings` [SRC `sdk.d.ts:10011`] | **Yes (preferred)** |
| `query.applyFlagSettings({ultracode:true, effortLevel:'xhigh'})` | Mid-session, streaming input only. **An `effortLevel` change sent without `ultracode` turns ultracode off**, so always send both keys [SRC `sdk.d.ts:3318-3330`] | Yes, for an approved mid-mission mode change |

- `options.effort` is typed without `'ultracode'`, but the SDK forwards it to `--effort` without checking [SRC `sdk.mjs`]. Passing it that way is [UNVERIFIED] at runtime; use the settings key.
- **Requirements:** workflows must be enabled (they are on by default on paid plans and with API access; on Pro, turn them on in `/config`), and the model must support `xhigh`. Supported models: Opus 5.5, Sonnet 5.5, Haiku 5.5, Opus 5, Sonnet 5, Opus 4.8, Opus 4.7 and Fable [DOCS model-config.md].
  - If a requirement fails, you get errors such as "dynamic workflows are off" or "<model> does not support it" [SRC].
  - To turn workflows off: `disableWorkflows`, `CLAUDE_CODE_DISABLE_WORKFLOWS` or `enableWorkflows:false` [SRC `sdk.d.ts:8169-8183`].
  - There is no env var that turns ultracode on [SRC].
- **What ultracode skips** [DOCS workflows.md; SRC]:
  - the "Large workflow" warning (above 25 agents or 1.5M projected tokens);
  - **the Agent tool's concurrent-subagent limit**: the check returns early when ultracode is on [SRC function `Pr`, off ~38969688];
  - auto mode's approval prompt on the first workflow launch.

**The Workflow tool** [SRC `sdk-tools.d.ts:2868-2900, 4338-4378`; DOCS workflows.md]
- It is built in (`BUILTIN_TOOL_NAMES` includes `'Workflow'`).
- Input: `script | name | scriptPath`, plus `args` and `resumeFromRunId`.
- Output: `{status:"async_launched"|"remote_launched", taskId, taskType:"local_workflow"|"remote_agent", workflowName, runId, transcriptDir, scriptPath}`. Workflows are **background tasks**.
- A script begins with `export const meta = {name, description, phases}`. It runs in an isolated VM with no `import()`, no filesystem and no shell (the agents do that work). `Date.now()` and `Math.random()` throw.
- **Scripts run only on the native Bun binary.** On another runtime: "This process is not running on Bun … run the native `claude` binary (the Agent SDK launches it by default)" [SRC]. Never set `executable:'node'` on a JS bundle.
- **Workflow agents** have agent type `workflow-subagent` and `tools:["*"]`, minus `SendUserMessage`, `Agent` and `Workflow` [SRC]. **They cannot nest agents or workflows.** They receive the parent's tool pool and permission context (`parentTools`, `toolPermissionContext`) [SRC off ~47186480].
- The `agent()` options documented publicly are `model`, `schema`, `label` and `stallMs`. The binary also accepts `isolation:'worktree'` and `agentType`; `isolation:'remote'` "is not available in this build" [SRC].
- The bundled `/workflow-authoring` skill is the reference that the docs point to.

**Workflow size** [SRC `sdk.d.ts:8185-8187`; DOCS settings-reference.md]
- Setting `workflowSizeGuideline: unrestricted | small | medium | large`, labelled "Dynamic workflow size" in `/config`.
- Targets: small means fewer than 5 agents, medium fewer than 10, large fewer than 50. `unrestricted` sends no guideline.
- The default is `medium`, or `small` on Pro.
- "This is a guideline, not an enforced limit."
- The warning thresholds are set by `CLAUDE_CODE_WORKFLOW_SIZE_WARNING_AGENTS` and `…_TOKENS`.

## 2. Headless and SDK operation

- **Availability:** workflows and the Agent tool work in `claude -p` and the Agent SDK [DOCS workflows.md].
- **Permissions:** nobody is asked when a Workflow call is made. The call goes through normal permission evaluation and is **denied unless something allows it**. Any of these allows it:
  - an allow rule, `Workflow` or `Workflow(<name>)`;
  - auto mode;
  - `bypassPermissions`;
  - a `PreToolUse` hook that returns allow (not enough on its own in plan mode);
  - `canUseTool`, or `--permission-prompt-tool`.

  [DOCS workflows.md]
- **One-shot runs** (`-p`, or a string prompt with stdin closed):
  - The process waits for background subagents and workflows after the last turn. It stops them after **10 minutes of continuous idle time on the main thread**. The timer starts at the first idle moment after input closes, and background progress does not reset it [SRC: `backgroundWaitFirstIdle ??= now` … "Set CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0 to wait indefinitely"; DOCS headless.md].
  - **A 30-minute workflow in a plain `-p` run is killed.** Set the variable to 0, or use streaming input.
  - A task notification can follow a `result` and start another turn [DOCS headless.md]. Consume the stream until it ends.
- **Streaming-input mode** (an `AsyncIterable` prompt, input open):
  - It has no idle ceiling, because the ceiling applies only after input closes [SRC]. The host decides when to close.
  - Without `perTaskStopAffordance: true`, `interrupt()` also kills background agents and workflows. With it, background tasks are spared, and you stop them one by one with `stopTask(taskId)`. A running observer still stops [SRC `sdk.d.ts:1930-1952, 5082`].
  - `backgroundTasks()` lists the live tasks [DOCS typescript.md].
- **Budget limits:** reaching `maxBudgetUsd` or `--max-budget-usd` stops background agents, and the query ends with `error_max_budget_usd` [SRC, DOCS].
- **Signals:** SIGTERM exits with code 143 and records no result. SIGINT or `interrupt()` ends cleanly [DOCS headless.md].
- **Subscriptions:** on a subscription, the pause at usage limits **does not apply** in `-p`, the SDK or background sessions; affected agents fail instead [DOCS workflows.md]. This does not matter with an API key.
- **`--bare`** disables background commands and background subagents. Treat workflows as disabled too [DOCS headless.md; UNVERIFIED for workflows]. We never use `--bare` anyway, because it disables hooks (D-73).

## 3. Governing subagents and workflow agents

**Hooks and callbacks**
- `PreToolUse` and `PostToolUse` fire for subagent tool calls [DOCS sub-agents.md].
- SDK hook input carries `agent_id` and `agent_type` inside a subagent. The SDK's guidance is to "use this field (not agent_type)" [SRC `sdk.d.ts:203-208`; DOCS agent-sdk/hooks.md].
- `canUseTool` options carry `agentID` and `toolUseID` [SRC `sdk.d.ts:310-315`].
- `permission_denied` messages carry `agent_id` [SRC `sdk.d.ts:6233`].
- Workflow agents run as background agents (`isBackgroundAgent:!0`). "Background subagents surface every permission prompt in your main session" [SRC, DOCS], which in the SDK means through `canUseTool`.
- For workflow agents, expect `agent_type: "workflow-subagent"`. That hooks fire for them with `agent_id` set is inferred from the shared spawn path and from the docs' line "agents' tool calls receive the same permission checks and sandboxing" [UNVERIFIED by a live run].
- `SubagentStart` and `SubagentStop` take `agent_id` and `agent_type`. `SubagentStop` also has `agent_transcript_path`, `last_assistant_message` and `background_tasks`. Their outputs only add `additionalContext`, so whether they can block a spawn is [UNVERIFIED] [SRC `sdk.d.ts:10669-10701`].
- To refuse launches, use `PreToolUse` on `Agent` and `Workflow`, or deny rules. `Agent(<type>)` deny rules are honoured for workflow `agent({agentType})` [SRC].

**What narrows and what can widen**
- **Tools:**
  - Subagents inherit the parent's built-in and MCP tools, narrowed by `tools` (an allowlist) and `disallowedTools` (a denylist, applied first) [DOCS sub-agents.md].
  - The only documented widening of built-ins: Glob and Grep can be given to a subagent whose parent lacks them, on macOS, Linux and WSL [DOCS].
  - **The real widening path is `AgentDefinition.mcpServers`**, which can connect MCP servers the session does not have [DOCS].
  - `strictMcpConfig: true` ignores `.mcp.json`, user settings, plugins and MCP declared in on-disk agent frontmatter. It keeps only `options.mcpServers` and the `agents` we pass [SRC `sdk.d.ts:2511-2518`]. **We pass no agent definition with `mcpServers`.**
- **Permission mode:**
  - When the parent runs in `bypassPermissions`, `acceptEdits` or auto, the subagent runs in the same mode, and its own `permissionMode` is ignored.
  - In plan mode, the subagent stays in plan mode.
  - When the parent runs in `default` or `dontAsk`, the subagent definition's mode applies, except that `bypassPermissions` there has no effect (v2.1.267+) [DOCS sub-agents.md].
  - **Deny rules apply in every mode, including `bypassPermissions`** [DOCS permissions].
- **Filesystem-defined agents and workflows:**
  - `.claude/agents/` and `.claude/workflows/` in a repo load unless `settingSources: []` is set (or an explicit list).
  - `-p` skips the trust dialog, so in an untrusted clone these files are an injection surface [DOCS headless.md].
  - `CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS=1` removes the built-in `general-purpose` agent.
- **MCP:**
  - Servers in `options.mcpServers`, including in-process SDK servers, reach subagents by inheritance.
  - `createSdkMcpServer()` servers must not go into `AgentDefinition.mcpServers` [SRC `sdk.d.ts:61-63`].
- `AskUserQuestion` is not available inside subagents.

**Rule we derive:**
- The hard boundary is `disallowedTools` with bare names, plus deny rules.
- No agent definition may declare `mcpServers` or `permissionMode`.
- The parent runs in `dontAsk` with an explicit allowlist, rather than `bypassPermissions`, so a CLI update that adds a tool gets it denied by default.

## 4. Model traffic, models per agent, budgets and caps

**Endpoint and key**
- Agent-tool subagents and workflow agents run **in-process**. `local_workflow` is used "for in-process runs", and runs are built from the parent's context and credentials [SRC `sdk-tools.d.ts:4342`; binary `credentials: e.credentials`].
- They therefore use the same API client, `ANTHROPIC_BASE_URL` and key, and our llmproxy sees every one of their calls [SRC-inferred, high confidence; not an explicit documented guarantee].
- Billed classifier calls also go to the API: auto mode, and the safety classifier on workflow-agent prompts [SRC].
- The exceptions are remote dispatch (`remote_launched`) and the WebFetch preflight (§6).

**Model for each agent**
- The model is resolved in this order [DOCS sub-agents.md]:
  1. the per-call model (the Agent `model` parameter, or a workflow `agent(…,{model})`);
  2. `AgentDefinition.model`;
  3. `CLAUDE_CODE_SUBAGENT_MODEL`;
  4. the main model.
- Overrides:
  - `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1` forces one model on every subagent, teammate and workflow agent.
  - `CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL` overrides the models a script picks ("ignored: CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL is set") [SRC].
  - An `availableModels` allowlist substitutes blocked models [DOCS model-config.md].

**Budget**
- `total_cost_usd`, `modelUsage` and `maxBudgetUsd` cover the "main loop, Task subagents, sidechains, and internal calls such as compaction and Workflow agents" [SRC `sdk.d.ts:6404`].
- They are client-side estimates. They count only spend since this `query()` started, so a resume resets them [R:coding-agents]. The check runs after each response, so spend can overshoot by one response.
- `maxTurns` applies to the main loop only. `AgentDefinition.maxTurns` applies per subagent. Whether `maxTurns` applies to workflow agents is not documented [UNVERIFIED].
- A per-workflow budget measured in **output tokens** exists ("Workflow token budget exceeded (X / Y output tokens)"). How an embedder sets it is [UNVERIFIED]. The SDK has a `taskBudget` option [SRC `sdk.d.ts:2085`].

**Caps** [SRC off 47179427 and 38921821; DOCS workflows.md, env-vars.md]

| Cap | Default | Configurable |
|---|---|---|
| Workflow agents running at once | `Math.min(16, Math.max(2, CPUs−2))` [SRC, confirmed by grep of the binary in this merge] | `CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS`, 1–256 (v2.1.269+) |
| Agents per workflow run | `Fs=1000` (`WorkflowAgentCapError`) | No |
| Items per `parallel()` or `pipeline()` call | 4,096 | No |
| Agent-tool subagents running at once | 20 (`V2t=20`) | `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS`, which can lower it. **Not enforced under ultracode** |
| Subagent nesting depth | 3 below the main conversation | `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH` (1 turns nesting off) |
| Total subagents per session | no limit [DOCS] | see the disagreement in §10 |
| Subagent stall timeout | 600,000 ms; at most 5 restarts | `CLAUDE_ASYNC_AGENT_STALL_TIMEOUT_MS` |
| A second internal gate, `na=50`, next to the concurrency gate | purpose unknown | [UNVERIFIED] |

## 5. Worktree isolation

- **Location and branch:** an isolated agent (`isolation:"worktree"`) gets a worktree at `<repo>/.claude/worktrees/<name>` on branch `worktree-<name>`. The worktree is held with `git worktree lock` while the agent runs [DOCS worktrees.md; SRC].
- **Requirements** [DOCS]:
  - a git repo, or `WorktreeCreate`/`WorktreeRemove` hooks for other version control; otherwise the error is "Can only use --worktree in a git repository";
  - a writable, shared `.git`;
  - `.claude` and `.claude/worktrees` must not be symlinks.
- **Base:**
  - `worktree.baseRef: "fresh"` (the default) branches from `origin/<default>` after a fetch with a 5-second timeout. If there is no remote or no cached `origin/HEAD`, it falls back to local `HEAD`.
  - `"head"` branches from the current `HEAD` and skips the fetch [DOCS].
  - **Set `"head"` so agents branch from the mission branch, not from origin's default branch.**
- **Cleanup:**
  - A worktree whose `git status` is clean and that has no new commits is removed when its agent finishes. Otherwise it stays until the sweep after `cleanupPeriodDays` (default 30).
  - `-p` runs never clean up `--worktree` worktrees [DOCS].
- **Guards:**
  - Bash commands whose cwd resolves to the main checkout are refused, and so are git redirects into it.
  - **`cp` and shell redirects into the main checkout are not blocked** [DOCS].
  - The container stays the security boundary. The worktree sandbox escape GHSA-7835-87q9-rgvv is in `coding-agents.md`.
- **Caveats for a fresh clone inside the container** [DOCS]:
  - It works, and a normal clone sets `origin/HEAD`.
  - Partial clones (`--filter=blob:none`) can fail.
  - `includeIf` in `.git/config` blocks worktree creation; our hardened git already forbids it.
  - The repo's own filter drivers are skipped, and LFS needs `git lfs pull`.
  - Add `.claude/worktrees/` to `.git/info/exclude`, and use `.worktreeinclude` for untracked files the agent needs.
  - Disk use is one checkout per isolated agent. `worktree.symlinkDirectories` and `sparsePaths` reduce it [SRC `sdk.d.ts:8128-8146`].

## 6. WebSearch and WebFetch behind a `--network none` container and an allowlisting proxy

- **WebSearch** is an Anthropic **server tool** (`web_search_20250305`) [SRC]. It travels inside the Messages request to `ANTHROPIC_BASE_URL` and runs on Anthropic's search backend, which cannot be configured [DOCS tools-reference.md].
  - It costs $10 per 1,000 searches [DOCS pricing].
  - Interactive sessions allow 200 per session, shared with subagents (`CLAUDE_CODE_MAX_WEB_SEARCHES_PER_SESSION`). The docs-based report gives the limit as "per turn in `-p`" [DOCS], so the exact scope is uncertain. It is not available on Bedrock.
  - The proxy sees the tool use and its results, but **the search query leaves through Anthropic** to a third-party search backend.
  - **Our llmproxy rejects server tools by design** (D-54, SEC-01, §9.10), so WebSearch is unavailable inside our containers unless we change that.
- **WebFetch runs on the client.** The CLI downloads the page from inside the container, following `HTTP(S)_PROXY`. A separate model call, which also goes through the proxy, then summarizes it [DOCS data-usage.md].
  - **Preflight:** before each fetch, it sends the hostname to the hard-coded `https://api.anthropic.com/api/web/domain_info?domain=…`. This call ignores `ANTHROPIC_BASE_URL` and `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`. Disable it with `skipWebFetchPreflight: true` [SRC `sdk.d.ts:9651`; DOCS].
  - WebFetch refuses `localhost` and hostnames without a dot.
  - To disable WebFetch: `CLAUDE_CODE_DISABLE_WEB_FETCH=1`, or a deny rule.
  - The built-in `web-fetch` subagent still obeys `WebFetch` rules and `PreToolUse` hooks. Only the `SubagentStart` and `SubagentStop` hooks from managed settings run for it [DOCS tools-reference.md].
- **Other egress** to block or allow deliberately:
  - telemetry and feature flags (`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, which also turns off feature-flag evaluation);
  - the auto-updater;
  - plugin and marketplace sync;
  - remote MCP;
  - OAuth refresh (only with a subscription).

## 7. Terms and billing

- **Legal page** [DOCS legal-and-compliance.md]:
  - OAuth "is designed to support ordinary use of Claude Code and other native Anthropic applications".
  - "Developers building products or services … including those using the Agent SDK, should use API key authentication".
  - Advertised limits "assume ordinary, individual usage".
  - Enforcement may come "without prior notice".
  - The page does not stop an end user from signing in to the unmodified binary with their own subscription.
- **Agent SDK overview:** "Unless previously approved, Anthropic does not allow third party developers to offer claude.ai login or rate limits for their products, including agents built on the Claude Agent SDK" [DOCS].
- **Support article 15036540** (updated 2026-10-07): when you are signed in with a plan, the SDK and `claude -p` draw from subscription limits. Max, Ultra and Team include monthly API credits that cover the SDK and `claude -p` when used with a **Console API key** [DOCS]. The amounts, about Max $100 and Ultra $200, come from `models.md`.
- **Our reading, which is not legal advice:**
  - An owner-attended session on the unmodified CLI with their own subscription is permitted. That is how the owner uses ultracode today.
  - **An always-on, unattended orchestrator must use an API key.** This is unchanged from D-32 [UNVERIFIED as legal interpretation].
- **Ultracode billing:**
  - It "uses more tokens … reaches a session or weekly limit sooner" [DOCS].
  - Workflow agents use a 5-minute cache TTL by default. `subagentPromptCacheTtl:'1h'` raises it, and the 1-hour writes are billed at 2× [SRC `sdk.d.ts:9975`].
  - The auto-mode classifier is billed on the API, but not on Pro, Max or Team [SRC].
- Do not use "Claude Code" in a product name [DOCS].

## 8. Observability

**Events from the SDK and stream-json** [SRC `sdk.d.ts`; DOCS headless.md, typescript.md]

| Event | Key fields | Use |
|---|---|---|
| `system/init` | tools, agents, MCP servers, `apiKeySource` | contract test; detect `Workflow` in the tools list |
| `system/task_started` | `task_id`, `run_id`, `tool_use_id`, `task_type` (`local_agent`, `local_workflow`, …), `workflow_name`, `subagent_type`, `spawn_depth`, `parent_task_id`, `is_backgrounded`, `prompt` | the mission's agent tree |
| `system/task_progress` | `usage{total_tokens, tool_uses, duration_ms}`, `last_tool_name`, `summary` (only with `agentProgressSummaries`, which runs a model call about every 30 s and costs tokens) | liveness; per-agent token growth |
| `system/task_updated` | `patch.status`: pending, running, completed, failed, killed or paused | state |
| `system/task_notification` | status completed, failed or stopped; `summary`, `output_file`, `usage`, `origin.runId`, and at the end of a run `workflow_progress` | workflow end |
| `system/background_tasks_changed` | the full set of live tasks (each event replaces the last) | "is anything still running" |
| `tool_progress`, `assistant`/`user` with `parent_tool_use_id`, `agent_id` | `--forward-subagent-text` / `forwardSubagentText` for nested text | `sbrain attach` live view |
| `system/permission_denied` | `agent_id` | the gate's telemetry |
| `result` | `modelUsage` per model (including subagents and workflow agents), `total_cost_usd` | cross-check against the ledger |

- **Undocumented extras** appear in the binary: `workflow_progress` (rows per agent and per phase), `workflow_agent_tool_calls`, and `usage_limit_wait`. So do the runtime records `workflow_phase`, `workflow_agent` (start, done, error, cached) and `workflow_log`. Their form on the wire is [UNVERIFIED]. Read them if present; don't depend on them.
- **Transcripts:** each agent's transcript is written under `WorkflowOutput.transcriptDir` and `…/subagents/agent-<id>.jsonl`. `listSubagents()` and `getSubagentMessages()` read them [SRC `sdk.d.ts:1006, 1243-1252`].

## 9. Cost envelope (the two investigations disagree)

Prices per 1M tokens (input / output / cache read / 5-minute cache write) [DOCS pricing; `models.md`]:
- Sonnet 5.5: $2 / $10 / $0.10 / $2.50
- Opus 5.5: $4 / $20 / $0.20 / $5
- Haiku 5.5: $0.10 / $0.50 / $0.01 (prompts of 100K tokens or less)

**Anchors:** three workflows observed in the owner's own sessions reported 2.57M, 1.77M and 1.17M "tokens", 5.51M in total.

| Reading | Basis | Opus 5.5, 5.51M | Sonnet 5.5, 5.51M |
|---|---|---|---|
| A. The figures are billed tokens (mixed cache/input/output; docs-based investigation) | a token-mix assumption | $9.86 (range $4.60–18.57) | $4.93 ($2.30–9.28) |
| B. **The figures are the sum of each agent's final context size** (package inspection) | [SRC] the Agent result's `subagent_tokens` and the progress `tokenCount` come from the last request (`latestInputTokens + latestOutputTokens`) | about $45–65 (about $10 per 1M reported tokens) | about $22–33 (about $5 per 1M) |
| C. The figures are output only | no evidence | $110 | $55 |
| Ceiling: uncached, with cache misses after the 5-minute TTL | — | more than $150 per 2.57M workflow | — |

**Preferred reading: B.**
- It rests on [SRC] evidence about how the counter is computed.
- Reading A treats a context-size counter as a billing counter.
- Model B for a 2.57M workflow: about 25 agents with about 100K final context each, about 30 requests per agent, about 43M cache reads, about 2.1M cache writes and about 0.38M output. That comes to about $27 on Opus 5.5.
- B remains [UNVERIFIED] until `result.modelUsage` is compared with the reported figure in a live run.

**Estimated cost per mission (USD, at API rates)**

| Mode | Shape | Opus-led | Sonnet-led |
|---|---|---|---|
| code | one session, 30–60 requests, ending near 120K context | $1–5 | $0.5–2.5 |
| deepcode (our label) | high or xhigh effort, 3–8 Agent-tool subagents, no workflows | $5–20 | $3–10 |
| ultracode, default `medium` size | an xhigh lead plus 2–4 workflows of 1–2.5M reported tokens each | $25–80 | $12–40 |
| ultracode, `large` or `unrestricted` | 50–200 agents per run | $100–400+ | $50–200 |

- `models.md` gives ultracode as $80–150. That fits reading B at the upper end, or reading C.
- At two ultracode missions a day, spend would be about $1.5–5K a month. This matches the warning in `models.md` that runs can exceed $3,000 a month.

## 10. Where the two investigations disagreed, and the resolution

| Point | Docs-based | Package-based | Resolution |
|---|---|---|---|
| Workflow concurrency formula | "16, fewer with fewer CPUs"; "−2" undocumented | `min(16, max(2, CPUs−2))` | **SRC wins.** Re-confirmed by grep in this merge: `.min(16,Math.max(2,e-2))` sits next to `na=50,Fs=1000` |
| Total subagents per session | `CLAUDE_CODE_MAX_SUBAGENTS_PER_SESSION` removed in 2.1.224 [DOCS changelog] | the name exists in the binary, undocumented | The name appears only in env-name allowlist arrays (grep in this merge). No cap applies [DOCS]. Don't rely on the variable |
| `isolation` on workflow `agent()` | not in the public options [UNVERIFIED] | `isolation:'worktree'` accepted; `'remote'` rejected | SRC supports it; still [UNVERIFIED] at runtime |
| `strictMcpConfig` vs inline `mcpServers` | [UNVERIFIED] | strict keeps only `options.mcpServers` and the passed `agents` | SRC wins. Inline MCP is possible only through agents **we** pass, so we pass none with MCP |
| Background wait in `-p` | "10-minute ceiling" | 10 minutes of **continuous main-thread idle** after input closes; progress doesn't reset it | Compatible; SRC is more precise |
| `subagent_tokens` meaning (cost) | billed tokens | final context size | B preferred (§9); [UNVERIFIED] |
| WebSearch limit scope | 200 per turn in `-p`/SDK | 200 per interactive session, shared with subagents | Unresolved. It doesn't matter for us, because WebSearch is blocked at our proxy |
| Ultracode turned on through `options.effort` | not possible (typed without `ultracode`) | the SDK forwards it to `--effort` without checking | Use `settings.ultracode` instead |

## 11. Implications for this project (summary; the design changes live in the spec revision memo)

- Do not build `spawn_worker`, our own ultracode orchestration, or our own catalogue of subagents and their bounds. Modes become **engine configuration profiles**.
- Keep the container per mission, the egress and credential proxy, the gate, the llmproxy budgets (they now cover every subagent call), the mission state machine, mid-mission chat and the MissionReport.
- The `ClaudeSdkDriver` must:
  - use streaming input with `perTaskStopAffordance:true`;
  - treat a mission as finished only when the `result` has arrived **and** the background-task set is empty;
  - run our own wall-clock watchdog.
- WebSearch stays blocked inside missions. WebFetch is allowed only through `sbrain-egress`, with exact hosts and `skipWebFetchPreflight:true`.
- Corrections for `coding-agents.md`:
  - **L171-173:** ultracode is native. Map deepcode to the Agent tool and ultracode to `settings.ultracode` plus the Workflow tool.
  - **L528 table, ultracode row:** replace N driver handles in N worktrees with one ultracode session. Keep N-handle fan-out only for engines without native workflows.
  - **L530:** add the native caps.
  - **L108:** the idle ceiling kills workflows in one-shot runs.
  - **L389:** subagent worktree facts (`baseRef:"head"`, and `-p` doesn't clean up).
  - **L403/416, `capabilities()`:** add `workflows` and `ultracode`.
  - **Add:** never stamp `origin:{kind:"human"}`, and workflows need the native binary.

## 12. Still [UNVERIFIED], and the cheapest spike that settles each

> **Spec naming (2026-11-29, D-93):** the spec renames these spikes so they do not collide with `docs/spikes/S01-*`: **S-uc0** = S0 + S0′ (plus the §14 checks); **S-uc1** = S1 with S3 folded in, keeping the sub-check letters (a)–(g) below; **S-uc2** = S2, recast as a $0 calibration from local transcripts (§14). Spec references such as `S-uc1(c)` point at this table.

Spikes S0 and S0′ are free. Spikes S1–S3 need an API key and real spend, so **they need owner approval**. Every live spike runs against a toy repo with synthetic content, through a local recording proxy (the M0 llmproxy stub) so traffic and cost are captured.

| # | Unknown | Cheapest test | Cost |
|---|---|---|---|
| S0 | Exact `agent()` options (`isolation`, `agentType`, `maxTurns`); the per-workflow output-token budget; `na=50` | Read the bundled `/workflow-authoring` skill text and the matching binary strings | $0 |
| S0′ | Whether `settingSources:[]` stops `.claude/workflows/` and `.claude/agents/` loading | Static only: grep the loader in the binary. Settled for certain by S1 | $0 |
| S1 | Run on Haiku 5.5 (`CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1`, `workflowSizeGuideline: small`, concurrency 2) to check: (a) **every** workflow-agent and classifier request hits `ANTHROPIC_BASE_URL`; (b) request shapes pass our strict proxy allowlist (beta headers, fields); (c) `PreToolUse` and `canUseTool` fire with `agent_id` for workflow agents; (d) `agent({isolation:'worktree'})` with `baseRef:"head"` inside a container clone; (e) the streaming-input iterator stays open until the last `task_notification`; `perTaskStopAffordance` plus `interrupt()` spares workflows, and `stopTask` stops them; (f) a planted `.claude/workflows/x.js` and `.claude/agents/x.md` stay inert; (g) halt (proxy 503 plus `docker kill`) stops everything within 2 s; (h) the forms of `workflow_progress`, `phase()` and `log()` events on the wire | One synthetic task ("add a function and its test in 3 files") | **under $2** |
| S2 | Cost calibration: the meaning of reported subagent tokens versus `modelUsage` versus the ledger | The same task in ultracode on Sonnet 5.5, then on Opus 5.5, at `medium` size, capped at $40 | **about $15–40** |
| S3 | `send(priority:'now')` during a running workflow: does it interrupt background tasks? | Folded into S1 | included |
| — | WebSearch limit scope; the subscription paths | Not needed: WebSearch is blocked and we use API keys only | — |

## 13. Sources

**Docs** (all at `https://code.claude.com/docs/en/`):
- workflows.md, model-config.md, settings-reference.md, sub-agents.md, headless.md, worktrees.md, tools-reference.md, data-usage.md, env-vars.md, costs.md, legal-and-compliance.md, changelog.md
- agent-sdk/subagents.md, agent-sdk/typescript.md, agent-sdk/hooks.md, agent-sdk/permissions.md, agent-sdk/agent-loop.md, agent-sdk/overview.md

**Other:**
- Pricing: https://platform.claude.com/docs/en/about-claude/pricing
- Support article 15036540.

**Local artifacts** (session scratchpad `<research-scratch>/`):
- binary strings: `cc-strings/all.txt`, `cc2332.strings.txt`;
- SDK packages: `sdk-inspect/pkg/package/` (`sdk.d.ts`, `sdk-tools.d.ts`, `sdk.mjs`, `manifest.json`) and `sdk/x/package/sdk.d.ts`.

The scratchpad is temporary. Re-derive the strings from the pinned CLI version if needed.

**Related reports:** `docs/research/coding-agents.md`, `docs/research/models.md`, `docs/research/security.md`.

## 14. Addendum: adversarial review of the spec revision (2026-11-29)

The spec revision memo was reviewed adversarially before it was applied. The review relied on these extra facts. Each one was re-checked in the same SDK package (`@anthropic-ai/claude-agent-sdk@0.3.332`) before it went into the spec.

**SDK options and fields** [SRC]
- **`verbatimPrompts` / `client_composed`** (`sdk.d.ts:2016-2038`, `7168`, `7274`): by default the CLI runs slash-command dispatch and `@path` expansion on streamed user messages. `verbatimPrompts: true`, or `client_composed: true` on a single streamed message, delivers the text exactly as written. The docs say to use it "when prompt text is assembled from content the end user did not type". On current CLIs the turn also skips the turn-start attachment pass (nested `CLAUDE.md`, rules files, skill listings), and that context then arrives after the first tool call. It needs CLI 2.1.248 or later. **Consequence:** without it, relayed owner chat or machine text that starts with `/effort max`, `/model …` or `/config` could change the session's effort or model.
- **`workflowKeywordTriggerEnabled`** (`sdk.d.ts:8191`): `false` turns off the `ultracode` keyword trigger.
- **`maxEffortLevel`** (`sdk.d.ts:9987-10002`): clamps any effort above the cap, whether it comes from `/effort`, `/model`, `--effort`, `CLAUDE_CODE_EFFORT_LEVEL` or a model default. The lowest value wins across settings files. "Enforced client-side: an effort supplied through `CLAUDE_CODE_EXTRA_BODY` is not clamped." It is therefore hygiene, not a boundary.
- **`taskBudget`** (`sdk.d.ts:2079-2087`, `@alpha`): an API-side token budget that the model can see, so it paces itself and wraps up. It is sent as `output_config.task_budget` with the beta header `task-budgets-2026-03-13`. Whether it reaches workflow agents is [UNVERIFIED]. Our proxy's header and body allowlist would also have to admit it.
- **Remote dispatch** (`sdk-tools.d.ts:4338-4365`): `WorkflowOutput.status` can be `remote_launched` and `taskType` can be `remote_agent` ("when `remote:true` dispatches to CCR"), with a `sessionUrl`. The Agent tool's input also accepts `isolation: "worktree" | "remote"`, where `"remote"` "launches the agent in a remote cloud environment … availability is gated" (`sdk-tools.d.ts:805-807`). A remote run would leave the container, the llmproxy and `docker kill`. With `--network none` and API-key auth it probably fails today, but that is [UNVERIFIED]. It has to be denied explicitly.

**Measured cost of all-Opus workflows** [measured, local transcripts]
- **Data:** the per-request `usage` (with the cache breakdown) in this design session's own workflow transcripts (`~/.claude/projects/<project>/<session>/subagents/workflows/*/agent-*.jsonl`).
- **Method:** de-duplicated by message id and priced at the §9 rates.
- **Result:** the 6 workflow runs came to **$103.73** at API rates: $1.72, $7.01, $13.95, $17.86, $19.97 and $43.22. The last run had 14 agent transcripts. That is about **$9–17 per 1M "final context" tokens**.
- **What it means:** reading B is right or slightly low, and reading A is out by about 5–9×.
- **Models:** all 4,128 agent requests used `claude-opus-5-5`, because no subagent model was set.
- **Caveats:** these were research and review workflows, not test-heavy coding, and the main thread is not included.
- **Projection:** an ultracode coding mission running 2–4 workflows of all-Opus agents is therefore likely to cost **$40–170**. Forcing workflow agents to Sonnet (`CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL`) roughly halves the agent share.
- **Script:** `costcheck/sum.py` in the session scratchpad (§13). It is temporary; re-derive it if needed.

**Review conclusions adopted in the spec** (`DECISIONS.md` D-87 to D-97):
- the mode is bound at the llmproxy, not only in client settings;
- relayed text goes in with `client_composed`;
- remote dispatch is denied and alerts;
- a mode change starts a new container and a new session;
- the independent review pass has budget reserved for it;
- an in-flight request cap per mission key closes the gap in the Agent concurrency cap;
- `lead_deep` gets its own budget scopes;
- Telegram can approve missions up to the mode's default cap inside a rolling allowance.
