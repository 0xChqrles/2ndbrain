# The synthetic world (`sbrain sim seed`)

The M0 demo world (ROADMAP.md §15.1 setup; issue #12). **Synthetic only**: invented people, project, firm and
messages. `sbrain sim seed` loads it (`src/orch/world.ts`); re-seeding updates entities in place and never
overwrites owner settings that are already set.

| File | What |
|---|---|
| `world.json` | the owner (`me`), project `runtime` (Lead `pl:runtime`, repo `test-org/runtime-synth`, stakeholder Alex), people Alex (PM, stakeholder), Sam (engineer), Bob (external auditor). Its agents are the system's definitions (`system/agents/`, loaded as `sbrain serve` loads them at boot) and the project's Lead `pl:runtime`, made from the Project Lead template like `sbrain project add` does |
| `routing.json` | conversations (`sim:runtime` → project runtime, `sim:general` → none, `sim:runtime-audit-intro` group → runtime) with their members, and sender identities → people (`sim_user:alex` → Alex). Unknown senders become `unverified` people when routed |
| `owner-settings.json` | time zone Europe/Paris, decision windows 09:30 / 13:30 / 17:30, no interrupt senders, mode normal |
| `scenarios/*.json` | the `sim say` steps of the main flow, S-stale and the S-audit analog (D-129), with what they must produce. `$main` / `$1` name the thread of an earlier step. The runnable acceptance scenarios (with taps, clock moves and checks) are `../../scenarios/*.json` (`sbrain replay`) |
| `files/` | files attached by scenarios (`sim say --file`) |

Routing lives on entities, not in a table: a conversation is a `channel` entity reached by the alias
`conversation:<key>` whose attrs carry `project_id` and `members` (and `scope`, as `sbrain route set` writes on real
conversations, D-261); a person is reached by sender aliases; a project's attrs carry its `lead` (the forced-consult
rule, ARCHITECTURE.md §7.8) and `stakeholders` (shown to the CoS; the forced consult no longer needs one, D-263).

The main flow by hand (with orch running inside `sbrain serve`):

```sh
sbrain sim seed
sbrain sim say --as alex --channel runtime --dup "Could we support the new scheduling strategy by Friday? Need it for the demo."
sbrain sim clock +3h      # fast-forward (dev only)
sbrain sim tail -f        # what the approved chat.send sent
```
