// entry.ts: the process Claude Code runs under inside a sbrain-agent container (--network none, read-only rootfs).
// Contract (ARCHITECTURE.md §3.6): a RunSpec JSON on stdin, a RunResult JSON on stdout; the only reachable
// endpoints are gate-agent.sock and llm.sock in the bind-mounted /run/sbrain/agent/ directory, reached through an
// in-container loopback relay (D-05). This package has its own dependency set: the Claude Agent SDK lands here,
// pinned to the matching Claude Code CLI, and nowhere else (§2.2).
//
// Stub: logs and exits until M0 spike (a)/(c) settle the container design (ROADMAP.md §15.5).

process.stderr.write(`${JSON.stringify({ t: new Date().toISOString(), level: 'warn', unit: 'agent', msg: 'not implemented' })}\n`);
process.exitCode = 0;
