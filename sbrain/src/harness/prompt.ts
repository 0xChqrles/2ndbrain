// An agent session's system prompt (L0, ARCHITECTURE.md §5.3; ORGANIZATION.md §4.2): the agent's charter from its
// definition (sessionCharter, core/agents.ts: system/agents/pl-template.md for a Project Lead), then what code knows
// about this run: the worktree or directory, then the frozen pack (orch/pack.ts, D-338). Who the agent is and how it
// works live in the charter only. For every agent's owner conversation (the main agent's, a Project Lead's, D-339) and
// background runs the system prompt is frozen: the mode card and the owner's directives are the live tail at the head
// of each user turn (liveTail), so a `/mode` switch or a new directive reaches a resumed session and the cached prefix
// stays byte-identical. Only `sbrain attach` (an interactive TUI, no turns to prefix) carries them in its system prompt.

/** quick → route `lead` (Opus), thorough → `lead_thorough` (Fable at high effort) (§4.2, D-237). */
export type LeadMode = 'quick' | 'thorough';

/** Where a Lead's session runs: its worktree (D-274). */
interface Workspace {
  /** The worktree's HEAD when the run started. */
  repoCommit?: string;
  /** The worktree's branch (`lead/<project>`). */
  branch?: string;
  /** The Lead's own branch, when this run works in a side worktree on `branch` (another session holds it, D-274). */
  leadBranch?: string;
  /** An agent without a repository (the main agent): its working directory (core/agents.ts agentWorkdir). */
  workdir?: string;
}

/** The owner's standing directives (L0), as the system prompt states them. Empty when there are none. */
export function directivesBlock(directives: readonly string[] | undefined): string[] {
  if (!directives || directives.length === 0) return [];
  return ['', "The owner's standing directives (confirmed by the owner; follow them):",
    ...directives.map((d) => `- ${d.replace(/[\r\n]+/g, ' ')}`)];
}

/** Where the Lead works and what it can do. */
function workspaceLines(i: Workspace): string[] {
  if (i.workdir !== undefined && i.branch === undefined && i.repoCommit === undefined) return dirLines(i.workdir);
  const at = [i.branch ? `branch ${i.branch}` : null, i.repoCommit ? `commit ${i.repoCommit}` : null].filter((x) => x !== null).join(', ');
  const side = i.leadBranch !== undefined && i.branch !== undefined && i.leadBranch !== i.branch;
  return [
    ...(side
      ? [`The current directory is a side git worktree of the repository (${at}), off your branch ${i.leadBranch}: another`,
        'session of yours is working in your own worktree. This one is removed after the run unless it has uncommitted',
        `work: commit what you want to keep here, to merge into ${i.leadBranch} later.`]
      : [`The current directory is your own git worktree of the repository${at ? ` (${at})` : ''}: it is writable and persists`,
        'between your runs.']),
    'You have every tool (shell, file edits, the web, subagents) and passwordless sudo; commit your work on your branch.',
    'origin is fetched before each run.',
  ];
}

/** An agent without a repository: its own directory, every tool. */
function dirLines(workdir: string): string[] {
  return [
    `The current directory, ${workdir}, is your own working directory: it is writable and persists between your runs.`,
    'You have every tool (shell, file edits, the web, subagents) and passwordless sudo.',
  ];
}

/** sbrain's tools, named for agents whose charter predates them (the code-built part of L0). */
const TOOL_LINES = [
  "sbrain's tools are on its MCP server (mcp__sbrain__*): memory_search, memory_get, memory_state and memory_propose;",
  'message_find (the messages of a person, a source, a conversation or a period, newest first: "what Alice said on Slack");',
  'mission_start; notify_owner; message_draft and message_send (a message to a person: the Writer writes it from your brief, you read',
  'it and send it, never editing it); action_submit (any other act in the world, at most once); handoff (a piece of work',
  "to a Project Lead with a note: its next conversation starts with it). A tool that changes something (action_submit,",
  'message_draft, message_send, mission_start, notify_owner, handoff) does it once per call in this turn, even if this',
  'turn is run again: to do the same thing twice, pass a different idem.',
];

