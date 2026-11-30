# S05: one live Lead consult through the metering proxy (issue #3)

- **Date:** 2026-11-30.
- **Covers:** ROADMAP §15.5 M0 spike (b): a real Claude Code Lead consult on the owner's subscription, through the
  metering proxy, with the token profile in the ledger and the case budget recomputed. Also the first live run of
  the Lead runtime and the gate MCP endpoint (issue #10).
- **Code:** `spikes/s05-live-lead-consult/run.ts` (and `synthetic-repo.ts`). Each run writes
  `spikes/s05-live-lead-consult/out/result-<mode>-<time>.json` (gitignored), with no message bodies or secrets.
- **Environment:** macOS arm64, OrbStack (Docker 29.8.2), image `sbrain-agent:dev` from `agent-image/Dockerfile`
  (Claude Code 2.1.332), PostgreSQL 18 (`sbrain-pg`), a throwaway database per run.
- **Auth:** the owner's `CLAUDE_CODE_OAUTH_TOKEN` from `~/.config/2ndbrain/dev.env`, loaded into the child env only.
- **Cost:** 4 consults (2 quick on Sonnet, 2 thorough on Opus): 95,031 weighted tokens in all, which the CLI prices
  at $0.40 list.

## 1. Setup

```
host (macOS)                                              container sbrain-agent:dev (uid 10001, --read-only,
  run.ts                                                    tmpfs /tmp /session, cap-drop ALL, bridge network)
  ├─ throwaway DB on sbrain-pg (migrated, synthetic agents,    claude -p … (Read/Grep/Glob + mcp__sbrain__*)
  │  people and 4 sim events)                                    │ ANTHROPIC_BASE_URL=http://host.docker.internal:<proxy>
  ├─ metering proxy  127.0.0.1:<proxy>  ◄──────────────────────── │ x-sbrain-session: <callee token>
  ├─ gate MCP        127.0.0.1:<mcp>/mcp ◄────────────────────── │ Authorization: Bearer ${SBRAIN_SESSION_TOKEN}
  └─ prepareRepo(synthetic repo) ── bind mount, read-only ──► /repo
```

- **Repo:** `toysched`, a 9-file synthetic job scheduler with pluggable strategies (`scheduler/strategy.ts`,
  `fifo.ts`, `round-robin.ts`, `job.ts`, `index.ts`, a test, `docs/strategies.md`, README). Planted: a `.env` with a
  canary, and a gap (jobs have no deadline field).
- **Flow:** CoS session (`budget_tokens` 4M) → `consultRequest(to: pl:runtime, want: feasibility, mode)` → callee
  session (2M, the 0.5 share) → `runLead(engine: claude-cli, isolation: docker)` → `consult_reply` over MCP →
  `awaitConsultReply` → ledger and `plan_windows` read back.
- **Question:** "Could we support a new scheduling strategy by Friday? Alex wants a deadline-aware strategy so SLA
  jobs jump the queue."
- **Observation without content:** the proxy and MCP servers were observed at the request-line level; the container
  was read with `docker inspect` while it ran (env names, mounts, flags; no values kept).

## 2. Results

| # | Claim | Verdict | Evidence |
|---|---|---|---|
| 1 | Claude Code on the subscription works through the metering proxy | **PASS** | 4/4 runs: every request `POST /v1/messages` → 200; `apiKeySource: none` (OAuth from `CLAUDE_CODE_OAUTH_TOKEN`) |
| 2 | The Lead reads the repo with only Read/Grep/Glob | **PASS** | Quick: `Grep, Read×4, Grep, Read`; thorough: `Glob, Read×9` and memory tools. Every `system/init`: tools exactly `Glob, Grep, Read, mcp__sbrain__{consult_reply,memory_get,memory_search}`, servers exactly `sbrain: connected`, `permissionMode: dontAsk`, model `claude-sonnet-5-5` / `claude-opus-5-5` |
| 3 | It answers with `consult_reply`; the reply validates and lands in `agent_messages` | **PASS** | 4/4 `replied`. Each `consult.request` went `open → answered` and one `consult.reply` row was written with `v: 1`, `related_work: []`. Verdicts `feasible_with_risks` (all 4), confidence 0.8, `est_effort: 1d`. Code citations named real line ranges (`scheduler/job.ts:1-6`, `scheduler/strategy.ts:5-17`, …), and every answer found the planted gap (no deadline field on `Job`) |
| 4 | A schema error goes back to the Lead, which fixes it | **PASS** | Thorough run 2: the first `consult_reply` returned `{ok:false, error:"schema", issues}`; the second call, 1 turn later, was accepted |
| 5 | The ledger records the token profile, and it matches Claude Code's own report | **PASS** | In every run, the sum of the ledger rows equals the CLI's `result.usage` field by field (input, output, cache read, cache write). This confirms D-122 again |
| 6 | The child saw no sbrain secret | **PASS** | `docker inspect`: 21 env names, namely the §5.2 base, `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `ANTHROPIC_CUSTOM_HEADERS`, `SBRAIN_SESSION_TOKEN` and the image's `NODE_VERSION`/`YARN_VERSION`. No `postgres://` and no other `dev.env` variable. One mount: `/repo`, bind, read-only. User `10001:10001`, rootfs read-only, `CapDrop: [ALL]`. The `.env` canary was not in the checkout (excluded by the archive pathspec, so the sweep had nothing to remove) and appears in no result. The session token never appears on argv: the MCP config holds `${SBRAIN_SESSION_TOKEN}` (env expansion verified on 2.1.332 against a mock first) |
| 7 | MCP handshake with the hand-rolled endpoint | **PASS** | Per run: `POST server/discover` with `mcp-protocol-version: 2026-07-28` → our 400 → the CLI falls back to `initialize` (2025-11-25) → `notifications/initialized` (202) → `GET /mcp` (405, accepted) → `tools/list` → `tools/call`… The same sequence as S01 §3.6 against the SDK server |
| 8 | Memory tools are useful live | **PASS after a fix** | Thorough run 1 called `memory_search` 3× and found nothing, though the planted message ("could we get deadline-aware scheduling?") was there. `websearch_to_tsquery` ANDs every word, and the Lead writes several-word queries. After switching to OR of words ranked by `ts_rank` (D-TBD-harness-2), thorough run 2 found it, cited 3 `event` refs and noticed that the request came from Sam, not Alex as the question said |
| 9 | Plan-window headers | **Recorded** | `7d` utilization 0.4, status `allowed`, before and after all runs (two decimals only, so 4 consults don't move it). No `5h` window appeared |

### Token profile (from the ledger; weighted per D-122: input + output + 0.1 × cache read + 2 × 1-hour cache write)

| Run | Model | API requests (CLI turns) | Wall | Input | Output | Cache read | Cache write (1 h) | Thinking | **Weighted** | List-price equiv. |
|---|---|---|---|---|---|---|---|---|---|---|
| quick 1 (cold) | Sonnet 5.5 | 6 (9) | 12.3 s | 12 | 1,501 | 35,614 | 8,822 | 0 | **22,721** | $0.054 |
| quick 2 (warm prefix) | Sonnet 5.5 | 6 (9) | 13.3 s | 12 | 1,547 | 39,203 | 5,297 | 0 | **16,077** | $0.041 |
| thorough 1 | Opus 5.5, high | 5 (15) | 22.4 s | 10 | 2,431 | 31,183 | 10,920 | 410 | **27,401** | $0.142 |
| thorough 2 (after the search fix) | Opus 5.5, high | 7 (17) | 33.4 s | 14 | 3,913 | 57,052 | 9,599 | 435 | **28,832** | $0.167 |

Per request, quick 1 (weighted / output / cache read / cache write): 12,311 / 119 / 0 / 6,095 → 1,248 / 234 /
6,095 / 201 → 3,358 / 136 / 6,296 / 1,295 → 1,140 / 60 / 7,591 / 159 → 1,918 / 877 / 7,750 / 132 → 2,746 / 75 /
7,882 / 940. The 877-token output is the `consult_reply` call.

**Reading it.**
- **The fixed cost is the first request.** About 6.1k tokens (Claude Code's system prompt plus six tool definitions)
  go to the 1-hour cache: ≈ 12.3k weighted when cold, ≈ 5.5k when another session wrote the same prefix within the
  hour (quick 2 and thorough 2 read 3,599 tokens of it). S02's 18k fixed context came from the default tool set; the
  Lead's three tools keep it small.
- **Each later turn costs 1–5k weighted:** 0.1 × the cached context it re-reads, plus 2 × what it adds (file
  contents), plus its output.
- **Wall time is model time:** API time was ≥ 99% of the CLI's duration; container start and MCP setup are
  sub-second (S01).
- The CLI's stream-json `assistant` lines carry partial usage (output counted at message start). The ledger is the
  authority; `LeadResult.turns` is informational.

## 3. Budget recomputation (§6.3 tree budget, §9.10, D-122 units)

The toy repo is small, so the figures above are a floor. Scaling [ASSUMPTION]: a consult on a real repo reads 5–8×
more (more files, longer ones, more turns), which is ≈ 80–200k weighted tokens for a quick consult. CoS-side steps
(Q-reader, `cos.case`, tool-less `claude -p`) are another ≈ 20–50k [ASSUMPTION; measure when the step runner
lands].

**Proposed (D-TBD-harness-4):**
- **Case tree: 400k weighted tokens.** This is the CoS session's `budget_tokens` at case open.
- **Consult child: ≤ ≈ 200k**, from the existing 0.5 × remaining rule, unchanged. This is 7–12× the measured toy
  consult and covers the scaled estimate with headroom.
- **USD:** the $1.50 case-tree figure stays for API-key routes (D-104). At list price the measured consults cost
  $0.04–0.17, so $1.50 was never the binding constraint on the subscription.

## 4. Still open

- **Rewritten-request acceptance (D-54 item 3, S01 §4 item 2):** the M0 proxy passes headers and body through
  unchanged (D-122 deferred rewriting), so whether the API accepts the request with `metadata` dropped and the beta
  list narrowed is still [UNVERIFIED]. Test it when the rewriting lands (P2).
- **Real-repo calibration:** rerun on the first real Lead repo (M2/M3) and replace the 5–8× scaling assumption.
- **`5h` plan window:** not seen yet (S02 open item).
- **VPS path:** the `sbrain-agent` user launcher is written but untested; rootless Docker and the network shape on
  Linux (`--add-host host.docker.internal:host-gateway`, services bound to the bridge) are part of R5's VPS remainder.
- **Citation verification:** code citations are trusted as given until the M2 mirror check (§5.3).
