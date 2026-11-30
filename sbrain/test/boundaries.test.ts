// Dependency boundaries that make the trust split real (ARCHITECTURE.md §3.2 "Why this split", D-04, D-07, D-86):
//  1. No unit but the runner loads an AI SDK, a provider SDK or the Claude Agent SDK (the AI SDK "only runs in
//     the untrusted runner", §2.2): not the TCB (gate, llmproxy), orch, cockpit, conn, the CLI, nor src/core. So
//     a compromise of one of those packages reaches no secret, no database and no Docker API.
//  2. The untrusted runner never loads a database driver.
//  3. src/main.ts, which every unit loads, statically reaches none of the above.
//  4. The MTProto client (gramjs, npm `telegram`, D-127) is loaded only by the Telegram connector and the
//     `sbrain telegram login` command, and imported by exactly one file, src/conn/telegram/mtproto.ts, which installs
//     the read-only guard before any client can exist.
//  5. The Lead harness (src/harness) holds no sbrain credential: it loads no DB driver, no LLM SDK and no gate code;
//     it reaches the gate only over HTTP (the MCP endpoint), with the session token it was handed.
// Imports are followed transitively through src/core and any other local module.

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { extractImports, importClosure, listSourceFiles, packageName, rel } from './support/imports.js';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));

