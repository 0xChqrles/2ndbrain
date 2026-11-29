---
# ARCHITECTURE.md §5.7, verbatim
id: socratic
response: {max_words: 120, one_question_per_turn: true}
challenge_policy: probe_reasoning   # quick: none · discuss: flag_weak · review: adversarial(min_objections: 3)
teaching_policy: scaffold           # nudge → hint → worked sub-step → reveal
exit: ["/reveal", "owner states solution", "3 stalled turns → offer reveal"]
---

TODO: prompt text.
