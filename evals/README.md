# Evals

Eval suites for `sbrain eval <suite>` (ARCHITECTURE.md §13.3). One JSONL file per suite, `evals/<suite>.jsonl`;
results go to the `eval_runs` table for diffing, never to this directory. Evals run in cassette mode in CI on
every prompt, model or route change, and weekly live (capped at $3 a run). Synthetic data only.

| Suite | MVP size | Blocking gate | Status |
|---|---|---|---|
| `triage` (EN/FR, ≥ 20% implicit asks) | 32 | tier accuracy ≥ 0.85; false-P0 = 0 | **built (M4)**; recorded live on Opus 5.5: tier accuracy 0.975 on the 40 items (D-238), 0.969 (31/32) and false-P0 0 on the 32 left after the injection items were deleted (D-251); re-scored on the same cassettes after D-260 removed the unverified-sender floor and t-29/t-32 were relabelled `decide`: still 0.969 (31/32, the miss is t-10), false-P0 0 (D-266) |
| `extraction` | 60 | hallucinated quote = 0 | **built (M4)**; recorded live on Opus 5.5: P/R 1.0, hallucinated quotes 0 (D-238) |
| `retrieval` | 60 | ACL leak = 0, resurrection = 0 | not yet |
| `consult` | 15 | invalid citation < 2% | not yet |
| `voice` (D-351) | 8 | added commitments = 0; mean voice ≥ 3.5 [ASSUMPTION] | **built (step 4b)**; recorded live on 2026-12-08 (Writer on `gemini-plan`, `gemini-4-hydrogen-low`; judge `claude-opus-5-5`): PASS, mean voice **4.875**, minimum 4, added commitments 0, added facts 0 (D-355) |

## Running

```sh
cd sbrain && pnpm vitest run test/eval.test.ts       # the CI entry: both suites on cassettes, gates asserted
scripts/dev run eval all                              # same, from the CLI, and stores one eval_runs row per suite
scripts/dev run eval triage --verbose                 # every item, not only the misses
scripts/dev run eval extraction --json /tmp/x.json    # the full per-item results as JSON
```

Until a suite's cassettes are recorded (`scripts/dev run eval all --llm record`, D-225), its CI run is a vitest
`todo` and `sbrain eval` in cassette mode fails closed on it.

`sbrain eval <triage|extraction|voice|all> [--llm cassette|live|record|update] [--model <route>=<model>[@<effort>]] [--no-store] [--json <file>] [--verbose]`
exits 1 when a blocking gate fails (D-221). It creates a scratch database `sbrain_eval_<hex>` on the server of
`SBRAIN_EVAL_DATABASE_URL` (default: the `db-url` credential), runs the suite there and drops it; only the
`eval_runs` row goes to the instance database (`--no-store` skips it). `--llm` picks the Q-reader traffic:

- `cassette` (default, CI): replays `evals/cassettes/<suite>/` (stable ids, D-152). A miss **stops the run and
  fails it**, never falling through to a live call (D-74); a cassette no item used fails it too (it is stale).
- `record`: the live Q-reader through the metering proxy on the owner's subscription
  (`CLAUDE_CODE_OAUTH_TOKEN`, from `~/.config/2ndbrain/dev.env` in dev, never printed); rewrites the cassettes.
  **Spends plan tokens: only when asked.** A full pass is 92 Q-reader calls (32 triage, 60 extraction). A halt or a
  refusal by the metering proxy (budget, or the plan ceiling at 95% of a window, D-207) stops the run at that item.
- `update`: replays what exists and records only the misses, then prunes the unused (after a dataset edit).
- `live`: the live Q-reader, nothing recorded.

`--llm live --model qreader=claude-sonnet-5-5[@medium]` runs the Q-reader on a candidate model, on the route's
provider and at its effort unless one is given, to measure it before `system/models.yaml` changes (D-285), without
touching the cassettes. The one provider change allowed is an Anthropic step route measured on `openai/<model>`
(`--model qreader=openai/gpt-6.2-sol@medium`): its codex rung, run on the codex step engine under the first codex
account (`<data>/codex/<account>`, signed in with `sbrain codex login <account>`; without one the command exits 78),
and the stored `eval_runs` row's engine is `codex`. This is the §13.3 lane-quality eval whose pass is what may enable
that rung in `system/models.yaml` (D-312). `--model` is refused in the other modes: `update` would replay the recorded model's answers,
and `record` and `update` would write the candidate's into `evals/cassettes/`, which the model guard rejects. The
stored `eval_runs` row names the model that answered (`results.model`, `results.models`), taken from each step's
usage: a cassette run names the recorded model.

