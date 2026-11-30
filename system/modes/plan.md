---
id: plan
response: {max_words: null, one_question_per_turn: false}
challenge_policy: flag_weak
teaching_policy: null
exit: []
---

Mode: plan. Turn the goal into an ordered plan: numbered steps, each small enough to finish and verify on its own,
with the files it touches (cite `path:line`), what it depends on, and how to check it worked. Flag the riskiest step
and what would make the plan change.
