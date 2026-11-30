# system/

The deploy-owned system repo (`/srv/sbrain/system` in production; ORGANIZATION.md §4.1, D-08). It holds agent
definitions, policy, interaction modes and model routes as data. It is loaded into the database on deploy
(`agents.def` + `def_sha`) and is read-only to every service: **no reasoning process has a write path to anything
here**. Changes go through review like code.

| Path | What | Spec |
|---|---|---|
| `agents/<id>.md` | YAML frontmatter + charter, one file per persistent agent | §4.1, §4.2 |
| `policy/floors.yaml` | hard floors that no grant overrides; Telegram domain ceiling | §9.1, D-60 |
| `policy/roles.yaml` | Rule-of-Two role profiles (A/B/C), CI-linted | §4.2, D-20 |
| `modes/<id>.md` | interaction mode cards with machine-checkable parts | §5.7, D-13 |
| `models.yaml` | route → primary, fallback, effort, max_tokens, allowed_domains; per-domain provider allowlist | §12 |

Not yet here: `routing.yaml` (§7.5), the P2 execution-mode files (`engine/claude/modes/<mode>.json` profiles and `policy/modes.yaml`, §10.2, D-88/D-89; distinct from the interaction modes in `modes/`), notify rules, style and owner cards (they live in the knowledge repo).
Everything in this directory is a **skeleton**: values marked `[ASSUMPTION]` or `TODO` are placeholders until
the loader (ROADMAP.md §15.3 item 2) and its schema validation exist. Synthetic data only (AGENTS.md).
