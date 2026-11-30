# Synthetic world

Fixtures for the replay harness (`sbrain replay fixtures/<scenario>.jsonl --llm cassette|live`, ARCHITECTURE.md
§13.2) and the MVP scenario (ROADMAP.md §15.1). **Synthetic only**: no real person, message, repo or company
content may ever land here (AGENTS.md; real data is forbidden until M4 is green).

Present: `world/` (project `runtime`, people Alex/Sam/Bob, conversations and routing, agents, owner settings, and
the main-flow, S-stale and S-audit scenario steps; see `world/README.md`).

Planned contents (ROADMAP.md §15.3 item 13): project `runtime` and the `runtime-synth` repo (with a planted
secret and a README injection), ADR-002, `LEAD.md`, owner and EN-pro style cards with exemplars, people
(Alex, Sam, Bob) and the entity directory, `routing.yaml`, scenario event streams with scripted owner taps,
and llmproxy cassettes. Cassette misses in CI fail closed; they never fall through to live.
