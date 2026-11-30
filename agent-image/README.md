# agent-image

The in-container entry (`entry.ts`) for harness agents (Project Lead now, EMs from P2). It is a separate
workspace package because it has a different dependency set from `sbrain`: the Claude Agent SDK (pinned to the
matching Claude Code CLI) lives here and only here, and none of the host-side dependencies (`postgres`, the
gate) are reachable from it. The image itself (Dockerfile, pinned by digest) arrives with M0 spike (a).
