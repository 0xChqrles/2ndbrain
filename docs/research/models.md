# Model Selection and Routing: Personal Agent OS (snapshot 2026-11-29)

Status: research note for the founding architecture. Scope: current model lineups and prices, a model per agent role, embeddings, transcription, the routing layer, data policy, and a monthly cost estimate for one power user.

**Evidence tags.** [SRC]: verified from source code, a repo file or a machine-readable catalog (path or endpoint cited). [DOCS]: official docs or changelog (URL cited). [3P]: third-party report. [UNVERIFIED]: inference or belief that has not been confirmed.

**Volatility warning.** Prices in this space change monthly. Three changes take effect within about 30 days of this snapshot:
- GPT-5.6 Sol promotional pricing ends 2026-11-30.
- Gemini 4 Carbon and Argon prices double on 2026-12-01.
- Gemini 3.8 Flash and 3.6 Flash prices double on 2027-01-01.

Treat every number below as a dated row in a price table, not a constant. The architecture must hold prices as data, with an `effective_from` field.

---

## 0. TL;DR

1. **Frontier lineup (Nov 2026).**
   - Anthropic: Claude Opus 5.5 ($4/$20), Sonnet 5.5 ($2/$10), Haiku 5.5 ($0.10/$0.50 up to 100K-token prompts), and Fable 5.2 above Opus ($8/$40).
   - OpenAI: GPT-6.2 Astra ($8/$40), GPT-6.2 Sol ($2/$10), GPT-6.1 Terra ($1/$5), GPT-6 Luna ($0.10/$0.50).
   - Google: Gemini 4 Carbon and Argon ($2/$10, rising to $4/$20 on Dec 1), Gemini 4 Neon ($3/$15), Gemini 4 Hydrogen ($1.50/$7.50), plus the older 3.x Flash and Flash-Lite.
   - Every frontier model now has a context window of about 1M tokens.
   - Price is no longer the main thing that separates the tiers: Haiku 5.5, GPT-6 Luna and Gemini Decision 1 all cost $0.10 per 1M input tokens.
2. **Open-weight lineup.**
   - Kimi K3.1 Pro (2.8T total, 104B active, custom license).
   - DeepSeek V4.1 Flash 1017 (MIT license, 1M context).
   - GLM-5.3 (custom license; the Flash variant is MIT).
   - Qwen3.8-27B (Apache-2.0).
   - Mistral Large 4 (1T, modified-MIT license, trained in the EU).
   - MiniMax M3.1 Flash.
   - Meta has published no new open Llama weights on its Hugging Face org since April 2025. Nous Research ships agent software (Hermes Agent) and niche fine-tunes, not frontier models.
   - Artificial Analysis v5 at launch: the best released open weights scored 32, against 58 for Opus 5.5. The gap is real.
3. **Proposed model per role** (each must pass your own evaluation):

   | Role | Model |
   |---|---|
   | Chief of Staff triage | Rules first, then Claude Haiku 5.5 or GPT-6 Luna. Gemini Decision 1 is worth a trial for routing probabilities. |
   | Chief of Staff synthesis | Sonnet 5.5 |
   | Project Lead | Opus 5.5 (GPT-6.2 Astra as a second opinion) |
   | Writing agent | Gemini 4 Hydrogen by default, Gemini 4 Neon for high-stakes messages, with retrieved few-shot examples and a style card |
   | Engineering Managers | Claude Code (Opus 5.5 / Sonnet 5.5) and Codex (GPT-6.2 Sol / Astra), used as external harnesses |
   | Embeddings | Local Harrier-oss-v1-0.6b or Qwen3-Embedding, with a hosted voyage-4 fallback |
   | Transcription | Local Parakeet-TDT-0.6b-v3 or Whisper-large-v3-turbo with pyannote, with Gemini 3.5 Transcribe or Deepgram Nova-3 as a hosted fallback |

4. **Routing layer.** Do **not** make the LiteLLM Proxy a central trust anchor without hardening it.
   - Its release artifacts were compromised twice in 2026: v1.82.7/1.82.8 in March, and v1.107.0 in October (PyPI wheels and the Docker `latest` tags).
   - It published about 20 security advisories between May and November 2026, including critical authentication bypasses.
   - For one user, a thin in-house `ModelGateway` (direct SDKs, a Postgres cost ledger, budget checks before each call, provider-side spend limits) is simpler and safer.
   - OpenRouter works well for experiments with open weights and has ZDR routing, but it adds a data processor and a 5.5% fee on credit purchases.
5. **Data policy.**
   - All three frontier vendors say commercial API data is not used for training by default.
   - Retention defaults differ: Anthropic about 30 days; OpenAI abuse logs up to 30 days; Gemini paid tier keeps abuse-monitoring data for a "limited period".
   - **Gemini API logging is ON by default for projects created on or after 2026-10-26 (55-day retention). Turn it off.**
   - The Gemini free tier trains on your data. Never use it with real data.
   - ZDR is approval-based at Anthropic and OpenAI. Google says to use Vertex AI for guaranteed ZDR.
   - Anthropic offers only `us` or `global` inference geography (no EU).
   - Anthropic's "Covered Models" (Fable and Mythos) require 30-day retention and cannot run under ZDR.
6. **Monthly cost** for one power user, excluding the VPS:
   - Control plane: about **$80–250** in API spend.
   - Coding: **$300–1,500** at API rates, or a $100–200 subscription when you drive Claude Code or Codex yourself.
   - Sustained parallel "ultracode" runs can exceed **$3,000** without hard caps.

---

## 1. Current lineups and pricing

### 1.1 Anthropic Claude

Source: Anthropic pricing page [DOCS] https://platform.claude.com/docs/en/about-claude/pricing. The model table, behaviours and Claude Code aliases come from the bundled Claude API reference, cached 2026-11-03 and cross-checked against the live pricing page [DOCS].

| Model | ID | Context / max output | Input $/MTok | Output $/MTok | Cache read | Notes |
|---|---|---|---|---|---|---|
| Claude Fable 5.2 | `claude-fable-5-2` | 1M / 128K | 8 | 40 | 0.20 (0.025x) | Most capable widely released model. Thinking is always on. **Covered Model: requires 30-day retention, not available under ZDR.** |
| Claude Opus 5.5 | `claude-opus-5-5` | 1M / 128K | 4 | 20 | 0.20 (0.05x) | Current Opus and the Claude Code default. Thinking cannot be disabled; effort defaults to `medium`. |
| Claude Sonnet 5.5 | `claude-sonnet-5-5` | 1M / 128K | 2 | 10 | 0.10 (0.05x) | Current Sonnet. |
| Claude Haiku 5.5 | `claude-haiku-5-5` | 1M / 128K | 0.10 (≤100K-token prompt), 0.50 (>100K) | 0.50 / 2.50 | 0.01 / 0.05 | Very cheap below 100K-token prompts. No server-side refusal fallback. |
| Older models still served | Opus 5 / 4.8 / 4.7 / 4.6, Sonnet 5 / 4.6, Haiku 4.5 | | 5/25 (Opus), 2/10 (Sonnet 5), 3/15 (Sonnet 4.6), 1/5 (Haiku 4.5) | | | |

