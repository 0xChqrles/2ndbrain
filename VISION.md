# Vision

> Full original brief: [`docs/founding-brief.md`](docs/founding-brief.md), amended by the owner on 2026-12-04 (its
> addendum wins over its original text). This page is the one-minute version.

## Direction since 2026-12-23 (D-446)

**An always-on dev machine that knows its owner.** Sessions run on the VPS, the CLIs the owner already uses are the
interface, and sbrain gives every one of them three abilities: find a message, write in the owner's voice, send once.
The organization described below is frozen and will be removed if nobody misses it. The principles stay.

## Purpose

A personal AI organization that runs continuously alongside one person and **does everything that keeps them from
their best thinking**: communication, follow-ups, context, retrieval, coordination, documentation, routine
engineering, and the errands and admin of personal life. It does not do the thinking itself.

**Efficiency first.** Agents can do anything the owner can, on every channel, with every tool and every subscription
the owner has. Speed and capability come before caution (D-239).

**Attention is the scarcest resource in the system.** Every design choice is judged by whether it spends less of it.

## What the owner should spend time on

Architecture and engineering decisions · product strategy · UI/UX · exploring trade-offs · deep technical
discussion · learning · developing judgement · collaborating with engineering agents · understanding owned systems ·
the people and things that matter in their own life.

## The organization

| Role | Lifetime | What it is for |
|---|---|---|
| **Chief of Staff** | persistent | Sees everything that comes in; warns the owner only when it matters; organises, routes, follows up, briefs; acts on its own initiative; starts any Lead or mission |
| **Lead Pro** | persistent | The owner's working life outside projects: role, manager, colleagues, meetings, hiring, reviews, career |
| **Lead Perso** | persistent | Personal life: admin, purchases, family, health, travel, finances, home |
| **Project Lead** (one per project) | persistent | Intellectual partner and long-term memory of a project; specs, ADRs, docs, reviews, mission briefs |
| **Mission** | per task | One agent session with a brief, a mode (`code` / `deepcode` / `ultracode`) and a budget: code, research or an errand |
| **Writer** | stateless | Makes outgoing messages sound like the owner (EN/FR) without adding facts |

All agents share one memory; each has its own conversations and its own Telegram topic. The owner talks mostly to the
Leads; the CoS talks to the owner.

## Principles

1. **Silence by default.** Interrupt only for what matters; batch the rest; handle routine matters silently.
2. **Every interruption answers: what happened, why it matters, what I recommend (or what I did).** Three lines or
   fewer.
3. **Act, then report.** Agents act without asking; the owner's own rules ("ask me before X") are the only gate.
4. **Exactly once, always stoppable.** No message sent twice, no purchase made twice; one command stops everything.
5. **Use every lane, burn none.** All subscriptions are pooled and routed by headroom, inside each vendor's terms.
6. **Memory compounds, and it stays ours.** Durable, attributed, versioned and portable. Speculation is never silently
   promoted to fact.
7. **Deterministic problems get deterministic software.** LLMs are for judgement.
8. **Agents are roles over durable state.** They are woken by events and cost nothing while idle.
9. **Keep the brain, reuse the hands.** Build what nobody offers (triage, attention, memory, exactly-once); adopt the
   rest.
10. **Make the owner better, not dependent.** Teach when it pays off and challenge weak assumptions; never lecture
    unprompted.

## Failure condition

If running the agent organization becomes another job, the system has failed.
