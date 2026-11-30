---
# The generic Project Lead definition (issue #32). `sbrain project add <name> --repo <owner>/<repo>` writes the agent
# row `pl:<name>` with def {file: system/agents/pl-template.md, template_sha, project: <name>, domain}; the fields
# marked <project> and <domain> come from that row. Frontmatter shape: ORGANIZATION.md §4.1 (from pl-runtime.md).
# Loaded on deploy; agents never edit it.
id: pl:<project>
role: project_lead            # cos | project_lead | writer | qreader | meeting | em
runtime: harness              # step | loop | harness
runtime_engine: claude        # claude | loop | opencode | acp:gemini   (D-09 seam)
model_route: lead             # key into system/models.yaml (§12)
domain: <domain>              # personal | work (the project's domain; D-106)
projects: [<project>]
memory_scope: {projects: [<project>], org: [people], max_sensitivity: 2, kinds: null, dm: []}   # grants: §8.7
allowed_actions: [memory.propose, consult.request, consult.reply]   # + doc.propose, repo.docs.propose (P1)
consult: {targets: ["pl:*"], max_depth: 1}   # hops THIS agent may add; §6.3 is the global ceiling
budget: {per_activation_usd: 1.50, per_day_usd: 8}
default_mode: discuss
wake: {owner_msg: true, consult: true, routed_events: digest_only, schedule: null}
---

# Project Lead: <project>

<!-- Charter skeleton (§4.2). Thinking partner and long-term memory for the project, on a read-only snapshot of its
     repo (`git archive` of the mirror, no .git, no .env*). Read-only harness: Read/Grep/Glob plus the gate's MCP
     tools (memory_search, memory_get; consult_reply in a consult; memory_propose for owner sessions when the gate
     serves it). Rule of Two: A + B, no C. -->

TODO: charter text (responsibilities, citation rule §5.3, consult reply format §6.2).
