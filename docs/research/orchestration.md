# Research: durable execution and agent orchestration substrate for the control plane

Research date: 2026-11-29. Scope: the dimension "durable execution + agent orchestration substrate" of the Personal Agent OS (one VPS first, remote workers later).

Evidence tags:
- **[SRC]**: verified by reading source in a shallow clone (path given, relative to the cloned repo; clone HEAD date given in the inventory below).
- **[DOCS]**: official docs, changelog or maintainer post (URL in Sources).
- **[3P]**: third-party report.
- **[UNVERIFIED]**: my inference or belief, not confirmed.

All cloned repositories were treated as untrusted data. They were read and grepped only, never built, installed or executed.

---

## 0. TL;DR

1. **Postgres is the substrate.** Put everything in one Postgres instance: the domain state (events inbox, outbox, approvals, commitments, audit log, memory) and the durable-execution state. Then there is one thing to back up, one thing to secure behind Tailscale, and one thing remote workers connect to. That rules out engines that keep their own state store (Temporal's cluster, Restate's RocksDB log, Inngest's Redis, Trigger.dev's ClickHouse, Redis and S2) for the single-VPS phase.
2. **Recommended durable-execution layer: DBOS Transact**, embedded as a library (MIT core; Python 3.7.0 and TS 5.7.0 as of 2026-11-24). It gives the most capability per unit of operations: queues with concurrency, rate and partition limits; cron schedules; durable sleep; `send`/`recv`; events; streams; cancel, resume and fork; workflow patching; idempotent workflow IDs and dedup IDs. Any process that can reach the Postgres can be a worker.
   - Caveat 1: the observability UI (Conductor) is proprietary and paid for production use.
   - Caveat 2: "suspend mode", which parks a long `recv`/`sleep` without holding a coroutine, is a proprietary Transact Enterprise feature [SRC: `dbos/_enterprise.py`].
   - Design around both caveats: model human approvals as rows plus short workflows, not as multi-day blocking waits.
3. **Named alternative: Absurd** (Apache-2.0, 0.5.1). It is one ~3.2k-line SQL file of stored procedures plus thin SDKs. Unlike DBOS OSS, it really does suspend on `await_event`/`sleep`, and its dashboard (Habitat) is open source. But it is young, and one person has made nearly all the commits (288 of ~310 visible). Choose it only if you would rather own and vendor ~5k lines than depend on an open-core vendor.
4. **Do not let any agent framework be "the OS".** For control-plane agents (Chief of Staff, Project Leads, Comms, Meeting), use **Pydantic AI v2** (2.77.0, MIT) as the in-process agent loop. It is model-agnostic, has deferred tools for HITL, is an MCP client, and has first-party, co-maintained DBOS and Temporal durability plus Absurd/pgtask harness integrations. Drive coding agents through their own SDKs: Claude Agent SDK (`can_use_tool`, hooks, `max_budget_usd`, a pluggable `SessionStore`) and Codex SDK / app-server. ACP is an optional uniform adapter.
5. **Protocols.**
   - MCP 2026-07-28 (stateless; Tasks now an extension) is the tool boundary.
   - A2A v1.0 is not needed internally.
   - ACP is useful only as a coding-agent adapter.
   - Internally, use a typed message bus in Postgres: tables, `LISTEN/NOTIFY` as a wake-up hint only, and JSON-Schema/Pydantic-typed envelopes with dedup keys.
6. **Language: Python for the control plane**, unless the owner picks OpenClaw (TypeScript) as the foundation. The Postgres-centric design allows TypeScript sidecars where the TS ecosystem is better (e.g. some messaging bridges). See section 5.

---

## 1. Repository / version inventory (verified 2026-11-29)

| Project | Version (registry date) | License (from LICENSE file) | Clone HEAD |
|---|---|---|---|
| DBOS Transact Py | `dbos` 3.7.0 (2026-11-24) | MIT core; `dbos-enterprise` package proprietary [SRC `dbos/_enterprise.py` header] | 2026-11-26 |
| DBOS Transact TS | `@dbos-inc/dbos-sdk` 5.7.0 (2026-11-24) | MIT | 2026-11-26 |
| Absurd | `absurd-sdk` 0.5.1 (npm + PyPI, 2026-10-20) | Apache-2.0 | 2026-11-08 |
| pg-boss | 12.40.0 (2026-11-25) | MIT | 2026-11-25 |
| graphile-worker | 0.18.0 (2026-09-08) | MIT | 2026-11-25 |
| Hatchet | server v0.121.2; `hatchet-sdk` 1.46.0; TS 1.49.1 | MIT | 2026-11-27 |
| Restate | server v1.8.1-hotfix.3 (2026-11-20); TS SDK 1.18.4; Py 1.5.5 | **BSL 1.1** (Additional Use Grant: no "Public Restate Platform Service"; changes to Apache-2.0 four years after each release) [SRC `LICENSE`] | 2026-11-29 |
| Inngest | server v1.54.0; TS SDK 4.27.0 | **SSPL v1** with an Apache-2.0 "future license" on the third anniversary of each release [SRC `LICENSE.md`] | 2026-11-25 |
| Trigger.dev | v4.8.10 | Apache-2.0 | 2026-11-29 |
| Temporal server | v1.32.2 (latest stable tag); `temporalio` Py 1.37.0; TS 1.27.0 | MIT | 2026-11-27 |
| LangGraph | 1.2.24; checkpoint-postgres 3.2.1; JS 1.7.5 | MIT (library). Agent Server is commercial [3P] | 2026-11-25 |
| Pydantic AI | 2.77.0 (2026-11-28) | MIT | 2026-11-29 |
| Mastra | `@mastra/core` 1.86.0 | Apache-2.0 except `ee/` directories (separate license) [SRC `LICENSE.md`] | 2026-11-29 |
| OpenAI Agents SDK | Py 0.26.0; JS 0.22.0 | MIT | 2026-11-28 |
| Google ADK | Py 2.15.1; JS 2.5.0 | Apache-2.0 | 2026-11-28 |
| Microsoft Agent Framework | `agent-framework` 1.26.0 (PyPI, 2026-11-12) | MIT [DOCS PyPI]. The GitHub repo returned "not found" to anonymous clone today [UNVERIFIED why] | n/a |
| Vercel AI SDK | `ai` 7.0.184; `workflow` (Workflow DevKit) 5.8.0 | Apache-2.0 | 2026-11-28 |
| Claude Agent SDK | Py 0.2.189; TS 0.3.332 (2026-11-24) | Py repo MIT; TS repo "© Anthropic, Commercial Terms of Service" [SRC `LICENSE.md`]. Py bundles the CLI | 2026-11-25 |
| Codex | `@openai/codex-sdk` 0.172.0; Python SDK in `sdk/python` | Apache-2.0 | 2026-11-29 |
| Letta | `letta-ai/letta` README: V1 API server **retired**, active code is `letta-ai/letta-code` (TS, 0.34.72) | Apache-2.0 | 2026-11-29 |
| MCP spec | 2026-07-28 current; `@modelcontextprotocol/sdk` 1.32.2 | n/a | 2026-11-29 |
| A2A | spec v1.0.1 (2026-05-26); `@a2a-js/sdk` 1.3.0 | Apache-2.0, Linux Foundation | 2026-11-25 |

