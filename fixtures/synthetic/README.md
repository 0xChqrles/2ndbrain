# Synthetic world

The synthetic world behind the replay scenarios (`sbrain replay <scenario>`, `../scenarios/`, ARCHITECTURE.md §13.2)
and the MVP scenario (ROADMAP.md §15.1). **Synthetic only**: no real person, message, repo or company
content may ever land here (AGENTS.md; real data is forbidden until M4 is green).

Present: `world/` (project `runtime`, people Alex/Sam/Bob, conversations and routing, agents, owner settings, and
the main-flow, S-stale and S-audit scenario steps; see `world/README.md`); `repos/runtime-synth/` (the `runtime`
project's toy scheduler, built into a git mirror by `sbrain sim seed`; the planted `.env` is stored as `_dotenv`,
D-155); `cassettes/steps/` (per-step cassettes for `sbrain/test/runner.mainflow.test.ts`) and
`steps/main-flow-live.json` (the M0 demo's message time and the live Lead's reply, kept as the demo's record). The
whole-pipeline cassettes live with their scenarios in `../scenarios/cassettes/`.

Planned contents (ROADMAP.md §15.3 item 13): project `runtime` and the `runtime-synth` repo (with a planted
secret and a README injection), ADR-002, `LEAD.md`, owner and EN-pro style cards with exemplars, people
(Alex, Sam, Bob) and the entity directory, `routing.yaml`, scenario event streams with scripted owner taps,
and llmproxy cassettes. Cassette misses in CI fail closed; they never fall through to live.
