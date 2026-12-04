// Property tests for canonical JSON and the approval hashes (ARCHITECTURE.md §13.2: "JCS hash stability";
// "any param byte change invalidates").

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  CanonicalizationError,
  actionHash,
  autoIdemKey,
  canonicalJson,
  idemKey,
  jcsSha256,
  renderedHash,
  type JsonObject,
  type JsonValue,
} from '../src/core/hash.js';

const RUNS = { numRuns: 500 };

// ---------- arbitraries ----------

const controlChars = fc.integer({ min: 0, max: 0x7f }).map((c) => String.fromCharCode(c));
/** Well-formed strings mixing full Unicode (astral planes included), ASCII controls, quotes and backslashes. */
const text = fc
  .oneof(
    fc.string({ unit: 'binary', maxLength: 12 }),
    fc.string({ unit: controlChars, maxLength: 12 }),
    fc.string({ unit: fc.constantFrom('"', '\\', '/', '\u2028', '\u2029', '\ufeff', 'é', 'e\u0301', '😀'), maxLength: 6 }),
  )
  .filter((s) => s.isWellFormed());

const finiteDouble = fc.double({ noNaN: true, noDefaultInfinity: true });

const leaf: fc.Arbitrary<JsonValue> = fc.oneof(
  fc.constant(null),
  fc.boolean(),
  fc.integer(),
  finiteDouble,
  text,
);

const { json } = fc.letrec<{ json: JsonValue; arr: JsonValue[]; obj: Record<string, JsonValue> }>((tie) => ({
  json: fc.oneof({ depthSize: 'small' }, leaf, tie('arr'), tie('obj')),
  arr: fc.array(tie('json'), { maxLength: 5 }),
  obj: fc.dictionary(text, tie('json'), { maxKeys: 6 }),
}));

const params: fc.Arbitrary<Record<string, JsonValue>> = fc.dictionary(text, json, { maxKeys: 6 });

// ---------- independent helpers ----------

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Rebuilds every object with its keys inserted in a random order. */
function shuffleKeys(v: JsonValue, rnd: () => number): JsonValue {
  if (Array.isArray(v)) return v.map((x: JsonValue) => shuffleKeys(x, rnd));
  if (v !== null && typeof v === 'object') {
    const o = v as JsonObject;
    const entries = Object.keys(o).map((k): [string, JsonValue] => [k, shuffleKeys(o[k] as JsonValue, rnd)]);
    for (let i = entries.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      [entries[i], entries[j]] = [entries[j] as [string, JsonValue], entries[i] as [string, JsonValue]];
    }
    return Object.fromEntries(entries); // CreateDataProperty: an own "__proto__" key stays a key
  }
  return v;
}

function normalizeZero(v: JsonValue): JsonValue {
  if (typeof v === 'number') return Object.is(v, -0) ? 0 : v;
  if (Array.isArray(v)) return v.map((x: JsonValue) => normalizeZero(x));
  if (v !== null && typeof v === 'object') {
    const o = v as JsonObject;
    return Object.fromEntries(Object.keys(o).map((k) => [k, normalizeZero(o[k] as JsonValue)]));
  }
  return v;
}

function compareUtf16(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const d = a.charCodeAt(i) - b.charCodeAt(i);
    if (d !== 0) return d;
  }
  return a.length - b.length;
}

const SHORT_ESCAPES: Record<number, string> = { 8: '\\b', 9: '\\t', 10: '\\n', 12: '\\f', 13: '\\r' };

/** RFC 8785 §3.2.2.2 string serialization, written out independently of JSON.stringify. */
function refString(s: string): string {
  let out = '"';
  for (const ch of s) {
    const c = ch.codePointAt(0) as number;
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (SHORT_ESCAPES[c] !== undefined) out += SHORT_ESCAPES[c];
    else if (c < 0x20) out += `\\u${c.toString(16).padStart(4, '0')}`;
    else out += ch;
  }
  return `${out}"`;
}