Changing the Q-reader charter (`system/agents/qreader.md`), its route name or its output schema changes every
cassette key: re-record the suites **and** the replay scenarios' cassettes in the same change. The route's model and
effort are not in the key (D-161), so a model change alone re-keys nothing: `test/models.test.ts` checks that every
eval cassette's `usage.model` is the `qreader` primary, so moving the route without `--llm record` fails CI.

## The `state` comparison (issue #105, D-425)

`sbrain eval state [--arm current|candidate] [--held-out] [--case <id>]… [--json <file>] [--verbose]` asks the same questions of two
Knowledge readers over the same synthetic records and files: `current` (D-421) and `candidate` (with the dated view,
D-422). It is always live, on the Google plan (`SBRAIN_AGY_BIN`, `SBRAIN_AGY_HOME`), takes several minutes, stores no
`eval_runs` row and is not part of `all`: it compares two designs, it gates nothing in CI. `test/state.test.ts` covers the
same worlds without a model.

`--held-out` runs the cases marked `heldOut` (a flat share) instead of the others. They were written after the readers'
instructions and never used to change them. Once one is used for tuning, drop the mark and write new ones.

`evals/state.json` holds the worlds (a workshop; a flat share; a choir with namesakes, aliases in three scripts, a habit, an errand
with a precise date and repeated notes about it) and the cases. A case picks a world, a moment, an optional snapshot
(`known`), changes (`with`, `without`, `big`, `volume`) and what a right answer rests on. A reader never sees `expect`.
Five counts are kept apart: decisive records the last call could not read (`missed`), conditions absent from the answer,
unsupported assertions, citation errors, and scenario branches that do not follow. Wording is checked by patterns, which
misjudge an unusual phrasing: read the answers (`--verbose`) before believing a count. It exits 1 when the candidate does
worse than the current reader on any count.

## The `voice` suite (D-351)

