// Vendors the Codex app-server protocol types sbrain uses (plan step 4 C2, D-299) into
// sbrain/src/harness/codex/protocol/, from `codex app-server generate-ts` of the pinned Codex CLI.
//
//   cd sbrain && pnpm exec tsx ../scripts/vendor-codex-protocol.ts [codex binary, default `codex` on PATH]
//
// Run it at each Codex bump (deploy/codex/ pins the version, plan C10), then typecheck: a renamed method or field
// breaks the build instead of a live session. It runs only `codex --version` and `codex app-server generate-ts`
// (no account, no daemon). What it writes:
//   • the transitive closure of the ROOTS below (the methods, notifications and server requests that the client, the
//     driver and the poller use), never the whole protocol (≈800 files);
//   • each file as generated, except: relative imports get a `.js` suffix (nodenext ESM), `bigint` becomes `number`
//     (JSON.parse yields numbers; every such field is a count far below 2^53), and a header names the version;
//   • index.ts: the root types re-exported, plus the method maps (ClientRequestMap, ServerNotificationMap,
//     ServerRequestMap) read from the generated ClientRequest.ts, ServerNotification.ts and ServerRequest.ts, so a
//     method name comes from the protocol, never typed by hand; their method lists as runtime constants;
//   • VERSION: the CLI version the types came from.
// A method listed below that the generated unions no longer carry, or a response type that does not exist, fails the
// script before anything is written.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, normalize, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Client → server requests sbrain sends. The response type is the params type's `Params` → `Response`. */
const CLIENT_METHODS = [
  'initialize', 'thread/start', 'thread/resume', 'thread/read', 'thread/turns/list', 'turn/start', 'turn/interrupt',
  'review/start', 'model/list', 'account/read', 'account/rateLimits/read',
];
/** Server → client notifications sbrain reads; every other notification is tolerated and dropped. */
const NOTIFICATIONS = [
  'error', 'thread/started', 'thread/status/changed', 'thread/tokenUsage/updated', 'turn/started', 'turn/completed',
  'item/started', 'item/completed', 'account/rateLimits/updated', 'model/rerouted', 'serverRequest/resolved',
];
/** Server → client requests sbrain answers (plan C3); any other one is answered with an error (-32600). */
const SERVER_REQUESTS = [
  'item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval',
  'item/tool/requestUserInput', 'mcpServer/elicitation/request', 'applyPatchApproval', 'execCommandApproval',
];

const here = dirname(fileURLToPath(import.meta.url));
const OUT = join(here, '..', 'sbrain', 'src', 'harness', 'codex', 'protocol');
const KEEP = new Set(['README.md']);

const bin = process.argv[2] ?? 'codex';
const version = /(\d+\.\d+\.\d+\S*)/.exec(execFileSync(bin, ['--version'], { encoding: 'utf8' }))?.[1];
if (version === undefined) throw new Error(`cannot read the version from \`${bin} --version\``);
const gen = mkdtempSync(join(tmpdir(), 'codex-ts-'));
execFileSync(bin, ['app-server', 'generate-ts', '--out', gen], { stdio: ['ignore', 'ignore', 'inherit'] });

const read = (p: string): string => readFileSync(join(gen, `${p}.ts`), 'utf8');
const exists = (p: string): boolean => existsSync(join(gen, `${p}.ts`));
/** The generated import paths of a union file, by type name (`./v2/ThreadStartParams` → `v2/ThreadStartParams`). */
const importsOf = (src: string, from: string): Map<string, string> => {
  const m = new Map<string, string>();
  for (const [, name, rel] of src.matchAll(/import type \{ (\w+) \} from "([^"]+)";/g)) m.set(name!, normalize(join(dirname(from), rel!)));
  return m;
};

interface Entry { method: string; params: string | null; optional: boolean; result?: string }
function methodsOf(file: string, methods: string[], request: boolean): Entry[] {
  const src = read(file);
  const paths = importsOf(src, file);
  return methods.map((method) => {
    const esc = method.replace(/[/.]/g, (c) => `\\${c}`);
    const re = request
      ? new RegExp(`\\{ "method": "${esc}", id: RequestId, params(\\??): (\\w+)`)
      : new RegExp(`\\{ "method": "${esc}", "params": (\\w+) \\}`);
    const m = re.exec(src);
    if (m === null) throw new Error(`${file}: no method ${method} in codex ${version}`);
    const optional = request && m[1] === '?';
    const name = request ? m[2]! : m[1]!;
    if (name === 'undefined') return { method, params: null, optional: false };
    const p = paths.get(name);
    if (p === undefined) throw new Error(`${file}: ${name} is not imported`);
    if (!request) return { method, params: p, optional };
    if (!p.endsWith('Params')) throw new Error(`${file}: ${method} params ${name} do not end in Params`);
    const result = p.replace(/Params$/, 'Response');
    if (!exists(result)) throw new Error(`${method}: no ${result}.ts`);
    return { method, params: p, optional, result };
  });
}

