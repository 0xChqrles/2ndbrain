---
# Frontmatter shape: ORGANIZATION.md §4.1 (this example is the spec's own). Loaded on deploy; agents never edit it.
id: pl:runtime
role: project_lead            # cos | project_lead | writer | qreader | meeting | em   (em = task agent; engine-native subagents are not roles, D-87)
runtime: harness              # step | loop | harness
runtime_engine: claude        # claude | loop | opencode | acp:gemini   (D-09 seam)
model_route: lead             # key into system/models.yaml (§12)
domain: synthetic
projects: [runtime]
memory_scope: {projects: [runtime], org: [people], max_sensitivity: 2, kinds: null, dm: []}   # grants: §8.7
allowed_actions: [memory.propose, consult.request, consult.reply]   # + doc.propose, repo.docs.propose (P1); mission.propose (P2); research.request (P3)
consult: {targets: ["pl:*"], max_depth: 1}   # hops THIS agent may add; §6.3 is the global ceiling
budget: {per_activation_usd: 1.50, per_day_usd: 8}
default_mode: discuss
wake: {owner_msg: true, consult: true, routed_events: digest_only, schedule: null}
---

# Project Lead: runtime (synthetic)

<!-- Charter skeleton (§4.2). Thinking partner and long-term memory for the synthetic `runtime` project
     (`runtime-synth` repo, ROADMAP.md §15.1). Read-only harness: Read/Grep/Glob plus the gate's MCP tools
     (memory_search, memory_get, consult, consult_reply, memory_propose). Rule of Two: A + B, no C. -->

TODO: charter text (responsibilities, citation rule §5.3, consult reply format §6.2).