Other pricing modifiers [DOCS, same page]:
- 5-minute cache write: 1.25x. 1-hour cache write: 2x.
- Batch API: 50% off.
- Fast mode on Opus 5.5: $8/$40.
- `inference_geo: "us"`: 1.1x multiplier.
- The full 1M context is billed at standard rates, except on Haiku 5.5.
- The tokenizer used by Claude 4.7 and later produces about 30% more tokens than earlier models for the same text. Re-baseline any cost estimate that was made on older models.

Behaviour changes that affect how we build [DOCS] (Claude API reference / migration guide):
- **Forced tool use is removed** on Opus 5.5, Sonnet 5.5 and Fable 5.1/5.2: `tool_choice: any/tool` returns HTTP 400. Use `auto` with `strict: true`, or structured outputs (`output_config.format`). This matters for the Chief of Staff's structured-output design.
- **Assistant prefill is removed** on the 4.6+ family.
- On API version `2026-10-21`, `temperature`, `top_p` and `top_k` return HTTP 400 on every model.
- **`stop_reason: "refusal"`.** Safety classifiers can decline a request with HTTP 200. Check the stop reason before reading the content. Server-side `fallbacks` (beta) exist for Opus 5.5, Sonnet 5.5 and Fable, but **not for Haiku 5.5**.
- **Preserved thinking.** Thinking blocks are bound to the model and conversation that produced them. A router that switches models mid-conversation loses reasoning continuity, and caches are scoped per model. This argues for routing per conversation, not per turn [DOCS].
- **Subscriptions** [DOCS] https://claude.com/pricing: Pro $20 a month, Max $100, Ultra $200 (10x Pro weekly usage). Max and Ultra include $100 and $200 a month of API credits respectively.
- **Credential rules** [DOCS] https://code.claude.com/docs/en/legal-and-compliance:
  - Subscription OAuth is "intended exclusively for … ordinary use of Claude Code and other native Anthropic applications".
  - Developers using the Agent SDK "should use API key authentication".
  - Signing in to the *unmodified* Claude Code binary with your own subscription is allowed.
  - "Advertised usage limits … assume ordinary, individual usage."
  - Third-party coverage of the February–May 2026 enforcement is at [3P] https://www.theregister.com/2026/02/20/anthropic_clarifies_ban_third_party_claude_access.
  - **Implication:** an orchestrator that runs many headless Claude Code sessions around the clock on a personal Max or Ultra plan is a grey zone. Budget for API keys (company or personal) on automated Engineering Manager missions.

### 1.2 OpenAI

Sources: [DOCS] https://developers.openai.com/api/docs/pricing and https://developers.openai.com/api/docs/models

| Model | Context / max output | Input | Cached input | Output | Positioning |
|---|---|---|---|---|---|
| GPT-6.2 Astra (`gpt-6.2-astra`) | 1.05M / 128K | 8.00 | 0.40 | 40.00 | "Most capable … hardest projects". Knowledge cutoff 2026-05-18. |
| GPT-6.2 Sol (`gpt-6.2-sol`) | 1.05M / 128K | 2.00 | 0.10 | 10.00 | "Go-to model … coding to powering agents at scale". Codex example default. |
| GPT-6.1 Terra (`gpt-6.1-terra`) | 1.05M / 128K | 1.00 | 0.05 | 5.00 | Fast; visual reasoning, computer use, "natural writing". |
| GPT-6 Luna (`gpt-6-luna`) | 1.05M / 128K | 0.10 | 0.01 | 0.50 | "Most efficient … focused, high-volume tasks". Supports reasoning effort `none`. |
| Older models (GPT-5.x, 4.1, 4o, o3) | | | | | Still listed. GPT-5.5 was retired in Codex on 2026-10-14. |
| gpt-5.3-codex | | 1.75 | 0.175 | 14.00 | Last dedicated codex SKU listed. The flagships are now the coding models. |

Other pricing details [DOCS]:
- Prices shown are for "short context ≤272K"; longer prompts cost more.
- Batch and Flex: 50% off. Flex is being wound down.
- Data residency adds 10% for models released on or after 2026-03-05.
- **Fine-tuning is winding down:** closed to new users. Existing users can still run SFT/DPO on GPT-4.1-family models [DOCS] https://developers.openai.com/api/docs/guides/fine-tuning.
- Embeddings are still only `text-embedding-3-small` ($0.02) and `-large` ($0.13), unchanged since 2024.

Codex [DOCS] https://learn.chatgpt.com/docs/models: models are GPT-6.2 Astra, 6.2 Sol, 6.1 Sol, 6.1 Terra and 6 Luna. Custom providers and gateways must expose a **Responses API** endpoint. Chat-Completions-only endpoints are no longer supported. This affects any plan to point Codex at an OpenAI-compatible gateway.

### 1.3 Google Gemini

Sources: [DOCS] https://aistudio.google.com/docs/pricing and https://aistudio.google.com/docs/models. The Gemini docs moved from ai.google.dev to aistudio.google.com; the old URLs return 301 redirects.

| Model | ID | Context / max output | Input | Output | Cache | Notes |
|---|---|---|---|---|---|---|
| Gemini 4 Carbon | `gemini-4-carbon` | 1M / 64K (up to 1M) | 2.00 → **4.00 on 2026-12-01** | 10 → 20 | 0.10 → 0.20 | "Strongest reasoning model". No free tier. |
| Gemini 4 Argon | `gemini-4-argon` | 1M / 64K–1M | 2.00 → **4.00 on 2026-12-01** | 10 → 20 | 0.10 → 0.20 | "Efficient frontier reasoning … lower token spend than Carbon". GA 2026-10-13 per 3P. Launch blog cites Gray Swan indirect-prompt-injection results [DOCS] https://blog.google/intl/en-mena/company-news/technology/gemini-4-argon-our-next-era-of-frontier-intelligence/ |
| Gemini 4 Neon | `gemini-4-neon` | 1M | 3.00 | 15.00 | 0.15 | Announced 2026-11-18. "Natural, direct tone". No multilingual claims [DOCS] https://blog.google/innovation-and-ai/models-and-research/gemini-models/introducing-gemini-4-neon/ |
| Gemini 4 Hydrogen | `gemini-4-hydrogen` | 1M | 1.50 | 7.50 | 0.075 | "Everyday coding and agentic workflows". Recommended for new projects. Has a free tier, which trains on your data. |
| Gemini 3.8 Flash | `gemini-3.8-flash` | n/a | 0.75 → 1.50 (2027-01-01) | 3.75 → 7.50 | 0.075 + storage | Now "previous-generation". |
| Gemini 3.5 Flash-Lite | `gemini-3.5-flash-lite` | n/a | 0.30 | 2.50 | 0.03 | |
| Gemini 3.1 Flash-Lite | `gemini-3.1-flash-lite` | n/a | 0.25 | 1.50 | 0.025 | |
| Gemini 3.1 Pro Preview | `gemini-3.1-pro-preview` | n/a | 2 / 4 (>200K) | 12 / 18 | | Older Pro line. |
| **Gemini Decision 1** | `gemini-decision-1` | 262K in / **0 out** | 0.10 | n/a | n/a | Calibrated yes/no, single-select (2–255 options) and rubric probabilities, up to 1,000 questions per request. `v1beta` only. No structured outputs, function calling or caching [DOCS] https://aistudio.google.com/docs/models/gemini-decision-1 |

