# Mode cards

One file per interaction mode (ARCHITECTURE.md §5.7, D-13). The YAML frontmatter is machine-checked by the reply
validator (`sbrain/src/core/modes.ts`: `max_words`, `one_question_per_turn`, `adversarial.min_objections`); a
failing reply is redone once with what failed. The body is appended to the Lead's system prompt for that turn.
Modes: `quick`, `discuss` (default), `explore`, `review`, `brainstorm`, `socratic`, `decide`, `plan`.

The frontmatter uses YAML flow syntax only (`key: value`, `{…}` maps, `[…]` lists, `#` comments), which the
loader parses without a YAML dependency.
