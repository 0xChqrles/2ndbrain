import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  CanonicalizationError,
  MAX_DEPTH,
  actionHash,
  bundleHash,
  canonicalJson,
  idemKey,
  jcsSha256,
  renderedHash,
  sha256,
  type JsonValue,
} from '../src/core/hash.js';

const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');
const refSha = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');

/** Double from its IEEE-754 bit pattern (RFC 8785 Appendix B lists inputs this way). */
function fromBits(bits: string): number {
  const view = new DataView(new ArrayBuffer(8));
  view.setBigUint64(0, BigInt(`0x${bits}`));
  return view.getFloat64(0);
}

describe('canonicalJson: RFC 8785 vectors', () => {
  it('§3.2.2 sample: whitespace, literals, numbers and string escapes', () => {
    const input = JSON.parse(
      '{"numbers":[333333333.33333329,1E30,4.50,2e-3,0.000000000000000000000000001],' +
        '"string":"\\u20ac$\\u000F\\u000aA\'\\u0042\\u0022\\u005c\\\\\\"\\/",' +
        '"literals":[null,true,false]}',
    ) as JsonValue;
    expect(canonicalJson(input)).toBe(
      '{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],' +
        '"string":"€$\\u000f\\nA\'B\\"\\\\\\\\\\"/"}',
    );
  });

  it('§3.2.3 sample: property names sorted by UTF-16 code units', () => {
    const input = {
      '€': 'Euro Sign',
      '\r': 'Carriage Return',
      'דּ': 'Hebrew Letter Dalet With Dagesh',
      '1': 'One',
      '😀': 'Emoji: Grinning Face',
      '\u0080': 'Control',
      'ö': 'Latin Small Letter O With Diaeresis',
    };
    expect(canonicalJson(input)).toBe(
      '{"\\r":"Carriage Return","1":"One","\u0080":"Control","ö":"Latin Small Letter O With Diaeresis",' +
        '"€":"Euro Sign","😀":"Emoji: Grinning Face","דּ":"Hebrew Letter Dalet With Dagesh"}',
    );
  });

  it('Appendix B: number serialization', () => {
    const vectors: [string, string][] = [
      ['0000000000000000', '0'],
      ['8000000000000000', '0'],
      ['0000000000000001', '5e-324'],
      ['8000000000000001', '-5e-324'],
      ['7fefffffffffffff', '1.7976931348623157e+308'],
      ['ffefffffffffffff', '-1.7976931348623157e+308'],
      ['4340000000000000', '9007199254740992'],
      ['c340000000000000', '-9007199254740992'],
      ['4430000000000000', '295147905179352830000'],
      ['44b52d02c7e14af5', '9.999999999999997e+22'],
      ['44b52d02c7e14af6', '1e+23'],
      ['44b52d02c7e14af7', '1.0000000000000001e+23'],
      ['444b1ae4d6e2ef4e', '999999999999999700000'],
      ['444b1ae4d6e2ef4f', '999999999999999900000'],
      ['444b1ae4d6e2ef50', '1e+21'],
      ['3eb0c6f7a0b5ed8c', '9.999999999999997e-7'],
      ['3eb0c6f7a0b5ed8d', '0.000001'],
      ['41b3de4355555553', '333333333.3333332'],
      ['41b3de4355555554', '333333333.33333325'],
      ['41b3de4355555555', '333333333.3333333'],
      ['41b3de4355555556', '333333333.3333334'],
      ['41b3de4355555557', '333333333.33333343'],
      ['becbf647612f3696', '-0.0000033333333333333333'],
      ['43143ff3c1cb0959', '1424953923781206.2'],
    ];
    for (const [bits, expected] of vectors) expect(canonicalJson(fromBits(bits)), bits).toBe(expected);
  });

  it('Appendix B: NaN and Infinity are errors', () => {
    for (const bits of ['7fffffffffffffff', '7ff0000000000000', 'fff0000000000000']) {
      expect(() => canonicalJson(fromBits(bits))).toThrow(CanonicalizationError);
    }
  });
});