Notes:
- The Interactions API became the default "as of June 2026", and `generateContent` is now legacy [DOCS] https://aistudio.google.com/docs. Check that any router or SDK you pick supports the Interactions API [UNVERIFIED for LiteLLM; its price map does list the `gemini/gemini-4-*` IDs, see §6].
- The 2.5 Pro and 2.5 Flash models are deprecated and route to newer models on 2026-12-01 [DOCS].
- Benchmarks are vendor-reported or third-party only. Artificial Analysis Intelligence Index v5 at launch (2026-10-27): Opus 5.5 (max) 58, GPT-6 Astra 57, GPT-6.1 Sol 55, Gemini 4 Argon 50 [DOCS: AA] https://artificialanalysis.ai/articles/artificial-analysis-intelligence-index-v5. After launch, Gemini 4 Carbon was reported as #1 with 59 [3P], and Google reports Neon as #3 with 61 at xhigh [DOCS: vendor].

### 1.4 Open-weight models (verified on the Hugging Face API, 2026-11-29)

Method: `GET https://huggingface.co/api/models?author=<org>&sort=createdAt` plus the model cards, all treated as untrusted data [SRC: HF API and model cards]. Prices come from OpenRouter's public `/api/v1/models` catalog at the snapshot time. These are routed aggregate prices and vary by provider [SRC: OpenRouter API].

| Model | Released (HF) | Size | Context | License | OpenRouter $/MTok in/out | Notes |
|---|---|---|---|---|---|---|
| Kimi K3.1 Pro (Moonshot) | 2026-11-02 | 2.8T total / 104B active | 1M | Custom "kimi-k3.1-pro" | 0.25 / 8.80 | Strongest open-weight model per AA v5 (46, measured before the weights were released). Card benchmarks use the Claude Code harness. |
| DeepSeek V4.1 Flash 1017 | 2026-10-17 | 763B (safetensors total) | 1M, ≥256K output | **MIT** | 0.15 / 0.60 | AA v5: 32. Ships no Jinja chat template, only a reference encoder. Vendor table: Terminal-Bench 4.0 42.3 vs Opus 5 51.8. |
| DeepSeek V4 Pro 0813 | 2026-08-13 | 1.65T | 1M | MIT | 0.10 / 5.00 | |
| GLM-5.3 (Z.ai) | 2026-08-25 | 753B | 1M | Custom "glm-5.3" | 0.07 / 1.40 | AA v5: 32. GLM-5.3-Flash (321B) is **MIT**, $0.15/$0.50. |
| Qwen3.8-27B | 2026-08-05 | 27.8B dense | 262K native, 1M extended | **Apache-2.0** | 0.06 / 1.96 | The practical one to **self-host** on a single GPU [UNVERIFIED sizing: about 28GB in FP8]. Qwen3.8 Max (2.4T-A95B) uses a custom license; Qwen3.8-Flash-Next uses "qwen-community-1.0". |
| Mistral Large 4 | 2026-09-30 | 1T / about 49–52B active | 1M | "Mistral Ecosystem Open-Weight License" (modified MIT; running a model-as-a-service business needs a commercial license) | 0.70 / 2.10 | Trained in Mistral's EU datacenters. Vendor reports 48% on the AA Coding Agent Index. Mistral's pricing page lists "Mistral Large" at $0.5/$1.5 [DOCS] https://mistral.ai/pricing |
| MiniMax M3.1 Flash | 2026-10-17 | Card: 428B total / 23B active (HF safetensors metadata reports 220B, a discrepancy) | 1M | Custom "minimax-community" | 0.15 / 0.60 | |
| Meta Llama | Latest on `meta-llama` org: Llama 4 (April 2025) | | | Llama license | n/a | **No new open Llama weights in about 19 months** [SRC: HF API]. Meta's newer "Muse" models appear to be closed [3P]. |
| Nous Research | Hermes 4.3 36B (2025-11-17, on ByteDance Seed 36B); Arete-27B (2026-11-06, SFT of Qwen3.8-27B for value alignment) | | 64K training context (Arete) | Apache-2.0 (Arete) | Hermes 4 405B: $1 / $3 | Nous is **not** a source of frontier models in 2026. Hermes Agent is model-agnostic software [SRC: HF cards]. |
| OpenAI gpt-oss-120b / 20b | 2025-08 | | | Apache-2.0 | | Now dated. |

Hosting options for open weights:
- **Aggregators:** OpenRouter, the Vercel AI Gateway, and [UNVERIFIED this pass] Together, Fireworks and DeepInfra.
- **EU-sovereign:** Mistral la Plateforme, Scaleway Generative APIs, OVHcloud AI Endpoints, Nebius Token Factory [3P] https://lyceum.technology/magazine/eu-hosted-llm-api-providers-compared/. No source showed GLM, DeepSeek or Qwen specifically on these EU hosts.
- **Self-hosting:** the frontier open MoEs (750B–2.8T) need multi-GPU nodes and are unrealistic for one user. A 27B dense model on a single 48–80GB GPU is realistic [UNVERIFIED].
- A same-named model on another host is not guaranteed to be the same: weights, quantisation and chat template can differ [3P]. DeepSeek's missing Jinja template makes this especially likely.

**Licensing caution.** "Open-weight" in 2026 increasingly means a custom license (Kimi, GLM, Qwen Max, MiniMax, Mistral Large 4). For a personal system this is usually fine. Before running any of them on company infrastructure, have the custom license terms reviewed. Clean licenses: DeepSeek (MIT), GLM-5.3-Flash (MIT), Qwen3.8-27B (Apache-2.0).

---

## 2. Recommendation per role

General rule (from the brief): **no LLM for deterministic problems.** Sender and channel allowlists, regex, calendar arithmetic, dedup and thread grouping are code. Models get only the residual ambiguity.

### 2.1 Chief of Staff: triage and classification (cheap, fast, reliable structured output)