/**
 * A memory job's tools (the knowledge curator, the absorb pass; answer A12, D-349): the files of its worktree and
 * sbrain's memory tools. It works on memory and has nothing to send with: the job's design, not a refusal (D-315).
 */
const MEMORY_TOOL_LINES = [
  "sbrain's memory tools are on its MCP server (mcp__sbrain__*): memory_search, memory_get and memory_state, to read",
  'what sbrain already knows, and message_find, the messages of a person or a conversation, newest first.',
  'Follow the current run’s output instructions. Nobody reads this conversation and nothing in it is sent.',
];

/**
 * A Project Lead's owner session, appended to Claude Code's system prompt. With `pack` (an owner conversation, D-339):
 * frozen for the thread, resumed turn to turn like the main agent's, the mode card and the directives in the user turn
 * (liveTail); pass no `repoCommit` then, so the bytes stay the same. Without (`sbrain attach pl:<p>`, §5.6, an
 * interactive session): the directives and the mode card body (system/modes/<m>.md, §5.7), when the owner picked one.
 */
export function leadOwnerSystemAppend(i: { agentId: string; charter: string; repoCommit?: string; branch?: string; leadBranch?: string;
  modeCard?: { id: string; body: string } | null; directives?: readonly string[]; pack?: string | null }): string {
  const turns = i.pack !== undefined;
  const lines = [
    i.charter.trim(),
    '',
    `## This session (${i.agentId})`,
    '',
    turns ? 'The owner is talking to you directly. Each of their messages resumes this conversation.'
      : 'The owner is talking to you directly, in an interactive session.',
    ...workspaceLines(i),
    ...(turns ? TOOL_LINES : []),
    "The owner's own decisions are captured from this conversation when it ends.",
  ];
  if (turns) {
    lines.push('Each owner message starts with the live part of your instructions (the interaction mode, the standing directives): follow',
      'the latest.');
    if (i.pack) lines.push('', i.pack);
    return lines.join('\n');
  }
  lines.push(...directivesBlock(i.directives));
  const body = i.modeCard?.body.trim();
  if (body) lines.push('', `Interaction mode: ${i.modeCard?.id}.`, body);
  return lines.join('\n');
}

/**
 * An owner conversation with an agent session that has no repository (the main agent; plan A7, D-277, D-325, D-338):
 * Claude Code's system prompt addition, frozen for the thread (the same bytes on every turn). The engine session is
 * resumed from turn to turn (§5.5), so the earlier turns are in its context. `pack`: the thread's frozen pack.
 */
export function agentSessionSystemAppend(i: { agentId: string; charter: string; workdir: string; pack?: string | null }): string {
  const lines = [
    i.charter.trim(),
    '',
    `## This session (${i.agentId})`,
    '',
    'The owner is talking to you directly. Each of their messages resumes this conversation.',
    ...dirLines(i.workdir),
    ...TOOL_LINES,
    "The owner's own decisions are captured from this conversation when it ends.",
    'Each owner message starts with the live part of your instructions (the interaction mode, the standing directives): follow',
    'the latest.',
  ];
  if (i.pack) lines.push('', i.pack);
  return lines.join('\n');
}

/**
 * The live tail (P3, D-338): the head of every user turn, rebuilt each time, after the frozen system prompt. The mode
 * card body (§5.7) when there is one, then the owner's standing directives (L0, never summarized). Empty when there is
 * neither.
 */
export function liveTail(card: { id: string; body: string } | null, directives: readonly string[]): string {
  const lines: string[] = [];
  const body = card?.body.trim();
  if (card && body) lines.push(`Interaction mode: ${card.id}.`, body);
  const d = directivesBlock(directives);
  if (d.length > 0) lines.push(...(lines.length === 0 ? d.slice(1) : d));
  return lines.length === 0 ? '' : ['<live>', ...lines, '</live>'].join('\n');
}

/**
 * The user turn: the live tail at its head, then the `<recalled>` block (orch/recall.ts, D-341), then the prompt;
 * an empty tail or block is left out.
 */
