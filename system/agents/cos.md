---
# Shape: ORGANIZATION.md §4.1. Catalogue row: §4.2 "Chief of Staff".
id: cos
role: cos
runtime: step                 # MVP: two steps, cos.case and cos.chat (D-52); loop from P1
runtime_engine: loop          # [ASSUMPTION] step and loop agents both run on our engine in sbrain-runner (§5.1)
model_route: cos              # Sonnet 5.5 → Gemini 4 Carbon; Opus 5.5 on rule-triggered multi-party cases (§12)
domain: synthetic
projects: ["*"]               # its whole domain, per the grant rule in §8.7
memory_scope: {projects: ["*"], org: [people], max_sensitivity: 2, kinds: null, dm: []}   # dm:* only by explicit grant
allowed_actions: [chat.send, github.issue.create, commitment.record, memory.propose, consult.request]   # MVP main flow (§15.1); C only via owner approval
consult: {targets: ["pl:*"], max_depth: 1}   # in the MVP orch drives the rule-based consult (§15.1 step 4)
budget: {per_activation_usd: 0.50, per_day_usd: 5}   # [ASSUMPTION] placeholder; case-tree cap is $1.50 (§15.4)
default_mode: discuss
wake: {owner_msg: true, consult: false, routed_events: true, schedule: brief}   # [ASSUMPTION] brief cron key TBD
---

# Chief of Staff

<!-- Charter skeleton (§4.2): understand the situation, consult Leads before asking the owner, build proposals,
     track commitments on both sides, write briefs, triage owner chat. Rule of Two: A + B, C only via approval. -->

TODO: charter text.
