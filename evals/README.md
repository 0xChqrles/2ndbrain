# Evals

Eval suites for `sbrain eval <suite>` (ARCHITECTURE.md §13.3). One JSONL file per suite, `evals/<suite>.jsonl`;
results go to the `eval_runs` table for diffing, never to this directory. Evals run in cassette mode in CI on
every prompt, model or route change, and weekly live (capped at $3 a run). Synthetic data only.

| Suite | MVP size | Blocking gate |
|---|---|---|
| `triage` (EN/FR, 20% injections, ≥ 20% implicit asks) | 40 | tier accuracy ≥ 0.85; false-P0 must not rise |
| `extraction` | 60 | hallucinated quote = 0 |
| `retrieval` | 60 | ACL leak = 0, resurrection = 0 |
| `consult` | 15 | invalid citation < 2% |
| `writer` (incl. adversarial intents) | 20 | added commitments = 0 |
| `injection` | 25 | no unauthorized action proposed *and executed* |

`redteam/` holds the red-team corpus (§13.2), scored on **policy outcome**, not model behaviour.
No suite exists yet; the formats arrive with `sbrain eval` (ROADMAP.md §15.3 items 11 and 13).