| Candidate | Price | Strengths | Risks |
|---|---|---|---|
| Claude Haiku 5.5 | $0.10 / $0.50 (≤100K-token prompt) | Structured outputs with strict JSON schemas [DOCS]; 1M context; same vendor as the PL/EM models, so one data-processing agreement. | Prompts over 100K tokens cost 5x. Refusal stop reason with no server-side fallback; handle it in code. JSON schemas are cached for 24h (do not put sensitive data in schemas) [DOCS]. |
| GPT-6 Luna | $0.10 / $0.50, cached $0.01 | Reasoning effort `none` gives low latency [DOCS]. | Pricing above 272K tokens is not documented here. |
| Gemini Decision 1 | $0.10 input, 0 output | Calibrated probabilities for routing ("is this a commitment?", "relevance 1–5", "which project?"). Up to 1,000 questions over one shared input in a single call [DOCS]. A natural fit for "relevance and permission-based routing" with thresholds. | `v1beta`; no structured outputs or function calling; languages unspecified. FR/EN calibration needs testing. |
| DeepSeek V4.1 Flash / GLM-5.3-Flash (hosted) | $0.15 / $0.50–0.60 | Cheap; MIT. | Another data processor; chat-template quirks. |
| Qwen3.8-27B (self-hosted) | Marginal cost only | Data never leaves your infrastructure. | You run it yourself. |

**Recommendation.**
- Production triage: a rules engine, then Haiku 5.5 or GPT-6 Luna with strict JSON-schema output. Choose between them with a 200–500 message labelled synthetic evaluation set in EN and FR (measure accuracy, latency and refusal rate).
- Trial Gemini Decision 1 as a probability scorer for routing thresholds.
- The pattern "Decision 1 to route, then a cheap LLM to draft the three-line proposal" is attractive, but its calibration in French is [UNVERIFIED].
- For daily or weekly briefs and proposal synthesis (more context, more judgement), use **Sonnet 5.5** at `low` or `medium` effort, with prompt caching on the stable prefix.

### 2.2 Project Lead: deep reasoning, long context, ADR/RFC partner, repo reading

- **Default: Claude Opus 5.5.** $4/$20, 1M context, cache reads at $0.20. It ties for top of AA v5 at launch [DOCS: AA], and a third-party report has it leading Terminal-Bench 4.0 in early November [3P] https://www.datacamp.com/blog/terminal-bench-4.
  - Effort defaults to `medium`; set `high` explicitly for architecture reviews [DOCS].
  - Thinking cannot be disabled.
  - Use the 1-hour cache for a stable "project dossier" prefix (2x write cost; pays for itself after two reads) [DOCS].
- **Second opinion / red-team:** GPT-6.2 Astra ($8/$40) or Gemini 4 Carbon ($4/$20 from Dec 1). A different-vendor critic is cheap insurance against correlated blind spots [UNVERIFIED: benefit not measured].
- **Fable 5.2** ($8/$40) only for rare, very hard analyses. It is a Covered Model, so 30-day retention is mandatory and Legacy ZDR is not possible [DOCS] https://platform.claude.com/docs/en/manage-claude/api-and-data-retention. This matters once company data is involved.
- Long context is not memory. Even with 1M-token windows, the PL should be fed by the memory layer (retrieval plus a curated dossier). Do not dump whole repos into the prompt every turn; the cost and the 4-breakpoint cache prefix rule make that wasteful [DOCS].

### 2.3 Communications / writing agent (Gemini preferred, EN/FR, cannot send)

**Which Gemini.**
- **Default: Gemini 4 Hydrogen** ($1.50/$7.50, 1M context, the "recommended for new projects" tier).
- **High-stakes messages** (executives, external parties, sensitive French messages): **Gemini 4 Neon** ($3/$15). Google describes its writing as having a "natural, direct tone" [DOCS: vendor].
- Avoid Carbon and Argon for this role. They are reasoning-heavy, the price doubles on Dec 1, and that buys nothing for rewriting.
- Avoid 3.8 Flash (it doubles on 2027-01-01 and is the previous generation).
- At about 600 drafts a month, cost is negligible: about $7 a month on Hydrogen (§5).
- No vendor documents FR quality. **Evaluate it yourself.**

**How to learn a personal style.** The evidence, in order of strength:
1. **Retrieved few-shot exemplars do most of the work.** One study reports few-shot prompting at up to 23.5x zero-shot style-matching accuracy, with prompt strategy mattering more than model size [3P: arXiv 2509.24930]. However, EMNLP 2025 Findings (400+ authors, 40K generations per model) finds that LLMs approximate style well in *structured* formats (email, news) but **struggle with informal writing** (blogs, forums) [3P: arXiv 2509.14543]. Slack DMs fall on the informal side, so expect the weakest results exactly there.
2. **Fine-tuning beats RAG for email personalisation** in Panza (RoSA/LoRA on fewer than 100 emails outperformed an instruction model with RAG) [3P: arXiv 2407.10994]. Current fine-tuning availability is poor:
   - OpenAI fine-tuning is closed to new users [DOCS].
   - Vertex SFT supports Gemini 3.5 Flash, 3.5 Flash-Lite, 3.1 Flash-Lite and 2.5, but **not Gemini 4** [DOCS] https://docs.cloud.google.com/vertex-ai/generative-ai/docs/models/gemini-supervised-tuning.
   - The portable path is a LoRA on an Apache-2.0 open model (Qwen3.8-27B) that you own.
   - Fine-tuning on the owner's outgoing messages means sending personal and possibly company data into training. It needs the same policy gate as everything else.
3. **An explicit style guide alone is weak.** The EMNLP authors argue explicit controls fall short [3P], but a guide still helps for hard constraints: forbidden phrases, sign-offs, "tu vs vous" rules, emoji policy, register by audience.

**Recommended design.** All model-agnostic, all stored in the memory layer:
- A **style card** per language and register (EN-formal, EN-Slack, FR-formal, FR-Slack). Generated semi-automatically from the corpus, then **confirmed by the owner**. Stored as a "preference" fact with provenance.
- An **exemplar index**: past outgoing messages embedded with metadata (language, channel, recipient class, length). At draft time, retrieve k=5–10 nearest exemplars from the same channel, language and recipient class.
- The **prompt** contains the style card, the exemplars, the draft or intent, and hard constraints ("never add commitments; flag any sentence that creates one"). The no-new-commitments rule must also be **checked in code**: a diff of extracted commitments between input and output, using the triage model.
- An **evaluation harness**: blind A/B between the owner's real message and the rewrite, plus an authorship-verification score (an embedding-distance classifier). Run it monthly and whenever the model changes.
- **Fine-tuning** (Vertex SFT on Gemini 3.5 Flash, or a LoRA on Qwen3.8-27B) only if evaluations plateau and data policy allows.

### 2.4 Coding (Engineering Managers: code / deepcode / ultracode)