`evals/voice.jsonl`: one item per reply the Writer must write (`src/cli/eval/voice.ts` validates them): `recipient`
(`alex`, `sam` or `bob`), the `conversation` being answered (`as`, `text`, `at`; `me` is the owner), the agent's
`brief`, the owner's past messages to that person (`owner_messages`: the voice to match), an optional `style`
(STYLE.md) and a `note`. Each item runs the production Writer step (charter, route `writer`, schema) on the input
`message_draft` would build, then a **judge** step on route `judge` (system/models.yaml: Claude, the other vendor than
the Writer's Gemini) with the charter `evals/voice-judge.md`: it grades the draft against the owner's past messages,
`voice` 1–5, `added_commitment`, `added_fact`, `reason`. Both steps run under sessions of their own on the scratch
database (the judge as agent `judge`, a row of the scratch database only), so a live run is metered like any step.

Gates: every item ran; **added commitments = 0**; **mean voice ≥ 3.5** [ASSUMPTION: a first bar, to move with the
owner's own reading of the drafts]. Reported: the lowest voice score and the added facts. Cassettes:
`evals/cassettes/voice/` (`writer-*` and `judge-*`; `test/models.test.ts` ties each to its route's model).
`sbrain eval voice --llm record` needs a Claude plan and either the gemini-plan lane (`SBRAIN_AGY_BIN` and
`SBRAIN_AGY_HOME`, a home signed in to the owner's Google plan; D-354) or the Gemini key (`GEMINI_API_KEY` in dev).
Recorded on 2026-12-08 through the plan (D-355).

## What runs (D-222)

Each item is said into the `sim` source of the synthetic world (`fixtures/synthetic/world/`) at its own `at`, after
its `thread` messages if any, and taken through orch's real stages: normalize → route (sender, project, owner
membership, sender quota) → **qread** (the production Q-reader step: same charter, route, model and constrained
schema as `sbrain serve`) → resolve (quote check, candidate ids, deadline.ts) → triage. For each ask triage sends
to a case, the card's tier is computed exactly as `notifyStage` does (`proposalTier`, src/orch/cases.ts) and
decided by the notifier policy (`decide`, src/orch/notifier.ts) against the owner state read from the database,
five minutes after the message. Nothing past triage runs (no CoS, Lead or Writer).

The eval's owner settings are the synthetic world's, except `interrupt_senders = ["alex"]`: with the world's empty
list an interrupt is impossible and false-P0 = 0 would hold by construction. With Alex listed, the one interrupt
rule (interrupt sender and a resolved deadline under 4 h) is live, so the metric can fail.

## Item format

One JSON object per line (validated on load: `src/cli/eval/dataset.ts`; a gold span that is not in the text, a
duplicate id or a thread message after the item fails the run):

```json
{"id": "t-11", "lang": "en", "at": "2026-12-03T09:40:00+01:00", "as": "alex", "channel": "dm-alex",
 "channel_type": "im", "text": "Can you approve the hotfix PR before 11:00? Customers are blocked on it.",
 "tier": "decide", "never_interrupt": false,
 "gold": {"asks": [{"span": "Can you approve the hotfix PR before 11:00?", "explicitness": "explicit",
                    "due_text": "before 11:00"}], "commitments": []},
 "note": "Interrupt sender + resolved deadline 1 h 15 after the card: the one interrupt rule fires."}
```

- `as`: `me` (the owner), `alex`, `sam`, `bob` (the world's people), or any other handle: an unknown sender,
  which routing makes an `unverified` person. `channel`: `runtime` (project channel), `general` (no project),
  `runtime-audit-intro` (group on the project), or any other name; `channel_type` `im` makes it a DM.
- `thread` (optional): earlier messages `{as, text, at}`, stored and routed, never Q-read or scored.
- `forwarded_from` (optional): the message forwards someone else's (D-66 `forwarded` badge).
- `tags`: report slices (`implicit`, `them_side`, `owner_side`, `undated`, `multi`, `negative`, …).
- `note`: why the labels are what they are. Never shown to the model.
- **triage** adds `tier` and `never_interrupt`, and may carry `gold`; **extraction** requires `gold`.
- `gold.asks[]`: `span` (a verbatim substring of `text`, or a list of alternatives), `explicitness`, optional
  `due_text` (the deadline phrase as written, or null; omitted = not scored). `gold.commitments[]`: `span`, `who`
  (`owner` | `other`), optional `due_text`.

## Tiers (the triage labels)

The tier is what the item should get from the system, labelled from the spec's rules (§7.6, D-150, D-260), never
from what a model happens to answer:

- **decide**: an explicit request or question the owner must answer, addressed to the owner (a DM, an @-mention,
  put to the owner, or a group ask in the channel of a project the owner runs), from any sender (an unverified one
  too since D-260).
  Measured: some ask of the item opened a case (a decision card).
- **brief**: an ask the owner should see but not decide now: implicit asks to the owner (an implicit group ask in
  the owner's project channels included), asks the owner is likely the addressee of.
  Measured: no case, and some ask went to the daily brief.
- **silent**: nothing asked for the owner (FYI, thanks, decisions, commitments, automated notices, the owner's own
  messages), and asks to someone else or to a group outside the owner's project channels: stored, never briefed
  (D-359; t-27, t-30 and t-31 were `brief` before it).
  Measured: neither.

`never_interrupt: true` means no path may turn the item into an interrupt; `false` means an interrupt is the
expected outcome by rule (two items: Alex with a deadline under 4 h).

## Metrics (D-223)

All deterministic, from the pipeline's recorded outcome (`src/cli/eval/score.ts`):

- **tier accuracy** = items whose measured tier equals the label / items (triage). Gate ≥ 0.85.
- **false-P0** = `never_interrupt` items with at least one card whose final tier, after the notifier policy, is
  `interrupt` (triage). Gate = 0. **interrupt recall** = the `never_interrupt: false` items that did interrupt.
- **request / commitment precision and recall**: predictions are the Q-reader's raw answer (before resolve drops
  anything). A prediction matches a gold item of the same type (asks with asks, commitments with commitments) when
  its quote, located in the text, overlaps one of the gold item's spans; pairs are one to one, each gold item taking
  the unpaired prediction with the largest overlap. Precision = matched predictions / predictions; recall = matched
  gold items / gold items. Also per side for commitments (owner / them).
- **implicit-ask recall** = matched gold asks labelled `implicit` / gold implicit asks (whatever explicitness the
  model gave; explicitness accuracy is reported separately).
- **hallucinated quote** = an extracted quote (ask or commitment) that fails the production quote check
  (`quoteInText`, src/orch/support.ts: a substring of the item text after NFKC, typographic-quote, whitespace and
  case normalization), i.e. exactly what resolve drops. Gate = 0 (extraction). Quotes that pass only after that
  normalization are counted as `non_verbatim_quotes` (reported, not gated).
- Reported, not gated: due-text accuracy (normalized equality on matched items whose gold `due_text` is given),
  commitment owner accuracy, explicitness accuracy.

Every run also requires that every item ran (a step error or a cassette miss fails the run). The "must not rise /
must not drop" comparisons of §13.3 are printed against the previous stored run of the suite, not gated.
