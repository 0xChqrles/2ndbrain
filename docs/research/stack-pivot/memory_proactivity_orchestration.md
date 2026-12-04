# Memory, proactivity and orchestration for an always-on personal AI organization (efficiency-first, Dec 2026)

Scope note. The research date is 2026-12-04. The owner's 2026-12-04 pivot is the frame: capability and speed over security, root agents that act without asking. sbrain's prior reports (`docs/research/memory.md`, `docs/research/orchestration.md`, verified 2026-11-29) are reused for facts, and their security-weighted verdicts are re-read under the new frame. Most web sources found this round are secondary blogs, flagged where it matters. Budget: about 17 tool calls, so several sub-questions are left as explicit gaps.

## 1. Memory systems: which give the best recall on personal data with the least maintenance?

### Takeaway
No memory product clearly beats "keep all raw evidence, plus a good hybrid search, plus a small curated memory file the agent maintains". The independent evidence (arXiv 2610.24671, Oct 2026) finds that explicit memory systems give "no consistent advantage over strong raw-history RAG", and vendor benchmark numbers are not comparable. For sbrain, keep Postgres as the single store, add pgvector + BM25 (pg_textsearch) hybrid retrieval, and let agents curate Markdown memory and skills directly (Claude Code auto memory, Hermes/Letta-style loops) now that write-path restrictions are gone. Do not adopt Mem0, Zep, Cognee or Letta as a runtime.

