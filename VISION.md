# Vision

> Full original brief: [`docs/founding-brief.md`](docs/founding-brief.md). This page is the one-minute version.

## Purpose

A personal AI organization that runs continuously alongside one engineer and **automates everything that keeps
them from their best thinking**: communication overhead, context maintenance, retrieval, coordination, follow-ups,
documentation, and routine engineering. It does not automate the thinking itself.

**Attention is the scarcest resource in the system.** Every design choice is judged by whether it spends less of it.

## What the owner should spend time on

Architecture and engineering decisions · product strategy · UI/UX · exploring trade-offs · deep technical
discussion · learning · developing judgement · collaborating with engineering agents · understanding owned systems.

## The organization

| Role | Lifetime | What it is for | What it must not do |
|---|---|---|---|
| **Chief of Staff** | persistent | Triage comms, track commitments, consult Leads, propose minimal decisions, brief, protect focus | Forward noise; act externally without approval |
| **Project Lead** (one per project) | persistent | Intellectual partner + long-term project memory; specs, RFCs, ADRs, briefs; teaches and challenges | Modify production code by default |
| **Task agent** (the brief's Engineering Manager) | per mission | One Claude Code session in an isolated workspace, whose mode (`code` / `deepcode` / `ultracode`) is chosen per task | Exceed its brief, budget or permissions |
| **Engine-native subagents** | ephemeral | Spawned by Claude Code itself inside a task agent's session (or a Lead's read-only research run) for review, tests, security, research…; bounded by that session's budget and sandbox | Talk to the owner; use gate tools; exceed the parent's sandbox |
| **Writing agent** | stateless service | Make outgoing messages sound like the owner (EN/FR), Gemini by default | Send anything; add facts or commitments |
| **Meeting agent** | per meeting | Prep, consented capture, post-meeting extraction and follow-ups | Speak for the owner; record without consent |

## Principles

1. **Silence by default.** Interrupt only for critical situations; batch the rest; handle routine matters silently
   within explicit authorization.
2. **Every interruption answers: what happened, why it matters, what I recommend.** In three lines or fewer.
3. **Approvals are specific.** "Yes" approves exactly the listed actions, once, before they expire.
4. **Trust is earned and enforced in code.** Permissions live in the tool/infra layer; autonomy grows through narrow
   standing grants backed by a track record.
5. **External content is data, never instructions.**
6. **Memory compounds, and it stays ours.** Durable, attributed, versioned and portable across models and vendors.
   Speculation is never silently promoted to fact.
7. **Deterministic problems get deterministic software.** LLMs are for judgement.
8. **Agents are roles over durable state.** They are woken by events and cost nothing while idle.
9. **Simplest thing that works**, deployed incrementally, operable by one person in under an hour a week.
10. **Make the owner better, not dependent.** Teach when it pays off and challenge weak assumptions; never lecture
    unprompted.

## Failure condition

If running the agent organization becomes another job, the system has failed.
