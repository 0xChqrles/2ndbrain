// The Knowledge section of the web cockpit (issue #103; INTERFACE.md §11.1): explore what the system remembers, follow
// it to its evidence, see how it changed, inspect what recall would give an agent, and flag or correct it.
//
//   life.ts       the figures drawn from the records: days, orbit, pulse (no route of its own)
//   explore.ts    /knowledge, /knowledge/search, /knowledge/browse, /knowledge/doc, /knowledge/record, /knowledge/person
//   relations.ts  /knowledge/relations, /knowledge/timeline, /knowledge/history, /knowledge/candidate
//   inspector.ts  /knowledge/recall
//   feedback.ts   /knowledge/feedback (GET, POST), /knowledge/correct (GET, POST)
//   conversation.ts /knowledge/ask (GET, POST): questions to the memory, read by Gemini on the live knowledge (serve's)
//
// Browsing, history and the inspector only read (the inspector's queries run in a transaction that is always rolled
// back). Only feedback.ts writes, and only on a POST. The conversation writes nothing: it reads and asks a model.

import type { KnowledgeDeps, KnowledgeRequest, KnowledgeResponse } from './context.js';
import { KnowledgeHttpError } from './context.js';
import * as conversation from './conversation.js';
import * as explore from './explore.js';
import * as feedback from './feedback.js';
import * as inspector from './inspector.js';
import * as relations from './relations.js';
import { BASE_CSS, BASE_JS } from './layout.js';

export { splitChrome } from './layout.js';

const MODULES = [explore, relations, inspector, feedback, conversation] as const;

export const KNOWLEDGE_CSS = [BASE_CSS, ...MODULES.map((m) => m.CSS)].join('\n');
export const KNOWLEDGE_JS = [BASE_JS, ...MODULES.map((m) => m.JS)].join('\n');

export function isKnowledgePath(path: string): boolean {
  return path === '/knowledge' || path.startsWith('/knowledge/');
}

export async function knowledgeRoute(deps: KnowledgeDeps, req: KnowledgeRequest): Promise<KnowledgeResponse> {
  for (const m of MODULES) {
    const r = await m.routes(deps, req);
    if (r !== null) return r;
  }
  throw new KnowledgeHttpError(404, 'not found');
}

export { KNOWLEDGE_NOTICES, KnowledgeHttpError, type KnowledgeDeps } from './context.js';
export { liveChat, type KnowledgeAskPort, type LiveAsk } from './conversation.js';
