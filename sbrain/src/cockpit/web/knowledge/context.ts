// The contract between the web cockpit and its Knowledge section (issue #103). The section is separable: it needs a
// database handle, a clock, the owner's time zone and, when there is one, the knowledge repository and the data
// directory. It never needs the workers (`sbrain cockpit web` serves it alone, with serve stopped).

import type { Sql } from '../../../core/db.js';
import type { Logger } from '../../../core/log.js';
import type { GateDeps } from '../../../gate/gateway.js';
import type { LiveAsk } from './conversation.js';

export interface KnowledgeDeps {
  sql: Sql;
  gate: GateDeps;
  now: () => Date;
  /** The knowledge repository (git); null when the instance has none: views fall back to the PostgreSQL index. */
  knowledgeDir: string | null;
  /** The instance's data directory (for the rebuild candidate's `rebuild/status.json`); null when unknown. */
  dataDir: string | null;
  log?: Logger;
  /** The conversation over the live memory (conversation.ts): serve's. Absent: serve is not running here (`sbrain cockpit
   * web` alone), and /knowledge/ask says so. */
  ask?: LiveAsk | null;
}

/** A request routed to the Knowledge section. `body` is set on POST, after the server checked the form token. */
export interface KnowledgeRequest {
  method: 'GET' | 'POST';
  path: string;
  url: URL;
  body: URLSearchParams | null;
  csrf: string;
  deviceId: string;
  /** The owner's time zone (owner settings, else the gate's default). */
  timeZone: string;
  /** A notice already chosen by code (`?n=<code>`), or null. */
  notice: { text: string; kind: 'ok' | 'error' } | null;
}

export type KnowledgeResponse =
  /** `body`: the whole page body, built with layout.ts knowledgeBody (chrome, main column, optional evidence aside). */
  | { kind: 'page'; status?: number; title: string; body: string; refreshSec?: number | null }
  | { kind: 'redirect'; to: string };

/** A sub-module's routes: a response for a path it owns, null for any other. */
export type KnowledgeHandler = (deps: KnowledgeDeps, req: KnowledgeRequest) => Promise<KnowledgeResponse | null>;

/** An error with an HTTP status; the server renders its message (always code-chosen text, never stored content). */
export class KnowledgeHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Notices of the section, by code (`?n=<code>`): never text from the request. */
export const KNOWLEDGE_NOTICES: Readonly<Record<string, { text: string; kind: 'ok' | 'error' }>> = {
  k_flagged: { text: 'Feedback saved. It waits for the curator (To check) until it is processed.', kind: 'ok' },
  k_identity_flagged: { text: 'Identity statement saved for the curator (To check). It changes no binding by itself.', kind: 'ok' },
  k_flag_empty: { text: 'Say what is wrong first.', kind: 'error' },
  k_corrected: { text: 'Correction applied and committed as your edit. Repeat the recall check below.', kind: 'ok' },
  k_claim_corrected: { text: 'Claim corrected: the new version supersedes the old one.', kind: 'ok' },
  k_conflict: { text: 'The entry changed since the revision you were reading. Nothing was written: review the newer version.', kind: 'error' },
  k_empty: { text: 'Type the correction first.', kind: 'error' },
  k_bad: { text: 'That correction cannot be applied here. Nothing changed.', kind: 'error' },
  k_unchanged: { text: 'The text is the same as the stored one: nothing to commit.', kind: 'error' },
  k_no_repo: { text: 'This instance has no knowledge repository: file corrections are unavailable.', kind: 'error' },
};
