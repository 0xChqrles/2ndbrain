// Canonical JSON (RFC 8785, JCS) and the SHA-256 hashes that approvals bind to (ACTIONS.md §9.2, §9.5; D-19).
//
//   action_hash   = sha256(JCS({type, type_version, params, recipients, domain}))
//   bundle_hash   = sha256(id || ordered(action_hash) || semantics)
//   rendered_hash = sha256(exact card text shown)
//   idem_key      = sha256(action_hash || authorization_id)
//
// These preimages are a compatibility contract: changing one invalidates every pending approval and every
// idempotency key. test/hash.test.ts pins each one against a hand-written preimage.
//
// Serialization is delegated to `canonicalize` (pinned; ARCHITECTURE.md §2.2). Before calling it we check that
// the input is plain JSON data, because `canonicalize`, like JSON.stringify, silently drops `undefined`
// members, maps `undefined` array slots to null and calls `toJSON()`. Two different values could otherwise
// hash the same.

import { createHash } from 'node:crypto';
import canonicalize from 'canonicalize';

export type JsonPrimitive = null | boolean | number | string;
export type JsonValue = JsonPrimitive | readonly JsonValue[] | { readonly [key: string]: JsonValue };
export type JsonObject = { readonly [key: string]: JsonValue };

export class CanonicalizationError extends Error {
  override readonly name = 'CanonicalizationError';
}

/** Max nesting depth accepted for hashed values. Params are zod-validated first; this only bounds hostile input. */
export const MAX_DEPTH = 64;

const SHA256_BYTES = 32;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Throws CanonicalizationError unless `value` is plain JSON data: null, booleans, finite numbers, well-formed
 * strings (no lone surrogates), dense plain arrays with no other properties, and objects whose prototype is
 * Object.prototype or null, with only enumerable string-keyed data members, no cycles and depth ≤ MAX_DEPTH.
 */
export function assertJsonValue(value: unknown): asserts value is JsonValue {
  check(value, '$', 0, new Set());
}

function check(v: unknown, path: string, depth: number, stack: Set<object>): void {
  if (v === null || typeof v === 'boolean') return;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new CanonicalizationError(`${path}: non-finite number`);
    return;
  }
  if (typeof v === 'string') {
    if (!v.isWellFormed()) throw new CanonicalizationError(`${path}: string has a lone surrogate`);
    return;
  }
  if (typeof v !== 'object') throw new CanonicalizationError(`${path}: ${typeof v} is not JSON`);
  if (depth >= MAX_DEPTH) throw new CanonicalizationError(`${path}: nesting deeper than ${MAX_DEPTH}`);
  if (stack.has(v)) throw new CanonicalizationError(`${path}: cycle`);
  stack.add(v);
  // `canonicalize` calls any `toJSON` function it can reach, own or inherited, enumerable or not. Plain arrays
  // and objects with only enumerable own data members (checked below) leave it nothing to call.
  if (Array.isArray(v)) {
    if (Object.getPrototypeOf(v) !== Array.prototype) throw new CanonicalizationError(`${path}: not a plain array`);
    for (let i = 0; i < v.length; i++) {
      const desc = Object.getOwnPropertyDescriptor(v, i);
      if (!desc) throw new CanonicalizationError(`${path}[${i}]: sparse array`);
      if (!('value' in desc)) throw new CanonicalizationError(`${path}[${i}]: accessor element`);
      check(desc.value, `${path}[${i}]`, depth + 1, stack);
    }
    // indices plus `length`, nothing else (an own `toJSON` would replace the array)
    if (Object.getOwnPropertyNames(v).length !== v.length + 1 || Object.getOwnPropertySymbols(v).length > 0) {
      throw new CanonicalizationError(`${path}: array has non-index properties`);
    }
  } else {
    const proto: unknown = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) throw new CanonicalizationError(`${path}: not a plain object`);
    if (Object.getOwnPropertySymbols(v).length > 0) throw new CanonicalizationError(`${path}: symbol keys`);
    if (Object.getOwnPropertyNames(v).length !== Object.keys(v).length) {
      throw new CanonicalizationError(`${path}: non-enumerable property`); // e.g. a hidden `toJSON`
    }
    for (const key of Object.keys(v)) {
      const p = `${path}.${key}`;
      const desc = Object.getOwnPropertyDescriptor(v, key);
      if (!desc || !('value' in desc)) throw new CanonicalizationError(`${p}: accessor property`);
      if (!key.isWellFormed()) throw new CanonicalizationError(`${path}: key has a lone surrogate`);
      check(desc.value, p, depth + 1, stack);
    }
  }
  stack.delete(v);
}

/** RFC 8785 canonical JSON text of a plain JSON value. */
export function canonicalJson(value: JsonValue): string {
  assertJsonValue(value);
  const out = canonicalize(value);
  if (out === undefined) throw new CanonicalizationError('$: no JSON representation');
  return out;
}