GitHub popularity (stars, 2026-11-29 API) for the Postgres-native options: pg-boss 4.2k, Absurd 2.6k, graphile-worker 2.5k, DBOS-py 1.7k, DBOS-ts 1.5k. For the platforms: Temporal 24.7k, Trigger.dev 16.8k, Hatchet 8.4k, Inngest 6.1k, Restate 4.8k.

Approximate contributor counts from the GitHub API: Absurd ~18 (top contributor 288 commits, the next 6), DBOS-py ~49, graphile-worker ~65, pg-boss ~124.

---

## 2. (a) Durable execution / job systems

### 2.1 Requirements that actually matter for this system

From the brief, the control plane needs:
- **R1, crash durability.** A multi-step process (triage, proposal, approval, action) must resume after a crash, deploy or reboot without repeating side effects.
- **R2, human-in-the-loop waits of hours to days.** Approvals carry an expiry, and the owner answers from a phone.
- **R3, timers and cron.** Daily brief, commitment reminders, approval expiry, retry backoff.
- **R4, idempotency and dedup.** The same Slack event delivered twice, or the same approval clicked twice, has one effect.
- **R5, cancellation and timeouts.** The kill switch, mission cancellation, per-step timeouts.
- **R6, observability.** "What is running, what is waiting on me, what failed": a UI or at least SQL.
- **R7, small footprint.** One small VPS also hosts Postgres, the agents, and sandboxed coding missions.
- **R8, remote workers.** Missions later run on another VPS, a workstation or a GPU box over Tailscale.
- **R9, Python and/or TS SDKs, license compatible with personal use** (and later perhaps company use).

### 2.2 DBOS Transact (recommended)

**What it is.** A library, not a server. Workflow and step state live in Postgres system tables (SQLite is also supported in some SDKs). The app process itself executes and recovers workflows.

**API surface**, verified in `dbos/_dbos.py` (Py 3.7.0) and `src/dbos.ts` (TS) [SRC]:
- Messaging and state: `send`, `send_bulk`, `recv`, `set_event`, `get_event`, `write_stream`, `read_stream`.
- Time: durable `sleep`.
- Lifecycle: `cancel_workflow(s)`, `resume_workflow(s)`, `fork_workflow`, `create_schedule`/`list_schedules` (cron).
- Upgrades: `DBOS.patch`/`deprecate_patch`, which upgrades code while workflows are running ([DOCS] March 2026 post).
- Start options [SRC `dbos/_context.py`]: `SetWorkflowID` (idempotency: the same ID returns the same workflow), `workflow_timeout_ms`, `deduplication_id`.
- Queues: `Queue(concurrency, worker_concurrency, global_concurrency, partition_concurrency, limiter, ...)` [SRC `dbos/_queue.py`].
- CLI: `dbos workflow list|get|steps|...` [SRC `dbos/cli/cli.py`].

**Messaging semantics** [DOCS workflow-communication]:
- `send` from inside a workflow is exactly-once.
- From outside a workflow, `send` takes an `idempotency_key`.
- `recv` and `get_event` time out by default after 60 s, and the timeout is configurable.

**HITL waits: the important caveat.** In open-source DBOS, a workflow blocked in `recv(timeout=3 days)` stays resident: a thread for sync workflows, a coroutine for async ones.
- The `suspend=True` option, which "parks the workflow in the database and exits its execution", is labelled **"(Transact Enterprise)"** in the docstrings [SRC `dbos/_dbos.py` `sleep`/`recv`].
- It is gated by `_enterprise.SUSPEND = Feature("suspendWorkflows", ..., config_key="suspend_mode")` [SRC `dbos/_enterprise.py`].
- That file's header says: "Transact Enterprise (the dbos-enterprise package) is proprietary, not MIT-licensed ... forbids modifying it, and makes disabling or circumventing the entitlement checks here a material breach."
- Other Enterprise-gated features: sharded system DB, external storage, workflow archive, auto-upgrade.

Durability does not depend on suspend mode. Sleeps and receives are checkpointed, and after a restart, recovery re-runs pending workflows, replays completed steps and waits only for the remaining time [DOCS + SRC docstring "completed sleeps will be skipped during recovery"].

At single-user scale (tens to low hundreds of pending approvals), resident async coroutines are cheap [UNVERIFIED but low risk]. The real trap is synchronous (thread-based) workflows blocking for days.

> **Design rule:** approvals are **first-class rows** (`approval(id, action_hash, scope, expires_at, state)`), not long blocking waits. A workflow that needs approval writes the row, emits the 3-line proposal, and either ends or `recv`s with a bounded timeout. The approval handler (Slack/Telegram button, idempotent on `approval.id`) starts the follow-up workflow, using the approval ID as the workflow ID. This removes any dependency on suspend mode, makes "approval bound to a specific action with expiry" a data-model property, and keeps the audit trail in our own schema.

**Observability.**
- Without Conductor you get the CLI plus SQL over the system tables.
- **Conductor** (web UI, workflow management, alerting) is "released under a proprietary license and requires a license key; commercial or production use ... requires a paid license key" [DOCS hosting-conductor, via search snippet]. Self-hosted Conductor is listed under the custom pricing tier [DOCS pricing].
- For a personal system you would build a small "what's running / waiting on me" page in the cockpit over the system tables, or use the DBOS Cloud console with a dev key. Check its terms [UNVERIFIED whether personal non-commercial use counts as "production"].

**Remote workers.** Any process with the DBOS library and a Postgres connection can dequeue from a DBOS queue (the `worker_concurrency` and partition parameters exist for this) [SRC `_queue.py`]. Over Tailscale this is straightforward [UNVERIFIED: no test performed]. Note that workers need direct DB credentials, so they are inside the DB trust boundary. That matters for the "company infra worker" case (see 2.10).

