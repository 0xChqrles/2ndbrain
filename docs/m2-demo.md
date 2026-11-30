# M2 demo: a review-mode conversation with the Lead, captured into memory (S-chat)

- **Date:** 2026-11-30, about 23:47 Paris.
- **Where:** the owner's laptop (macOS, OrbStack), like M0 (D-157). `scripts/dev up` started `sbrain serve` on the
  dev database with only the Claude subscription token and the Gemini key loaded, and no Telegram bot token, so
  nothing reached the owner's phone (cards stay undelivered). Data is synthetic: the `runtime-synth` repo at
  `e2da6e273f1a`.
- **What ran:**

  ```sh
  printf '%s\n' "Review my plan: for the demo we make the new priority strategy the default scheduler strategy, and we never add new dependencies to the scheduler." \
    "OK. Decision: priority stays opt-in for the demo, round-robin remains the default. Also, never merge scheduler changes on Fridays." \
    "/done" | scripts/dev run chat pl:runtime --mode review
  ```

## What happened

1. **Two Lead turns.** Each was a fresh headless Claude Code activation in `sbrain-agent:dev`, with the owner tool set
   (Read/Grep/Glob, `memory_search`, `memory_get`, `memory_propose`) and the `review` mode card in the system prompt.
   - **First reply:** six numbered objections under `Objections:`, each grounded in `path:line`: the default changes
     every caller (`scheduler/index.ts:8`), ADR-002's "core does not change", the `strategyNames()` test that breaks,
     tie ordering within the same millisecond, no benchmark, and a demo that may show nothing if every job is
     priority 0. The validator passed it, so no redo.
   - **Second reply:** it caught a wrong premise in the owner's decision. The default is `fifo`, not round-robin
     (`scheduler/index.ts:8`). It then listed five more objections.
2. **`/done`.** The thread was closed and `thread.close` queued. Serve's orch ran the `recap` step and got four
   captures with quotes. The SQL function computed each origin from where its quotes are:

   | Capture | Status / origin | Card |
   |---|---|---|
   | decision: "For the demo the priority strategy stays opt-in and is not made the default" | proposed / owner | recap (Confirm all) |
   | directive: "Never merge scheduler changes on Fridays." | proposed / owner | own card (directives never bulk) |
   | correction: "the owner said round-robin remains the default, but the code's default is `fifo`…" | proposed / owner | own card |
   | question: "Does 'scheduler changes' in the no-Friday-merge rule include test-only or docs-only changes…?" | proposed / agent (quoted from the Lead) | own card |

   This made one recap row (`pending`) and four notifications (1 `recap`, 3 `claim`), all undelivered because the
   bot was off.
3. **Plan usage (ledger):** the two Lead turns took 5 requests and 34,814 weighted tokens (Sonnet 5.5, quick). The
   recap step took 1 request and 9,456 weighted tokens (Sonnet 5.5).

## Notes

- The correction capture has origin `owner`: its quote ("round-robin remains the default") is the owner's own
  words, but its text is the Lead's correction of them. It still needs its own tap (corrections never bulk-confirm),
  and its card shows the quote, so the owner sees what it rests on. A sharper rule (corrections need a quote of the
  corrected statement and the correcting one) is a candidate for the recap charter, not a safety issue.
- Not run live: `sbrain attach` (an interactive TTY; checked against a mock API, D-180), Remote Control (blocked,
  D-179, Q16), and delivery of the cards to Telegram (the cockpit path is covered by `test/recap.test.ts` against the
  Bot API mock).
