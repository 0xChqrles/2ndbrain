# Persistent Memory Architecture for the Personal Agent OS

Research date: 2026-11-29. Author: research subagent (memory dimension).

Evidence tags:
- **[SRC]**: verified by reading source code (repo path given; shallow clones taken 2026-11-29)
- **[DOCS]**: official docs, changelog, or paper by the authors (URL or in-repo docs path)
- **[3P]**: third-party report
- **[UNVERIFIED]**: my inference or belief, not confirmed

All repositories were cloned read-only into the scratchpad and only read or grepped. Nothing was installed or run.

---

## 0. TL;DR

1. **No off-the-shelf memory product fits as the system of record.** Our requirements are provenance, bi-temporal validity, epistemic status, ACLs per security domain, GDPR-style erasure, and portability. Each product covers a slice and brings telemetry, vendor gravity, or an open-core trap:
   - Mem0 OSS v2 removed graph memory and went ADD-only.
   - Zep now says it is "not an agent memory product".
   - Letta retired its V1 server and moved to a Cloud-first harness.
   - Cognee's Postgres graph backend is a "demo", with the production version sold under licence.
2. **Recommended canonical store: PostgreSQL 18 (one database, row-level security).** Use:
   - pgvector 0.8.x for vectors;
   - BM25 through `pg_textsearch` (PostgreSQL licence) or plain `tsvector`. ParadeDB `pg_search` is AGPL.
   - an append-only evidence log of immutable raw items, with derived **claims** that carry provenance, valid-time and system-time ranges, an epistemic status, and a domain/ACL label.
