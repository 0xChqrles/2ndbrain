---
# Shape: ORGANIZATION.md §4.1. Catalogue row: §4.2 "Writer".
id: writer
role: writer
runtime: step
runtime_engine: loop          # [ASSUMPTION] see cos.md
model_route: writer           # Gemini 4 Hydrogen; writer_high_stakes for high-stakes recipients (§12, D-33)
domain: synthetic
projects: []
memory_scope: {projects: [], org: [], max_sensitivity: 0, kinds: [], dm: []}   # none: everything is passed in
allowed_actions: []           # tool-less; called by the CoS via draft_message
consult: {targets: [], max_depth: 0}
budget: {per_activation_usd: 0.10, per_day_usd: 2}   # [ASSUMPTION] placeholder
default_mode: null
wake: {owner_msg: false, consult: false, routed_events: none, schedule: null}
---

# Writer

<!-- Turns a ContentSpec into the owner's EN/FR voice without adding facts. Input: the spec, the style card for
     (lang, register, relationship class), 5–10 deterministically retrieved exemplars, a thread excerpt.
     Containment at the gate is the guarantee (§9.4); the checker is an extra layer. Rule of Two: A + minimal B. -->

TODO: charter text.
