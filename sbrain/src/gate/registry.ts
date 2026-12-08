// Action registry (ACTIONS.md §9.1, D-18): every side effect is a typed action, declared here as code and
// reviewed like code. Anything not registered is denied (§9.5 schema step). No risk tiers (D-239, D-256).

import type { z } from 'zod';
import { sha256, type JsonObject, type JsonValue } from '../core/hash.js';
import type { Db } from '../core/db.js';

/** Facts code derives from the params, never from agent prose. `recipients` is hashed into action_hash. */
export interface Derived {
  recipients: string[];
  urls: string[];
  mentions: string[];
}

export interface DeriveCtx {
  domain: string;
}

export interface RenderCtx {
  timeZone: string; // owner time zone (D-75); changing it changes the card, which then no longer matches
}

export interface ExecuteCtx {
  /** The pool, or for a `transactional` action the outbox's claim transaction. */
  sql: Db;
  idemKey: Buffer;
  domain: string;
  /** The action being executed (transactional executors use it for their in-transaction bookkeeping). */
  actionId?: string;
  /**
   * The halt check (sentinel first, then the DB flag; ACTIONS §9.8), for an executor that does work between the claim
   * and its effect (Slack's auth.test): true → it throws NotSentError before the effect (D-268). Absent in reconcile.
   */
  halted?: () => Promise<boolean>;
}

export interface ExecuteResult {
  externalRef: string;
  result: JsonValue;
}

/** Context for reconciling an ambiguous execution (§9.6): when the attempt started bounds the provider search. */
export interface ReconcileCtx extends ExecuteCtx {
  startedAt: Date | null;
  /** The gate's clock (the one that wrote startedAt): a settling window is measured on it (D-267). */
  now: Date;
}

/** What the provider says about an ambiguous send. `unknown` leaves the execution `unknown` (never re-sent). */
export type ReconcileVerdict =
  | { status: 'sent'; externalRef: string }
  | { status: 'not_sent' }
  | { status: 'unknown' };

/** Thrown by an executor when it knows nothing was sent: the action fails cleanly instead of going `unknown`. */
export class NotSentError extends Error {
  override name = 'NotSentError';
}

/**
 * The executor's own halt check refused the send after the claim (D-268): nothing went out. The outbox records it as
 * the halt's cancellation (`cancelled:halted`), like a bundle the halt cancelled before its claim (G6; D-284 (6)).
 */
export class HaltedNotSentError extends NotSentError {
  override name = 'HaltedNotSentError';
  constructor() {
    super('halted');
  }
}

/**
 * A message to a person is bound to its Writer draft (ACTIONS §9.3; plan step 4b W5; D-334): the send executors call
 * this before any effect, with the text as the Writer wrote it (Slack: unescaped), or as the owner rewrote it on the
 * draft's review card (Edit, D-353: `final_hash`). Neither, or no draft (a forget deleted it): nothing is sent.
 */
export async function assertWriterDraft(sql: Db, draftId: string, text: string): Promise<void> {
  const [d] = await sql<{ text_hash: Buffer; final_hash: Buffer | null }[]>`
    SELECT text_hash, final_hash FROM message_drafts WHERE id = ${draftId}`;
  const h = sha256(text);
  if (!d || !(d.text_hash.equals(h) || d.final_hash?.equals(h) === true)) throw new NotSentError('not_a_writer_draft');
}

export interface ActionSpec<P extends JsonObject = JsonObject> {
  type: string;
  version: number;
  schema: z.ZodType<P>;
  derive(p: P, ctx: DeriveCtx): Derived;
  /** The exact lines shown to the owner, from canonical params only. */
  render(p: P, d: Derived, ctx: RenderCtx): string[];
  /**
   * The conversation thread a send posts in (its events' `thread_key`), from canonical params: the proposal carries it,
   * so a newer inbound message on that thread stops the send before it runs (§9.5; plan A7, D-327). Absent: no thread.
   */
  threadKey?(p: P): string | null;
  /**
   * Why this action can't run here, or null: e.g. no executor is configured for this domain. Reliability (never queue
   * what can't execute), not permission (D-256).
   */
  unavailable?(p: P, d: Derived, ctx: DeriveCtx): string | null;
  /**
   * The whole effect is rows in this database (an internal record, never a call out): the executor runs inside the
   * outbox's claim transaction and its outcome commits with it, so a crash leaves the action queued and it runs
   * again, exactly once (#17). An action that reaches anything outside the database must not set this: it runs
   * after the claim commits, and an ambiguous end is `unknown` + reconcile (§9.6).
   */
  transactional?: boolean;
  execute(p: P, ctx: ExecuteCtx): Promise<ExecuteResult>;
  /** Looks the send up at the provider by its idempotency key; must never send anything itself. */
  reconcile?(p: P, ctx: ReconcileCtx): Promise<ReconcileVerdict>;
}

export class Registry {
  readonly #specs = new Map<string, ActionSpec>();

  register<P extends JsonObject>(spec: ActionSpec<P>): this {
    if (!/^[a-z][a-z_]*(\.[a-z][a-z_]*)+$/.test(spec.type)) throw new Error(`invalid action type: ${spec.type}`);
    if (this.#specs.has(spec.type)) throw new Error(`duplicate action type: ${spec.type}`);
    if (!Number.isSafeInteger(spec.version) || spec.version < 1) throw new Error(`invalid version: ${spec.type}`);
    this.#specs.set(spec.type, spec as unknown as ActionSpec);
    return this;
  }

  get(type: string): ActionSpec | undefined {
    return this.#specs.get(type);
  }

  types(): string[] {
    return [...this.#specs.keys()].sort();
  }
}

// The URL / email / @mention extractors behind derive() (chat.send, slack.*, github.*): what the card lists.

const URL_RE = /\bhttps?:\/\/[^\s<>"')\]]+/gi;
const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const MENTION_RE = /(?<![\w@])@[A-Za-z0-9][A-Za-z0-9._-]{0,63}/g;

export function extractUrls(text: string): string[] {
  return [...new Set(text.match(URL_RE) ?? [])];
}

export function extractMentions(text: string): string[] {
  const emails = new Set(text.match(EMAIL_RE) ?? []);
  const mentions = (text.match(MENTION_RE) ?? []).filter((m) => ![...emails].some((e) => e.includes(m)));
  return [...new Set([...emails, ...mentions])];
}
