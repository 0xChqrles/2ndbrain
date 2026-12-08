// A Lead session's system prompt (L0, ARCHITECTURE.md §5.3; ORGANIZATION.md §4.2 Project Lead, §6.2 ConsultReply):
// the agent's charter from its definition (sessionCharter, core/agents.ts: system/agents/pl-template.md for a Project
// Lead), then what code knows about this run: the worktree, the consult's reply format or the mode card, and the
// owner's directives. Who the agent is and how it works live in the charter only.

export type LeadMode = 'quick' | 'thorough';

export interface LeadPromptInput {
  agentId: string;
  /** The agent's charter (sessionCharter, core/agents.ts), first in the system prompt. */
  charter: string;
  /** L0 (§5.3): the owner's confirmed directives, always in the system prompt, never summarized. */
  directives?: readonly string[];
  question: string;
  mode: LeadMode;
  want?: string;
  why?: string;
  /** The worktree's HEAD when the run started; code citations are bound to it. */
  repoCommit?: string;
  /** The worktree's branch (`lead/<project>`). */
  branch?: string;
  /** The Lead's own branch, when this run works in a side worktree on `branch` (another session holds it, D-274). */
  leadBranch?: string;
  /** An agent without a repository (the main agent): its working directory (core/agents.ts agentWorkdir). */
  workdir?: string;
  /** Who asks (the consult's sender agent); default the Chief of Staff. */
  from?: string;
}

/** The owner's standing directives (L0), as the system prompt states them. Empty when there are none. */
export function directivesBlock(directives: readonly string[] | undefined): string[] {
  if (!directives || directives.length === 0) return [];
  return ['', "The owner's standing directives (confirmed by the owner; follow them):",
    ...directives.map((d) => `- ${d.replace(/[\r\n]+/g, ' ')}`)];
}

/** Where the Lead works and what it can do: the same lines for a consult and an owner session. */
function workspaceLines(i: Pick<LeadPromptInput, 'repoCommit' | 'branch' | 'leadBranch' | 'workdir'>): string[] {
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
  "sbrain's tools are on its MCP server (mcp__sbrain__*): memory_search, memory_get and memory_propose; consult_request",
  '(ask any agent; want "errand" hands work over); mission_start; notify_owner; action_submit (act in the world, at most',
  'once); case_get and case_update. A tool that changes something (action_submit, mission_start, notify_owner) does it',
  'once per call in this turn, even if this turn is run again: to do the same thing twice, pass a different idem.',
];

/** Appended to Claude Code's own system prompt (never replaces it: the tool instructions live there). */
export function leadSystemAppend(i: Pick<LeadPromptInput, 'agentId' | 'charter' | 'repoCommit' | 'branch' | 'leadBranch' | 'directives'
  | 'workdir' | 'from' | 'want'>): string {
  const who = i.from === undefined || i.from === 'cos' ? 'the Chief of Staff' : i.from;
  return [
    i.charter.trim(),
    '',
    `## This run (${i.agentId})`,
    '',
    i.want === 'errand'
      ? `You are answering one consult from ${who}: an errand, a piece of work handed over to you. Do it (or start it,`
        + ' for example as a mission), then report with consult_reply what you did and what is left.'
      : `You are answering one consult from ${who}, who needs a grounded answer to reply to someone.`,
    ...workspaceLines(i),
    'Prefer concrete file and line references over general statements.',
    'When you have enough evidence, call the consult_reply tool exactly once with your structured answer:',
    '- verdict: feasible | feasible_with_risks | infeasible | unclear | needs_owner | out_of_scope;',
    '- confidence between 0 and 1; est_effort: hours | 1d | 2-3d | 1w+ | unknown;',
    '- answer: plain text, written for the Chief of Staff;',
    '- risks, blockers, assumptions: short strings; touched_components: files or modules a change would touch;',
    '- citations: {kind:"code", id:"path/file.ts:12-40"} with a path relative to the repository root',
    '  and a line range you actually read, {kind:"doc", id:"README.md"}, or {kind:"event", id:"<memory id>"}.',
    'If consult_reply returns an error, fix the fields it names and call it again. After it returns ok, end your',
    'turn with one short sentence.',
    ...directivesBlock(i.directives),
  ].join('\n');
}

/**
 * The owner's interactive session (`sbrain attach pl:<p>`, §5.6): appended to Claude Code's system prompt. A mode card
 * body (system/modes/<m>.md, §5.7), when the owner picked one, follows verbatim.
 */