**Maturity.** Monthly releases throughout 2026: DBOS Java 1.0 (Jul 2026), Go 1.0 (Aug 2026), "10x partitioned queue performance" (Aug 2026) [DOCS blog]. Funded company, ~49 contributors. First-party integrations in Pydantic AI (`DBOSDurability`, co-maintained) [SRC `pydantic-ai/docs/durable_execution/overview.md`] and in the OpenAI Agents SDK [SRC `openai-agents-python/docs/running_agents.md`].

**Risks.**
- Open-core: the features one eventually wants (suspend, archive, UI) are on the paid side.
- The SDK is relatively heavy: ~40k lines of Python per Absurd's comparison page [DOCS absurd comparison, a competitor's claim].
- The library runs inside your process, so a bug in it is a bug in your control plane.

### 2.3 Absurd (Earendil): the minimal Postgres-native alternative

**Core.** `sql/absurd.sql` is 3,158 lines of PL/pgSQL [SRC]. It defines `spawn_task`, `claim_task` (leasing), `complete_run`, `schedule_run`, `fail_run`, `retry_task`, checkpoint get/set, `await_event`, `emit_event`, `cancel_task`, cleanup, partition management, and `enable_cron`.
- `enable_cron` only schedules **maintenance** (partition provisioning, cleanup, detach) via pg_cron. It is not a user-facing cron [SRC `sql/absurd.sql` ~L2923].
- Per-queue tables: `t_` tasks, `r_` runs, `c_` checkpoints, `e_` events, `w_` waits, `i_` idempotency keys (partitioned queues only).

**Events** are "uniquely indexed and use first-write-wins semantics: the first emission per name is cached, later emits are ignored" [SRC header comment; `on conflict (event_name)` in `emit_event`]. Keyed by approval ID, they make double clicks naturally idempotent.

**True suspension in OSS.** Task and run states include `sleeping`. `await_event` returns `should_suspend`, so the worker releases the task instead of holding it [SRC `await_event` signature]. Sleeps are scheduled against the database clock since 0.5.0 [SRC `CHANGELOG.md`].

**SDKs.** TypeScript (~1,400 lines), Python (~1,900 lines), experimental Go [DOCS Ronacher, "Absurd in production", 2026-04-04]. Version 0.3.0 added task results and child-task waits, and 0.4.0 added partitioned storage [SRC CHANGELOG].

**Tooling.** `absurdctl` CLI (migrations, spawn, retry, dump) and Habitat, a Go dashboard reading Postgres directly; both are open source [SRC `absurd/habitat`, `absurd/absurdctl`].

**Limitations** [DOCS comparison page + production post]:
- Pull-only: no push model or HTTP control plane.
- No flow control (concurrency limits, throttling, batching).
- No built-in user scheduler: cron needs your own loop plus idempotency keys.
- Replay is checkpoint-based, not deterministic. Code outside steps re-runs, which is simpler but less strict than Temporal.

**Maturity and bus factor.** Earendil has run it in production for about five months [DOCS, April 2026]. Still 0.x. Recent fixes include reconnect bugs and terminal-state races [SRC CHANGELOG], which is normal hardening for a young project. Bus factor is about 1 (mitsuhiko 288 commits, next contributor 6). Mitigation: the core is small enough to vendor and own.

**Ecosystem signals.** Pydantic AI Harness ships `AbsurdDurability` [SRC `pydantic-ai/docs/durable_execution/overview.md`, `docs/harness/absurd.md`]. TensorZero's Rust `durable` is derived from it [3P search result].

### 2.4 Plain Postgres queue (SKIP LOCKED) + outbox, pg-boss, graphile-worker

**Plain SKIP LOCKED plus a transactional outbox** is the right tool for the domain layer:
- ingest events into an `inbox` table with a `unique(source, external_id)` dedup key;
- write side effects to an `outbox` in the same transaction as the state change;
- have a dispatcher deliver them idempotently.

It is roughly 200 lines and has no LLM in it. It does **not** give step memoization, durable timers, child workflows or cancellation propagation. Rebuilding those is how home-grown workflow engines start [UNVERIFIED, general experience].

**pg-boss 12.40** (TS only) [SRC `src/manager.ts`, `src/types.ts`]:
- Methods: `send`, `sendAfter`, `fetch`, `work`, `complete`, `fail`, `cancel`, `resume`, `retry`, `createQueue`.
- Options: `singletonKey`, `deadLetter`, queue `policy`/`partitionPolicy`; cron via `schedule` (`timekeeper.ts`, `rrule.ts`).
- Very active, ~124 contributors.
- A job queue, not durable workflows.

**graphile-worker 0.18** (TS): `LISTEN/NOTIFY`-driven jobs, crontab (`src/cron.ts`, `crontab.ts`), job keys for dedup [SRC file layout]. Also a job queue.

**Verdict.** Either is fine as plumbing in a TS stack. Neither replaces a durable workflow layer for multi-step missions.

### 2.5 Hatchet

- Go engine (`cmd/hatchet-engine`, `hatchet-api`, `hatchet-lite`) with Python, TS, Go and Ruby SDKs over gRPC [SRC `cmd/`, `sdks/`].
- Message queue kind can be `"rabbitmq"`, `"postgres"` or `"nats"` [SRC `pkg/config/server/server.go:633`], so a Postgres-only deployment is possible.
- Durable tasks with durable sleep and event waits (`durable_event_listener.py`, `context/pre_eviction.py`) [SRC].
- Good built-in UI. MIT.
- Hatchet Lite (one container: engine, API, UI) is officially "designed for development and low-volume use-cases", and the sample configs set insecure flags (`SERVER_GRPC_INSECURE`, default admin credentials) that must be changed [DOCS hatchet-lite].

**Pros.** Push-style dispatch to remote workers over gRPC with a real UI. The best "platform" option if you want a UI out of the box and an MIT license.

**Cons.** A second service with its own schema, auth and gRPC surface to secure. Fast-moving: v0.121 server, 107 open issues.

**Verdict.** Credible runner-up. More operational surface than an embedded library for little gain at n=1.

### 2.6 Restate

- Rust single binary, now v1.8.x with VQueues on by default [DOCS changelog 2026-10-14]. Pause and resume of invocations since 1.6.2 [DOCS changelog].
- Strong primitives: virtual objects, awakeables (HITL), durable timers, cancellation. Includes a UI.
- Integrations with Pydantic AI (`RestateAgent`) and the OpenAI Agents SDK [SRC docs in both repos].

