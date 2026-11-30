// `sbrain chat pl:<project> [--mode <m>]` (M2 S-chat; ARCHITECTURE.md §5.5–5.7, D-12, D-13): a line-based
// conversation with a Project Lead in the terminal. Our tables are canonical: every turn is a `messages` row as it
// happens, so owner turns are exactly what the owner typed (§5.6). The MVP runs a fresh Lead activation per turn,
// seeded with the conversation so far (§5.5), the mode card and the L0 directives; a reply that breaks the mode
// card's machine parts is redone once (§5.7). On `/done` or end of input the thread closes and serve makes the recap
// card (`thread.close`).
//
// The Lead turn itself (Claude Code in the agent container, owner tool set) is injected: see `runChat` in
// src/cli/main.ts for the live wiring and test/chat.test.ts for a scripted one.

import type { Sql } from '../core/db.js';
import { DEFAULT_MODE, isMode, loadModeCard, redoInstruction, validateReply, type ModeCard } from '../core/modes.js';
import { l0Directives } from '../gate/claims.js';
import { appendMessage, enqueueThreadClose, openThread } from '../orch/threads.js';

/** Turns of the conversation given to each activation (§5.5 "the last N turns verbatim") [ASSUMPTION: 20]. */
export const CHAT_HISTORY_TURNS = 20;

export interface ChatTurnInput {
  /** Earlier turns, oldest first (at most CHAT_HISTORY_TURNS), then the owner's new message. */
  history: { author: 'owner' | 'agent'; text: string }[];
  message: string;
  mode: ModeCard;
  /** L0: the owner's confirmed directives, placed in the system prompt (§5.3). */
  directives: string[];
  /** Set on the one redo: what the previous reply got wrong. */
  redo: string | null;
}

export type ChatTurn = (input: ChatTurnInput) => Promise<{ text: string; runId?: string | null }>;

export interface ChatIo {
  /** Next line the owner typed, or null at end of input. */
  read(): Promise<string | null>;
  write(text: string): void;
}

export interface ChatOptions {
  sql: Sql;
  agentId: string;
  domain: string;
  projectId: string | null;
  mode?: string;
  systemDir: string;
  turn: ChatTurn;
  io: ChatIo;
  surface?: 'chat';
}

export interface ChatResult {
  threadId: string;
  turns: number;
  redone: number;
}

const HELP = 'Type to talk. /mode <quick|discuss|explore|review|brainstorm|socratic|decide|plan> changes the mode; '
  + '/done (or Ctrl-D) ends the conversation and sends the recap card to Telegram.';

export async function runChatLoop(o: ChatOptions): Promise<ChatResult> {
  let card = loadModeCard(o.mode ?? DEFAULT_MODE, o.systemDir);
  const threadId = await openThread(o.sql, { agentId: o.agentId, surface: 'chat', mode: card.id, domain: o.domain, projectId: o.projectId });
  const history: { author: 'owner' | 'agent'; text: string }[] = [];
  let turns = 0;
  let redone = 0;
  o.io.write(`${o.agentId} · mode ${card.id}. ${HELP}`);
  try {
    for (;;) {
      const line = await o.io.read();
      if (line === null) break;
      const text = line.trim();
      if (text === '') continue;
      if (text === '/done' || text === '/exit' || text === '/quit') break;
      if (text === '/help') { o.io.write(HELP); continue; }
      const m = /^\/mode\s+(\S+)$/.exec(text);
      if (m) {
        if (!isMode(m[1] ?? '')) { o.io.write(`Unknown mode. ${HELP}`); continue; }
        card = loadModeCard(m[1] ?? '', o.systemDir);
        o.io.write(`mode: ${card.id}`);
        continue;
      }
      if (text.startsWith('/')) { o.io.write(HELP); continue; }

      await appendMessage(o.sql, threadId, { author: 'owner', text, mode: card.id });
      const directives = (await l0Directives(o.sql, { domain: o.domain, projectId: o.projectId })).map((d) => d.text);
      const base = { history: history.slice(-CHAT_HISTORY_TURNS), message: text, mode: card, directives };
      let reply = await o.turn({ ...base, redo: null });
      const problems = validateReply(card, reply.text);
      if (problems.length > 0) {
        redone++;
        reply = await o.turn({ ...base, redo: redoInstruction(card, problems) });
        const still = validateReply(card, reply.text);
        if (still.length > 0) o.io.write(`(the reply still breaks the ${card.id} mode: ${still.map((p) => p.detail).join('; ')})`);
      }
      await appendMessage(o.sql, threadId, { author: 'agent', text: reply.text, mode: card.id, runId: reply.runId ?? null });
      history.push({ author: 'owner', text }, { author: 'agent', text: reply.text });
      turns++;
      o.io.write(reply.text);
    }
  } finally {
    await enqueueThreadClose(o.sql, threadId);
  }
  o.io.write(turns > 0 ? 'Conversation closed. The recap card will arrive in Telegram.' : 'Conversation closed.');
  return { threadId, turns, redone };
}

/** The user prompt of one chat activation: the conversation so far, then the new message (and a redo note). */
export function chatPrompt(i: Pick<ChatTurnInput, 'history' | 'message' | 'redo'>): string {
  const lines: string[] = [];
  if (i.history.length > 0) {
    lines.push('The conversation so far (oldest first):', '');
    for (const h of i.history) lines.push(`${h.author === 'owner' ? 'OWNER' : 'YOU'}: ${h.text}`, '');
  }
  lines.push('The owner now says:', '', i.message);
  if (i.redo) lines.push('', i.redo);
  return lines.join('\n');
}