describe('canonicalJson: strict input', () => {
  const bad: [string, unknown][] = [
    ['undefined member', { a: undefined }],
    ['undefined top level', undefined],
    ['undefined in array', [1, undefined]],
    ['sparse array', [1, , 3]],
    ['function', { f: () => 1 }],
    ['symbol value', { s: Symbol('x') }],
    ['symbol key', { [Symbol('k')]: 1 }],
    ['bigint', { n: 1n }],
    ['NaN', { n: Number.NaN }],
    ['Date (toJSON)', { d: new Date(0) }],
    ['Map', new Map()],
    ['class instance', new (class Foo {})()],
    ['boxed string', { s: new String('x') }],
    ['Uint8Array', new Uint8Array(2)],
    ['lone high surrogate', { s: '\ud800' }],
    ['lone low surrogate in key', { '\udc00': 1 }],
    ['getter', Object.defineProperty({}, 'g', { get: () => 1, enumerable: true })],
    ['non-enumerable toJSON', Object.defineProperty({ a: 1 }, 'toJSON', { value: () => 'swapped' })],
    ['array with own toJSON', Object.assign([1, 2], { toJSON: () => ['swapped'] })],
    ['array with extra property', Object.assign([1], { extra: 2 })],
    ['array getter element', Object.defineProperty([0], 0, { get: () => 1, enumerable: true })],
    [
      'Array subclass with toJSON',
      new (class Swapped extends Array {
        toJSON(): string {
          return 'swapped';
        }
      })(),
    ],
  ];
  for (const [name, value] of bad) {
    it(`rejects ${name}`, () => {
      expect(() => canonicalJson(value as JsonValue)).toThrow(CanonicalizationError);
    });
  }

  it('rejects cycles', () => {
    const a: Record<string, unknown> = {};
    a['self'] = a;
    expect(() => canonicalJson(a as JsonValue)).toThrow(CanonicalizationError);
  });

  it('accepts an enumerable data member named toJSON (only function values are ever invoked, and those are rejected)', () => {
    expect(canonicalJson({ toJSON: 'x' })).toBe('{"toJSON":"x"}');
  });

  it('accepts shared (non-cyclic) references', () => {
    const shared = { x: 1 };
    expect(canonicalJson({ a: shared, b: shared })).toBe('{"a":{"x":1},"b":{"x":1}}');
  });

  it('accepts null-prototype objects and an own "__proto__" key', () => {
    const o = Object.assign(Object.create(null) as Record<string, JsonValue>, { b: 1, a: 2 });
    expect(canonicalJson(o)).toBe('{"a":2,"b":1}');
    expect(canonicalJson(JSON.parse('{"__proto__":{"z":1},"a":0}') as JsonValue)).toBe('{"__proto__":{"z":1},"a":0}');
  });

  it(`bounds nesting depth at ${MAX_DEPTH}`, () => {
    const nest = (n: number): JsonValue => (n === 0 ? 0 : [nest(n - 1)]);
    expect(() => canonicalJson(nest(MAX_DEPTH - 1))).not.toThrow();
    expect(() => canonicalJson(nest(MAX_DEPTH + 1))).toThrow(CanonicalizationError);
  });
});

