# 2ndbrain

**A self-hosted, efficiency-first Personal Agent OS.** Run your own small AI organization on a VPS:

- a **Chief of Staff** that reads everything that comes in, protects your attention and acts on your behalf;
- a **Lead Pro** for your working life and a **Lead Perso** for your personal life;
- a persistent **Project Lead** per project that acts as a thinking partner and long-term project memory;
- **missions** that run Claude Code or Codex sessions in `code`, `deepcode` or `ultracode` mode to do the work, from
  a PR to an errand;
- a **Writing agent** that drafts in your voice.

Agents act on every channel with every tool you have, without asking, unless you set a rule. Every external effect
happens exactly once, and one command stops everything.

[![ci](https://github.com/0xChqrles/2ndbrain/actions/workflows/ci.yml/badge.svg)](https://github.com/0xChqrles/2ndbrain/actions/workflows/ci.yml)
![status](https://img.shields.io/badge/status-pre--alpha-orange)
[![license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

> **Status: pre-alpha.** The MVP (M0–M4) is built; spec v2 (efficiency first) followed, and its first build step,
> "Unblock" (`ROADMAP.md` §16 step 2), triages real Slack and Telegram messages, sends from the owner's accounts, and
> runs the CoS, Lead Pro, Lead Perso and the Project Leads as Claude Code sessions with full tools. Step 4, the engine
> pool, runs work across two Claude plans, a Console key, Codex and a paid Gemini key. Next: fresh sessions built from
> shared memory (issue #83), while the real VPS is set up. See [`STATUS.md`](STATUS.md).

## Why another personal agent?

OpenClaw and Hermes Agent proved how much people want an always-on personal agent. 2ndbrain keeps the part none of
them has, the **brain**, and reuses the best **hands** ([stack research](docs/research/stack-pivot.md)):

| | 2ndbrain |
|---|---|
| **Attention first** | Silence by default. Notifications fit in 3 lines. Decisions are batched into windows; a daily brief; the system tells you what it did, not what it might do |
| **Commitments both ways** | Every ask to you and every promise to you is extracted, dated and followed up, on every channel |
| **Exactly once** | Every message, email or purchase goes through an idempotent outbox: a crash never sends twice or buys twice |
| **Memory you own** | Postgres plus git: typed claims (fact, preference, assumption, decision) with provenance and time, hybrid search, portable export |
| **Every subscription** | Two Claude plans, a ChatGPT plan, API keys: pooled and routed by headroom, inside each vendor's terms |
| **Claude Code as the engine** | Leads and missions run the unmodified Claude Code (or Codex) with full tools on **your own subscription** |

**Bring your own accounts.** Each person runs their own instance with their own Claude subscription (signed in to
the unmodified Claude Code binary), their own Telegram bot and their own sources. Nothing is hosted for you.

## Read in this order

| Doc | What it answers |
|---|---|
| [`VISION.md`](VISION.md) | Why this exists, the roles, the principles (1 page) |
| [`STATUS.md`](STATUS.md) | Where we are, what's next, what's blocked on the owner |
| [`ARCHITECTURE.md`](ARCHITECTURE.md) | How it works: stack, processes, runtime, ingestion, execution plane, models, ops (§1–3, 5, 7, 10, 12, 13) |
| [`ORGANIZATION.md`](ORGANIZATION.md) | The agents: catalogue, lifecycles, tools, inter-agent protocol (§4, 6) |
| [`MEMORY.md`](MEMORY.md) | Organizational memory: schema, epistemic status, provenance, time, scope, retrieval (§8) |
| [`ACTIONS.md`](ACTIONS.md) | Actions and the outbox, the hands (channels, email, web, credentials, payments), owner rules, kill switch, budgets, accepted risks (§9, 14) |
| [`INTERFACE.md`](INTERFACE.md) | Cockpit surfaces, notification object and policy, attention settings, briefs (§11) |
| [`ROADMAP.md`](ROADMAP.md) | The MVP as built (M0–M4), the ordered steps after it, the risk register (§15–17) |
| [`DECISIONS.md`](DECISIONS.md) | Decision log D-01…, traceability to the brief, questions for the owner (§18–19) |
| [`REQUIREMENTS.md`](REQUIREMENTS.md) | Requirement-ID registry (CoS-1, SEC-2, …) derived from the brief |
| [`RESEARCH.md`](RESEARCH.md) | Research index, Hermes vs OpenClaw comparison, reuse/reject tables |
| [`docs/founding-brief.md`](docs/founding-brief.md) | The original founding brief (employer name redacted); **wins on any conflict** |
| [`docs/research/`](docs/research/) | Eleven evidence-tagged research reports (the three most decision-critical independently fact-checked; `ultracode-execution.md` carries its own adversarial-review addendum), plus `DIGEST.md` |
| [`docs/spikes/`](docs/spikes/) | Spike reports (S01: harness container topology and the observed Claude Code request inventory) |
| [`docs/design-history/`](docs/design-history/) | The four competing proposals, the judge panel, the review log |

## The design in one breath

One TypeScript service (`sbrain`) on one Postgres, plus Claude Code sessions:

- the `sbrain` service triages every message that comes in, keeps the memory, runs the outbox and the cockpit;
- Claude Code sessions (the CoS, the Leads, missions) run on the host with every tool, the owner's settings and
  sbrain's MCP tools, each Lead in its own writable worktree (D-242, D-273);
- agents are definitions plus rows, woken by events, the heartbeat or the owner, with context assembled per activation;
- every message or action in the owner's name is a typed action that goes through the outbox with an idempotency
  key: it runs at once, exactly once even across a crash, unless the owner asked to see it first (D-241);
- `/halt` stops everything within a second, even with the database down;
- the core product is the *interruption decision*: what reaches the owner, when, and in what smallest form.

## Development

Contributions are welcome: see [`CONTRIBUTING.md`](CONTRIBUTING.md). Report vulnerabilities privately ([`.github/SECURITY.md`](.github/SECURITY.md)).


The code targets **Node 24** (`.nvmrc`) and **pnpm 12** (pinned in `package.json` `packageManager`, via
corepack). Layout: `sbrain/` is the one binary (`sbrain <gate|llmproxy|orch|runner|cockpit|conn|…>`, source in
`sbrain/src/<unit>/`, shared code in `sbrain/src/core/`, SQL in `sbrain/migrations/`); `system/` holds deploy-owned agent, policy, mode and model config; `evals/`,
`fixtures/synthetic/` and `deploy/` (systemd units, `provision.sh`, `deploy.sh`, the Claude Code CLI pin in
`deploy/claude/`; how to run it on a VPS is in `deploy/README.md`) complete it. See `DECISIONS.md` D-86.

Run every check without installing Node 24 on the host:

```sh
docker run --rm -e COREPACK_ENABLE_DOWNLOAD_PROMPT=0 -v "$PWD":/w -w /w node:24-bookworm \
  sh -c 'corepack enable && pnpm install --ignore-scripts --frozen-lockfile && pnpm typecheck && pnpm lint && pnpm test && pnpm build'
```

With Node 24 installed: `corepack enable && pnpm install --frozen-lockfile && pnpm typecheck && pnpm test`.
Dependency scripts never run (`ignoreScripts` in `pnpm-workspace.yaml` and `.npmrc`). Versions are exact
pins, and pnpm resolves nothing published less than 14 days ago (`minimumReleaseAge`).

The migration test runs only when `SBRAIN_TEST_DATABASE_URL`
points at a throwaway PostgreSQL 18 database with pgvector (for example the `pgvector/pgvector:pg18` image on a
shared Docker network); otherwise it is skipped.

### Running it locally (`sbrain dev up`)

The whole system on one machine (macOS with OrbStack or Docker Desktop, or Linux), on the synthetic world. You need
Docker, a `claude` binary on `PATH` (the step runner and the agent sessions spawn it) and `~/.config/2ndbrain/dev.env` with at least
`CLAUDE_CODE_OAUTH_TOKEN` (`claude setup-token`) and `GEMINI_API_KEY`, and for the other lanes
`SBRAIN_CRED_CLAUDE_OAUTH_TOKEN_B` and `SBRAIN_CRED_ANTHROPIC_API_KEY` (any credential `<name>` is `SBRAIN_CRED_<NAME>`
in dev; D-288); add `TELEGRAM_BOT_TOKEN` and
`TELEGRAM_OWNER_ID` to get cards in Telegram. The file is read into the process env only and never printed.

```sh
scripts/dev up        # Postgres 18 + pgvector in Docker (reuses `sbrain-pg` on network `sbrain-dev`), database
                      # sbrain_dev, migrations, the synthetic world and its repo mirror, then
                      # `sbrain serve` in the foreground (Ctrl-C stops it)
scripts/dev run sim say --as alex --channel runtime "Could we support the new scheduling strategy by Friday? Need it for the demo." --dup
scripts/dev run trace <case id or prefix>   # what happened, in order, with tokens per step
scripts/dev run sim tail                    # what the sim chat.send executor sent (replies go out at once, D-241)
scripts/dev run replay all                  # the acceptance scenarios (fixtures/scenarios/) on cassettes, no model calls
scripts/dev run attach pl:runtime           # talk to the runtime Lead: Claude Code's TUI on your machine with full
                                            # tools, in the Lead's worktree (serve must be running; --mode socratic, --quick)
scripts/dev run project add 2ndbrain --repo 0xChqrles/2ndbrain   # a real repo: bare mirror + project + Lead pl:2ndbrain
                                            # (domain personal by default); then `attach pl:2ndbrain`, `project sync`
scripts/dev run cockpit pair                # a one-time link (10 min) to pair a phone or browser with the web cockpit
                                            # (http://localhost:8792; on a server, publish it with `tailscale serve`)
scripts/dev run brief                       # today's daily brief (--send builds and delivers it now)
scripts/dev run settings show               # attention settings: decision windows, quiet hours, interrupt senders, …
scripts/dev env       # the dev variables (no secrets), to run `sbrain` commands by hand
```

**Attention (M3).** Cards wait for a decision window (09:30, 13:30, 17:30 by default) unless their reply is due
sooner; `/focus 2h` in Telegram holds everything but rule-based interrupts and releases it as one stack;
quiet hours hold everything but system alerts; at most 3 interrupts a day. `scripts/dev run sim clock +3h30m`
fast-forwards the demo to the next window (since step 2 a reply goes out at once and the window brings a line saying
what was done; `sbrain settings set ask_actions '["*"]'` brings the cards back). `/pause` stops new autonomous work (pending cards stay approvable);
`/halt` stops everything, and `sbrain resume --confirm` brings interrupted cases back paused for you to restart.

**Web cockpit (M3).** `sbrain serve` also serves a phone-first cockpit on 127.0.0.1:8792: the inbox with
Approve/Reject, readable Lead conversations you can reply to, focus and halt controls, and web push. Pair a device
with `sbrain cockpit pair`, publish it on your tailnet with `tailscale serve --bg 8792`, set
`SBRAIN_COCKPIT_URL` to its https address, then add it to the iPhone home screen and enable notifications in
Controls. Its Knowledge section (issue #103) searches and browses memory down to the cited records,
shows history and the rebuild candidate, runs the recall inspector and takes your flags and corrections;
`sbrain cockpit web` serves the cockpit alone while serve is stopped (INTERFACE.md §11.1).

`attach` opens an owner session at the gate (metered by the proxy like any Lead run), starts Claude Code's TUI on the
host with every tool (`--permission-mode bypassPermissions`, your settings and skills) in the Lead's own worktree
(`<data>/worktrees/lead/<project>`, branch `lead/<project>`, kept across runs), and on `/exit` harvests the
conversation from Claude Code's transcript and closes the session. Every agent session works the same way (D-242,
D-273): a fresh config dir (the `sbrain` user on a VPS) asks Claude Code's first-run questions once. `--remote-control` is passed to Claude Code, which (2.1.332) ignores it
while the base URL is the metering proxy.

`scripts/dev` uses the `node` on `PATH` if it is Node 24; otherwise it downloads a pinned Node 24 once into
`~/.cache/sbrain/` and checks its SHA-256. `serve` runs on the host, not in a container: the agent sessions and the
step runner are host `claude` processes, run in dev as your user (D-154, D-273). Data lives in `~/.local/share/sbrain/dev` (the halt sentinel is
`halt/HALT` there, since `/run` isn't writable on macOS). The M0 demo run is written up in
[`docs/m0-demo.md`](docs/m0-demo.md).

## License

[MIT](LICENSE)