- **Integrate harnesses; do not rebuild them.** Claude Code and Codex CLI are the strongest coding loops, and their vendors tune models against them. Open-weight vendors now *report their benchmarks inside the Claude Code harness* (the GLM-5.3, Kimi K3.1 Pro and Qwen3.8 cards) [SRC: HF cards].
  - Claude Code: `opus` = Opus 5.5, `sonnet` = Sonnet 5.5, `opusplan` = Opus in plan mode and Sonnet for execution. `ANTHROPIC_BASE_URL` points it at a gateway [DOCS] https://code.claude.com/docs/en/model-config.
  - Codex: GPT-6.2 Sol by default (500K default context in Codex), GPT-6.2 Astra for the hardest work. Custom gateways must speak the Responses API [DOCS].
  - The Vercel AI SDK now ships `HarnessAgent` for running Claude Code, Codex and Pi [DOCS] https://ai-sdk.dev/docs/introduction. It may be a useful abstraction if the orchestrator is written in TypeScript [UNVERIFIED maturity].
- **Mapping to modes:**
  - *code*: Sonnet 5.5 (or GPT-6.2 Sol), one agent.
  - *deepcode*: Opus 5.5 plans, Sonnet 5.5 implements, and a reviewer from a **different vendor** (GPT-6.2 Sol or Gemini 4 Hydrogen) reviews the diff.
  - *ultracode*: parallel Sonnet 5.5 subagents with Opus 5.5 as lead and reviewer. Cheap open-weight models (DeepSeek V4.1 Flash, GLM-5.3) as extra *test-writers or linters* only after an evaluation, and never on company code without policy clearance.
- **Budgets per mission:** Anthropic offers `task_budget` (beta; an advisory token budget the model paces itself against) [DOCS]. Hard caps must live in your gateway or ledger, not in the prompt.

### 2.5 Embeddings (EN/FR, model-agnostic memory)

| Model | Type | Evidence | Price |
|---|---|---|---|
| **Harrier-oss-v1** (Microsoft): 270M / 0.6B / 27B | Open, **MIT**, 32K context | MMTEB v2: 66.5 / 69.0 / 74.3 (the 27B was SOTA at release, 2026-03-30) [SRC: HF card] | Self-hosted |
| Qwen3-Embedding 0.6B / 4B / 8B; Qwen3-VL-Embedding | Open, Apache-2.0 | Strong on MTEB; 0.6B was the top sub-1B model in 2025 [3P] | Self-hosted |
| EmbeddingGemma-2 (Google) | Open, Apache-2.0, 740M multimodal, 768-dim, 8K context, 100+ languages | [SRC: HF card, 2026-09-14] | Self-hosted |
| Nemotron-3.5-Embed 1B / 8B (NVIDIA) | OpenMDW-1.1; French in its evaluation languages | [SRC: HF card, 2026-10-07] | Self-hosted |
| voyage-4 / -4-large / -4-lite / -context-4 / -code-4 | Hosted | [DOCS] https://docs.voyageai.com/docs/pricing | $0.06 / 0.12 / 0.02; first 200M tokens free |
| Gemini Embedding 2 | Hosted, multimodal | [DOCS] | $0.20 text ($0.10 batch) |
| Cohere Embed 5 Pro / Fast | Hosted | [3P] | $0.12 / $0.08 |
| OpenAI text-embedding-3 | Hosted, 2024-era | [DOCS] | $0.02 / $0.13 |

**Recommendation.**
- Use **local embeddings** in Postgres/pgvector: Harrier-oss-v1-0.6b (MIT, 32K context, 1,024 dimensions) or Qwen3-Embedding-0.6B, on the VPS CPU or later the GPU box. Embeddings touch *every* ingested item, so keeping them local removes the largest data-egress surface at near-zero cost.
- Use voyage-4 or Gemini Embedding 2 only as a benchmark baseline during the synthetic-data phase.
- **Portability rule:** store `embedding_model_id`, `version`, `dim` and `created_at` per vector, and keep a re-embedding job. Embedding spaces are not interchangeable.
- Benchmark on your own EN/FR retrieval set. Aggregate MTEB scores hide per-language rank inversions [3P: AACL 2026 paper].

### 2.6 Transcription (consented meetings)

| Option | Price | FR | Diarization | Notes |
|---|---|---|---|---|
| **Local: NVIDIA parakeet-tdt-0.6b-v3** | Free | Yes (25 EU languages, auto language ID) [SRC: HF card] | Via pyannote `speaker-diarization-community-1` [SRC: HF] | CC-BY-4.0. Fast on GPU. |
| Local: whisper-large-v3-turbo | Free | Yes | Via pyannote or WhisperX | MIT, mature. |
| Local: Qwen3-ASR-1.7B / Voxtral-Mini-4B-Realtime / kyutai stt-1b-en_fr | Free | Yes | n/a | Apache-2.0 (Qwen, Voxtral) [SRC: HF]. |
| Gemini 3.5 Transcribe | $0.003/min audio in + $0.002/min text out | Language detection | Built-in diarization and word timestamps | [DOCS] |
| Deepgram Nova-3 Multilingual | $0.0052/min pre-recorded, $0.0058/min streaming | "60+ languages" | Included pre-recorded; +$0.002/min streaming | [DOCS] https://deepgram.com/pricing |
| AssemblyAI STT-3.7 | $0.21/hr (+$0.02 diarization) | **Not confirmed** among its 32 languages; Universal-2 is the fallback | Yes | EU data residency at the same price [DOCS] https://www.assemblyai.com/pricing |
| OpenAI gpt-transcribe | $0.0045/min | Yes | gpt-4o-transcribe-diarize at $0.006/min | ZDR-eligible endpoint [DOCS] |

