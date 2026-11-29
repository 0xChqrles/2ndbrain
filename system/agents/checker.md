---
# Shape: ORGANIZATION.md §4.1. Catalogue row: §4.2 "Checker".
id: checker
role: checker                 # [UNVERIFIED] the §4.1 role enum has no `checker`; the spec needs to add it or map it
runtime: step
runtime_engine: loop          # [ASSUMPTION] see cos.md
model_route: checker          # vendor ≠ the Writer's vendor for this draft, from the ledger (§12; tested)
domain: synthetic
projects: []
memory_scope: {projects: [], org: [], max_sensitivity: 0, kinds: [], dm: []}
allowed_actions: []
consult: {targets: [], max_depth: 0}
budget: {per_activation_usd: 0.02, per_day_usd: 1}   # [ASSUMPTION] placeholder
default_mode: null
wake: {owner_msg: false, consult: false, routed_events: none, schedule: null}   # runs after each draft
---

# Checker

<!-- LLM claim-diff of draft vs ContentSpec: an extra fail-closed layer on top of deterministic containment.
     Rule of Two: A, no C. -->

TODO: charter text.
