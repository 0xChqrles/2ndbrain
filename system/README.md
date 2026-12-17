# system/

The system directory (`SBRAIN_SYSTEM_DIR`, the app checkout's `system/` in production; ORGANIZATION.md §4.1). It holds
agent definitions, interaction modes and model routes as data. `sbrain serve` loads the agent definitions into the
database at boot (`agents.def` + `def_sha`; `src/orch/agents.ts`, D-275), so an edit applies after a restart. Any agent
may edit any definition, including its own, through a normal commit; the owner sees the diff (D-239 withdraws D-08).

| Path | What | Spec |
|---|---|---|
| `agents/<id>.md` | YAML frontmatter + charter, one file per agent; the file name is the id with `:` as `-` (`pl-template.md` is the one Project Lead definition, `pl:<project>`); a definition's body is its charter | §4.1, §4.2 |
| `prompts/<name>.md` | owner messages code posts, comments left out: `project-bootstrap.md`, the first message of `sbrain project bootstrap <project>` | §4.2 |
| `modes/<id>.md` | interaction mode cards with machine-checkable parts | §5.7, D-13 |
| `models.yaml` | route → primary model, effort (or Gemini thinking), retry model, lane ladder; read by `sbrain/src/runner/models.ts`, serve stops on a bad file (D-285) | §12 |

Not yet here: `routing.yaml` (§7.5), the P2 execution-mode files (`engine/claude/modes/<mode>.json` profiles and `policy/modes.yaml`, §10.2, D-88/D-89; distinct from the interaction modes in `modes/`), notify rules, style and owner cards (they live in the knowledge repo).
`policy/floors.yaml` and `policy/roles.yaml` (hard floors, the Telegram domain ceiling, Rule-of-Two role profiles) were
deleted in step 2: nothing loaded them, and spec v2 withdrew what they described (D-239, D-256).
The agent definitions are validated by the loader's schema (`src/core/agents.ts`); elsewhere, values marked
`[ASSUMPTION]` or `TODO` are placeholders. The step charters' text (qreader, writer, recap) keys their recorded
cassettes: edit their frontmatter freely, their body only with a re-recording. No real personal data here: this
repository is public (AGENTS.md).