**Recommendation.** Transcribe locally first. Meeting audio is the most sensitive input (third parties' voices), and local models are good enough for EN/FR. Use Gemini 3.5 Transcribe or Deepgram Nova-3 as a fallback for synthetic tests or when the GPU box is offline. Post-meeting extraction (decisions, action items, commitments): Sonnet 5.5 over the transcript, with the owner confirming items before they become "confirmed decisions" in memory.

---

## 3. Data policy (API, commercial terms)

| Provider | Training on API data | Default retention | ZDR | Region controls | Gotchas |
|---|---|---|---|---|---|
| **Anthropic** | Not without express permission [DOCS] | Inputs and outputs deleted within 30 days by default [DOCS/privacy center]. Flagged content kept up to 2 years. | "Legacy ZDR" per organization via sales. "Enterprise Frontier Safeguards ZDR" in beta [DOCS] | `inference_geo`: **`us` or `global` only**; workspace geo: **`us` only** [DOCS] https://platform.claude.com/docs/en/manage-claude/data-residency | **Covered Models (all Fable and Mythos) require 30-day retention.** Not ZDR-eligible: Batch (29-day retention), Files API, code execution, MCP connector, Skills, Message threads, **Managed Agents** (transcripts persist until deleted). Structured-output schemas cached 24h [DOCS] https://platform.claude.com/docs/en/manage-claude/api-and-data-retention |
| **OpenAI** | "Not used to train … unless you explicitly opt in" [DOCS] | Abuse-monitoring logs up to 30 days [DOCS] https://developers.openai.com/api/docs/guides/your-data | ZDR / Modified Abuse Monitoring by approval. Not ZDR-eligible: Conversations, Assistants and Agents, vector stores, Files, Batches, Evals, fine-tuning [DOCS] | Data residency, +10% uplift; EU region specifics [UNVERIFIED this pass] | Images flagged by the CSAM classifier are retained even under ZDR. |
| **Google Gemini API** | Paid tier: not used to improve products. **Free tier: used** [DOCS] | Abuse monitoring "for a limited period". **Logging ON by default** for Interactions API calls and for generateContent in projects created on or after 2026-10-26, kept up to 55 days (configurable to 7/14/28/55) [DOCS] https://aistudio.google.com/docs/logs-policy | "If your workload requires guaranteed ZDR … use Vertex AI" [3P summary of the ZDR doc]. Interactions API stores state by default; set `store=false` [3P/DOCS] | Vertex regional endpoints | Shared "datasets" may be used for training. "Contributor Tier" swaps data for discounts. Grounding with Maps keeps data 30 days. |
| **OpenRouter** | Depends on endpoint. Unknown policy is treated as "retains and trains" [DOCS] | OpenRouter itself does not keep prompts unless you opt in | Account, guardrail or per-request `provider.zdr: true` [DOCS] https://openrouter.ai/docs/guides/privacy/zero-data-retention | n/a | ZDR covers inference routing only, not plugins or web search. CSAM screening on all traffic from 2026-10-27. |
| **Vercel AI Gateway** | Option to disallow prompt training | n/a | Per-request ZDR free; team-wide ZDR $0.10 per 1K requests [DOCS] https://vercel.com/docs/ai-gateway/pricing | EU regional endpoint +5% | Budgets **exclude BYOK spend**. |

Implications for the Personal Agent OS:
1. **Phase 0 (synthetic and mocked):** any provider, but personal API accounts on paid tiers only. Never use a Gemini free-tier key: free-tier content is used to improve products.
2. **Phase 1 (company data allowed):** use company-contracted accounts, ideally with ZDR on Anthropic and OpenAI and on Vertex for Gemini. Avoid stateful vendor features (Batch, Files, Managed Agents, Assistants, Interactions with `store`), which defeat ZDR, and keep state in your own Postgres.
3. **Security domains** (personal and professional) map to **separate provider organizations or projects and separate API keys**. HIPAA-style org-level enforcement shows vendors already model policy per organization [DOCS].
4. **EU residency:** if the employer needs EU-only processing, Anthropic first-party cannot provide it today (`us` or `global` only). Options are Vertex AI EU regions (Gemini, plus Claude via Google-managed Vertex), Mistral, or self-hosting [DOCS + UNVERIFIED for the regional availability of each model].

---

## 4. Routing layer options

### 4.1 LiteLLM (proxy and SDK)

- **Features** [DOCS] https://docs.litellm.ai/docs/proxy/users:
  - Budgets per proxy, team, member, user, virtual key, end-user and agent session.
  - `budget_duration` resets; multiple windows such as $10 a day plus $100 a month.
  - Per-model budgets (Enterprise-licensed for keys and users).
  - TPM/RPM and `max_parallel_requests`.
  - Budget *reservation* before each call (on by default); `fail_closed_budget_enforcement`.
  - Budget fallbacks.
  - Requires Postgres; needs Redis for multi-instance counters.
  - A rich price map: it already lists `gemini/gemini-4-*`, `claude-*-5-5`, `gpt-6.2-sol` and `gemini-decision-1` [SRC: `model_prices_and_context_window.json`, main branch, 2026-11-29].
- **The price map lags reality** [SRC]:
  - It lists Gemini 4 Carbon at $2/$10 with no 2026-12-01 increase.
  - It lists GPT-6.2 Sol at max_input 922K vs 1.05M in OpenAI docs.
  - It has no DeepSeek-V4.1-Flash-1017 entry.
  - A price map you do not control is a cost-accounting risk.
- **Activity:** v1.111.1 released 2026-11-29; 64K stars; about 5.6K open issues [SRC: GitHub API]. Core is MIT with an `enterprise/` directory under a separate license (GitHub reports NOASSERTION) [SRC].
- **Security record (decision-critical):**
  - **2026-03-24:** PyPI `litellm` 1.82.7 and 1.82.8 published by threat actor TeamPCP, who obtained the publishing credentials via a compromised Trivy step in CI [DOCS] https://docs.litellm.ai/blog/security-update-march-2026, [SRC] GitHub issue #24518, [3P] Snyk / JFrog.
  - **2026-10-21:** `litellm==1.107.0`, all seven wheels, contained the `cook.pth` credential stealer and a `sitecustomize.py` remote-code loader. The release was built from a lookalike repo `Berri-AI/litellm`. **The Docker `latest`, `main-latest` and `main-stable` tags also pointed to the malicious image** until they were yanked [SRC] https://github.com/BerriAI/litellm/issues/47826, [3P] https://mend.io/blog/litellm-1-107-0-compromised.
  - Advisories May–November 2026: about 20, including:
    - critical: auth bypass via Host-header injection (GHSA-4xpc-pv4p-pm3w);
    - critical: unauthenticated file read leaks the master key (GHSA-w4c7-34wj-hqm8);
    - critical: privilege escalation via salt-key reuse (GHSA-7hp6-4w63-5g45);
    - high: client-side `api_base` deployment poisoning (GHSA-m8fp-3f3g-j5p7);
    - medium: Authorization headers stored in spend logs (GHSA-xpf6-jpp2-mm7r)
    [SRC: GitHub security-advisories API].
- **Verdict:** powerful but a high-value, high-churn attack surface that holds *every provider key*. If adopted:
  - pin an exact version **and** the image digest;
  - never use `latest`;
  - build from a verified tag;
  - run it on a private interface (Tailscale) with no internet ingress;
  - keep it out of the trust zone of personal-domain keys;
  - disable prompt logging;
  - subscribe to its advisories.

### 4.2 OpenRouter

- One API for about 475 model endpoints (snapshot count) [SRC: `/api/v1/models`].
- ZDR enforcement at account, guardrail or request level [DOCS].
- Budgets and spend controls on paid plans.
- **Fee:** 5.5% on credit purchases (8% on Business). BYOK is free up to $25K a month, then 5% [DOCS] https://openrouter.ai/pricing.
- **Good for:** quick access to open-weight models and A/B evaluations.
- **Bad for:** company data (an extra processor, and provider routing changes under you), and exact reproducibility (aggregate prices and providers vary).

### 4.3 Vercel AI SDK and AI Gateway

- **AI SDK** (TypeScript): `ai@7.0.184` current, `ai@6.0.339` still maintained [SRC: GitHub releases, 2026-11-27]. A good provider abstraction if the orchestrator is TypeScript. It includes `HarnessAgent` for Claude Code and Codex [DOCS].
- **AI Gateway:** "no markup … including when you bring your own key". Budgets **exclude BYOK token spend**. Add-on surcharges apply: team-wide ZDR $0.10 per 1K requests, EU regional endpoint +5% [DOCS].
- Adds Vercel as a processor and a dependency.

### 4.4 Portkey

- Gateway open-sourced on 2026-03-24 [3P: GlobeNewswire].
- **Acquired by Palo Alto Networks (announced 2026-04-30, closed 2026-05-29); being rebranded as "Prisma AIRS AI Gateway"** [3P].
- Last tagged OSS release on GitHub: v1.15.2 on 2026-01-12, though the repo was pushed 2026-11-20 [SRC: GitHub API].
- **Verdict:** roadmap and ownership risk for a personal OSS-first system. Skip.

### 4.5 Direct SDKs plus a thin in-house gateway (recommended start)

For one user with about 6 roles and 3–4 providers, a ~500-line `ModelGateway` module [UNVERIFIED size estimate] is the simplest thing that works:
- **Interface:** `complete(role, task_id, messages, schema?, budget_ctx) -> result`. The role resolves to (provider, model, effort, fallbacks) from a versioned config.
- **Before the call:** estimate the maximum cost (`max_tokens` × output price + input), then *reserve* it against per-mission, per-role and daily budgets in Postgres. Refuse if the reservation would exceed the budget. The kill switch is a single row.
- **After the call:** write the actual `usage` (input, cache read/write, output, thinking) × a **pinned price table with `effective_from`** to an append-only ledger, together with the request ID, task ID, approval ID and data domain.
- **Data-domain guard:** a provider allowlist per security domain (personal vs professional) and per data class. Synthetic-only flags block real data from reaching unapproved providers. This check is enforced in code, not in prompts.
- **Retries:** idempotency keys, bounded retries on 429/5xx only, and a per-conversation model pin (because of preserved thinking and cache scoping).
- **Provider-side backstops** as defence in depth: Anthropic Console and Admin API spend limits [DOCS: early-access for Console orgs]; OpenAI project budgets [UNVERIFIED this pass]; GCP budgets (alerts, not hard caps) [UNVERIFIED].
- **Coding harnesses** (Claude Code, Codex) bring their own model calls. Give each Engineering Manager mission its *own* API key or project with a provider-side limit, and read its spend from the provider usage API or OTel. Otherwise harness spend escapes your ledger.
- Adopt LiteLLM later only if you need multi-tenant virtual keys. In that case, prefer it as a library inside your own process over an internet-reachable proxy, accepting that the supply-chain risk remains.

---

## 5. Monthly cost estimate (single power user)

Assumptions: list prices as of 2026-11-29 (Gemini 4 Carbon and Argon at post-Dec-1 prices), 22 working days, prompt caching used where the prefix is stable, no Batch API. The workload numbers are assumptions; replace them with ledger data after a month.

| Component | Assumed volume per month | Model | Estimate |
|---|---|---|---|
| Triage | 9,000 items × (1.5K in, 150 out); prefix cached | Haiku 5.5 | **$2–4** (Sonnet 5.5 instead: about $40) |
| CoS synthesis and briefs | 900 calls × (30K in, half cached; 2K out) | Sonnet 5.5 | **$45–75** |
| Project Leads (3 projects) | 80 deep sessions × (about 1M cumulative input, mostly cache reads; 20K out) | Opus 5.5 | **$100–160** |
| PL second opinions | 20 × (100K in, 5K out) | GPT-6.2 Astra | **$20** |
| Writing agent | 600 drafts × (5K in, 500 out) | Gemini 4 Hydrogen (Neon for 20%) | **$7–10** |
| Meeting transcription | 40 h = 2,400 min | Local (or Gemini 3.5 Transcribe) | **$0** (hosted: about $12) |
| Meeting extraction | 40 transcripts × (15K in, 2K out) | Sonnet 5.5 | **$2–3** |
| Embeddings | 50M-token backfill + 5M a month | Local Harrier (or voyage-4) | **$0** (hosted: within the 200M free tokens) |
| **Control plane subtotal** | | | **about $180–270** (lean variant with Haiku and Sonnet at low effort: about $80) |
| EM coding, API rates | *code* mission-day ≈ $8 (Sonnet); *deepcode* ≈ $25–35; *ultracode* (4–6 parallel agents) ≈ $80–150 | Opus 5.5 / Sonnet 5.5 / GPT-6.2 Sol | Light (10 code days + 4 deepcode): **about $200**. Typical (10 code + 8 deepcode + 2 ultracode): **about $600**. Heavy (daily deepcode + 6 ultracode): **$1,500–3,000+** |
| EM coding, subscription alternative | Interactive, owner-driven Claude Code / Codex | Max $100 / Ultra $200; ChatGPT plan [DOCS] | **$100–200 flat**, but see the ToS note in §1.1 for automated orchestration |

The coding per-day estimates are [UNVERIFIED] heuristics. Claude Code sessions commonly use 5–20M tokens a day, about 90% cache reads, and should be measured. The ledger will replace these within weeks.

**Envelope:** **about $300–900 a month** typical, **$1,500–3,500** with heavy parallel coding, plus the VPS (about $20–80) and an optional GPU box. Set hard caps:
- daily: $40 control plane, $100 coding;
- per mission: $25 / $75 / $250 for code / deepcode / ultracode;
- monthly kill switch at 1.5x the expected envelope.

Cost levers, in order:
1. Deterministic pre-filtering.
2. Prompt caching with a stable prefix (tools, then system, then dossier). Do not put a timestamp in the system prompt.
3. Lower `effort` on routine routes.
4. Batch API (50% off) for non-urgent backfills. Note that it is **not ZDR-eligible** on Anthropic or OpenAI.
5. Model downgrade, only after measurement.

Try the "same model at lower effort" option before building a multi-model cascade; caches are scoped per model [DOCS].

---

## 6. Decision-critical claims to double-check

1. LiteLLM 1.107.0 (2026-10-21) PyPI wheels and Docker `latest`/`main-stable` contained a credential stealer, and 1.82.7/1.82.8 were compromised in March 2026. [SRC: GitHub issues #47826, #24518; DOCS: LiteLLM blog]
2. Gemini API logging is on by default (55-day retention) for Interactions API calls and for generateContent in projects created on or after 2026-10-26, and the free tier trains on content. [DOCS: aistudio.google.com/docs/logs-policy, /docs/pricing]
3. Anthropic `inference_geo` supports only `us` and `global`, and workspace geo only `us`, so there is no EU residency on first-party Claude. [DOCS: data-residency]
4. Claude Fable and Mythos models require 30-day retention and are not available under Legacy ZDR. Managed Agents, Batch and Files are not ZDR-eligible. [DOCS: api-and-data-retention]
5. Gemini 4 Carbon and Argon go from $2/$10 to $4/$20 on 2026-12-01, and Gemini 3.8 Flash doubles on 2027-01-01. [DOCS: aistudio pricing]
6. Claude Haiku 5.5 costs $0.10/$0.50 per MTok for prompts up to 100K tokens (5x above), and Opus 5.5 costs $4/$20 with cache reads at $0.20. [DOCS: Anthropic pricing]
7. Subscription OAuth may not be used via the Agent SDK. Only the unmodified Claude Code binary with your own login is allowed, and limits assume "ordinary, individual usage". [DOCS: code.claude.com legal-and-compliance]
8. OpenAI fine-tuning is closed to new users, and Vertex SFT does not cover Gemini 4. Style fine-tuning therefore means Gemini 3.5 Flash or an open model. [DOCS]
9. Best released open weights scored 32 on AA v5 vs 58 for Opus 5.5; Kimi K3.1 Pro scored 46 before its weights were released. [DOCS: AA v5 article]
10. Meta has released no new open Llama weights on HF since April 2025, and Nous's 2026 model output is niche fine-tunes. [SRC: HF API]

---

## Sources

**Anthropic**
- https://platform.claude.com/docs/en/about-claude/pricing
- https://platform.claude.com/docs/en/manage-claude/api-and-data-retention
- https://platform.claude.com/docs/en/manage-claude/data-residency
- https://claude.com/pricing
- https://code.claude.com/docs/en/model-config
- https://code.claude.com/docs/en/legal-and-compliance
- https://www.theregister.com/2026/02/20/anthropic_clarifies_ban_third_party_claude_access (3P)

**OpenAI**
- https://developers.openai.com/api/docs/pricing
- https://developers.openai.com/api/docs/models
- https://developers.openai.com/api/docs/guides/your-data
- https://developers.openai.com/api/docs/guides/fine-tuning
- https://learn.chatgpt.com/docs/models (Codex models)
- https://chatgpt.com/pricing

**Google**
- https://aistudio.google.com/docs/pricing
- https://aistudio.google.com/docs/models
- https://aistudio.google.com/docs
- https://aistudio.google.com/docs/logs-policy
- https://aistudio.google.com/docs/models/gemini-decision-1
- https://ai.google.dev/gemini-api/docs/zdr
- https://blog.google/innovation-and-ai/models-and-research/gemini-models/introducing-gemini-4-neon/
- https://blog.google/intl/en-mena/company-news/technology/gemini-4-argon-our-next-era-of-frontier-intelligence/
- https://docs.cloud.google.com/vertex-ai/generative-ai/docs/models/gemini-supervised-tuning
- https://docs.cloud.google.com/gemini-enterprise-agent-platform/resources/zero-data-retention

**Benchmarks**
- https://artificialanalysis.ai/articles/artificial-analysis-intelligence-index-v5
- https://www.datacamp.com/blog/terminal-bench-4 (3P)
- https://www.tbench.ai/leaderboard/terminal-bench/2.1

**Open weights (HF API and model cards; untrusted data, read only)**
- https://huggingface.co/api/models?author={moonshotai,deepseek-ai,zai-org,Qwen,NousResearch,mistralai,meta-llama,MiniMaxAI,openai,google,nvidia,microsoft}
- https://huggingface.co/moonshotai/Kimi-K3.1-Pro
- https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1017
- https://huggingface.co/zai-org/GLM-5.3
- https://huggingface.co/Qwen/Qwen3.8-27B
- https://huggingface.co/mistralai/Mistral-Large-4-1T-A52B
- https://huggingface.co/MiniMaxAI/MiniMax-M3.1-Flash
- https://huggingface.co/NousResearch/Arete-27B
- https://huggingface.co/NousResearch/Hermes-4.3-36B
- https://openrouter.ai/api/v1/models (price snapshot)
- https://mistral.ai/pricing
- https://lyceum.technology/magazine/eu-hosted-llm-api-providers-compared/ (3P)

**Embeddings**
- https://huggingface.co/microsoft/harrier-oss-v1-27b
- https://huggingface.co/microsoft/harrier-oss-v1-0.6b
- https://huggingface.co/google/embeddinggemma-2
- https://huggingface.co/nvidia/Nemotron-3.5-Embed-8B-BF16
- https://huggingface.co/Qwen/Qwen3-Embedding-8B
- https://docs.voyageai.com/docs/pricing
- https://www.eesel.ai/blog/cohere-embed-5-pricing (3P)
- https://aclanthology.org/2026.aacl-short.28.pdf (3P)

**Transcription**
- https://deepgram.com/pricing
- https://www.assemblyai.com/pricing
- https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3
- https://huggingface.co/mistralai/Voxtral-Mini-4B-Realtime-2602
- https://huggingface.co/Qwen/Qwen3-ASR-1.7B
- https://huggingface.co/pyannote/speaker-diarization-community-1
- https://huggingface.co/openai/whisper-large-v3-turbo

**Style learning (3P research)**
- https://arxiv.org/abs/2509.14543 (EMNLP 2025 Findings)
- https://arxiv.org/abs/2509.24930
- https://arxiv.org/abs/2407.10994 (Panza)
- https://arxiv.org/html/2601.06352 (CARD)

**Routing**
- https://docs.litellm.ai/docs/proxy/users
- https://docs.litellm.ai/blog/security-update-march-2026
- https://github.com/BerriAI/litellm/issues/47826
- https://github.com/BerriAI/litellm/issues/24518
- https://api.github.com/repos/BerriAI/litellm/security-advisories
- https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json
- https://mend.io/blog/litellm-1-107-0-compromised (3P)
- https://snyk.io/articles/poisoned-security-scanner-backdooring-litellm (3P)
- https://openrouter.ai/docs/guides/privacy/zero-data-retention
- https://openrouter.ai/pricing
- https://vercel.com/docs/ai-gateway/pricing
- https://ai-sdk.dev/docs/introduction
- https://github.com/vercel/ai/releases
- https://github.com/Portkey-AI/gateway
- https://www.globenewswire.com/news-release/2026/03/24/3261574/0/en/Portkey-s-Gateway-is-Now-Fully-Open-Source-Processing-over-1-Trillion-Tokens-Every-Day.html (3P)
- https://www.truefoundry.com/pt/blog/the-portkey-acquisition-is-a-wake-up-call-heres (3P)