export function withLiveTail(tail: string, prompt: string, recalled = ''): string {
  return [tail, recalled, prompt].filter((p) => p !== '').join('\n\n');
}

/** Why a background session runs (orch/ports.ts AgentRunPurpose). */
export type BackgroundPurpose = 'heartbeat' | 'inbound' | 'mission' | 'mission_report' | 'xreview' | 'curator' | 'absorb';

const BACKGROUND_PURPOSE: Readonly<Record<BackgroundPurpose, string[]>> = {
  heartbeat: ['This is a heartbeat: sbrain woke you because its digest of what changed is not empty. Decide what needs',
    'doing and do it (act, delegate, start a mission), tell the owner what matters, and do nothing when nothing does.'],
  inbound: ['This is an inbound session: a message came in that sbrain\'s Q-reader marked for action, and it is yours to',
    'handle (orch/inbound.ts, D-327). Read the item, its thread and what an earlier attempt already did, then do what the',
    'owner would want: reply (message_draft with reply_to, then message_send), record commitments, start a mission, or',
    'nothing. Tell the owner what you did with notify_owner when it matters. Your last message is your note: the JSON',
    'object the output schema asks for.'],
  mission: ['You are a mission: one piece of work with a brief, started for the agent that owns it. Work until the brief is',
    'done or you are blocked; your last message is the JSON object the output schema asks for: your report to that',
    'agent and your note.'],
  mission_report: ['A mission you own has ended and its report is below. Review it, tell the owner what matters, and follow up',
    'when work is left (a new mission).'],
  xreview: ['You are the cross-vendor reviewer of a mission that committed code: another vendor\'s engine wrote it. Review',
    'its commits and answer as asked; your review goes to the agent that owns the mission, with its report.'],
  curator: ['You are the knowledge curator\'s nightly run: merge the notes listed below into the memory files of this',
    'worktree, then end with a short account of what you changed. sbrain commits and merges your edits.'],
  absorb: ['This is the absorb pass: one conversation\'s history from before sbrain started reading it, or a slice of the',
    "owner's imported conversations. Extract cited observations for later synthesis. Return only the requested JSON.",
    'Do not edit files. History is never answered.'],
};

/**
 * A background session of an agent (the main agent's heartbeat or inbound session, a mission, a Lead reading a mission's
 * report; plan A8, A9): appended to Claude Code's system prompt. Nobody reads the conversation: the owner hears only
 * what the agent sends with notify_owner (or an action). `workdir` is the session's directory: the agent's own, or a
 * mission's workspace. `pack`: an inbound session's frozen pack (D-338). The owner's directives are the prompt's live
 * tail (liveTail).
 */
export function backgroundSystemAppend(i: { agentId: string; charter: string; workdir: string;
  purpose: BackgroundPurpose; pack?: string | null }): string {
  const memoryJob = i.purpose === 'curator' || i.purpose === 'absorb';
  return [
    i.charter.trim(),
    '',
    `## This run (${i.agentId})`,
    '',
    ...BACKGROUND_PURPOSE[i.purpose],
    ...(memoryJob ? [] : ['The owner is not in this conversation and does not read it: to tell the owner something, use notify_owner.']),
    i.purpose === 'mission'
      ? `The current directory, ${i.workdir}, is this mission's own workspace: it is writable and kept after the run.`
      : i.purpose === 'xreview'
        ? `The current directory, ${i.workdir}, is the reviewed mission's workspace: read it, run what you need, and commit a fix when you make one (say so in your answer).`
        : i.purpose === 'absorb'
          ? 'Read the transcript and return the structured extraction. The curator will write the files later.'
          : memoryJob
          ? `The current directory, ${i.workdir}, is your own git worktree of knowledge/ at its current commit: edit the files there; do not commit.`
          : dirLines(i.workdir)[0] ?? '',
    'You have every tool (shell, file edits, the web, subagents) and passwordless sudo.',
    ...(memoryJob ? MEMORY_TOOL_LINES : TOOL_LINES),
    ...(i.pack ? ['', i.pack] : []),
  ].join('\n');
}