/** LLM client code: the AI SDK, its providers, vendor SDKs, the Claude Agent SDK. */
const LLM_SDK: readonly RegExp[] = [
  /^ai$/,
  /^@ai-sdk\//,
  /^@anthropic-ai\//, // @anthropic-ai/claude-agent-sdk, @anthropic-ai/sdk, …
  /^openai$/,
  /^@openai\//,
  /^@google\/genai$/,
  /^@google\/generative-ai$/,
  /^@google-cloud\/vertexai$/,
];
/** Anything that can open a database connection. */
const DB_DRIVER: readonly RegExp[] = [/^postgres$/, /^pg$/, /^pg-/, /^@neondatabase\//, /^graphile-worker$/];
/** The owner's Telegram account client (full account access; D-127). */
const MTPROTO: readonly RegExp[] = [/^telegram$/];

interface Rule {
  name: string;
  roots: readonly string[]; // directories (or files) under src/
  forbidden: readonly RegExp[];
  followDynamic: boolean;
}

const RULES: readonly Rule[] = [
  {
    name: 'no unit but the runner loads an LLM SDK',
    roots: ['gate', 'llmproxy', 'orch', 'cockpit', 'conn', 'cli', 'core', 'harness', 'serve', 'serve.ts'],
    forbidden: LLM_SDK,
    followDynamic: true,
  },
  { name: 'runner loads no DB driver', roots: ['runner'], forbidden: DB_DRIVER, followDynamic: true },
  { name: 'the Lead harness loads no DB driver', roots: ['harness'], forbidden: [...DB_DRIVER, ...MTPROTO], followDynamic: true },
  {
    name: 'main.ts (loaded by every unit) statically reaches neither',
    roots: ['main.ts'],
    forbidden: [...LLM_SDK, ...DB_DRIVER, ...MTPROTO],
    followDynamic: false,
  },
  {
    name: 'only the connectors and the CLI load the MTProto client',
    roots: ['gate', 'llmproxy', 'orch', 'cockpit', 'runner', 'core'],
    forbidden: MTPROTO,
    followDynamic: true,
  },
];

function entriesFor(root: string): string[] {
  const path = join(SRC, root);
  return root.endsWith('.ts') ? [path] : listSourceFiles(path);
}

function violations(rule: Rule, srcRoot = SRC, entries = rule.roots.flatMap(entriesFor)): string[] {
  const { packages } = importClosure(entries, { followDynamic: rule.followDynamic });
  const out: string[] = [];
  for (const [pkg, importers] of packages) {
    if (rule.forbidden.some((re) => re.test(pkg))) out.push(`${pkg} ← ${rel(srcRoot, importers).join(', ')}`);
  }
  return out.sort();
}

describe('dependency boundaries', () => {
  for (const rule of RULES) {
    it(rule.name, () => {
      for (const root of rule.roots) expect(entriesFor(root).length, `${root} has no source files`).toBeGreaterThan(0);
      expect(violations(rule)).toEqual([]);
    });
  }

  it('exactly one file imports gramjs: src/conn/telegram/mtproto.ts', () => {
    const importers = listSourceFiles(SRC).filter((f) =>
      extractImports(readFileSync(f, 'utf8'), f).some((e) => packageName(e.specifier) === 'telegram'));
    expect(rel(SRC, importers)).toEqual(['conn/telegram/mtproto.ts']);
  });

  it('the Lead harness reaches no gate, orch or DB module', () => {
    const { files } = importClosure(entriesFor('harness'), { followDynamic: true });
    expect(rel(SRC, files).filter((f) => /^(gate|orch|llmproxy|cockpit|conn)\/|core\/(db|migrate|config)\.ts$/.test(f))).toEqual([]);
  });

  it('the runner does not even reach src/core/db.ts or src/core/migrate.ts', () => {
    const { files } = importClosure(entriesFor('runner'), { followDynamic: true });
    expect(rel(SRC, files).filter((f) => /core\/(db|migrate)\.ts$/.test(f))).toEqual([]);
  });

  it('the runner reaches no credential loader, gate, proxy or orch code but orch\'s port interfaces', () => {
    const { files } = importClosure(entriesFor('runner'), { followDynamic: true });
    const reached = rel(SRC, files);
    expect(reached.filter((f) => /^(gate|llmproxy|orch|cockpit|conn|harness|halt)\/|core\/config\.ts$/.test(f))).toEqual(['orch/ports.ts']);
    // ports.ts is interfaces only: everything it imports is type-only.
    const src = readFileSync(join(SRC, 'orch/ports.ts'), 'utf8');
    expect(src.match(/^import (?!type ).*$/gm) ?? []).toEqual([]);
  });
});

describe('import scanner (self-test)', () => {
  it('extracts every import form', () => {
    const src = [
      `import a from 'ai';`,
      `import { b, c } from "@ai-sdk/anthropic";`,
      `import type { T } from '@anthropic-ai/claude-agent-sdk';`,
      `import 'side-effect';`,
      `export * from './re-export.js';`,
      `export { x } from 'pkg/sub';`,
      `import {\n  multi,\n  line,\n} from 'multi-line';`,
      `const m = await import('postgres');`,
      'const n = await import(`pg`);',
      `const r = require('graphile-worker');`,
      `const s = 'import is just a word here';`,
      `import{tight}from'no-spaces';`,
      `export*from"star-no-spaces";`,
    ].join('\n');
    expect(extractImports(src).map((e) => e.specifier)).toEqual([
      'ai',
      '@ai-sdk/anthropic',
      '@anthropic-ai/claude-agent-sdk',
      'side-effect',
      './re-export.js',
      'pkg/sub',
      'multi-line',
      'no-spaces',
      'star-no-spaces',
      'postgres',
      'pg',
      'graphile-worker',
    ]);
  });

  it('fails closed on imports it cannot check', () => {
    expect(() => extractImports('const m = await import(name);')).toThrow(/non-literal/);
    expect(() => extractImports('const r = require(x);')).toThrow(/non-literal/);
    expect(() => extractImports('const m = await import(`${"a"}i`);')).toThrow(/non-literal/);
    expect(() => extractImports(`import { createRequire } from 'node:module';`)).toThrow(/createRequire/);
  });

  it('maps specifiers to package names', () => {
    expect(packageName('ai')).toBe('ai');
    expect(packageName('ai/rsc')).toBe('ai');
    expect(packageName('@ai-sdk/google/internal')).toBe('@ai-sdk/google');
    expect(packageName('node:fs')).toBeNull();
    expect(LLM_SDK.some((re) => re.test('aid'))).toBe(false);
  });

  describe('on a planted tree', () => {
    const root = mkdtempSync(join(tmpdir(), 'sbrain-boundary-'));
    afterAll(() => rmSync(root, { recursive: true, force: true }));
    const write = (path: string, text: string): string => {
      const full = join(root, path);
      mkdirSync(join(full, '..'), { recursive: true });
      writeFileSync(full, text);
      return full;
    };

    it('catches a forbidden package reached transitively through core/', () => {
      const gate = write('gate/main.ts', `import { helper } from '../core/util.js';\nexport const x = helper;`);
      write('core/util.ts', `export { helper } from './deep/index.js';`);
      write('core/deep/index.ts', `import { generateText } from 'ai';\nexport const helper = generateText;`);
      const rule = RULES[0] as Rule;
      expect(violations(rule, root, [gate])).toEqual(['ai ← core/deep/index.ts']);
    });

    it('catches a DB driver behind a dynamic import from the runner', () => {
      const runner = write('runner/main.ts', `export const load = () => import('../core/db.js');`);
      write('core/db.ts', `import postgres from 'postgres';\nexport default postgres;`);
      const rule = RULES[1] as Rule;
      expect(violations(rule, root, [runner])).toEqual(['postgres ← core/db.ts']);
    });

    it('fails on an unresolvable relative import instead of skipping it', () => {
      const f = write('orch/main.ts', `import { y } from './missing.js';`);
      expect(() => importClosure([f], { followDynamic: true })).toThrow(/cannot resolve/);
    });
  });
});