### Cited Findings
**Independent evidence and benchmark quality**
- Zhou, Wang, Koopman, Zuccon, "Do Conversational Agents Need Explicit Memory?" (arXiv 2610.24671, 2026-10-17) compared six explicit memory systems with raw-history RAG on LongMemEval-S and BEAM-100K. Findings:
  - "no consistent advantage over strong raw-history RAG baselines";
  - some systems "lose answer-supporting information during memory construction";
  - construction costs run up to hours per conversation.
  - Source: [arXiv abstract, as cited in sbrain's memory report](https://arxiv.org/abs/2610.24671) (repo `docs/research/memory.md` §2).
- LoCoMo audit: 99 of 1,540 answer keys are wrong (6.4%), and the standard LLM judge accepted 62.81% of deliberately wrong but topically adjacent answers — [Penfield Labs audit](https://dev.to/penfieldlabs/we-audited-locomo-64-of-the-answer-key-is-wrong-and-the-judge-accepts-up-to-63-of-intentionally-33lg); [code](https://github.com/dial481/locomo-audit).
- Published LongMemEval numbers conflict and are mostly self-reported:
  - Mem0 94.4% (managed platform, GPT-5 judge, top-200 retrieval budget);
  - Hindsight 91.4% (Gemini-3 Pro);
  - ByteRover 92.8% (LongMemEval-S, self-reported);
  - Zep at 71.2%, 63.8% or 90.2% depending on the source;
  - Supermemory 85.4% (GPT-4o). Its widely quoted "97%" is Recall@20, a retrieval metric, not answer accuracy.
  - Sources: [Agent Memory Leaderboard](https://aiagentmemory.org/articles/agent-memory-leaderboard/); [atlan Mem0 alternatives](https://atlan.com/know/mem0-alternatives/); [agentmarketcap shootout, 2026-04](https://agentmarketcap.ai/blog/2026/04/08/ai-agent-memory-shootout-2026-mem0-zep-letta-supermemory). These are aggregators [UNVERIFIED against primary papers].
- Under a third-party harness, MemTensor's OmniMemEval measured Mem0 cloud at 56.0 (fixed GPT-4.1-mini), against Mem0's self-reported 94.4 — [Agent Memory Leaderboard](https://aiagentmemory.org/articles/agent-memory-leaderboard/) [UNVERIFIED primary].
- Mem0's own BEAM numbers show the weak spots: contradiction_resolution 35.7 (1M) / 32.5 (10M); temporal_reasoning 16.3 at 10M; event_ordering 20.2 at 10M. Mem0's `evaluation/` directory is empty, so the numbers cannot be reproduced from the repo — repo `docs/research/memory.md` §1.2, citing [mem0 repo](https://github.com/mem0ai/mem0).
- In 2025, Letta showed that a plain file + grep/search agent on GPT-4o-mini scores 74.0% on LoCoMo, above Mem0's reported 68.5% — [Letta blog, 2025-08-12](https://www.letta.com/blog/benchmarking-ai-agent-memory) (older than 6 months).

**Product status (late Nov 2026, from the repo's verified report unless noted)**
- **Mem0 OSS** (Apache-2.0, Python 2.2.1, ~69.6k stars):
  - Since the April 2026 rewrite it is ADD-only (one LLM call, no UPDATE/DELETE).
  - Graph memory was removed from OSS and is now Platform-only.
  - Retrieval is hybrid: semantic + BM25 + entity boost + temporal intent.
  - Telemetry is on by default.
  - Source: repo `docs/research/memory.md` §1.2; [mem0 repo](https://github.com/mem0ai/mem0).
- **Zep/Graphiti** (graphiti-core 0.32.1, Apache-2.0):
  - Bi-temporal edges (`valid_at`, `invalid_at`, `expired_at`) and episode provenance.
  - Each episode goes through several LLM prompts on the write path.
  - Backends: Neo4j, FalkorDB or Neptune; no Postgres backend.
  - The README now says Graphiti and Zep are "not an agent memory product".
  - Source: [graphiti repo](https://github.com/getzep/graphiti); repo §1.3.
- **Letta**:
  - The V1 server is retired; the active product is Letta Code (TS, v0.34.72, 2026-11-27).
  - Its MemFS is git-tracked Markdown: root files are injected every turn, and "dreaming" subagents consolidate memory in worktrees.
  - No semantic index by default, and it pulls toward Letta Cloud.
  - Source: [Letta MemFS docs](https://docs.letta.com/letta-code/memfs); [letta-code](https://github.com/letta-ai/letta-code).
- **Cognee** (v1.6.11):
  - The `remember`/`recall` API defaults to LadybugDB + LanceDB.
  - The Postgres graph store is a "demo"; the production version needs a licence (open core).
  - Source: [cognee repo](https://github.com/topoteretes/cognee).
- **LangMem**: 0.0.30, pre-1.0, tied to LangGraph — [langmem](https://github.com/langchain-ai/langmem).
- **Basic Memory**: AGPL-3.0, v1.0.0 (2026-10-29). Markdown files are the source of truth, indexed in SQLite or Postgres (FTS + pgvector), served over MCP — [basic-memory](https://github.com/basicmachines-co/basic-memory). It is the closest off-the-shelf "Obsidian-as-memory" option.
- **Claude Code memory**:
  - Memory files: CLAUDE.md hierarchy, `.claude/rules/`, `@imports`.
  - Auto memory: on by default, stored in `~/.claude/projects/<project>/memory/` with a `MEMORY.md` index (the first 200 lines / 25KB load at start). It is machine-local and not shared across machines or cloud environments.
  - Source: [Claude Code memory docs](https://code.claude.com/docs/en/memory). Cloud scheduled tasks therefore do not see auto memory — [memorylake blog](https://www.memorylake.ai/en/blogs/claude-code-routines-carry-over) (secondary; it disagrees on whether project memory loads).
- **Anthropic memory tool** (`memory_20250818`): client-side; Claude issues file ops under `/memories`, and your handler maps them onto any storage, including a DB — [platform docs](https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool).
- **Hermes Agent** (Nous, MIT, released late Feb 2026):
  - The agent curates `MEMORY.md`/`USER.md` itself.
  - Cross-session recall is FTS5 session search with LLM summarization.
  - A learning loop creates and refines skills (agentskills.io format).
  - A curator marks skills stale after 30 days and archives them after 90.
  - Built-in cron with delivery to any platform.
  - Sources: [hermes-agent repo](https://github.com/NousResearch/hermes-agent); [Hermes docs](https://hermes-agent.nousresearch.com/docs); [arXiv 2609.16669](https://arxiv.org/pdf/2609.16669) (sources disagree on the exact storage format).
  - Caveat: a paper warns of "skill misevolution" in self-improving agents — [arXiv 2608.12851](https://arxiv.org/pdf/2608.12851).
- **OpenClaw memory-core**:
  - Plain files + one SQLite index.
  - Tiers: `AGENTS.md`; `MEMORY.md`/`USER.md`; daily notes/transcripts; standing intents; `DREAMS.md` review.
  - Plugins: memory-lancedb, memory-wiki, Honcho.
  - Source: repo `docs/research/memory.md` §1.9, citing [openclaw repo](https://github.com/openclaw/openclaw).
- **Codex memories**: off by default; background extract-then-consolidate into local files. The docs call it "a helpful recall layer, not ... the only source for rules" — [Codex memories docs](https://learn.chatgpt.com/docs/customization/memories.md?surface=app).

**Postgres search substrate**
- **pg_textsearch** (Tiger Data):
  - Postgres licence; v1.0 GA on 2026-04-03; v1.6.0 on 2026-11-23 supports PG 17/18/19.
  - Usage: `CREATE INDEX … USING bm25`, queried with `ORDER BY content <@> 'q'`.
  - Composes with pgvector for hybrid search.
  - Sources: [PostgreSQL news](https://www.postgresql.org/about/news/pg_textsearch-v10-3264); [Tiger Data blog](https://www.tigerdata.com/blog/introducing-pg_textsearch-true-bm25-ranking-hybrid-retrieval-postgres); repo §1.10.
  - Vendor claim: 2.4–6.5x faster than ParadeDB/Tantivy for 2–4-term queries at 138M docs — [Tiger Data](https://tigerdata.com/blog/pg-textsearch-bm25-full-text-search-postgres) [vendor benchmark].
  - Google AlloyDB/Cloud SQL ship a preview native BM25 built on it — [Google Cloud blog](https://cloud.google.com/blog/products/databases/native-bm25-search-in-alloydb-and-cloud-sql).
- **ParadeDB `pg_search`**: AGPL-3.0, v0.27.1, Tantivy-based — repo §1.10. Under the pivot, AGPL is irrelevant for self-use.
- **pgvector 0.8.7** (2026-10-01): iterative index scans fix filtered-HNSW recall; `halfvec` indexes up to 4,000 dims — [pgvector](https://github.com/pgvector/pgvector).

### Inferences
- **Recall quality is driven by not losing raw data, by retrieval (hybrid + rerank), and by the answer model, not by "memory architecture".** sbrain's existing principle that "raw history is always retrievable; claims are an index" (MEMORY.md §8.1) is the right core and should stay.
- **Simplify MEMORY.md** for the pivot (most of this is already partly dropped by D-113):
  - drop compartments, `compartment_members`, the domain/ACL labels and the "agents propose, only gate confirms" path;
  - let agents write claims and dossier files directly (claims keep `status` for epistemic quality, but `confirmed` no longer needs an owner round-trip);
  - keep provenance (source event IDs) and valid-time, because they are cheap and are what fixes "knowledge update" errors.
- **Retrieval upgrade, now the highest-leverage memory work:**
  - add pgvector (`halfvec`) embeddings on `raw_inbound`/`messages`/`doc_chunks`/`claims`;
  - add pg_textsearch BM25;
  - fuse with RRF, plus an entity and recency boost (Mem0's recipe, rebuilt in SQL), and optionally a reranker;
  - expose it as one MCP tool `memory.search` for every agent (CoS, Leads, Claude Code sessions).
- **For Leads on Claude Code:** let Claude Code's native auto memory + skills work, and point `autoMemoryDirectory` at a synced/git-backed location so the VPS and Mac share it (auto memory is machine-local by default).
  - Add a nightly "dreaming"/consolidation job, in the Letta MemFS / OpenClaw DREAMS.md / Hermes curator pattern, that distils session transcripts into `MEMORY.md`, skills and claims.
- **Graphiti is worth it only if relationship/temporal queries over people and projects become a measured failure.** It is Python + Neo4j/FalkorDB + an LLM-heavy write path. Mem0 Platform and Supermemory are hosted options that would now be acceptable (security dropped) but add a second store and give no proven recall gain.
- **Basic Memory or an Obsidian vault over the existing git `knowledge/` dir** gives the owner a human UI almost for free.

### Gaps
- No independent head-to-head on *personal* mixed data (email + chat + docs + code) exists. All benchmarks are synthetic dialogue.
- Not verified this round:
  - Supermemory's current product, licence and self-hosting status;
  - Hindsight's licence and maturity;
  - Letta and Mem0 changes since 2026-11-29;
  - Zep Cloud pricing.
- Claude Code "skills"/auto-memory changes after Nov 2026 were not re-checked against official docs.
- No benchmark of embedding models for French + English personal data was found. The prior report mentions EmbeddingGemma and Nemotron, but nothing was re-verified.

## 2. Proactivity: how agents decide to act unprompted

### Takeaway
The converged industry pattern has three parts:
- a cheap periodic **heartbeat** that reads a short checklist and stays silent by default;
- **cron** for precise or heavy jobs (briefs, reports);
- **event-driven wakes** from inbound data.

Claude Duet (Anthropic, Oct 2026) does the same: a morning summary, account checks every few hours, and outreach only when something needs attention. sbrain already has the event and cron parts (inbox, graphile-worker, daily brief). It mostly lacks a heartbeat "should I do anything?" pass and the autonomy to act on it.

### Cited Findings
- **OpenClaw heartbeat:**
  - Runs in the agent's main session every `agents.defaults.heartbeat.every` (default 30m) and reads `HEARTBEAT.md`.
  - Replies `HEARTBEAT_OK` when nothing needs attention, and the message is dropped silently.
  - If `HEARTBEAT.md` holds only headers or blank lines, the run is skipped to save API calls.
  - Sources: [OpenClaw heartbeat docs mirror](https://open-claw.bot/docs/gateway/heartbeat/); [LumaDock](https://lumadock.com/tutorials/openclaw-heartbeat-vs-cron-vps) (third-party).
- **OpenClaw cron:** runs in the main or an isolated session and can "announce" results to chat. Guides recommend a heartbeat every 30–60 min on a cheap model with 4–6 urgent-only checks, and isolated cron for briefs and reports — [clawnify guide](https://www.clawnify.com/resources/heartbeat-vs-cron-openclaw-guide-2026). Cron wakes can be bundled into the next heartbeat (`wakeMode: "next-heartbeat"`) — [starkslab](https://starkslab.com/notes/openclaw-heartbeat-autonomous-ai-agents-schedule-future) [single source, UNVERIFIED].
- **Hermes Agent:** built-in cron with delivery to any platform, plus a learning loop that "nudges" the agent to persist knowledge — [hermes-agent repo](https://github.com/NousResearch/hermes-agent).
- **Claude Duet** (US research preview, waitlist for Pro/Max, built on Claude Opus 5.5; article dated 2026-10-22):
  - a scheduled morning summary;
  - checks of connected accounts "every few hours", with the interval chosen to conserve usage limits;
  - messages only when something needs attention;
  - reuses Claude account memory, skills and connectors (6,000+ connectors/plugins);
  - asks before sending, paying, signing or deleting.
  - Source: [The Decoder](https://the-decoder.com/anthropic-takes-on-grok-bot-metas-muse-and-openais-dots-with-its-always-on-agent-claude-duet/).
- **Competitors:** Grok Bot (SpaceXAI) beta since Aug 2026, Meta Muse (Sept 2026, via WhatsApp) and OpenAI Dots (always-on agents, 2026-09-29) — [The Decoder](https://the-decoder.com/anthropic-takes-on-grok-bot-metas-muse-and-openais-dots-with-its-always-on-agent-claude-duet/). Grok Bot uses persistent named "Bots" with jobs that share discoveries, and is described as the most open to custom MCP and scheduled routines — [MindStudio](https://www.mindstudio.ai/blog/personal-ai-agents-comparison-dots-muse-grokbot); [sumus](https://sumus.im/blog/grok-bot-vs-claude) (secondary). The brief's "Dot" is probably OpenAI "Dots" [ASSUMPTION].
- **Claude Code routines / cloud scheduled tasks:**
  - Launched 2026-04-14 (research preview) and run on Anthropic's web infrastructure.
  - Triggers: schedule (hourly/nightly/weekly), a per-routine API endpoint + token, and GitHub events (a session per matching PR, fed comments and CI failures).
  - Draw from subscription usage, with daily caps of 5 (Pro) / 15 (Max) / 25 (Team/Enterprise).
  - Source: [Anthropic, Introducing routines](https://claude.com/resources/articles/introducing-routines-in-claude-code).
  - Renamed "cloud scheduled tasks" around Oct 2026. One guide cites caps of 100 runs/hour/account — [fastero](https://fastero.com/blog/claude-code-routines) (secondary; conflicts with the official daily caps, which may have changed).
- **Three Claude Code scheduling tiers:** `/loop` (session-scoped), Desktop scheduled tasks (local, can use local auto memory) and cloud routines (do not see machine-local auto memory) — [memorylake](https://www.memorylake.ai/en/blogs/claude-code-routines-carry-over); [harness-engineering.fr](https://harness-engineering.fr/en/blog/claude-code-scheduled-tasks/) (secondary).

### Inferences
- Recommended sbrain proactivity loop, all cheap and deterministic where possible:
  1. **Event wakes:** an inbound item (mail, Slack, Telegram, calendar change, PR event) lands in `inbox` and triggers CoS triage. This exists already.
  2. **Cron:** the daily brief, a weekly review, commitment due-date sweeps (SQL, no LLM). The brief exists already.
  3. **Heartbeat:** every 30–60 min in waking hours, a CoS run with a short `HEARTBEAT.md`-style checklist plus a SQL digest of what changed since the last beat (new events, overdue commitments, stale PRs, calendar in the next 2h). It defaults to silence and acts directly when it can.
  4. **Self-scheduled wakes:** agents can enqueue "check back on X at T" jobs (graphile-worker `run_at`), the OpenClaw "standing intents" pattern.
- Under the subscription-usage model (D-101/D-104), heartbeat frequency is the main cost lever. Duet itself picks "every few hours" to conserve limits. Gate the heartbeat with SQL: skip the LLM call if the digest is empty.
- Use **local** Claude Code sessions driven by sbrain (or Desktop scheduled tasks on the Mac) rather than cloud routines for anything that needs sbrain's DB, memory or local auto memory. Cloud routines are useful for GitHub-PR-event babysitting on repos, within the 15/day Max cap.

### Gaps
- Not researched (budget): Codex automations, Gemini/Jules scheduled tasks, ChatGPT Pulse/Tasks. Their current mechanics and dates are unverified.
- No primary Anthropic page on Duet was read (secondary news only). How Duet ranks "worth interrupting" is not public.
- No published evaluation of heartbeat interval vs usefulness or cost was found.

## 3. Orchestration: is sbrain's custom gate/state-machine/outbox stack worth keeping without security?

### Takeaway
Once security is dropped, most of the gate's weight (hash-bound single-use approvals, typed action allowlists, policy floors, proposal branches) is overhead. The reliability core is small and should stay:
- inbox dedup keys;
- a transactional outbox with an idempotency key per external side effect;
- graphile-worker jobs/cron with job keys and retries;
- Claude Code session IDs for resume.

None of the agent frameworks (Claude Agent SDK, OpenAI Agents SDK, Mastra, LangGraph) gives durable exactly-once side effects by itself. Adopting Temporal, Inngest or Trigger.dev would add services without adding capability at n=1. Absurd or DBOS are the only swaps worth considering, and only if multi-step durable workflows multiply.

### Cited Findings
- **Requirements that matter (from the prior report):** crash durability without repeated side effects, long human waits, timers/cron, idempotency/dedup, cancellation, observability, small footprint — repo `docs/research/orchestration.md` §2.1.
- **Plain SKIP LOCKED + transactional outbox** (inbox with `unique(source, external_id)`, outbox written in the same transaction as the state change, idempotent dispatcher) is "roughly 200 lines" and has no LLM in it. It does not give step memoization, durable timers or child workflows — repo `orchestration.md` §2.4.
- **graphile-worker 0.18.0** (MIT, 2026-09-08): LISTEN/NOTIFY jobs, crontab, job keys for dedup; a job queue, not a durable-workflow engine — repo §1, §2.4; [graphile-worker](https://github.com/graphile/worker).
- **DBOS Transact TS 5.7.0** (MIT core, 2026-11-24), a library on Postgres:
  - workflow ID idempotency, dedup IDs, queues with concurrency limits, cron, durable sleep, send/recv, cancel/resume/fork, patching.
  - Suspend mode and the Conductor UI are proprietary.
  - First-party integrations with Pydantic AI and the OpenAI Agents SDK.
  - Source: repo §2.2; [DBOS](https://github.com/dbos-inc/dbos-transact-ts).
- **Absurd 0.5.1** (Apache-2.0): ~3.2k lines of PL/pgSQL, TS SDK ~1.4k lines, checkpoints, true suspend on `await_event`/`sleep`, first-write-wins events, OSS Habitat dashboard. No user-facing cron or flow control. Bus factor ~1 (mitsuhiko) — repo §2.3; [absurd repo](https://github.com/earendil-works/absurd). The repo says it is built so agents "such as Claude Code or pi can efficiently work with the state in the database" — [absurd GitHub](https://github.com/earendil-works/absurd).
- **Heavier platforms**, all with state stores of their own — repo §2.6–2.9:
  - Temporal: server + 2 DBs + UI, and workflow code must be deterministic;
  - Inngest: SSPL, Redis-held in-flight state, self-hosting is second-class;
  - Trigger.dev v4 self-host: ~10 services;
  - Restate: BSL, own RocksDB log.
- **Claude Agent SDK:**
  - Exposes Claude Code's tools, agent loop and context management as a Python/TS library.
  - Sessions persist to disk (there is a pluggable `SessionStore` in recent versions, per the prior report).
  - No documented durable-execution engine integration.
  - Sources: [reactify-solutions, 2026](https://www.reactify-solutions.com/articles/claude-agent-sdk-production-2026) (secondary); repo §3.2.
- **OpenAI Agents SDK** lists four durable-execution integrations: Temporal, DBOS, Restate, Dapr — [pydantic.dev frameworks article](https://pydantic.dev/articles/best-python-ai-agent-frameworks); repo §2.2.
- **Claude Code agent teams:** experimental, off by default as of April 2026. Multiple independent Claude Code sessions coordinate through a shared task list and peer messaging, and teams last only as long as the session — [Jose Parreo Garcia](https://joseparreogarcia.substack.com/p/claude-code-agent-teams); [claude-code-playbook](https://ao92265.github.io/claude-code-playbook/docs/agent-teams/) (secondary). Current status in Dec 2026 is unverified.
- **sbrain's own decisions D-87 to D-97 (2026-11-29):** a mission is one Claude Code session; Claude Code spawns its own subagents/workflows; sbrain no longer builds `spawn_worker` or its own ultracode orchestrator — repo `STATUS.md`.
- **M1 crash testing:** sbrain's crash-point injector covered 29 points over 39 runs with exactly-once results — repo `STATUS.md` (M1).

### Inferences
- **Keep (it is the minimum that guarantees no double-sends and resume after crash):**
  1. inbox dedup (`unique(source, external_id)`);
  2. a transactional outbox, where every external send (email, Slack, Telegram, GitHub) carries an idempotency key derived from (case, action, content hash) and the dispatcher marks it sent before acknowledging;
  3. graphile-worker for jobs/cron/retries with `job_key`;
  4. Claude Code session IDs stored per Lead/mission for `--resume`.
  This core is already built and crash-tested (M1), so replacing it would cost more than it saves.
- **Simplify or remove:**
  - hash-bound single-use approvals, policy floors, typed-action allowlists, proposal branches for doc edits, the "gate confirms claims" path, the egress/llmproxy TCB split.
  - Replace the gate with an "act, then notify" model: the agent calls tools directly (MCP / CLI / Claude Code's own tools), and sends to third parties go through the outbox purely for exactly-once, plus an optional "undo window" notification on Telegram.
  - The explicit state machines can shrink to a few case states (`open`/`waiting`/`done`) and drop the approval lifecycle.
- **Don't add Temporal, Inngest, Trigger.dev or Restate.** If sbrain ever needs real multi-step durable workflows with long waits (a mission that sleeps for days, fan-out/fan-in), Absurd is the smallest Postgres-native step up (one SQL file, vendorable). DBOS is the more featureful one.
- **Agent frameworks:** sbrain's choice to make Claude Code itself the agent runtime (subagents, workflows, skills) is the highest-capability, lowest-code option for an Anthropic-subscription user. Mastra, LangGraph and the OpenAI Agents SDK would duplicate it. The Claude Agent SDK is the programmatic way to drive the same loop (CoS triage) without a terminal.

### Gaps
- Not re-verified: Mastra, LangGraph and OpenAI Agents SDK versions after 2026-11-29 (the prior report lists `@mastra/core` 1.86.0, LangGraph 1.2.24, OpenAI Agents SDK Py 0.26.0).
- Claude Code "workflows"/agent-teams GA status in Dec 2026 was not confirmed from official docs.
- No measured comparison of graphile-worker vs Absurd vs DBOS code size inside sbrain.

## 4. Personal data ingestion breadth and MCP integration aggregators

### Takeaway
Hosted aggregators (Composio, Pipedream Connect, Zapier MCP, the Claude connector marketplace) give the broadest coverage fastest, and with security dropped, hosted OAuth is now acceptable. Klavis (Apache-2.0) is the clearest self-hostable option. For EU bank data, GoCardless Bank Account Data (Nordigen) is closed to new signups; **Enable Banking** has a free self-serve tier for your own accounts and is the practical pick.

### Cited Findings
**Banking**
- GoCardless Bank Account Data (ex-Nordigen) has disabled new signups. A GoCardless support reply says it no longer offers the product standalone to new customers; existing integrations may keep working — [DEV: GoCardless alternatives](https://dev.to/johnfrandsen/gocardless-bank-account-data-alternatives-what-to-use-when-signups-are-disabled-326d); [Invoice Ninja forum](https://forum.invoiceninja.com/t/gocardless-nordigen-service-no-longer-available-alternative-needed/22576); [GitHub discussion we-promise/sure #366](https://github.com/we-promise/sure/discussions/366). Sources disagree on the closure date (mid-2025 vs July 2025).
- Enable Banking: self-serve signup; a free "Restricted Production" tier limited to accounts you link yourself; described as the only documented contract-free route for personal use — [Open Banking Tracker free APIs guide](https://www.openbankingtracker.com/guides/free-open-banking-apis); [GitHub issue almarto/personal-assistant-hub #14](https://github.com/almarto/personal-assistant-hub/issues/14).
- Powens (ex-Budget Insight): business-oriented and sales-gated on pricing — [openbankingcompare](https://www.openbankingcompare.com/blog/best-open-banking-api-providers-for-developers-2026). Yapily is another EU option — [Open Banking Tracker](https://www.openbankingtracker.com/blog/best-open-banking-api-providers-developers-2026).

**Aggregators**
- Composio: hosted, closed control plane; open-source SDK; VPC/self-host only on Enterprise — [futureagi](https://futureagi.com/blog/composio-alternatives/); [pkgpulse](https://www.pkgpulse.com/guides/composio-vs-arcade-vs-pipedream-connect-ai-agent-tools-2026). One source calls it Apache-2.0 open source, a conflict.
- Pipedream Connect: largest catalogue (sources say 2,800–3,000+ apps and 10,000+ tools); not self-hostable — [rywalker MCP platforms](https://rywalker.com/research/mcp-integration-platforms); [reverbico](https://reverbico.com/blog/composio-vs-arcade-vs-pipedream/).
- Arcade: strongest per-user authorization. The `arcade-mcp` framework is MIT. Sources conflict on self-hosting (Enterprise-only vs a documented Helm chart) — [pkgpulse](https://www.pkgpulse.com/guides/composio-vs-arcade-vs-pipedream-connect-ai-agent-tools-2026).
- Klavis AI: Apache-2.0; its "Strata" gateway can be self-hosted and aims to expose many tools without blowing up context — [futureagi](https://futureagi.com/blog/composio-alternatives/); [mcp360](https://mcp360.ai/blog/10-best-composio-alternatives-for-ai-agents-and-mcp-workflows).
- The Claude Marketplace offers 6,000+ connectors/plugins (via the Duet coverage) — [The Decoder](https://the-decoder.com/anthropic-takes-on-grok-bot-metas-muse-and-openais-dots-with-its-always-on-agent-claude-duet/). Claude Code routines get "your repos and connectors" — [Anthropic routines](https://claude.com/resources/articles/introducing-routines-in-claude-code).

### Inferences
- **Fastest path to breadth:**
  - Google Calendar/Drive/Contacts/Gmail and Notion through Claude's first-party connectors (when the work happens inside Claude Code sessions) or Composio/Pipedream MCP (when sbrain's own pipelines need them);
  - Obsidian: index the vault directory directly into `doc_chunks`, no API needed;
  - bank: Enable Banking → nightly transactions into Postgres;
  - phone, health and location: Apple Shortcuts / Health Auto Export → HTTPS webhook into sbrain's inbox [ASSUMPTION; not researched].
- For sbrain's ingestion pipelines (bulk, scheduled, dedup into `raw_inbound`), direct APIs or self-hosted connectors are better than an aggregator's per-call MCP tools. Aggregator MCP is best for *actions* agents take ad hoc.

### Gaps
- Not researched (budget):
  - Zapier MCP, n8n (self-hostable, fair-code), Smithery and Nango pricing/coverage;
  - Google Contacts/People API specifics;
  - health data (Apple Health, Withings, Oura APIs);
  - location (Google Timeline is now on-device only [UNVERIFIED]; OwnTracks);
  - phone data (SMS/call log export);
  - Composio/Pipedream pricing tiers.

## 5. Server/infra access for root agents and the owner's Mac as a node

### Takeaway
The proven pattern (OpenClaw) is a VPS gateway plus the Mac as a "node" on the same Tailscale tailnet. The gateway routes exec calls (`system.run`) to the Mac's node host. For sbrain, the lowest-code equivalent is Tailscale SSH from the VPS to the owner's machines, with agents given plain `ssh mac -- <cmd>` access (and Claude Code Remote Control for interactive sessions). A custom node protocol is not needed.

### Cited Findings
- OpenClaw: the Gateway runs the model and routes tool calls, and the node host executes commands on the node machine. Exec is forwarded when `host=node` is selected. The macOS app in remote mode connects to a Gateway over SSH/Tailscale and starts a local node host so the remote Gateway can reach the Mac — [OpenClaw remote gateway docs](https://docs.openclaw.ai/gateway/remote); [OpenClaw mac remote](https://docs.openclaw.ai/platforms/mac/remote); [OpenClaw node host](https://docs.openclaw.ai/nodes/node-host).
- Setup: put the VPS and Mac on the same tailnet, use remote mode, and approve with `openclaw devices approve`. Transports: SSH tunnel, LAN, Tailscale, Tailscale Serve, or HTTPS reverse proxy. Exec approvals gate `system.run` on the node host — [OpenClaw FAQ: remote gateways and nodes](https://docs.openclaw.ai/help/faq/remote-gateways-and-nodes); [unpkg openclaw@2026.11.13 docs](https://app.unpkg.com/openclaw@2026.11.13/files/docs/gateway/remote.md).
- sbrain already shipped "Remote Control direct mode: works without a TTY" (commit 591ace4) and reaches Leads from the phone via Remote Control — repo git log and `STATUS.md`.

### Inferences
- **Minimal design:**
  - enable Tailscale SSH on the VPS, the Mac and other machines, with tailnet ACLs allowing the VPS → all;
  - give the agent user an SSH config with host aliases;
  - for GUI/macOS-only actions (Messages, Shortcuts, Photos), run a tiny "mac-runner" that exposes Shortcuts/AppleScript over SSH, or run OpenClaw's node host unmodified if richer device features (camera, screen, notifications) are wanted.
- **Wake-on-demand:** a sleeping Mac is unreachable. Keep it awake with `caffeinate`/power settings, or have agents degrade to "queue for when the node is online" (a graphile-worker retry with backoff) [ASSUMPTION].

### Gaps
- Not verified this round: Tailscale SSH feature and pricing details as of Dec 2026, and whether Claude Code has a native "remote node/exec" feature beyond Remote Control.
- OpenClaw node approval storage differs by version (JSON file vs SQLite), so check docs.openclaw.ai for the current version.