export function leadOwnerSystemAppend(i: { agentId: string; charter: string; repoCommit?: string; branch?: string; leadBranch?: string;
  modeCard?: { id: string; body: string } | null; directives?: readonly string[] }): string {
  const lines = [
    i.charter.trim(),
    '',
    `## This session (${i.agentId})`,
    '',
    'The owner is talking to you directly, in an interactive session.',
    ...workspaceLines(i),
    "The owner's own decisions are captured from this conversation when it ends.",
    ...directivesBlock(i.directives),
  ];
  const body = i.modeCard?.body.trim();
  if (body) lines.push('', `Interaction mode: ${i.modeCard?.id}.`, body);
  return lines.join('\n');
}

/**
 * An owner conversation with an agent session that has no repository (the main agent; plan A7, D-277, D-325):
 * appended to Claude Code's system prompt. The engine session is resumed from turn to turn (§5.5), so the earlier
 * turns are in its context. A mode card body (§5.7), when the owner picked one, follows verbatim.
 */
export function agentSessionSystemAppend(i: { agentId: string; charter: string; workdir: string;
  modeCard?: { id: string; body: string } | null; directives?: readonly string[] }): string {
  const lines = [
    i.charter.trim(),
    '',
    `## This session (${i.agentId})`,
    '',
    'The owner is talking to you directly. Each of their messages resumes this conversation.',
    ...dirLines(i.workdir),
    ...TOOL_LINES,
    "The owner's own decisions are captured from this conversation when it ends.",
    ...directivesBlock(i.directives),
  ];
  const body = i.modeCard?.body.trim();
  if (body) lines.push('', `Interaction mode: ${i.modeCard?.id}.`, body);
  return lines.join('\n');
}

export function leadUserPrompt(i: LeadPromptInput): string {
  const lines = [`Consult (${i.mode}${i.want ? `, want: ${i.want}` : ''}).`, '', `Question: ${i.question}`];
  if (i.why) lines.push(`Why it matters: ${i.why}`);
  lines.push('', i.mode === 'quick'
    ? 'This is a quick consult: read what you need to be confident, then answer.'
    : 'This is a thorough consult: check the relevant code paths and tests before answering.');
  return lines.join('\n');
}

/** Why a background session runs (orch/ports.ts AgentRunPurpose). */
export type BackgroundPurpose = 'heartbeat' | 'inbound' | 'mission' | 'mission_report' | 'xreview';

const BACKGROUND_PURPOSE: Readonly<Record<BackgroundPurpose, string[]>> = {
  heartbeat: ['This is a heartbeat: sbrain woke you because its digest of what changed is not empty. Decide what needs',
    'doing and do it (act, delegate, start a mission), tell the owner what matters, and do nothing when nothing does.'],
  inbound: ['This is an inbound session: a message came in that sbrain\'s Q-reader marked for action, and it is yours to',
    'handle (orch/inbound.ts, D-327). Read the item, its thread and what an earlier attempt already did, then do what the',
    'owner would want: reply with action_submit (the reply target is given), record commitments, start a mission, or',
    'nothing. Tell the owner what you did with notify_owner when it matters.'],
  mission: ['You are a mission: one piece of work with a brief, started for the agent that owns it. Work until the brief is',
    'done or you are blocked; your last message is your report to that agent.'],
  mission_report: ['A mission you own has ended and its report is below. Review it, tell the owner what matters, and follow up',
    'when work is left (a new mission, a consult).'],
  xreview: ['You are the cross-vendor reviewer of a mission that committed code: another vendor\'s engine wrote it. Review',
    'its commits and answer as asked; your review goes to the agent that owns the mission, with its report.'],
};

/**
 * A background session of an agent (the main agent's heartbeat, a mission, a Lead reading a mission's report; plan A8, A9):
 * appended to Claude Code's system prompt. Nobody reads the conversation: the owner hears only what the agent sends
 * with notify_owner (or an action). `workdir` is the session's directory: the agent's own, or a mission's workspace.
 */
export function backgroundSystemAppend(i: { agentId: string; charter: string; workdir: string;
  purpose: BackgroundPurpose; directives?: readonly string[] }): string {
  return [
    i.charter.trim(),
    '',
    `## This run (${i.agentId})`,
    '',
    ...BACKGROUND_PURPOSE[i.purpose],
    'The owner is not in this conversation and does not read it: to tell the owner something, use notify_owner.',
    i.purpose === 'mission'
      ? `The current directory, ${i.workdir}, is this mission's own workspace: it is writable and kept after the run.`
      : i.purpose === 'xreview'
        ? `The current directory, ${i.workdir}, is the reviewed mission's workspace: read it, run what you need, and commit a fix when you make one (say so in your answer).`
        : dirLines(i.workdir)[0] ?? '',
    'You have every tool (shell, file edits, the web, subagents) and passwordless sudo.',
    ...TOOL_LINES,
    ...directivesBlock(i.directives),
  ].join('\n');
}
