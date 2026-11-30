// Action registry (SECURITY.md §9.1, D-18): every side effect is a typed action, declared here as code and
// reviewed like code. Anything not registered is denied (§9.4 step 2).

import type { z } from 'zod';
import { sha256, type JsonObject, type JsonValue } from '../core/hash.js';
import type { Db } from '../core/db.js';

export type Tier = 'R0' | 'R1' | 'R2' | 'R3';
export const TIER_RANK: Readonly<Record<Tier, number>> = { R0: 0, R1: 1, R2: 2, R3: 3 };

/** How a param relates to the owner's intent. Grants (P3) only match params that are all `determined`. */
export type Determining = 'determined' | 'free_text' | 'template';

/** Facts code derives from the params, never from agent prose. `recipients` is hashed into action_hash. */
export interface Derived {
  recipients: string[];
  /** A recipient never addressed before: routes to the strong-confirmation floor (§9.1). */
  newRecipient: boolean;
  urls: string[];
  mentions: string[];
}

export interface DeriveCtx {
  domain: string;
  /** Recipients the owner has already addressed (owner outbound or an approved send). */
  knownRecipients: ReadonlySet<string>;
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
}

export interface ExecuteResult {
  externalRef: string;
  result: JsonValue;
}

/** Context for reconciling an ambiguous execution (§9.6): when the attempt started bounds the provider search. */
export interface ReconcileCtx extends ExecuteCtx {
  startedAt: Date | null;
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

export interface ActionSpec<P extends JsonObject = JsonObject> {
  type: string;
  version: number;
  tier: Tier;
  tags?: readonly string[];
  schema: z.ZodType<P>;
  determining: Readonly<Record<keyof P & string, Determining>>;
  derive(p: P, ctx: DeriveCtx): Derived;
  /** The exact lines shown to the owner, from canonical params only. */
  render(p: P, d: Derived, ctx: RenderCtx): string[];
  /** A policy deny specific to this action (§9.4 step 7), e.g. no executor for this domain. */
  hardDeny?(p: P, d: Derived, ctx: DeriveCtx): string | null;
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
    if (spec.tags?.includes('money')) throw new Error(`money-moving actions are never registered (C-21): ${spec.type}`);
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

  /** Identifies the policy code in force; recorded on every action. Not hashed into approvals (D-80). */
  policyRev(): string {
    const ids = this.types().map((t) => `${t}@${this.#specs.get(t)?.version}:${this.#specs.get(t)?.tier}`);
    return sha256(ids.join('\n')).toString('hex').slice(0, 16);
  }
}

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
