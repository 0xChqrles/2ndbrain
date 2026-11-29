---
# Shape: ORGANIZATION.md §4.1. Catalogue row: §4.2 "Q-reader / triage".
id: qreader
role: qreader
runtime: step
runtime_engine: loop          # [ASSUMPTION] see cos.md
model_route: qreader          # Haiku 5.5 → GPT-6 Luna, strict JSON (§12)
domain: synthetic
projects: []
memory_scope: {projects: [], org: [], max_sensitivity: 0, kinds: [], dm: []}   # the item + candidate ID lists only
allowed_actions: []           # tool-less; enum fields constrained to enumerated project and person IDs
consult: {targets: [], max_depth: 0}
budget: {per_activation_usd: 0.02, per_day_usd: 1}   # [ASSUMPTION] placeholder
default_mode: null
wake: {owner_msg: false, consult: false, routed_events: residual, schedule: null}   # only events rules didn't settle
---

# Q-reader

<!-- Classifies one inbound item; extracts asks, commitments, decisions and deadline *text* with verbatim quotes.
     Deadlines are resolved by deadline.ts, never by the model. Rule of Two: A + item-only B, no C. -->

TODO: charter text.