3. **Git-backed Markdown is a projection and an authoring surface, not the store.**
   - Human-authored documents (ADRs, RFCs, project briefs, the owner's profile) are canonical in git and indexed into Postgres.
   - Machine-derived memory is canonical in Postgres and *rendered* into Markdown for review and diffing.
   - Each artifact type has exactly one canonical home.
4. **Borrow designs, not runtimes:**
   - Graphiti's temporal edge model and contradiction logic (Apache-2.0);
   - OpenClaw memory-core's origin classes, taint propagation and promotion gates;
   - Letta MemFS's git-tracked memory blocks;
   - the Claude Code / Codex convention that memory files are "a recall layer, not rules".
5. **Benchmarks are weak decision evidence:**
   - LoCoMo has a documented ~6.4% answer-key error rate, and its usual LLM judge accepts ~63% of deliberately wrong-but-adjacent answers.
   - Vendor scores use different budgets and models; Mem0 reports at top-200 retrieval.
   - An Oct-2026 controlled study found explicit memory systems give no consistent advantage over strong raw-history RAG.
   - Build our own eval set on synthetic data, including ACL-leak and temporal-update tests.

---

## 1. Landscape: current state of each candidate (verified Nov 2026)

### 1.1 Letta (MemGPT lineage)

**Status change, which matters most.** The `letta-ai/letta` repository now contains only a README pointing elsewhere:
- "The current source code lives in `letta-ai/letta-code`" and "The `archive` branch contains the retired Letta V1 API server" [SRC: `letta/README.md`, last commit 2026-10-18].
- The last Python server release is 0.16.8 (2026-05-14) [DOCS: GitHub releases API].

The active product is **Letta Code**:
- TypeScript/Bun, Apache-2.0, v0.34.72 released 2026-11-27, about 3.9k stars [SRC: `letta-code/package.json`; GitHub API].
- It is a stateful agent harness with CLI, channels (Slack, Telegram, Discord), crons, subagents, hooks, and permissions [SRC: `letta-code/README.md`].

**Memory model today: MemFS.**
- Memory is a git repository of Markdown files with YAML frontmatter.
- Root files are injected into the system prompt every turn. Subdirectories with their own `MEMORY.md` index load on demand.
- Every edit is a git commit. Background "dreaming" and "memory doctor" subagents use git worktrees so they can edit memory concurrently [DOCS: https://docs.letta.com/letta-code/memfs].
- The frontmatter validator allows only `name` and `description` in MemFS v2 [SRC: `letta-code/src/memory-frontmatter.ts`].
- There is **no semantic index by default**. An optional mod adds keyword search; semantic or hybrid search over memory needs the QMD tool. Vector search over *messages* is Letta Cloud only [DOCS: memfs page].

**Cloud gravity.**
- "Letta Cloud is the default". Remote computers and secrets require signing in with Letta.
- On resume, bundled default system prompts "become Cloud-managed" unless you set an env var [SRC: `letta-code/README.md`].

**Portability regression.** AgentFile (`.af`) export/import "are deprecated and have been removed from Letta Code" [SRC: `letta-code/README.md`]. Memory import/export still exists.

**Assessment for us.**
- MemFS validates the "memory as git-tracked Markdown with an index" pattern. Root-file injection is the old core memory blocks; directories are the old archival memory.
- But Letta is now a full agent harness that competes with Hermes and OpenClaw rather than a memory component.
- Its multi-machine story depends on Letta Cloud.
- Its memory has no structured provenance, temporal validity or ACLs. Frontmatter is limited to name and description [SRC].
- Verdict: do **not** adopt as the memory layer. Copy the MemFS ideas: injected root files, indexed subdirectories, commits per edit, background consolidation in worktrees.

### 1.2 Mem0 (OSS vs Platform)

**Repo facts.** `mem0ai/mem0`, Apache-2.0, about 69.6k stars, Python package version 2.2.1, last push 2026-11-27 [SRC: `mem0/pyproject.toml`; GitHub API].

**The April 2026 rewrite ("SDK v2.0.0 / v3.0.0") changed the OSS fundamentally** [DOCS: `mem0/docs/changelog/highlights.mdx`, `mem0/docs/migration/oss-v2-to-v3.mdx`]:
- **ADD-only extraction**: "Single-pass ADD-only (one LLM call, no UPDATE/DELETE)". `add()` now returns only `ADD` events. "Nothing is overwritten or deleted. When information changes, both the old and new facts survive."
- **Graph memory removed from OSS**: "The external graph store integration is removed from OSS; graph memory is now a built-in, always-on Mem0 Platform feature." `enable_graph` and `graph_store` are gone, and so is the Neo4j default.
  - The OSS keeps a lightweight "entity store" used as a retrieval boost (`_remove_memory_from_entity_store`) [SRC: `mem0/memory/main.py`].
- Hybrid retrieval: semantic + BM25 (with lemmatization) + entity boost + temporal intent scoring.
- Defaults changed silently: `top_k` 100→20, `threshold` None→0.1, `rerank` True→False.

**Self-reported scores** [DOCS: `mem0/docs/core-concepts/memory-evaluation.mdx`]:
- LoCoMo 92.5 and LongMemEval 94.4, both at a **top_200 retrieval budget**, i.e. the 200 highest-ranked memories in context, about 6.8–7k tokens.
- BEAM 1M = 64.1 and BEAM 10M = 48.6.
- In Mem0's own BEAM numbers, *contradiction_resolution* is **35.7 (1M) / 32.5 (10M)**, *temporal_reasoning* at 10M is **16.3**, and *event_ordering* at 10M is **20.2**.
- So the vendor's own data shows that conflict handling and temporal reasoning, two of our core requirements, are unsolved.
- The `evaluation/` directory in the repo is empty in the current clone [SRC: `ls mem0/evaluation`], so these numbers are not reproducible from the repo.

**Privacy and erasure.**
- Telemetry is **on by default**: PostHog with a hard-coded project key, `MEM0_TELEMETRY` defaults to `"True"`, hot-path events sampled at 10% [SRC: `mem0/memory/telemetry.py`].
- `delete()` removes the vector but writes the deleted memory's text into the SQLite history table as `old_memory`, with `is_deleted=1` [SRC: `mem0/memory/main.py::_delete_memory`]. Deletion is therefore **not erasure** unless you also purge history.

**Assessment.**
- The OSS is now a vector-store-plus-extractor library. ACLs are limited to `user_id`/`agent_id`/`run_id` filters. There is no bi-temporal model, no epistemic status, and no conflict resolution (by design, since it is ADD-only).
- The graph, decay, and temporal features live on the hosted Platform, which conflicts with "no company data to external providers".
- Verdict: **do not adopt**. The hybrid-signal retrieval recipe (semantic + BM25 + entity + temporal intent, fused by rank) is a good reference design and is easy to rebuild in SQL.

### 1.3 Zep / Graphiti

**Graphiti facts.** `getzep/graphiti`, Apache-2.0, about 33k stars, `graphiti-core` 0.32.1, last push 2026-11-27. A CLA is required for contributions [SRC: `graphiti/pyproject.toml`, `graphiti/Zep-CLA.md`].

**Bi-temporal edges are real and well specified** [SRC: `graphiti_core/edges.py::EntityEdge`]:
- `valid_at`: "when the fact became true"
- `invalid_at`: "when the fact stopped being true"
- `expired_at`: "when Graphiti marked the edge as invalidated (transaction time)"
- `created_at`: system time
- `reference_time`, plus `episodes`, a list of the episode IDs that support the edge. This is provenance.

**Contradiction logic.**
- `resolve_edge_contradictions` is deterministic interval logic: an older edge whose validity overlaps a newer contradicting edge gets `invalid_at = new.valid_at` and `expired_at = now` [SRC: `graphiti_core/utils/maintenance/edge_operations.py`].
- *Detecting* which edges contradict is an LLM call (`dedupe_edges.resolve_edge` prompt).

**Ingestion cost.** Each episode goes through several LLM prompts: node extraction, node dedupe, edge extraction, edge resolution, timestamp extraction, attribute extraction, and summaries [SRC: `prompt_library.*` references in `graphiti_core/utils/maintenance/*.py`, `graphiti_core/ingestion/phases.py`].
- A 2026 controlled study reports memory-construction costs "reaching hours per conversation" for explicit memory systems [DOCS: arXiv 2610.24671, abstract]. The abstract does not attribute that figure to Graphiti specifically.

**Backends.**
- Neo4j 5.26, FalkorDB (and the embedded FalkorDBLite), Amazon Neptune, and **Relate** (a new embedded graph DB, `relate-db==1.0.1`) [SRC: `graphiti/README.md`, `pyproject.toml`].
- **Kuzu support is gone.** Kuzu was archived upstream in 2025 [UNVERIFIED re: reason; the absence of a Kuzu driver is SRC].
- There is no Postgres backend.

**Partitioning and deletion.**
- Partitioning is a single `group_id` string [SRC: `edges.py`]. That is tenancy, not ACLs.
- `remove_episode` deletes an episode and keeps edges that other episodes still support [SRC: `graphiti_core/graphiti.py::remove_episode`]. This is provenance-aware deletion, the right pattern.
- Telemetry is **on by default**: PostHog, `GRAPHITI_TELEMETRY_ENABLED` defaults to `true` [SRC: `graphiti_core/telemetry/telemetry.py`].

**Zep positioning.** The README now says: "Neither is an agent memory product: Graphiti is a framework for building graphs, and Zep unifies, governs, and serves an enterprise's context". Zep runs on its own graph DB service, "Konig" [SRC: `graphiti/README.md`]. Zep's paper (arXiv 2501.13956, Jan 2025) claims gains on DMR and LongMemEval [DOCS].

**Assessment.**
- This is the best published *model* for temporal facts with provenance. Operationally it is heavy: a separate graph DB, an LLM-intensive write path, Python-only, and ACLs you must build yourself.
- Verdict: **adopt the schema semantics, not the runtime**, for now.
- Revisit when two things are true: graph traversal queries become a demonstrated need, *and* the eval shows that relational plus recursive-CTE queries fall short.

### 1.4 Cognee

**Facts.** `topoteretes/cognee`, Apache-2.0, v1.6.11 (2026-11-26), about 33.7k stars [SRC/GitHub API].

**API.** The main API is `remember` / `recall` (older: `add` / `cognify` / `memify` / `search`) [SRC: `cognee/README.md`].
- Defaults: graph is **LadybugDB** (`graph_database_provider="ladybug"`, a Kuzu successor/fork [UNVERIFIED re: lineage]); vector is **LanceDB** [SRC: `cognee/infrastructure/databases/graph/config.py`, `vector/config.py`].
- Modules exist for `conflicts`, `provenance` (tombstones, anchors, edge_evidence), `user_preferences`, and `session_distillation` [SRC: `cognee/modules/`].
- Postgres can hold everything, but: "Using Postgres as a graph store is currently released as a demo feature. The production-ready version is available as a licensed product." [SRC: `cognee/README.md`]. That is open-core.

**Benchmarks.** Its own BEAM claim (0.79 at 100K) is based on "four evaluation rounds over 20 questions from one held-out conversation" [SRC: README]. That is statistically meaningless as a comparison, though the README is candid about it.

**Telemetry.** Present, sent unless `TELEMETRY_DISABLED` is set or `ENV` is test/dev [SRC: `cognee/shared/utils.py::send_telemetry`].

**Verdict.** Interesting ideas (conflict and provenance modules), but a large, fast-moving surface (it ships MCP, frontend, distributed workers) with an open-core boundary exactly where we would need it (Postgres). **Do not adopt.** It could be mined for ideas later.

### 1.5 LangMem

**Facts.** `langchain-ai/langmem`, MIT, version **0.0.30**, about 1.8k stars, last push 2026-11-16, no GitHub releases [SRC: `langmem/pyproject.toml`; GitHub API].

**What it provides.** Extraction, consolidation, and prompt-optimization primitives, plus hot-path memory tools. It integrates natively with the LangGraph store [SRC: `langmem/README.md`].

**Verdict.** Pre-1.0, low velocity, tied to the LangGraph ecosystem. Useful only as prompt inspiration for extraction and consolidation. **Do not adopt.**

### 1.6 Basic Memory (Markdown + MCP)

**Facts.** `basicmachines-co/basic-memory`, **AGPL-3.0**, v1.0.0 (2026-10-29), about 4.8k stars, active (pushed 2026-11-29). A CLA is required [SRC: `LICENSE`, `CHANGELOG.md`, `CLA.md`].

**Model.**
- "Files are the source of truth — changes to files automatically update the knowledge graph in the database".
- Notes are Markdown with frontmatter, `- [category] observation` lines, and `- relation [[Target]]` wiki-links [SRC: `NOTE-FORMAT.md`].
- Index: SQLite (FTS + `sqlite_vec_index.py`) or Postgres (FTS + `pgvector_index.py`), with FastEmbed or LiteLLM/OpenAI embeddings and rerankers [SRC: `src/basic_memory/repository/`].
- It uses optimistic concurrency (`expected_checksum`) on writes [SRC: `CHANGELOG.md`].
- It has a cloud product. The recent changelog lists bugs where a workspace-qualified name could write to or delete the wrong project [SRC: `CHANGELOG.md` "Unreleased" section]. That is an example of the multi-tenant correctness risk.

**Assessment.**
- This is the closest existing tool to the "Markdown vault + MCP" half of our design, and its note grammar (observations with categories, typed relations) is a reasonable human-editable format.
- AGPL is fine for personal self-hosted use. It becomes a constraint if we ever embed it in code distributed to others or offered as a network service [UNVERIFIED legal reading].
- It has no epistemic status, bi-temporal validity, or per-domain ACL model.
- Verdict: **optional cockpit tool, not the store.** Its note grammar can be the conventional format of our Markdown projection, so the owner could point Basic Memory or Obsidian at the exported vault read-only.

### 1.7 Anthropic: memory tool and Claude Code memory

**Memory tool** (`{"type": "memory_20250818", "name": "memory"}`).
- Status: stable, no beta header, ZDR-eligible.
- It is **client-side**. Claude issues `view` / `create` / `str_replace` / `insert` / `delete` / `rename` on paths under `/memories`, and *your handler* maps them onto storage, which "such as a per-user directory or keys in a database".
- The API injects a "MEMORY PROTOCOL" system instruction ("ALWAYS VIEW YOUR MEMORY DIRECTORY BEFORE DOING ANYTHING ELSE").
- The docs warn explicitly about path traversal and recommend size caps and expiry [DOCS: https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool].
- **Implication:** we can implement the memory tool handler on top of our Postgres store. Paths become views onto claims for a scope, and writes become *proposals*. Claude agents then get native memory UX while we keep control. This is the cleanest Anthropic integration point [UNVERIFIED as built, design inference].

**Claude Code** [DOCS: https://code.claude.com/docs/en/memory]:
- `CLAUDE.md` exists at managed, user (`~/.claude/CLAUDE.md`), project (`./CLAUDE.md` or `./.claude/CLAUDE.md`), and local scopes, plus `.claude/rules/`.
- `@path` imports work up to 4 hops.
- `AGENTS.md` is read when there is no `CLAUDE.md` (Claude Code ≥ v2.1.277).
- **Auto memory**: on by default locally. Stored in `~/.claude/projects/<project>/memory/` with a `MEMORY.md` index plus one topic file per memory. Frontmatter `type` is one of `user` / `feedback` / `project` / `reference`. The first **200 lines or 25KB** of `MEMORY.md` load at session start. It is machine-local and not shared across machines. It can be disabled with `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` or `autoMemoryEnabled: false`, and relocated with `autoMemoryDirectory`.
- Docs: "Claude treats CLAUDE.md files and auto memory as context. They aren't enforced configuration... use a PreToolUse hook instead."

### 1.8 OpenAI approaches

**Codex memories** [DOCS: https://learn.chatgpt.com/docs/customization/memories.md?surface=app, redirected from developers.openai.com/codex/memories]:
- **Off by default.** Enable with `[features] memories = true`.
- A background two-phase pipeline (extract, then consolidate) turns idle past chats into local files under `$CODEX_HOME/memories_v2/`.
- Keys: `memories.generate_memories`, `use_memories`, `disable_on_external_context` (excludes chats that used MCP or web search, a prompt-injection hygiene measure), `extract_model`, `consolidation_model`.
- Docs: "Treat memories as a helpful recall layer, not as the only source for rules that must always apply." It is separate from ChatGPT memory.

**Agents SDK.**
- "Sessions" (SQLAlchemy, encrypted, Conversations API) give short-term history persistence. They are not long-term semantic memory [DOCS: https://openai.github.io/openai-agents-python/sessions/].
- There is a newer sandbox-agent `memory` capability in the JS SDK [DOCS: https://openai.github.io/openai-agents-js/guides/sandbox-agents/memory]. Its details are not verified here.

**ChatGPT memory.** Saved memories plus chat-history reference, consumer product only. It is irrelevant as infrastructure.

### 1.9 The two foundations under consideration (memory aspect only)

**Hermes Agent.**
- Built-in `MEMORY.md` (facts about the environment) + `USER.md` (who the user is), loaded from disk into the prompt.
- One external `MemoryProvider` plugin at a time (`memory.provider`), with lifecycle `initialize → system_prompt_block / prefetch / sync_turn → tool dispatch → shutdown` and a pre-compression checkpoint API (v2, "fail-closed") [SRC: `hermes-agent/agent/memory_provider.py`, `agent/agent_init.py`, `agent/background_review.py`].
- **Implication:** our memory service can plug in as a Hermes MemoryProvider.

**OpenClaw memory-core** (default plugin): "plain files and one SQLite index", with tiers [DOCS in repo: `openclaw/docs/concepts/memory-architecture.md`]:
- instructions: `AGENTS.md`, human only;
- curated core: `MEMORY.md` / `USER.md`;
- episodic: daily notes and transcripts;
- prospective: standing intents in SQLite;
- review: `DREAMS.md`.

The parts that matter most for us:
- **Provenance origin classes** (`owner` / `agent` / `untrusted` / `system`), stored as SQLite columns "the model cannot write through prose". Unknown provenance is never defaulted to `owner` [SRC: `extensions/memory-core/src/short-term-promotion-record.ts` defaults `originClass ?? "untrusted"`].
- **Turn taint**: after a network-sourced tool result, the rest of the turn is marked untrusted.
- **Session-kind gating**: cron, heartbeat, and subagent sessions never produce durable memories.
- **Recall-loop prevention**: recalled content is never re-extracted.
- **Structural exclusion of untrusted/system candidates** from promotion [SRC: `extensions/memory-core/src/dreaming-consolidation-candidates.ts`].
- **Lineage-based `memory forget`**, with the honest caveat that it "is not a general erasure of everything the agent has seen" [DOCS in repo: `docs/concepts/memory-provenance.md`].

Alternative plugins exist: `memory-lancedb`, `memory-wiki`, Honcho [SRC: `extensions/`].

This is the most thoughtful *security* design for agent memory I found. Its write-path-as-security-boundary principle should be adopted wholesale.

### 1.10 Storage substrates

**pgvector** [SRC: `pgvector/CHANGELOG.md`, `vector.control`, `README.md`]:
- Licence: PostgreSQL-style.
- Current release **0.8.7** (2026-10-01). 0.9.0 is unreleased (async I/O for indexes; drops PG13/14).
- Limits: `vector` up to 2,000 dims indexed, `halfvec` up to 4,000, `sparsevec` up to 1,000 non-zero.
- **Iterative index scans** (since 0.8.0) fix the classic "HNSW + WHERE filter returns too few rows" problem. That matters a lot for ACL-filtered retrieval.

**BM25 in Postgres**:
- **`pg_textsearch`** (Tiger Data): PostgreSQL licence, v1.6.0 (2026-11-23), PG 17/18/19. Syntax `ORDER BY content <@> 'query'`, Block-Max WAND, partial and partitioned indexes. Needs `shared_preload_libraries` [SRC: `pg_textsearch/README.md`; GitHub API].
- **ParadeDB `pg_search`**: **AGPL-3.0**, v0.27.1 [GitHub API].
- VectorChord-bm25: low activity, last release 2025-12 [GitHub API].
- Built-in `tsvector`/`ts_rank`: not BM25, but zero-dependency and good enough as a v0 baseline.

**PostgreSQL 18** (2025-09-25) adds features that directly serve a bi-temporal memory schema [DOCS: https://www.postgresql.org/docs/release/18.0/]:
- **temporal constraints** (`PRIMARY KEY/UNIQUE ... WITHOUT OVERLAPS`, `FOREIGN KEY ... PERIOD`);
- `uuidv7()`;
- virtual generated columns;
- `OLD`/`NEW` in `RETURNING`, which suits audit triggers.

**SQLite + sqlite-vec**:
- Apache/MIT, v0.1.9 (2026-03-31), VERSION file at `0.1.10-alpha.4`.
- README: "pre-v1, so expect breaking changes!". There is a single maintainer; last push 2026-05-18 [SRC: `sqlite-vec/README.md`, `VERSION`; GitHub API].
- Experimental IVF and DiskANN sources exist in the tree [SRC: `sqlite-vec-ivf.c`, `sqlite-vec-diskann.c`].
- Fine for per-worker local caches or offline cockpit indexes. Risky as the central store because of bus factor and pre-1.0 status, and because a multi-writer remote-first system wants a server DB.

---

## 2. Benchmarks: what they do and do not tell us

| Benchmark | What it tests | Known problems |
|---|---|---|
| **LoCoMo** (Snap, 2024) | QA over ~10 long synthetic multi-session dialogues; single-hop, multi-hop, temporal, open-domain | Audit found **99/1,540 (6.4%) answer-key errors**. The standard LLM-judge setup accepted **62.81% of intentionally wrong but topically adjacent answers** [3P: https://dev.to/penfieldlabs/..., code at https://github.com/dial481/locomo-audit]. Small, so it saturates. |
| **LongMemEval** (Wu et al., ICLR 2025, arXiv 2410.10813) | 500 questions over chat histories (S ≈ 115k tokens, M ≈ 1.5M); info extraction, multi-session, **knowledge update**, **temporal**, **abstention** | Synthetic, with limited topical diversity [DOCS: MemoryAgentBench paper, arXiv 2507.05257]. LLM-judged. Vendors now report 90%+ on it. |
| **BEAM** (2026) | 100K / 1M / 10M-token scales; ten categories including contradiction_resolution and event_ordering | Judge setup needed correction in independent work [3P/paper: arXiv 2610.24671 as summarized by search]. Mem0 hosts a repo for it. |
| **MemoryAgentBench** (ICLR 2026) | Incremental multi-turn; accurate retrieval, test-time learning, long-range understanding, **selective forgetting** | Newer, less vendor gaming so far. |

**The disputes, chronologically:**
1. Mem0's 2025 paper claimed SOTA over Zep on LoCoMo.
2. Zep replied that Mem0 ran Zep incorrectly and that Zep actually scores ~75% [DOCS (vendor): https://blog.getzep.com/lies-damn-lies-statistics-is-mem0-really-sota-in-agent-memory/].
3. Letta showed that a plain file + grep/search agent on GPT-4o-mini scores **74.0%** on LoCoMo, above Mem0's reported 68.5%. Letta also said Mem0 never explained how it ran MemGPT [DOCS (vendor): https://www.letta.com/blog/benchmarking-ai-agent-memory, 2025-08-12].
4. Mem0 now self-reports 92.5 (LoCoMo) and 94.4 (LongMemEval) at a top-200 budget [DOCS: `mem0/docs/core-concepts/memory-evaluation.mdx`]. Its changelog quotes slightly different numbers (91.6 / 93.4) [DOCS: `highlights.mdx`]. Even the vendor's own figures are not stable.
5. **Independent controlled study**, Zhou, Wang, Koopman, Zuccon, "Do Conversational Agents Need Explicit Memory?" (arXiv 2610.24671, 2026-10-17):
   - six explicit memory systems against raw-history RAG on LongMemEval-S and BEAM-100K;
   - "no consistent advantage over strong raw-history RAG baselines";
   - some systems "lose answer-supporting information during memory construction";
   - construction costs up to hours per conversation [DOCS: arXiv abstract].

**Takeaways for us:**
- Treat every vendor number as marketing. Scores move with the answer model, the judge, top-k, and the prompt more than with "memory architecture".
- **Always keep raw evidence retrievable.** Lossy extraction is the main failure mode, so derived memory must never be the only copy.
- The categories that matter for a personal OS (knowledge update, temporal validity, contradiction, abstention, *and permission isolation*) are exactly where systems are weakest, or where no benchmark exists at all (ACLs).
- We need our **own** eval harness (§5).

---

## 3. Design requirements mapped to mechanisms

| Requirement | Mechanism (recommended) | Reference |
|---|---|---|
| Provenance / source attribution | Every derived claim has ≥1 `claim_evidence` row pointing to an immutable `raw_item` (with span/quote hash), plus the `extraction_run` (model, prompt version) that produced it. Retrieval results always carry citations. | Graphiti `episodes` on edges [SRC]; OpenClaw entry origins [DOCS] |
| Trust / injection defense | `origin_class` ∈ {owner, owner_confirmed, agent, external_untrusted, system}, set by **code** from the source registry, never by the model. Taint propagation per turn. Untrusted-derived claims can be retrieved *as quoted data* but can never be promoted to `confirmed` or into always-injected core memory without owner confirmation. Session-kind gating: cron, heartbeat and subagent runs produce no durable claims except through explicit proposals. | OpenClaw memory-core [SRC/DOCS]; Codex `disable_on_external_context` [DOCS]; MINJA attack (arXiv 2503.03704) shows query-only memory poisoning reaching ~98% injection success [DOCS: paper abstract] |
| Bi-temporal validity | `valid_period tstzrange` (when true in the world) + `recorded_period tstzrange` (when we believed it; closed on supersession). Never UPDATE claim content in place; supersede. | Graphiti `valid_at/invalid_at/expired_at/created_at` [SRC]; PG18 `WITHOUT OVERLAPS` [DOCS] |
| Epistemic status | Separate the **kind** of content (fact, preference, assumption, decision, commitment, procedure, observation, plan) from the **status** of belief (observed, inferred, proposed, confirmed, rejected, superseded, retracted). A "confirmed decision" = kind `decision`, status `confirmed`, linked to the approval/ADR that confirmed it. | Own design; Mem0's temporal memory types (event/state/plan/preference/...) [DOCS] are a partial precedent |
| Conflict detection | Two stages. (1) **Deterministic** first: same `(subject, predicate)` slot with a functional/single-valued predicate and overlapping `valid_period` creates a conflict row. (2) **LLM** only for candidate pairs from semantic near-duplicates with differing assertions. Conflicts are *surfaced* (to the Chief of Staff queue). They are auto-resolved only when the newer claim has a higher-trust origin and the policy allows it. | Graphiti interval logic [SRC]; Mem0 BEAM contradiction ≈ 33–36% [DOCS] says do not trust LLM-only resolution |
| Consolidation | Background, event-driven "dreaming" workers: dedupe, merge, supersede, summarize episodic → semantic, derive procedures. Run in their own transaction scope, write **proposals** with diffs, and auto-apply only within policy. Never re-extract recalled content (loop prevention). | Letta dreaming in worktrees [DOCS]; OpenClaw gated promotion [DOCS]; sleep-time compute (arXiv 2504.13171) |
| Correction | Owner correction = new claim with `origin_class=owner`, `status=confirmed`, superseding the old one. The old one stays in history unless erasure is requested. | Standard bi-temporal practice |
| Deletion (GDPR-style) | Erasure is **lineage-driven**: delete the raw item, cascade to evidence, then delete or re-derive claims with no remaining evidence (Graphiti `remove_episode` semantics [SRC]), then purge embeddings, the projection files (git history rewrite or crypto-shred), caches, and *history tables*. Prefer **per-domain envelope encryption** of raw content so erasure can be done by key destruction for backups. Mem0's pattern of keeping deleted text in history [SRC] is the anti-pattern. Keep an erasure ledger (what was deleted, hashed, when, by whom) without the content. | OpenClaw `memory forget` caveats [DOCS] |
| Versioning | Claims: supersession chains + `recorded_period`, and an `audit_log` trigger using PG18 `OLD/NEW RETURNING`. Documents: git. Schema: migrations. Embeddings: `model_id` on every vector. | |
| ACLs per domain / project | `security_domain` (personal, professional, plus a project sub-scope) and `sensitivity` on every raw item and claim. A claim's domain is the **most restrictive** of its evidence (taint lattice). Enforce in Postgres with **row-level security**: every agent connects as its own DB role, or `SET app.principal` in a pooled transaction. Grants are explicit, with expiry. Cross-domain sharing creates a *new* claim copy with an explicit `shared_from` edge and an approval reference; ACLs are never loosened in place. | Own design; RLS is standard Postgres |
| Selective sharing between agents | `memory_grants(principal, scope, permission ∈ {read, propose, write, admin}, expires_at, approval_id)`. The Writing agent gets read on `owner_style` + per-message context only. A Project Lead gets read/propose on its project scope. EMs get a read-only "mission context pack" snapshot. | Matches the brief's least-privilege rule |
| Portability | The canonical data model is plain SQL tables with documented semantics, plus a **JSONL export** (claims, evidence, entities) and a **Markdown projection** (Basic-Memory-like grammar) in a git repo. No framework-specific state is canonical. Embeddings are disposable (re-derivable). | Letta's AgentFile removal [SRC] is a cautionary tale about depending on a framework's export format |
| Embedding choice & re-embedding | See §4.4 | |
| Retrieval eval | See §5 | |

---

## 4. Recommended architecture

### 4.1 Canonical sources of truth (one home per artifact type)

| Artifact | Canonical home | Why |
|---|---|---|
| Raw ingested items (Slack/email/GitHub events, transcripts, agent conversations) | Postgres `raw_items` (metadata) + encrypted blob storage (content), append-only | Immutable evidence; dedup by `(source_id, external_id)`; erasure by lineage |
| Derived memory (claims, entities, conflicts, commitments) | Postgres | Needs transactions, RLS, temporal constraints, and concurrent writers from several agents and workers |
| Human-authored knowledge (ADRs, RFCs, project briefs, owner profile/style guide, procedures/runbooks) | **Git** (Markdown), in project repos or a `memory-vault` repo | Diffable, reviewable, editable from the laptop cockpit, survives any framework |
| Machine-derived curated memory shown to humans (e.g. "Project X: current facts & open decisions") | Postgres, **rendered** into the vault as read-only generated files (header says "generated, edit via proposal") | Gives you git history and Obsidian/Basic Memory browsing without two-way sync bugs |
| Agent-local memories (Claude Code auto memory, Codex memories, Hermes/OpenClaw `MEMORY.md`) | Agent's own local files, treated as **caches** | Harvest them periodically into `raw_items` with `origin_class=agent`; never treat them as authoritative |
| Embeddings, BM25 indexes, graph projections | Derived; rebuildable from the above | Disposable by design |

**Why not "files in git only"?**
- Concurrent writers (CoS, project leads, ingestion workers, consolidators) would face merge conflicts.
- Git cannot express ACLs within a repo, since read access to the repo is all-or-nothing.
- Git history makes erasure painful.
- Temporal and relational queries need an index anyway.

Letta MemFS works because it is one agent's memory. Ours is a multi-agent, multi-domain store.

**Why not "Postgres only"?** Human-authored documents should live where engineers already review them (git, PRs), and the owner needs a portable, human-readable artifact that outlives the system.

**Two-way edits.** If the owner edits a generated file in the vault, a watcher turns the diff into a **proposal** (`origin_class=owner`, `status=proposed` or auto-confirmed per policy). Generated files are never parsed as truth directly. This avoids sync loops.

### 4.2 Schema (Postgres 18)

This is concrete but intentionally minimal. All IDs are `uuid DEFAULT uuidv7()`. Every table carries `domain_id` and is covered by RLS.

```sql
-- ---------- Identity, domains, authorization ----------
CREATE TABLE principals (            -- humans, agents, workers
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  kind text CHECK (kind IN ('owner','agent','worker','external_person')),
  name text NOT NULL,                -- e.g. 'chief_of_staff', 'project_lead:alpha'
  db_role text UNIQUE,               -- Postgres role used for RLS
  created_at timestamptz DEFAULT now()
);

CREATE TABLE security_domains (      -- personal, professional, professional/project:alpha ...
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  slug text UNIQUE NOT NULL,
  parent_id uuid REFERENCES security_domains(id),
  data_policy jsonb NOT NULL,        -- e.g. {"external_llm_allowed": false, "retention_days": 365}
  kek_ref text                       -- key-encryption-key id for envelope encryption (crypto-shred)
);

CREATE TABLE memory_grants (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  principal_id uuid REFERENCES principals(id),
  domain_id uuid REFERENCES security_domains(id),
  permission text CHECK (permission IN ('read','propose','write','admin')),
  kinds text[],                      -- optional restriction, e.g. {'preference'} for the writing agent
  approval_id uuid,                  -- link to the approvals subsystem
  valid_period tstzrange NOT NULL DEFAULT tstzrange(now(), NULL)
);

-- ---------- Sources & raw evidence (immutable) ----------
CREATE TABLE sources (               -- explicit source authorization registry
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  connector text NOT NULL,           -- 'slack','gmail','github','calendar','telegram','signal','meeting','agent_session'
  account_ref text NOT NULL,         -- workspace/channel/mailbox id (no secrets)
  domain_id uuid REFERENCES security_domains(id) NOT NULL,
  default_origin_class text NOT NULL CHECK (default_origin_class IN
     ('owner','agent','external_untrusted','system')),
  authorized_by uuid REFERENCES principals(id),
  authorized_period tstzrange NOT NULL,
  status text CHECK (status IN ('active','paused','revoked'))
);

CREATE TABLE raw_items (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  source_id uuid REFERENCES sources(id) NOT NULL,
  external_id text NOT NULL,         -- message ts, email Message-ID, event id
  thread_ref text,
  author_ref text,                   -- external person/agent id (resolved via entities)
  direction text CHECK (direction IN ('incoming','outgoing','internal')),
  occurred_at timestamptz NOT NULL,  -- event time (world)
  ingested_at timestamptz NOT NULL DEFAULT now(), -- system time
  content_hash bytea NOT NULL,       -- sha256 of normalized content (dedup, integrity)
  content_ref text,                  -- pointer to encrypted blob; NULL after erasure
  content_text_enc bytea,            -- or inline encrypted text for small items
  mime text,
  origin_class text NOT NULL,        -- copied from source default, may be downgraded, never upgraded by model
  domain_id uuid NOT NULL REFERENCES security_domains(id),
  sensitivity smallint NOT NULL DEFAULT 1,  -- 0 public .. 3 secret
  erased_at timestamptz,
  UNIQUE (source_id, external_id)    -- idempotent ingestion
);

-- ---------- Entities ----------
CREATE TABLE entities (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  kind text NOT NULL,                -- person, project, repo, org, service, topic
  canonical_name text NOT NULL,
  domain_id uuid NOT NULL REFERENCES security_domains(id),
  merged_into uuid REFERENCES entities(id)  -- entity resolution without deletion
);
CREATE TABLE entity_aliases (
  entity_id uuid REFERENCES entities(id),
  alias text, alias_kind text,       -- slack_id, email, github_login, name
  PRIMARY KEY (alias_kind, alias)
);

-- ---------- Claims: the unit of derived memory ----------
CREATE TABLE claims (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  lineage_id uuid NOT NULL,          -- stable id across versions of "the same" memory
  kind text NOT NULL CHECK (kind IN
     ('fact','preference','assumption','decision','commitment','procedure',
      'observation','plan','summary')),
  status text NOT NULL CHECK (status IN
     ('observed','inferred','proposed','confirmed','rejected','superseded','retracted')),
  layer text NOT NULL CHECK (layer IN
     ('personal','project','operational','episodic','semantic','procedural')),
  subject_entity uuid REFERENCES entities(id),
  predicate text,                    -- controlled vocabulary, e.g. 'prefers', 'owns', 'deadline', 'decided'
  object_entity uuid REFERENCES entities(id),
  object_value jsonb,                -- typed literal when object isn't an entity
  statement text NOT NULL,           -- human-readable canonical sentence
  confidence real CHECK (confidence BETWEEN 0 AND 1),
  origin_class text NOT NULL,        -- least-trusted origin among evidence (computed by code)
  domain_id uuid NOT NULL REFERENCES security_domains(id), -- most restrictive among evidence
  sensitivity smallint NOT NULL,
  valid_period tstzrange NOT NULL,   -- world/valid time
  recorded_period tstzrange NOT NULL DEFAULT tstzrange(now(), NULL), -- system/transaction time
  supersedes uuid REFERENCES claims(id),
  confirmed_by uuid REFERENCES principals(id),
  approval_id uuid,                  -- for confirmed decisions/commitments
  created_by uuid REFERENCES principals(id) NOT NULL,
  extraction_run_id uuid,
  tsv tsvector GENERATED ALWAYS AS (to_tsvector('simple', statement)) STORED
);
-- One current version per lineage at any system time:
-- (PG18) UNIQUE (lineage_id, recorded_period WITHOUT OVERLAPS)

CREATE TABLE claim_evidence (
  claim_id uuid REFERENCES claims(id) ON DELETE CASCADE,
  raw_item_id uuid REFERENCES raw_items(id),
  span jsonb,                        -- offsets / quote hash, not the quote itself
  relation text CHECK (relation IN ('supports','contradicts','mentions')),
  PRIMARY KEY (claim_id, raw_item_id, relation)
);

CREATE TABLE extraction_runs (       -- reproducibility + cost accounting
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  worker text, model text, prompt_version text,
  input_tokens int, output_tokens int, cost_usd numeric,
  started_at timestamptz, finished_at timestamptz, status text
);

CREATE TABLE conflicts (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  claim_a uuid REFERENCES claims(id), claim_b uuid REFERENCES claims(id),
  detector text CHECK (detector IN ('slot_overlap','semantic_llm','owner_flag')),
  status text CHECK (status IN ('open','resolved','dismissed')),
  resolution_claim uuid REFERENCES claims(id),
  domain_id uuid NOT NULL,           -- most restrictive of the two
  created_at timestamptz DEFAULT now()
);

CREATE TABLE predicates (            -- controlled vocabulary drives deterministic conflict detection
  name text PRIMARY KEY,
  cardinality text CHECK (cardinality IN ('one','many')),  -- 'one' => overlapping values conflict
  value_type text
);

-- ---------- Documents & chunks (git-canonical docs + raw-history RAG) ----------
CREATE TABLE documents (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  repo text, path text, git_commit text,  -- for git-canonical docs
  raw_item_id uuid REFERENCES raw_items(id), -- for ingested docs/transcripts
  doc_type text,                     -- adr, rfc, brief, runbook, transcript, thread
  domain_id uuid NOT NULL, sensitivity smallint NOT NULL,
  title text, valid_period tstzrange
);
CREATE TABLE chunks (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  document_id uuid REFERENCES documents(id) ON DELETE CASCADE,
  ordinal int, text_enc bytea, text_plain_tsv tsvector,
  domain_id uuid NOT NULL, sensitivity smallint NOT NULL
);

-- ---------- Embeddings (disposable, multi-model) ----------
CREATE TABLE embedding_models (
  id text PRIMARY KEY,               -- 'qwen3-embedding-0.6b@<rev>' ; include revision!
  dims int, distance text, normalized bool, active_for_read bool, active_for_write bool
);
CREATE TABLE embeddings (
  object_type text CHECK (object_type IN ('claim','chunk','entity')),
  object_id uuid,
  model_id text REFERENCES embedding_models(id),
  vec halfvec(1024),                 -- dims fixed per model; one table or partition per model
  domain_id uuid NOT NULL,           -- duplicated for RLS + filtered ANN
  PRIMARY KEY (object_type, object_id, model_id)
);
-- HNSW per model (partial index or partition), with hnsw.iterative_scan = relaxed_order for filtered queries

-- ---------- Audit & access ----------
CREATE TABLE memory_access_log (     -- who retrieved what; also feeds eval
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  principal_id uuid, query_hash bytea, query_text_enc bytea,
  returned_ids uuid[], purpose text, mission_id uuid, at timestamptz DEFAULT now()
);
CREATE TABLE erasure_ledger (        -- proves erasure without retaining content
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  requested_by uuid, scope jsonb,    -- {raw_item_ids|source_id|entity_id|domain}
  affected_counts jsonb, executed_at timestamptz, verifier_run_id uuid
);
-- plus a generic audit_log populated by triggers (OLD/NEW RETURNING in PG18), excluding content columns
```

**Notes on the schema:**
- **Layers vs kinds vs status are orthogonal columns.** The brief's "fact vs preference vs assumption vs proposed vs confirmed decision" mixes kind and status. Keeping them separate lets you ask "all *proposed* decisions in project alpha" or "*assumptions* the EM relied on that were later *rejected*".
- **Commitments** are claims of kind `commitment` with `object_value = {due, counterparty, channel}`. The CoS tracker can be a view over them. The Writing agent "cannot add commitments", so it gets no `propose` grant on `kind='commitment'` [design].
- **Episodic memory** is mostly `raw_items` + `chunks` (raw-history RAG). Episodic *claims* (kind `observation` / `summary`) are optional compression. This follows the evidence that raw-history retrieval is a strong baseline [DOCS: arXiv 2610.24671].
- **Procedural memory** (how-tos, skills) is git-canonical: Markdown skills and runbooks indexed as `documents`. Claims of kind `procedure` are *proposals* for new or changed skills, reviewed like code.
- **Domain lattice.** A claim derived from personal + professional evidence takes the most restrictive domain, enforced in code at write time and checked by a trigger. Sharing downward requires an explicit, approved copy.

### 4.3 Write path (event-driven, deterministic where possible)

1. **Ingest** (no LLM).
   - A connector emits `raw_item`; `UNIQUE(source_id, external_id)` gives idempotency.
   - Origin class and domain come from the `sources` registry.
   - Content is encrypted with the domain key.
   - An outbox event `raw_item.created` is written.
2. **Route** (deterministic first): rules on source, channel, author and project mapping to entities. An LLM classifier only for ambiguous relevance, and only if the domain's `data_policy` allows that model.
3. **Extract** (LLM, bounded).
   - Workers consume events and produce *candidate claims* with evidence spans and an `extraction_run`.
   - Status is `observed` or `inferred`. Never `confirmed`.
   - Untrusted content is passed to the model as quoted data in a non-instruction channel, and the extractor has **no tools**.
4. **Resolve**: entity alias lookup (deterministic) → embedding-similarity fallback → LLM tie-break.
5. **Detect conflicts**: slot overlap for `cardinality='one'` predicates (SQL), then semantic near-duplicate candidates → LLM judge → `conflicts` rows.
6. **Consolidate** (scheduled "dreaming"):
   - merge duplicates (new lineage version);
   - supersede stale claims (close `recorded_period`, set `valid_period` upper bound when known);
   - summarize episodic → semantic;
   - propose procedure updates.
   - Outputs are proposals with diffs. Auto-apply only under standing authorizations that the owner has earned or granted.
7. **Confirm**: the owner (via the CoS 3-line proposal flow) confirms, rejects, or edits. A confirmation sets `status='confirmed'`, `confirmed_by`, and `approval_id`.
8. **Project**: a renderer regenerates vault Markdown for affected scopes and commits it to git (one commit per consolidation batch, with a message citing claim IDs).

All steps are idempotent (keyed on raw_item/run IDs), retryable, and cancellable. Postgres `SKIP LOCKED` queues are enough; there is no need for Kafka [UNVERIFIED sizing judgment for single-user volume].

### 4.4 Read path and agent integration

**Retrieval API** (our own small service; exposed as an **MCP server**, as a **Hermes MemoryProvider**, and as an **Anthropic memory-tool handler**):
- `search(query, scopes, kinds?, as_of_valid?, as_of_recorded?, k)` → hybrid results with citations.
- `get_context_pack(mission|project)` → curated snapshot for EMs and subagents. It is read-only and frozen at mission start for reproducibility.
- `propose(claim, evidence)` → creates `status='proposed'`.
- `confirm/reject` (owner principal only).

**Hybrid ranking in SQL.**
- Run pgvector ANN (with iterative scans so RLS and domain filters do not starve results) and BM25 (`pg_textsearch` or `tsvector`) in parallel.
- Fuse with reciprocal rank fusion, then apply temporal and status boosts: prefer `confirmed`, current `recorded_period`, and valid-time overlapping the asked time.
- An optional cross-encoder reranker runs locally.
- This reproduces the Mem0 v2 recipe (semantic + BM25 + entity + temporal) [DOCS] without the product.

**RLS is the enforcement point.**
- The retrieval service runs each query with `SET LOCAL ROLE <agent_role>` (or `app.principal`) inside the transaction.
- An agent physically cannot get personal-domain rows when it holds only professional grants, whatever the prompt says. This meets "permissions enforced at tool/infra level" [design].

**Prompt framing of retrieved memory.**
- Each item is rendered with `kind`, `status`, `origin_class`, `valid_period`, and citation.
- Untrusted-origin items are rendered as quoted data ("[external, unverified] Alice wrote: ...").
- Core memory blocks always injected into a role's system prompt (owner profile, role charter) are drawn *only* from `confirmed` claims with `origin_class IN ('owner','agent')` whose evidence chain contains no untrusted items. This is the OpenClaw rule [DOCS].

**Coding agents (Claude Code / Codex).**
- Generate per-worktree `CLAUDE.md` / `AGENTS.md` context packs from the store at mission start: confirmed project decisions, conventions, procedures.
- Optionally disable their auto memory for missions (`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`; Codex memories are off by default) and capture learnings through the mission's end-of-run report as *proposals* instead.
- This keeps memory centralized and auditable [DOCS for the switches; design for the rest].

### 4.5 Embeddings and re-embedding

**Choice.** EN/FR content and eventual company data mean: prefer a **self-hostable, multilingual, permissively licensed** model, so embeddings never require sending text to a provider. Candidates as of late 2026 [3P/DOCS, leaderboard positions are self-reported and volatile]:
- **Qwen3-Embedding-0.6B / 4B / 8B**: Apache-2.0, multilingual, flexible dims.
- **BGE-M3**: MIT, dense + sparse + multi-vector, 1024 dims.
- **EmbeddingGemma-300M**: strong under 500M parameters per its paper. It is under Gemma terms, not OSI; check the licence.
- **IBM Granite Embedding Multilingual R2**: small.
- For early development on synthetic data, an API model is acceptable. The schema already isolates `model_id`.

**Recommendation.**
- Start with **Qwen3-Embedding-0.6B or BGE-M3 at 1024 dims, stored as `halfvec`**, served on the VPS CPU or later on the GPU box [UNVERIFIED: CPU throughput adequate for single-user volume; measure].
- Pick on *our* eval (§5), not MTEB.

**Re-embedding strategy:**
1. Register the new model in `embedding_models` with `active_for_write=true, active_for_read=false`.
2. A backfill worker embeds all objects (low priority, resumable, cursor over `uuidv7` order). New writes dual-embed.
3. Run the eval suite against the new model's index. Promote by flipping `active_for_read`, and keep the old index for a rollback window.
4. Drop the old vectors and index.

Vectors are never canonical: losing them costs compute, not knowledge. Pin the model *revision* (hash) in `model_id`, because silent upstream weight changes otherwise corrupt similarity.

### 4.6 Deletion and erasure procedure

`erase(scope)` where scope is a raw item, source, entity (person), or whole domain:
1. Mark the scope and stop ingestion (source `revoked`).
2. Delete or NULL encrypted content for the raw items. For a whole domain, destroy the domain KEK, which crypto-shreds backups too.
3. Delete `claim_evidence` rows. For each affected claim, if no supporting evidence remains, delete it. Otherwise re-derive it, or flag it for review if it was a summary (Graphiti `remove_episode` semantics [SRC]).
4. Delete embeddings, chunks, and access-log query texts for the affected objects. Purge audit-log *content* columns (audit should store IDs and hashes only).
5. Re-render vault projections. If erased content ever reached git, rewrite history for the vault repo. This is why the vault should contain only claims, never raw content, and why secrets and sensitive domains may be excluded from projection entirely.
6. Write an `erasure_ledger` entry and run a verifier query that greps all tables, indexes, and the vault for the content hashes.
7. Document what cannot be erased: copies already sent to external LLM providers (governed by their retention or ZDR), and data held by agent-local caches on other machines. Lessons from OpenClaw docs [DOCS].

---

## 5. Retrieval and memory evaluation methodology

Build this **before** choosing embedding models or adding a graph DB.

1. **Synthetic corpus generator** (fits the "synthetic data first" policy):
   - Scripted personas, projects, Slack threads, emails, meetings, and agent sessions over ~6 simulated months.
   - Planted facts, *updates* (deadline moved twice), *contradictions*, *preferences*, *assumptions later rejected*, *decisions with approvals*, and **cross-domain bait** (personal facts that must not surface to professional agents).
   - Generated deterministically from a seed, so ground truth is known by construction. No LLM judge is needed for most items.
2. **Retrieval-level metrics** (cheap, run in CI on every change):
   - Recall@k, MRR, and nDCG against ground-truth evidence IDs.
   - Report separately by category: single-hop, multi-hop, temporal ("as of"), knowledge update (must return latest *and* mark superseded), abstention (correct answer is "nothing"), entity resolution, and FR/EN cross-lingual.
3. **Hard invariants** (must be 0, as test failures not metrics):
   - ACL leaks: any personal-domain row returned to a professional principal.
   - Untrusted-origin items appearing in core injected memory.
   - Erased-content resurrection after `erase()`.
4. **Answer-level metrics** (periodic, costlier):
   - Fixed answer model and fixed judge model, pinned by version, with the question included in the judge prompt.
   - **Adversarial wrong-answer controls** to measure judge leniency, as in the LoCoMo audit [3P].
   - Human audit of a random sample (~50 items) each time the judge or prompts change.
5. **Baselines on every run:**
   - BM25 only, vector only, and hybrid;
   - **raw-history RAG without claims**, to keep the claim layer honest [DOCS: arXiv 2610.24671];
   - full-context, where it fits.
6. **Cost and latency.** Tokens per retrieval, extraction cost per raw item, and p50/p95 latency are tracked alongside accuracy. Mem0's "top_200" reporting shows why the budget must be fixed.
7. **Public sanity checks** (synthetic, so policy-safe): LongMemEval-S and BEAM-100K subsets, to compare against literature. Never optimize for them.
8. **Production feedback** (later): `memory_access_log` + owner corrections become new labeled cases (a correction means "retrieved claim was wrong or stale").

---

## 6. Reuse vs build

| Piece | Decision | Notes |
|---|---|---|
| PostgreSQL 18 + RLS + temporal constraints | **Reuse** | One DB to back up, already in the infra candidates |
| pgvector 0.8.x (halfvec, HNSW, iterative scans) | **Reuse** | Mature, permissive licence |
| BM25: `tsvector` v0 → `pg_textsearch` v1 | **Reuse** | `pg_textsearch` is PostgreSQL-licensed; ParadeDB `pg_search` is AGPL (acceptable for self-use, but no need) |
| Local embedding server (e.g. TEI / sentence-transformers / llama.cpp) + Qwen3-Embedding or BGE-M3 | **Reuse** | Pin revisions |
| Claim/evidence schema, conflict detector, consolidation workers, renderer, erasure | **Build** (small) | This *is* the differentiating logic; ~a few thousand LOC [UNVERIFIED estimate] |
| Memory MCP server + Hermes MemoryProvider adapter + Anthropic memory-tool handler | **Build** (thin adapters) | Same core API, three façades |
| Graphiti | **Borrow semantics**; optional later as a *derived* graph projection | Only if graph-traversal queries prove necessary in eval |
| Mem0 | **Do not use**; borrow retrieval-fusion recipe | ADD-only OSS, graph on Platform only, default telemetry, non-erasing delete [SRC/DOCS] |
| Letta / Letta Code | **Do not use** as memory; borrow MemFS ideas | Now a Cloud-first harness [SRC] |
| Cognee | **Do not use** | Postgres graph backend is a demo, with production licensed [SRC] |
| LangMem | **Do not use** | 0.0.x, LangGraph-coupled |
| Basic Memory / Obsidian | **Optional viewer** over the generated vault | AGPL; good note grammar |
| sqlite-vec | **Optional** for offline/edge caches on workers or laptop | Pre-v1, single maintainer |
| OpenClaw memory-core | **Borrow design** (origin classes, taint, gates, forget) | Even if OpenClaw is not chosen as the foundation |

**Operational defaults for anything reused:** set `MEM0_TELEMETRY=false`, `GRAPHITI_TELEMETRY_ENABLED=false`, and `TELEMETRY_DISABLED=1` if those libraries are ever imported, even in experiments [SRC: telemetry modules].

---

## 7. Phased plan

- **Phase 0 (week 1–2)**: schema + RLS + synthetic corpus generator + eval harness. Hybrid retrieval with `tsvector` + pgvector. MCP read API. No LLM extraction yet: retrieval over raw items and chunks only (the strong baseline).
- **Phase 1**: claim extraction for a few predicates (commitments, decisions, preferences, deadlines). Deterministic conflict detection. Owner confirmation via the CoS flow. Vault renderer.
- **Phase 2**: consolidation ("dreaming") with proposals; semantic conflict detection; erasure verifier; Hermes/OpenClaw adapter; Anthropic memory-tool handler.
- **Phase 3**: re-evaluate whether a graph projection (Graphiti or recursive CTEs) or a reranker improves the per-category eval enough to justify the cost.

---

## 8. Open questions and risks

- **Extraction quality is the real risk, not storage.** Memory systems lose answer-supporting information at construction time [DOCS: arXiv 2610.24671]. Mitigation: raw evidence is always retained and retrievable, and claims are an index over it, not a replacement.
- **Predicate vocabulary drift.** Deterministic conflict detection depends on a controlled `predicates` table. Too strict misses facts; too loose creates noise. Start small (~20 predicates).
- **Domain classification errors** at ingestion are the main leak vector. Default unknown sources to the most restrictive domain and to `external_untrusted`.
- **Encryption at rest with RLS** means the retrieval service holds domain DEKs in memory. A compromise of that service exposes the domains it can read. Run per-domain retrieval processes if the threat model requires it [UNVERIFIED design trade-off].
- **pg_textsearch** requires `shared_preload_libraries` and PG ≥ 17, and may require index rebuilds on upgrade [SRC: README mentions UPGRADING.md]. Keep the `tsvector` fallback.

---

## Sources

Repositories (shallow clones, 2026-11-29; licence and version from repo files and the GitHub API):
- https://github.com/letta-ai/letta (README: retired V1 server, last commit 2026-10-18)
- https://github.com/letta-ai/letta-code (v0.34.72)
- https://github.com/mem0ai/mem0 (Python 2.2.1)
- https://github.com/getzep/graphiti (graphiti-core 0.32.1)
- https://github.com/topoteretes/cognee (v1.6.11)
- https://github.com/langchain-ai/langmem (0.0.30)
- https://github.com/basicmachines-co/basic-memory (v1.0.0)
- https://github.com/asg017/sqlite-vec (v0.1.9 / 0.1.10-alpha.4)
- https://github.com/pgvector/pgvector (0.8.7)
- https://github.com/timescale/pg_textsearch (v1.6.0)
- https://github.com/paradedb/paradedb (v0.27.1, AGPL-3.0; API metadata only)
- https://github.com/NousResearch/hermes-agent (memory provider code)
- https://github.com/openclaw/openclaw (memory-core extension + docs/concepts/memory-*.md)

Docs and papers:
- https://docs.letta.com/letta-code/memfs
- https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool
- https://code.claude.com/docs/en/memory
- https://learn.chatgpt.com/docs/customization/memories.md?surface=app (Codex memories; redirected from developers.openai.com/codex/memories)
- https://openai.github.io/openai-agents-python/sessions/
- https://openai.github.io/openai-agents-js/guides/sandbox-agents/memory
- https://www.postgresql.org/docs/release/18.0/
- https://arxiv.org/abs/2501.13956 (Zep temporal KG paper)
- https://arxiv.org/abs/2410.10813 (LongMemEval)
- https://arxiv.org/abs/2507.05257 (MemoryAgentBench)
- https://arxiv.org/abs/2610.24671 (Explicit memory vs raw-history RAG, Oct 2026)
- https://arxiv.org/abs/2503.03704 (MINJA memory injection)
- https://arxiv.org/abs/2504.13171 (Sleep-time compute)
- https://arxiv.org/abs/2509.20354 (EmbeddingGemma)

Vendor and third-party commentary:
- https://www.letta.com/blog/benchmarking-ai-agent-memory (Letta, 2025-08-12)
- https://blog.getzep.com/lies-damn-lies-statistics-is-mem0-really-sota-in-agent-memory/ (Zep)
- https://dev.to/penfieldlabs/we-audited-locomo-64-of-the-answer-key-is-wrong-and-the-judge-accepts-up-to-63-of-intentionally-33lg (LoCoMo audit) and https://github.com/dial481/locomo-audit
- https://forums.developer.nvidia.com/t/llama-embed-nemotron-8b-model-tops-the-multilingual-text-retrieval-leaderboard/348440
- https://resources.rework.com/tools/ai-data-infra/best-embedding-models-2026