**Cons for us.**
1. **State lives in Restate's own log and RocksDB, not your Postgres.** That is a second durable store with its own backup, restore and upgrade story. It runs against "one Postgres to back up" [DOCS 1.2 announcement: "no need to deploy databases, queues"].
2. **BSL 1.1 license.** Free unless you offer a "Public Restate Platform Service"; each version converts to Apache-2.0 after four years [SRC `LICENSE`]. Fine for personal use, but a company legal review may balk [UNVERIFIED].
3. Very active release train (8 releases between August and November 2026, including security hotfixes) [DOCS changelog]: you must keep up.

**Verdict.** The technically elegant choice if Postgres-centricity were not a goal. Not recommended for phase 1.

### 2.7 Temporal

- The strongest guarantees and the largest ecosystem: server v1.32.2, MIT, 24.7k stars.
- Integrations with the OpenAI Agents SDK (`temporalio.contrib.openai_agents`) and Pydantic AI (`TemporalDurability`) [SRC docs].
- Self-hosting means the Go server services (frontend, history, matching, worker; `service/` in the repo [SRC]), a SQL store (Postgres/MySQL/SQLite plugins exist [SRC `common/persistence/sql/sqlplugin`]), two databases (`temporal`, `temporal_visibility`) [3P], the UI container, and optionally Elasticsearch.
- Workflow code must be **deterministic**, with versioning and patching discipline. That is a real cognitive tax on code mostly written by coding agents [UNVERIFIED but widely reported].
- The Python SDK is ~170k lines [DOCS Absurd post, competitor's claim].

**Verdict.** Overkill for one user on one VPS. Reconsider only if company infra already runs Temporal (Cloud) and missions must run there.

### 2.8 Inngest (self-host)

- Single binary. Defaults to SQLite plus **in-memory Redis with snapshots**. Postgres and Redis can be external (`postgres-uri`, `redis-uri` [SRC `cmd/internal/config/config.go`]).
- Per the docs: no support for self-hosted instances, Postgres does not auto-delete old runs (retention "on the roadmap"), and some metrics are experimental and unauthenticated [DOCS self-hosting].
- License: **SSPL**, converting to Apache-2.0 three years after each release [SRC `LICENSE.md`].
- The event-driven model is attractive, but with Redis-held in-flight state, SSPL and a "self-host is second-class" stance, it is not recommended.

### 2.9 Trigger.dev (self-host)

- v4 self-host compose files list: webapp, postgres, redis, electric, clickhouse, registry, minio, s2, s2-init/config, supervisor, docker-proxy [SRC `hosting/docker/webapp/docker-compose.yml`, `hosting/docker/worker/docker-compose.yml`].
- About ten services on a small VPS that also runs the agents. Not recommended.
- Apache-2.0 and a nice developer experience, but the footprint is wrong for phase 1.

### 2.10 Vercel Workflow DevKit (`workflow` 5.8.0) with the Postgres World

- TS-only "use workflow" directive model. The Postgres World needs a long-lived polling worker.
- Per the docs, the Postgres World does **not** authenticate the requests that drive workflow execution, so you must secure that yourself [DOCS useworkflow.dev/vercel self-hosting].
- Young (rapid 4.x to 5.x), and its centre of gravity is Vercel hosting. Not recommended as the control-plane substrate.

### 2.11 Comparison matrix

| | Crash durability | Multi-day HITL wait | Timers/cron | Idempotency | Cancel | UI | VPS footprint | Remote workers | SDKs | License |
|---|---|---|---|---|---|---|---|---|---|---|
| **DBOS** | Yes (step checkpoints) | Yes, but resident coroutine unless Enterprise suspend [SRC] | sleep + `create_schedule` [SRC] | workflow ID, dedup ID, send idempotency key [SRC/DOCS] | yes (+resume/fork) [SRC] | CLI/SQL; Conductor proprietary [DOCS] | Library only, Postgres | Any DB-connected process [SRC queues] | Py, TS, Go, Java | MIT + proprietary EE |
| **Absurd** | Yes (checkpoints) | **True suspend** [SRC] | sleep; cron DIY [DOCS] | idempotency keys, first-write-wins events [SRC] | `cancel_task` [SRC] | Habitat (OSS) | SQL file, Postgres | Pull workers [DOCS] | Py, TS, Go (exp.) | Apache-2.0 |
| pg-boss / graphile | Job-level only | No | cron yes | singleton/job keys | yes | minimal | tiny | yes | TS | MIT |
| Hatchet | Yes | durable wait [SRC] | yes | yes [UNVERIFIED detail] | yes | **Good** | Go engine + PG | gRPC push | Py, TS, Go, Ruby | MIT |
| Restate | Yes | awakeables | yes | yes | yes | Good | Rust binary + own RocksDB | yes | TS, Py, Java, Go, Rust | BSL 1.1 |
| Temporal | Strongest | signals | yes | yes | yes | Good | heavy (server + 2 DBs + UI) | yes | all | MIT |
| Inngest | Yes | waitForEvent | yes | yes | yes | Good | binary + Redis | yes | TS, Py, Go | SSPL to Apache in 3 years |
| Trigger.dev | Yes | waitpoints [UNVERIFIED] | yes | yes | yes | Good | ~10 services [SRC] | yes | TS | Apache-2.0 |

---

## 3. (b) Agent frameworks and runtimes

The principle: the **agent loop** (a model call, tool calls, repeat) is a commodity. The **OS** is the event bus, permissions, approvals, memory, budgets and audit, and it must be ours. Pick frameworks for the inner loop only, behind an interface, and never let one own the persistence model.

### 3.1 Pydantic AI v2 (recommended for control-plane agents, Python)

- **Model-agnostic.** Providers for OpenAI, Anthropic, Gemini/Google, Bedrock, Mistral, Groq, Ollama and others, plus a gateway (`docs/models`, `docs/gateway.md`) [SRC tree]. This matters because the Comms agent prefers Gemini while others use Claude or GPT.
- **Durable execution on nine engines.** Temporal, DBOS, Prefect, Restate, AWS Lambda, Airflow, Absurd, pgtask, Azure Durable Task. "The first five co-maintained with the vendor teams", one engine per agent [SRC `README.md` L242, `docs/durable_execution/overview.md`].
- **HITL.** "Deferred tools" with human-in-the-loop approval are built in [SRC `docs/deferred-tools.md`, README].
- **Harness capabilities** in a separate package [SRC `docs/harness/`]: permissions, spend, tool budgets, prompt-injection defender, step persistence, subagents, ACP, Slack, GitHub, sandboxes. Many look new: evaluate each, do not trust blindly [UNVERIFIED quality].
- **Maturity.** v2.77.0, very fast release cadence, 21k stars, about 2.2k open issues and PRs. Expect API churn; pin versions.
- **Lock-in:** low. Plain Python, MIT.

### 3.2 Claude Agent SDK (for missions that use Claude Code as the coding engine)

**Architecture.** The Python SDK spawns the Claude Code CLI as a subprocess (`_internal/transport/subprocess_cli.py`; a bundled CLI in `_bundled`) [SRC]. TS is the lead SDK (0.3.332 versus Py 0.2.189), kept "at parity with Claude Code v2.1.332" [SRC TS `CHANGELOG.md`].

**Control points**, all useful for **tool-level enforcement** [SRC `types.py`]:
- `can_use_tool` callback, hooks (PreToolUse etc.; `HookMatcher(on_failure="block")` to fail closed, Py 0.2.177 [SRC CHANGELOG]);
- `allowed_tools`/`disallowed_tools`, `permission_mode`;
- `max_turns`, `max_budget_usd`;
- `model`/`fallback_model`, `cwd`, `env`;
- `resume`/fork sessions, and a pluggable **`SessionStore`** adapter for transcripts (`append`, `list_sessions`), so transcripts can go to Postgres [SRC `types.py` L1994+, `_internal/session_store.py`].

**Limits.**
- Claude models only (Anthropic API or the cloud providers it supports).
- TS package licensed under Anthropic Commercial Terms, not OSS [SRC `LICENSE.md`].
- The CLI and SDK churn several times a week.

**Role.** An **execution-plane engine**, not the control-plane framework.

### 3.3 Codex (OpenAI)

- `codex-rs/app-server` and `app-server-protocol` (a JSON-RPC server for embedding), `exec` (non-interactive), `execpolicy`, plus TypeScript and Python SDKs (`sdk/typescript`, `sdk/python`) [SRC]. Apache-2.0.
- **Role:** the second execution engine behind the same mission interface as Claude Code.

### 3.4 OpenAI Agents SDK (Py 0.26.0)

- Model-agnostic via LiteLLM and any-llm providers (`extensions/models/litellm_model.py`, `any_llm_model.py`) [SRC].
- HITL: `needs_approval` (bool or callable). Callable rules "fail closed" on malformed args. Pending approvals surface as interruptions, and `RunState` serializes to and from JSON or string to resume later [SRC `docs/human_in_the_loop.md`, `run_state.py` `to_json`/`from_json`].
- Durable integrations: Temporal, Restate, DBOS, Dapr [SRC `docs/running_agents.md` L581-593].
- Sandbox agents extension [SRC `extensions/sandbox`].
- A solid alternative to Pydantic AI. Slightly more OpenAI-centric defaults (Responses API, tracing to OpenAI by default [UNVERIFIED for 0.26]). Still pre-1.0.

### 3.5 LangGraph (1.2.24)

- `interrupt(value, response_schema=...)` [SRC `langgraph/types.py` L983] plus checkpointers. Durability modes are `"sync" | "async" | "exit"` [SRC `types.py` L101].
- Postgres checkpointer 3.2.1.
- **Security history.** CVE-2025-64439: RCE via `JsonPlusSerializer` deserialization in langgraph-checkpoint ≤2.1.2, fixed in 3.0 [3P NVD/GitLab advisory]. CVE-2026-48775: object reconstruction from tampered checkpoint bytes, fixed in 4.1.1 per Red Hat's tracker [3P, not fully confirmed]. Checkpoints that may contain injected external content make serializer safety a real concern.
- **Platform.** The deployable Agent Server (`langgraph-api`) is Elastic License 2.0 and requires an enterprise key to self-host in production [3P forum + blogs].
- **Verdict.** Graph abstraction overhead, a lock-in-prone ecosystem, and checkpoint-serializer CVEs. Not recommended. Its checkpointer handles graph state well but provides no timers, cron or worker queues on its own.

### 3.6 Google ADK (Py 2.15.1, JS 2.5.0)

- ADK 2.0 GA'd on 2026-05-19 with a graph-based workflow runtime. HITL pauses are implemented via `NodeInterruptedError`, and catching `BaseException` breaks pausing [DOCS adk.dev/2.0, via search].
- Sessions from ADK 2.0 are incompatible with ADK <1.28 [DOCS PyPI, via search].
- Gemini-first but can use other models. Strong if all-in on Google Cloud (Agent Engine).
- **Verdict.** Unnecessary. Call Gemini via Pydantic AI's Google provider for the Comms agent.

### 3.7 Mastra (`@mastra/core` 1.86.0)

- TS. Workflows with `suspend()`/`resume()` persisted as snapshots in the configured store (LibSQL default; `@mastra/pg` PostgresStore). Per-domain storage since 1.0 [DOCS].
- Apache-2.0 except `ee/` directories (auth, agent-builder, editor) [SRC `LICENSE.md`].
- The best batteries-included TS option if the stack goes TS. Snapshot-based suspend is weaker than a real durable engine for timers and retries [UNVERIFIED depth].

### 3.8 Letta

- The `letta-ai/letta` README now states: "The [archive] branch contains the retired Letta V1 API server ... active projects should use the current source", which is `letta-ai/letta-code`: a TS agent harness, TUI, "App Server", channels [SRC `letta/README.md`].
- The stateful-agents-server model the brief may have in mind has been re-platformed. Adopting it as substrate means adopting Letta's whole app.
- **Verdict:** do not use as substrate. Mine it for memory-design ideas only.

### 3.9 Microsoft Agent Framework (PyPI 1.26.0, 2026-11-12, MIT)

- 1.0 GA on 2026-04-03 for .NET and Python. Graph workflows with checkpointing, HITL approvals and pause/resume. Orchestration patterns 1.0 in July 2026 [DOCS devblogs].
- Azure/Foundry-centric connectors. No advantage here unless the company is a Microsoft shop.
- The anonymous GitHub clone failed today [UNVERIFIED cause].

### 3.10 Vercel AI SDK (`ai` 7.0.184)

- An excellent TS model-abstraction and UI-streaming library. Durability comes from the separate Workflow DevKit (see 2.10).
- Useful if the cockpit is a Next.js app. Not a control-plane substrate.

### 3.11 Framework summary

| | Model-agnostic | HITL | Durability | MCP | Maturity | Lock-in | Use? |
|---|---|---|---|---|---|---|---|
| **Pydantic AI 2.x** | Yes | deferred tools | 9 engines incl. DBOS/Absurd [SRC] | client | high churn, active | low | **Yes: control-plane agents** |
| **Claude Agent SDK** | No (Claude) | `can_use_tool`/hooks | sessions + SessionStore | yes | very active | medium | **Yes: execution engine** |
| **Codex SDK / app-server** | No (OpenAI) | approvals [UNVERIFIED detail] | threads | yes | very active | medium | **Yes: execution engine** |
| OpenAI Agents SDK | Yes (LiteLLM) | `needs_approval` + RunState | Temporal/DBOS/Restate/Dapr | yes | 0.x | low | Acceptable alternative |
| LangGraph | Yes | `interrupt` | checkpointer | adapters | mature | high (platform) | No |
| Google ADK 2.x | Partly | yes | sessions/graph | yes | GA 2026-05 | medium (GCP) | No |
| Mastra | Yes | suspend/resume | snapshots | yes | 1.x | medium | Only if all-TS |
| Letta | Yes | n/a | own server | yes | re-platformed | high | No |
| MS Agent Framework | Yes | yes | checkpoints | yes | 1.x GA | medium (Azure) | No |
| Vercel AI SDK | Yes | `needsApproval` [UNVERIFIED v7] | via Workflow DevKit | yes | mature | low | Cockpit UI only |

---

## 4. (c) Inter-agent protocols

### 4.1 MCP: current spec 2026-07-28

From `docs/specification/2026-07-28/changelog.mdx` [SRC] and the MCP blog [DOCS]:
- **Stateless.** The `initialize` handshake and `Mcp-Session-Id` are gone. Each request carries its protocol version and capabilities in `_meta`. New `server/discover` (SEP-2575, SEP-2567).
- **Multi Round-Trip Requests (SEP-2322)** replace server-initiated `elicitation/create`, `sampling/createMessage` and `roots/list`. The server returns `resultType: "input_required"` and the client retries with answers. Elicitation still exists, in form and URL modes; credentials must go through URL mode [SRC `client/elicitation.mdx`].
- **Tasks moved out of core** into the `io.modelcontextprotocol/tasks` extension (SEP-2663): poll `tasks/get`, client-to-server input via `tasks/update`, `tasks/list` removed, statuses `working / input_required / completed / failed / cancelled` [SRC `docs/extensions/tasks/overview.mdx`].
- **Events extension** (`io.modelcontextprotocol/events`, SEP-3415 Final, extension in Beta) for subscribing to upstream events [SRC `docs/extensions/events/overview.mdx`].
- **SSE resumability removed.** A broken stream loses the in-flight request, and clients must re-issue it [SRC changelog item 9]. Durable state therefore must not live in MCP connections.
- **Deprecations.** Roots, Sampling and Logging are deprecated (SEP-2577). Dynamic Client Registration is deprecated in favour of Client ID Metadata Documents [DOCS blog]. There is an `iss` validation requirement (SEP-2468).
- Tier-1 SDKs (TS, Py, Go, C#) support it [DOCS blog]. The latest npm `@modelcontextprotocol/sdk` is 1.32.2 (2026-10-23).

**Implications.**
- Use MCP **at the tool boundary**: expose our tools (memory read, Slack read, propose-action) to Claude Code and Codex, and consume vetted third-party servers.
- Our own MCP servers should be stateless facades over Postgres-backed services. Use server-minted handles, and MCP Tasks only as a façade for "this tool started a mission".
- Every MCP tool call is still authorized by **our** permission layer, not by MCP.

### 4.2 A2A v1.0

- v1.0.0 released 2026-03-12, v1.0.1 on 2026-05-26 [SRC `A2A/CHANGELOG.md`]. Linux Foundation governance (`package lf.a2a.v1` [SRC `a2a.proto`]), part of AAIF, six official SDKs [DOCS].
- Task states include `INPUT_REQUIRED` and `AUTH_REQUIRED` [SRC proto L189-207].
- Designed for **opaque cross-organization agents** over HTTP/gRPC with agent cards and OAuth.
- **Internally it adds an HTTP server per agent, auth and discovery for agents that share one process and one database: pure overhead.** Reconsider only to expose the Personal Agent OS to company agents, or to call them, later.

### 4.3 ACP (Agent Client Protocol)

- JSON-RPC over stdio between an editor and a coding agent. "Full remote support is still a work in progress" [DOCS agentclientprotocol.com]. A v2 draft was published in July 2026 [3P search snippet].
- Claude Code works through adapters. Pydantic AI Harness has an ACP capability [SRC `docs/harness/acp.md`].
- **Use only as an optional adapter** so an Engineering Manager can drive several coding CLIs uniformly. The native SDKs (Claude Agent SDK, Codex app-server) expose more control (hooks, budgets), so prefer them.

### 4.4 Do we need protocols internally?

**No.** Use a **typed message bus in Postgres**:

```
event(id uuid pk, kind text, source text, external_id text, domain text /*personal|pro*/,
      payload jsonb, trust text /*untrusted|internal*/, received_at, unique(source, external_id))
message(id, from_agent, to_agent, kind, schema_version, body jsonb, correlation_id,
        causation_id, dedup_key unique, created_at, consumed_at)
approval(id, action_kind, action_hash, args jsonb, scope, requested_by, expires_at,
         state /*pending|approved|denied|expired|executed*/, decided_by, decided_at)
outbox(id, effect_kind, args jsonb, approval_id, idempotency_key unique, state, attempts, ...)
audit(id, actor, action, target, decision, approval_id, at, hash_prev)  -- append-only
```

- `LISTEN/NOTIFY` is used **only as a wake-up hint**. Consumers always re-query, because notifications are lost while disconnected [UNVERIFIED but standard Postgres behaviour].
- Bodies are validated by Pydantic models or JSON Schema at write time.
- Agents never talk to each other directly. They write messages, and the dispatcher, a deterministic piece of code with no LLM, routes them by ACL.
- This gives you replay, audit, dedup and permission checks in one place, which no external protocol provides.

---

## 5. (d) TypeScript vs Python

| Concern | Python | TypeScript |
|---|---|---|
| Durable execution | DBOS 3.7, Absurd, Temporal, Hatchet, Restate, Prefect | DBOS 5.7, Absurd, pg-boss, graphile-worker, Temporal, Inngest, Trigger, Mastra, Workflow DevKit |
| Agent loop | **Pydantic AI 2.x**, OpenAI Agents 0.26, ADK, LangGraph | Mastra, Vercel AI SDK 7, OpenAI Agents JS 0.22 |
| Coding-agent SDKs | Claude Agent SDK Py 0.2.x (trails TS), Codex `sdk/python` | **Claude Agent SDK TS 0.3.x (lead)**, Codex SDK TS 0.172 (lead) |
| Memory libraries | **graphiti (Py-only), cognee, mem0, langmem** [SRC file counts: graphiti 334 .py / 0 .ts] | mem0 TS, letta-code |
| Foundations under evaluation | **Hermes Agent: Python** (~13k .py files) [SRC count] | **OpenClaw: TypeScript** (~55k .ts files, 107 .py) [SRC count] |
| Slack | Bolt for Python (official) | Bolt for JS (official) |
| Telegram | python-telegram-bot / aiogram | grammY |
| Signal | signal-cli JSON-RPC (language-neutral) | same |
| WhatsApp | official Cloud API (HTTP) | Baileys (unofficial, ToS risk) + Cloud API |
| Data / ML (transcripts, diarization) | **dominant** (whisper, pyannote) | weak |

**Recommendation.**
- **Python for the control plane:** Pydantic AI, DBOS-py, memory libraries, transcript tooling.
- The only significant TS pull is that the Claude and Codex SDKs ship TS first. They are subprocess or JSON-RPC wrappers around CLIs, so the Python SDKs, or driving `codex app-server` directly, are adequate [UNVERIFIED parity for the newest features].
- If the owner picks **OpenClaw** as the foundation, flip to TS: DBOS-ts or Absurd TS, Mastra or Vercel AI SDK for the loop, pg-boss for plumbing.
- Because the bus is Postgres, polyglot sidecars (e.g. a TS ingestion bridge) are cheap either way.

---

## 6. Recommendation: the control-plane substrate

### 6.1 The stack

1. **PostgreSQL (16+; 18 for native uuidv7)** on the VPS, reachable only on localhost and the Tailscale interface. pgvector if memory needs it. Nightly `pg_dump` plus WAL archiving to object storage.
2. **Domain schema (ours, framework-free):** `event` inbox with dedup, `message` bus, `approval`, `outbox`, `commitment`, `mission`, `budget_ledger`, append-only hash-chained `audit`. Deterministic code only; no LLM in routing, dedup, expiry or permission checks.
3. **DBOS Transact (Python) embedded in two processes**, both under systemd with `Restart=always`:
   - **`control`**: ingestion normalizers, the Chief of Staff and Project Lead workflows, scheduled jobs (daily brief, expiry sweeps).
   - **`dispatcher`**: outbox delivery, approval-to-action execution.
   - Queues: `triage` (concurrency 2), `llm` (rate-limited per provider), `missions` (partitioned by host). Workflow IDs are derived from `event.id` or `approval.id`, which gives idempotency for free.
4. **Pydantic AI** for each control-plane agent role, with its own model per role (Gemini for Comms, a Claude or GPT tier for the Chief of Staff and Project Leads). Optionally use `DBOSDurability` so each model and tool call becomes a checkpointed step.
5. **Mission workers:** a small Python daemon per execution host (VPS first, then workstation or GPU box over Tailscale).
   - It dequeues from `missions` (DBOS partitioned queue keyed by host), creates a git worktree inside a container sandbox, and runs Claude Agent SDK or Codex with `can_use_tool` and hooks that call back into **our** permission service, plus `max_budget_usd`.
   - It streams progress to Postgres (DBOS `write_stream`, or our own table), from which the cockpit and the Engineering Manager chat read.
   - Mid-mission owner chat goes in as DBOS `send` to the mission workflow, or a `message` row the Engineering Manager polls between turns.
6. **MCP** servers as stateless facades (memory, project knowledge, propose-action) for the coding agents. No MCP or A2A between internal agents.
7. **Observability:** a cockpit page over `dbos.workflow_status` and our tables ("waiting on me / running / failed / spend today"), plus the DBOS CLI. Add OpenTelemetry later.
8. **Kill switch:**
   - a `system_state.halted` flag checked by the dispatcher before every outbox effect and by mission workers before every tool call;
   - `DBOS.cancel_workflows` for in-flight work;
   - revocation of model and API keys at the secret store.

   Enforced in code, never in prompts.

### 6.2 Trade-offs accepted

- **Open-core dependency on DBOS.** Mitigations:
  - wrap workflows behind a thin internal `durable` module;
  - avoid Enterprise-only features;
  - keep all business state in our own tables, so migrating to Absurd later is a matter of re-expressing workflows, not data.
- **Remote workers get Postgres credentials.** Acceptable for owned machines over Tailscale, with a dedicated DB role limited by grants to the DBOS schema and the mission tables. For **company-infra workers**, do not give DB access. Expose a narrow HTTPS or MCP "mission API" relay instead [UNVERIFIED design; validate with company policy].
- **No polished UI on day one.** A purpose-built cockpit view is more useful for "what needs my attention" than a generic workflow UI anyway.

### 6.3 When to switch

- **To Absurd:** if DBOS's Enterprise gating starts to bite (suspend, archive), or if you want a fully OSS stack you can read end to end in an afternoon.
- **To Hatchet:** if you want push-dispatch to many remote workers and a full UI without building one.
- **To Temporal:** only if company infra mandates it.

### 6.4 What I would NOT use, and why

| Option | Why not (for phase 1) |
|---|---|
| **Temporal self-hosted** | Server services, two DBs and a UI to operate on a small VPS. The determinism and versioning tax falls on agent-written code. Overkill at n=1. |
| **Trigger.dev self-hosted** | About ten services (ClickHouse, Redis, Electric, MinIO, S2, registry, ...) [SRC compose files]. |
| **Inngest self-hosted** | SSPL. In-flight state in Redis (in-memory by default). No self-host support; retention not automatic [DOCS]. |
| **Restate** | A second durable store (RocksDB log) outside Postgres. BSL. Fast release and hotfix churn. Good technology, wrong shape for "one Postgres". |
| **LangGraph and LangGraph Agent Server** | Platform under ELv2 and an enterprise key. A history of checkpoint-deserialization CVEs. Graph abstraction lock-in. |
| **Letta as the stateful agent server** | The V1 server is retired. The project is now a TS app (letta-code), so adopting it means adopting their app [SRC README]. |
| **A2A internally** | An HTTP server, auth and discovery per agent for components sharing one DB. Revisit only for cross-org interop. |
| **ACP as the primary mission interface** | Editor-oriented, remote support WIP, v2 in draft. Native SDKs give more control (hooks, budgets). |
| **MCP as the internal bus** | It is a tool protocol, now stateless with no SSE resumability. Durable inter-agent state belongs in Postgres. |
| **Plain SKIP LOCKED alone for missions** | You would rebuild step memoization, timers, cancellation and child workflows. Use it for inbox and outbox only. |
| **Redis / Kafka / NATS** | No need at this scale. Postgres covers queues, pub/sub hints and storage. |
| **Long blocking HITL waits in workflows** | Makes the system depend on Enterprise suspend or resident coroutines, and hides approvals inside engine state. Approvals belong in rows bound to an action hash and an expiry. |

---

## 7. Decision-critical claims to double-check

1. DBOS `suspend=True` for `recv`/`sleep` requires proprietary Transact Enterprise; the OSS version keeps waiting workflows resident [SRC `dbos-transact-py/dbos/_dbos.py`, `dbos/_enterprise.py`; DOCS workflow-communication].
2. DBOS Conductor (UI) is proprietary and needs a paid key for commercial or production use [DOCS hosting-conductor via search snippet; the page could not be fetched directly].
3. Absurd suspends tasks on `await_event`/`sleep` in OSS, with first-write-wins events, and has no user-facing cron [SRC `absurd/sql/absurd.sql`; DOCS production post].
4. Absurd's bus factor is about 1 (288 of ~310 visible commits by one author) [SRC GitHub contributors API].
5. Restate is BSL 1.1 and keeps state in its own store, not Postgres [SRC `restate/LICENSE`; DOCS 1.2 announcement].
6. Inngest is SSPL with a 3-year Apache conversion [SRC `inngest/LICENSE.md`].
7. MCP 2026-07-28 is stateless; Tasks are an extension; MRTR replaces server-initiated elicitation; SSE resumability is removed [SRC `modelcontextprotocol/docs/specification/2026-07-28/changelog.mdx`].
8. Pydantic AI v2 supports DBOS, Temporal, Restate, Prefect (co-maintained) and Absurd/pgtask (harness) durability [SRC `pydantic-ai/docs/durable_execution/overview.md`].
9. The Letta V1 server is retired in favour of letta-code [SRC `letta/README.md`].
10. The Claude Agent SDK exposes `can_use_tool`, hooks with `on_failure="block"`, `max_budget_usd` and a pluggable `SessionStore`; the TS package is under Commercial Terms [SRC `claude-agent-sdk-python/src/claude_agent_sdk/types.py`, CHANGELOG; `claude-agent-sdk-typescript/LICENSE.md`].

---

## Sources

**Durable execution**
- DBOS monthly updates: https://dbos.dev/blog/new-in-dbos-june-2026 · https://dbos.dev/blog/new-in-dbos-july-2026 · https://dbos.dev/blog/new-in-dbos-august-2026 · https://dbos.dev/blog/dbos-new-features-march-2026 · https://www.dbos.dev/blog/new-in-dbos-may-2026
- DBOS workflow communication: https://docs.dbos.dev/python/tutorials/workflow-communication
- DBOS Conductor self-hosting: https://docs.dbos.dev/production/hosting-conductor · pricing: https://dbos.dev/pricing
- DBOS source: https://github.com/dbos-inc/dbos-transact-py · https://github.com/dbos-inc/dbos-transact-ts
- Absurd: https://github.com/earendil-works/absurd · https://earendil-works.github.io/absurd/comparison
- Absurd posts: https://lucumr.pocoo.org/2025/11/3/absurd-workflows/ · https://lucumr.pocoo.org/2026/4/4/absurd-in-production/
- pg-boss: https://github.com/timgit/pg-boss · graphile-worker: https://github.com/graphile/worker
- Hatchet: https://github.com/hatchet-dev/hatchet · https://docs.hatchet.run/self-hosting/hatchet-lite
- Restate: https://github.com/restatedev/restate · https://docs.restate.dev/changelog/ · https://restate.dev/blog/announcing-restate-1.2
- Inngest: https://github.com/inngest/inngest · https://www.inngest.com/docs/self-hosting
- Trigger.dev: https://github.com/triggerdotdev/trigger.dev
- Temporal: https://github.com/temporalio/temporal
- Temporal self-hosting (3P): https://openmetal.io/resources/blog/self-hosting-temporal-is-a-postgres-and-private-networking-decision-before-anything-else/ · https://blog.taigrr.com/blog/setting-up-a-production-ready-temporal-server/
- Vercel Workflow DevKit: https://useworkflow.dev/worlds/postgres · https://vercel.com/docs/agent-harnesses/self-hosting

**Agent frameworks**
- Pydantic AI: https://github.com/pydantic/pydantic-ai · https://pydantic.dev/docs/ai/harness/absurd/
- OpenAI Agents SDK: https://github.com/openai/openai-agents-python
- LangGraph: https://github.com/langchain-ai/langgraph
- LangGraph CVEs: https://nvd.nist.gov/vuln/detail/CVE-2025-64439 · https://advisories.gitlab.com/pypi/langgraph-checkpoint/CVE-2025-64439/ · https://osv.dev/vulnerability/CVE-2026-48775
- LangGraph server licensing (3P): https://forum.langchain.com/t/best-practices-for-self-hosting-langgraph-server-oss-without-langgraph-keys/3779 · https://rvernica.github.io/2026/03/langchain-license
- Google ADK: https://github.com/google/adk-python · https://adk.dev/2.0/ · https://developers.googleblog.com/en/why-we-built-adk-20/
- Mastra: https://github.com/mastra-ai/mastra · https://mastra.ai/docs/storage/overview · https://mastra.ai/blog/changelog-2026-01-20
- Letta: https://github.com/letta-ai/letta · https://github.com/letta-ai/letta-code
- Microsoft Agent Framework: https://devblogs.microsoft.com/agent-framework/microsoft-agent-framework-version-1-0/ · https://devblogs.microsoft.com/agent-framework/agent-frameworks-orchestration-patterns-reach-1-0 · https://pypi.org/project/agent-framework/
- Vercel AI SDK: https://github.com/vercel/ai
- Claude Agent SDK: https://github.com/anthropics/claude-agent-sdk-python · https://github.com/anthropics/claude-agent-sdk-typescript
- Codex: https://github.com/openai/codex

**Protocols**
- MCP: https://github.com/modelcontextprotocol/modelcontextprotocol · https://blog.modelcontextprotocol.io/posts/2026-07-28/ · https://claude.com/blog/bringing-mcp-2026-07-28-to-claude
- A2A: https://github.com/a2aproject/A2A · https://a2a-protocol.org/latest/
- ACP: https://agentclientprotocol.com/ · https://zed.dev/acp
