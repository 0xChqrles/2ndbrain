---
# Shape: ORGANIZATION.md §4.1; catalogue row §4.2 "Checker". Not built: no step runs it yet. Loaded into `agents` at
# serve boot like every definition (orch/agents.ts).
id: checker
role: step
scope: null
runtime: step
runtime_engine: claude-cli    # [ASSUMPTION] another vendor than the Writer's draft (§4.2, §12)
model_route: checker
workdir: null
default_mode: null
wake: {owner_msg: false, consult: false, routed_events: none, heartbeat: false, schedule: []}   # after each draft
---

# Checker

<!-- LLM claim-diff of draft vs ContentSpec: its result is a warning or a redraft, never a refusal (§9.3). -->

TODO: charter text.