/** Reference JCS: own sort (UTF-16 code units), own string escaping; numbers per ECMAScript Number::toString. */
function refJcs(v: JsonValue): string {
  if (v === null) return 'null';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') return Object.is(v, -0) ? '0' : String(v);
  if (typeof v === 'string') return refString(v);
  if (Array.isArray(v)) return `[${v.map((x: JsonValue) => refJcs(x)).join(',')}]`;
  const o = v as JsonObject;
  const keys = Object.keys(o).sort(compareUtf16);
  return `{${keys.map((k) => `${refString(k)}:${refJcs(o[k] as JsonValue)}`).join(',')}}`;
}

// ---------- properties ----------

describe('canonicalJson properties', () => {
  it('is independent of key insertion order (and so is its hash)', () => {
    fc.assert(
      fc.property(json, fc.integer(), (v, seed) => {
        const shuffled = shuffleKeys(v, mulberry32(seed));
        expect(canonicalJson(shuffled)).toBe(canonicalJson(v));
        expect(jcsSha256(shuffled).equals(jcsSha256(v))).toBe(true);
      }),
      RUNS,
    );
  });

  it('matches an independent RFC 8785 reference serializer (sorting, Unicode, escapes)', () => {
    fc.assert(
      fc.property(json, (v) => {
        expect(canonicalJson(v)).toBe(refJcs(v));
      }),
      RUNS,
    );
  });

  it('round-trips through JSON.parse and is idempotent', () => {
    fc.assert(
      fc.property(json, (v) => {
        const c = canonicalJson(v);
        expect(JSON.parse(c)).toEqual(normalizeZero(v));
        expect(canonicalJson(JSON.parse(c) as JsonValue)).toBe(c);
      }),
      RUNS,
    );
  });

  it('emits Unicode literally: only quote, backslash and U+0000..U+001F are escaped', () => {
    fc.assert(
      fc.property(text, (s) => {
        const c = canonicalJson(s);
        const body = c.slice(1, -1);
        const unescaped = body.replace(/\\(["\\bfnrt]|u00[01][0-9a-f])/g, '');
        expect(unescaped).not.toMatch(/[\\"\u0000-\u001f]/);
        for (const ch of s) if (ch.codePointAt(0)! >= 0x20 && ch !== '"' && ch !== '\\') expect(c).toContain(ch);
      }),
      RUNS,
    );
  });

  it('rejects any string or key containing a lone surrogate', () => {
    const lone = fc.integer({ min: 0xd800, max: 0xdfff }).map((c) => String.fromCharCode(c));
    fc.assert(
      fc.property(text, lone, text, (a, l, b) => {
        const s = `${a}${l}${b}`;
        expect(s.isWellFormed()).toBe(false); // a and b are well-formed, so l can never complete a pair
        expect(() => canonicalJson(s)).toThrow(CanonicalizationError);
        expect(() => canonicalJson({ [s]: 1 })).toThrow(CanonicalizationError);
        expect(() => renderedHash(s)).toThrow(CanonicalizationError);
      }),
      RUNS,
    );
  });
});

describe('number serialization properties', () => {
  const grammar = /^-?(0|[1-9][0-9]*)(\.[0-9]*[1-9])?(e[+-][1-9][0-9]*)?$/;

  it('is the shortest round-tripping ECMAScript form, in the JCS grammar', () => {
    fc.assert(
      fc.property(finiteDouble, (d) => {
        const c = canonicalJson(d);
        expect(c).toMatch(grammar);
        expect(Number(c)).toBe(Object.is(d, -0) ? 0 : d);
        expect(c).toBe(Object.is(d, -0) ? '0' : String(d));
      }),
      { numRuns: 2000 },
    );
  });

  it('writes integers below 1e21 as plain digits', () => {
    fc.assert(
      fc.property(fc.maxSafeInteger(), (n) => {
        expect(canonicalJson(n)).toBe(BigInt(n).toString());
      }),
      { numRuns: 1000 },
    );
  });

  it('is unaffected by how the same double was written in the source JSON', () => {
    fc.assert(
      fc.property(finiteDouble, (d) => {
        const forms = [String(d), d.toExponential(), d.toPrecision(17)];
        for (const f of forms) expect(canonicalJson(JSON.parse(f) as number)).toBe(canonicalJson(d));
      }),
      RUNS,
    );
  });

  it('rejects NaN and ±Infinity', () => {
    for (const n of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => canonicalJson(n)).toThrow(CanonicalizationError);
      expect(() => canonicalJson({ n })).toThrow(CanonicalizationError);
    }
  });
});

describe('action_hash properties', () => {
  const action = (p: JsonObject) => ({
    type: 'github.issue.create',
    type_version: 1,
    params: p,
    recipients: ['repo:test-org/runtime-synth'],
    domain: 'synthetic',
  });

  it('is independent of param key order', () => {
    fc.assert(
      fc.property(params, fc.integer(), (p, seed) => {
        const shuffled = shuffleKeys(p, mulberry32(seed)) as JsonObject;
        expect(actionHash(action(shuffled)).equals(actionHash(action(p)))).toBe(true);
      }),
      RUNS,
    );
  });

  it('changes when any byte of a text param changes', () => {
    fc.assert(
      fc.property(params, text, text, fc.nat(), (p, key, value, at) => {
        const original = { ...p, [key]: value };
        const units = [...value];
        const i = units.length === 0 ? 0 : at % units.length;
        const replacement = units[i] === 'x' ? 'y' : 'x';
        const mutatedValue = units.length === 0 ? 'x' : [...units.slice(0, i), replacement, ...units.slice(i + 1)].join('');
        const mutated = { ...p, [key]: mutatedValue };
        expect(actionHash(action(mutated)).equals(actionHash(action(original)))).toBe(false);
      }),
      RUNS,
    );
  });

  it('distinguishes values that JSON.stringify would conflate', () => {
    fc.assert(
      fc.property(params, text, (p, key) => {
        const withUndefined = { ...p, [key]: undefined } as unknown as JsonObject;
        expect(() => actionHash(action(withUndefined))).toThrow(CanonicalizationError);
      }),
      RUNS,
    );
  });
});

describe('rendered_hash properties', () => {
  it('differs whenever the card text differs', () => {
    fc.assert(
      fc.property(text, text, (a, b) => {
        fc.pre(a !== b);
        expect(renderedHash(a).equals(renderedHash(b))).toBe(false);
      }),
      RUNS,
    );
  });
});

describe('auto idem_key properties (D-258)', () => {
  const digest = fc.uint8Array({ minLength: 32, maxLength: 32 });
  const seq = fc.integer({ min: 0, max: 0xffff });

  it('is deterministic: the same action, anchor and seq give the same key (a crash re-run sends once)', () => {
    fc.assert(fc.property(digest, digest, seq, (h, a, s) => {
      expect(autoIdemKey(h, a, s).equals(autoIdemKey(Uint8Array.from(h), Uint8Array.from(a), s))).toBe(true);
      expect(autoIdemKey(h, a, s)).toHaveLength(32);
    }), RUNS);
  });

  it('changes with any byte of the action hash or the anchor, and with the seq', () => {
    fc.assert(fc.property(digest, digest, seq, fc.nat(63), fc.integer({ min: 1, max: 255 }), (h, a, s, at, flip) => {
      const k = autoIdemKey(h, a, s);
      const h2 = Uint8Array.from(h);
      const a2 = Uint8Array.from(a);
      if (at < 32) h2[at] = (h2[at] ?? 0) ^ flip;
      else a2[at - 32] = (a2[at - 32] ?? 0) ^ flip;
      expect(autoIdemKey(h2, a2, s).equals(k)).toBe(false);
      expect(autoIdemKey(h, a, (s + 1) % 0x10000).equals(k)).toBe(false);
    }), RUNS);
  });

  it('never equals the approval idem_key of the same action', () => {
    fc.assert(fc.property(digest, fc.uuid({ version: 7 }), seq, (h, id, s) => {
      const anchor = Buffer.from(id.replaceAll('-', '').padEnd(64, '0'), 'hex');
      expect(autoIdemKey(h, anchor, s).equals(idemKey(h, id))).toBe(false);
    }), RUNS);
  });

  it('rejects a malformed action hash, anchor or seq', () => {
    const ok = new Uint8Array(32);
    expect(() => autoIdemKey(new Uint8Array(31), ok, 0)).toThrow(CanonicalizationError);
    expect(() => autoIdemKey(ok, new Uint8Array(33), 0)).toThrow(CanonicalizationError);
    for (const bad of [-1, 0x10000, 1.5, Number.NaN]) expect(() => autoIdemKey(ok, ok, bad)).toThrow(CanonicalizationError);
  });
});