/** SHA-256 of bytes, or of a string's UTF-8 encoding (lone surrogates rejected: they would encode as U+FFFD). */
export function sha256(data: Uint8Array | string): Buffer {
  if (typeof data === 'string' && !data.isWellFormed()) {
    throw new CanonicalizationError('string has a lone surrogate');
  }
  return createHash('sha256').update(data).digest();
}

/** sha256(JCS(value)). */
export function jcsSha256(value: JsonValue): Buffer {
  return sha256(canonicalJson(value));
}

export interface ActionHashInput {
  type: string; // ActionType, e.g. 'chat.send'
  type_version: number;
  params: JsonObject; // already schema-validated and canonical
  /** `derived.recipients` from ActionSpec.derive(): code-computed, in the deterministic order derive() emits. */
  recipients: readonly JsonValue[];
  domain: string;
}

/**
 * action_hash = sha256(JCS({type, type_version, params, recipients, domain})).
 * The spec writes the member as `derived.recipients`; it is hashed under the key `recipients`.
 * No policy revision is hashed (D-80; there is none since D-256).
 */
export function actionHash(a: ActionHashInput): Buffer {
  if (a.type.length === 0) throw new CanonicalizationError('action type is empty');
  if (!Number.isSafeInteger(a.type_version) || a.type_version < 1) {
    throw new CanonicalizationError('type_version must be a positive integer');
  }
  if (a.domain.length === 0) throw new CanonicalizationError('domain is empty');
  if (a.params === null || typeof a.params !== 'object' || Array.isArray(a.params)) {
    throw new CanonicalizationError('params must be an object');
  }
  if (!Array.isArray(a.recipients)) throw new CanonicalizationError('recipients must be an array');
  return jcsSha256({
    type: a.type,
    type_version: a.type_version,
    params: a.params,
    recipients: a.recipients,
    domain: a.domain,
  });
}

export type BundleSemantics = 'all_or_nothing' | 'independent';

export interface BundleHashInput {
  proposalId: string; // uuid (proposals.id)
  actionHashes: readonly Uint8Array[]; // ordered by actions.seq
  semantics: BundleSemantics;
}

/**
 * bundle_hash = sha256(id || ordered(action_hash) || semantics), with
 *   id        = the proposal uuid as its 16 raw bytes,
 *   action_hash = 32 raw bytes each, in `seq` order (at least one),
 *   semantics = its UTF-8 bytes, last.
 * Every field but the last has a fixed width, so the encoding is unambiguous.
 */
export function bundleHash(b: BundleHashInput): Buffer {
  if (b.semantics !== 'all_or_nothing' && b.semantics !== 'independent') {
    throw new CanonicalizationError('unknown bundle semantics');
  }
  if (b.actionHashes.length === 0) throw new CanonicalizationError('a bundle needs at least one action');
  const parts: Uint8Array[] = [uuidBytes(b.proposalId)];
  for (const h of b.actionHashes) parts.push(hashBytes(h));
  parts.push(Buffer.from(b.semantics, 'utf8'));
  return sha256(Buffer.concat(parts));
}

/** rendered_hash = sha256(UTF-8 of the exact card text shown). No normalization of any kind. */
export function renderedHash(cardText: string): Buffer {
  return sha256(cardText);
}

/** idem_key = sha256(action_hash || authorization_id), the id as 16 raw bytes (ACTIONS.md §9.2 `executions`). */
export function idemKey(actionHashValue: Uint8Array, authorizationId: string): Buffer {
  return sha256(Buffer.concat([hashBytes(actionHashValue), uuidBytes(authorizationId)]));
}

const AUTO_TAG = Buffer.from('auto', 'utf8');

/**
 * The idempotency key of an action that runs without an approval (`authorization_kind = 'auto'`, D-241, D-258):
 * sha256(action_hash || anchor || seq || "auto"), with the 32-byte action hash, the 32-byte anchor (the proposal's
 * dedup key: the caller's idem, or the proposal itself) and the member's seq as two big-endian bytes. Every field but
 * the constant tag has a fixed width, so the encoding is unambiguous; the tag keeps it apart from `idemKey`, whose
 * input is 48 bytes. A crash re-run of the same proposal computes the same keys, so the provider (and
 * executions.idem_key UNIQUE) sees one action, never two.
 */
export function autoIdemKey(actionHashValue: Uint8Array, anchor: Uint8Array, seq: number): Buffer {
  if (!Number.isInteger(seq) || seq < 0 || seq > 0xffff) throw new CanonicalizationError('seq must be an integer in 0..65535');
  const s = Buffer.alloc(2);
  s.writeUInt16BE(seq);
  return sha256(Buffer.concat([hashBytes(actionHashValue), hashBytes(anchor), s, AUTO_TAG]));
}

function uuidBytes(id: string): Buffer {
  if (!UUID_RE.test(id)) throw new CanonicalizationError('not a canonical uuid');
  return Buffer.from(id.replaceAll('-', ''), 'hex');
}

function hashBytes(h: Uint8Array): Uint8Array {
  if (!(h instanceof Uint8Array) || h.length !== SHA256_BYTES) {
    throw new CanonicalizationError('expected a 32-byte SHA-256 digest');
  }
  return h;
}