const client = methodsOf('ClientRequest', CLIENT_METHODS, true);
const notes = methodsOf('ServerNotification', NOTIFICATIONS, false);
const serverReqs = methodsOf('ServerRequest', SERVER_REQUESTS, true);
const roots = new Set<string>(['RequestId', 'ClientInfo', 'InitializeCapabilities', 'serde_json/JsonValue']);
for (const e of [...client, ...notes, ...serverReqs]) {
  if (e.params !== null) roots.add(e.params);
  if (e.result !== undefined) roots.add(e.result);
}

// The transitive closure of the roots over `import type` edges.
const closure = new Set<string>();
const todo = [...roots];
while (todo.length > 0) {
  const p = todo.pop()!;
  if (closure.has(p)) continue;
  if (!exists(p)) throw new Error(`missing generated file ${p}.ts`);
  closure.add(p);
  for (const dep of importsOf(read(p), p).values()) todo.push(dep);
}

const HEADER = `// GENERATED CODE! DO NOT MODIFY BY HAND! Vendored from \`codex app-server generate-ts\` (codex-cli ${version}) by\n`
  + `// scripts/vendor-codex-protocol.ts: relative imports end in .js, 64-bit integers are number (README.md).\n`;
function vendor(src: string): string {
  const body = src.replace(/^(\/\/[^\n]*\n|\n)*/, '')
    .replace(/from "(\.[^"]+)";/g, (_, rel: string) => `from "${rel}.js";`)
    .replace(/\bbigint\b/g, 'number');
  return HEADER + '\n' + body;
}

// Write: clear the old vendored files (README.md stays), then the closure, index.ts and VERSION.
for (const f of readdirSync(OUT, { withFileTypes: true, recursive: true })) {
  if (f.isFile() && !KEEP.has(relative(OUT, join(f.parentPath, f.name)))) rmSync(join(f.parentPath, f.name));
}
for (const p of [...closure].sort()) {
  mkdirSync(dirname(join(OUT, p)), { recursive: true });
  writeFileSync(join(OUT, `${p}.ts`), vendor(read(p)));
}

const typeName = (p: string): string => p.split('/').pop()!;
const named = [...roots].sort();
const params = (e: Entry): string => (e.params === null ? 'undefined' : e.optional ? `${typeName(e.params)} | undefined` : typeName(e.params));
const index = [
  HEADER,
  ...named.map((p) => `import type { ${typeName(p)} } from "./${p}.js";`),
  '',
  `export type { ${named.map(typeName).join(', ')} };`,
  '',
  `/** The Codex CLI version these types were generated from (VERSION). */`,
  `export const CODEX_PROTOCOL_VERSION = '${version}';`,
  '',
  `/** Client → server requests sbrain sends: method → params and result (ClientRequest.ts). */`,
  `export interface ClientRequestMap {`,
  ...client.map((e) => `  '${e.method}': { params: ${params(e)}; result: ${typeName(e.result!)} };`),
  `}`,
  '',
  `/** Server → client notifications sbrain reads: method → params (ServerNotification.ts). */`,
  `export interface ServerNotificationMap {`,
  ...notes.map((e) => `  '${e.method}': ${typeName(e.params!)};`),
  `}`,
  '',
  `/** Server → client requests sbrain answers: method → params and result (ServerRequest.ts). */`,
  `export interface ServerRequestMap {`,
  ...serverReqs.map((e) => `  '${e.method}': { params: ${params(e)}; result: ${typeName(e.result!)} };`),
  `}`,
  '',
  `export const SERVER_NOTIFICATION_METHODS: ReadonlyArray<keyof ServerNotificationMap> = [${notes.map((e) => `'${e.method}'`).join(', ')}];`,
  `export const SERVER_REQUEST_METHODS: ReadonlyArray<keyof ServerRequestMap> = [${serverReqs.map((e) => `'${e.method}'`).join(', ')}];`,
  '',
].join('\n');
writeFileSync(join(OUT, 'index.ts'), index);
writeFileSync(join(OUT, 'VERSION'), `${version}\n`);
rmSync(gen, { recursive: true, force: true });
process.stdout.write(`vendored ${closure.size} files from codex-cli ${version} into ${relative(process.cwd(), OUT)}\n`);