describe('sha256 helpers', () => {
  it('matches the FIPS 180-2 "abc" vector', () => {
    expect(hex(sha256('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('jcsSha256 hashes the canonical text', () => {
    expect(hex(jcsSha256({ b: [1, 2], a: 'x' }))).toBe(refSha('{"a":"x","b":[1,2]}'));
  });

  it('rejects strings that would not round-trip through UTF-8', () => {
    expect(() => sha256('\ud800')).toThrow(CanonicalizationError);
    expect(() => renderedHash('ok \udfff')).toThrow(CanonicalizationError);
  });
});

describe('action_hash', () => {
  const base = {
    type: 'chat.send',
    type_version: 1,
    params: { to: 'alex', text: 'Feasible by Friday.' },
    recipients: ['person:alex'],
    domain: 'synthetic',
  };

  it('hashes JCS({type,type_version,params,recipients,domain}) (pinned preimage)', () => {
    const preimage =
      '{"domain":"synthetic","params":{"text":"Feasible by Friday.","to":"alex"},' +
      '"recipients":["person:alex"],"type":"chat.send","type_version":1}';
    expect(hex(actionHash(base))).toBe(refSha(preimage));
  });

  it('changes with each hashed field', () => {
    const h = hex(actionHash(base));
    expect(hex(actionHash({ ...base, type: 'chat.sent' }))).not.toBe(h);
    expect(hex(actionHash({ ...base, type_version: 2 }))).not.toBe(h);
    expect(hex(actionHash({ ...base, params: { ...base.params, text: 'Feasible by Friday!' } }))).not.toBe(h);
    expect(hex(actionHash({ ...base, recipients: ['person:alex', 'person:bob'] }))).not.toBe(h);
    expect(hex(actionHash({ ...base, domain: 'personal' }))).not.toBe(h);
  });

  it('rejects malformed input', () => {
    expect(() => actionHash({ ...base, type: '' })).toThrow(CanonicalizationError);
    expect(() => actionHash({ ...base, type_version: 0 })).toThrow(CanonicalizationError);
    expect(() => actionHash({ ...base, type_version: 1.5 })).toThrow(CanonicalizationError);
    expect(() => actionHash({ ...base, domain: '' })).toThrow(CanonicalizationError);
    expect(() => actionHash({ ...base, params: [] as never })).toThrow(CanonicalizationError);
    expect(() => actionHash({ ...base, params: { x: undefined } as never })).toThrow(CanonicalizationError);
  });
});

describe('bundle_hash', () => {
  const id = '0190f2a4-7b3c-7d4e-8f00-123456789abc';
  const h1 = sha256('action-1');
  const h2 = sha256('action-2');

  it('hashes uuid(16 bytes) || action hashes in seq order || semantics (pinned preimage)', () => {
    const preimage = Buffer.concat([
      Buffer.from('0190f2a47b3c7d4e8f00123456789abc', 'hex'),
      h1,
      h2,
      Buffer.from('all_or_nothing'),
    ]);
    expect(hex(bundleHash({ proposalId: id, actionHashes: [h1, h2], semantics: 'all_or_nothing' }))).toBe(
      refSha(preimage),
    );
  });

  it('depends on order, membership, semantics and id; not on uuid letter case', () => {
    const h = hex(bundleHash({ proposalId: id, actionHashes: [h1, h2], semantics: 'all_or_nothing' }));
    expect(hex(bundleHash({ proposalId: id, actionHashes: [h2, h1], semantics: 'all_or_nothing' }))).not.toBe(h);
    expect(hex(bundleHash({ proposalId: id, actionHashes: [h1], semantics: 'all_or_nothing' }))).not.toBe(h);
    expect(hex(bundleHash({ proposalId: id, actionHashes: [h1, h2], semantics: 'independent' }))).not.toBe(h);
    expect(
      hex(bundleHash({ proposalId: id.replace('abc', 'abd'), actionHashes: [h1, h2], semantics: 'all_or_nothing' })),
    ).not.toBe(h);
    expect(hex(bundleHash({ proposalId: id.toUpperCase(), actionHashes: [h1, h2], semantics: 'all_or_nothing' }))).toBe(h);
  });

  it('rejects malformed input', () => {
    const ok = { proposalId: id, actionHashes: [h1], semantics: 'all_or_nothing' as const };
    expect(() => bundleHash({ ...ok, actionHashes: [] })).toThrow(CanonicalizationError);
    expect(() => bundleHash({ ...ok, actionHashes: [h1.subarray(0, 31)] })).toThrow(CanonicalizationError);
    expect(() => bundleHash({ ...ok, proposalId: 'not-a-uuid' })).toThrow(CanonicalizationError);
    expect(() => bundleHash({ ...ok, proposalId: `{${id}}` })).toThrow(CanonicalizationError);
    expect(() => bundleHash({ ...ok, semantics: 'some' as never })).toThrow(CanonicalizationError);
  });
});

describe('rendered_hash and idem_key', () => {
  it('rendered_hash is sha256 of the exact UTF-8 text, without normalization', () => {
    const card = 'Runtime · reply to Alex\n1. chat.send → alex: "Feasible by Friday."';
    expect(hex(renderedHash(card))).toBe(refSha(Buffer.from(card, 'utf8')));
    // NFC "é" and NFD "é" render alike but are different bytes, so they must hash differently.
    expect(hex(renderedHash('café'))).not.toBe(hex(renderedHash('café')));
    expect(hex(renderedHash('a\n'))).not.toBe(hex(renderedHash('a\r\n')));
  });

  it('idem_key = sha256(action_hash || authorization uuid bytes)', () => {
    const ah = sha256('action');
    const auth = '0190f2a4-7b3c-7d4e-8f00-000000000001';
    const preimage = Buffer.concat([ah, Buffer.from(auth.replaceAll('-', ''), 'hex')]);
    expect(hex(idemKey(ah, auth))).toBe(refSha(preimage));
    expect(() => idemKey(ah.subarray(1), auth)).toThrow(CanonicalizationError);
  });
});
