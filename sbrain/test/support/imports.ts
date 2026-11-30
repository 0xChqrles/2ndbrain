// Static import scanner for the dependency-boundary test. Deliberately simple and fail-closed:
// - finds `import … from 'x'`, `import 'x'`, `export … from 'x'`, `import('x')`, `require('x')`, type-only included;
// - does not strip comments or strings, so a mention like `import('x')` in a comment counts (false positives
//   fail the test, false negatives would not);
// - follows relative imports transitively (`./a.js` → `./a.ts`), so a unit cannot reach a package through core/;
// - treats an unresolvable relative import, a non-literal `import(…)`/`require(…)` and `createRequire` as errors.

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

export interface ImportEdge {
  specifier: string;
  dynamic: boolean;
}

// Whitespace around `{…}`/`*` and `from` is optional (`import{a}from'x'` is valid TypeScript).
const STATIC_RE = /\b(?:import|export)(?:\s+|(?=[{*]))(?:type\s+)?(?:[^'"`;]*?(?:\s|(?<=[}*]))from\s*)?['"]([^'"\n]+)['"]/g;
const DYNAMIC_RE = /\bimport\s*\(\s*(['"`])([^'"`\n]+)\1\s*\)/g;
const REQUIRE_RE = /\brequire\s*\(\s*(['"`])([^'"`\n]+)\1\s*\)/g;
// Not a plain literal: an expression, or a template literal with a `${…}` substitution.
const NON_LITERAL_RE = /\b(?:import|require)\s*\(\s*(?:(?!['"`])\S|`[^`]*\$\{)/;
const CREATE_REQUIRE_RE = /\bcreateRequire\b/;

export function extractImports(source: string, file = '<source>'): ImportEdge[] {
  if (NON_LITERAL_RE.test(source)) throw new Error(`${file}: non-literal import()/require() cannot be checked`);
  if (CREATE_REQUIRE_RE.test(source)) throw new Error(`${file}: createRequire bypasses the import scan`);
  const edges: ImportEdge[] = [];
  for (const m of source.matchAll(STATIC_RE)) edges.push({ specifier: m[1] as string, dynamic: false });
  for (const m of source.matchAll(DYNAMIC_RE)) edges.push({ specifier: m[2] as string, dynamic: true });
  for (const m of source.matchAll(REQUIRE_RE)) edges.push({ specifier: m[2] as string, dynamic: true });
  return edges;
}

/** 'postgres' → 'postgres', '@ai-sdk/anthropic/x' → '@ai-sdk/anthropic', 'node:fs' → null (builtin). */
export function packageName(specifier: string): string | null {
  if (specifier.startsWith('node:')) return null;
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : (parts[0] as string);
}

function resolveRelative(fromFile: string, specifier: string): string {
  const base = resolve(dirname(fromFile), specifier);
  const candidates = specifier.endsWith('.js')
    ? [base.slice(0, -3) + '.ts', base]
    : [base, `${base}.ts`, join(base, 'index.ts')];
  const hit = candidates.find((c) => existsSync(c) && statSync(c).isFile());
  if (!hit) throw new Error(`${fromFile}: cannot resolve ${specifier}`);
  return hit;
}

export function listSourceFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.ts') && !e.name.endsWith('.d.ts'))
    .map((e) => join(e.parentPath, e.name))
    .sort();
}

export interface Closure {
  files: string[]; // every local file reached
  packages: Map<string, string[]>; // package name → files that import it
}

/** Transitive closure over relative imports from `entries`; optionally only through static imports. */
export function importClosure(entries: readonly string[], opts: { followDynamic: boolean }): Closure {
  const seen = new Set<string>();
  const packages = new Map<string, string[]>();
  const queue = [...entries];
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const edge of extractImports(readFileSync(file, 'utf8'), file)) {
      if (edge.dynamic && !opts.followDynamic) continue;
      if (edge.specifier.startsWith('.') || edge.specifier.startsWith('/')) {
        queue.push(resolveRelative(file, edge.specifier));
        continue;
      }
      if (edge.specifier.startsWith('#')) throw new Error(`${file}: subpath import ${edge.specifier} not supported`);
      const pkg = packageName(edge.specifier);
      if (pkg) packages.set(pkg, [...(packages.get(pkg) ?? []), file]);
    }
  }
  return { files: [...seen].sort(), packages };
}

export function rel(root: string, files: readonly string[]): string[] {
  return files.map((f) => relative(root, f));
}
