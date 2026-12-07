# Vendored Codex app-server protocol types

Generated code: do not edit by hand (plan step 4 C2, D-299). These are the TypeScript bindings that
`codex app-server generate-ts` prints for the pinned Codex CLI (`VERSION`), trimmed to the transitive closure of the
methods, notifications and server requests that `../rpc.ts` and the Codex driver and poller use. `index.ts` re-exports
the root types and the method maps (`ClientRequestMap`, `ServerNotificationMap`, `ServerRequestMap`), read from the
generated request and notification unions, so a method name is never typed by hand.

Changes from the generated output: relative imports end in `.js` (nodenext ESM), `bigint` is rewritten to `number`
(`JSON.parse` yields numbers, and every such field is a count far below 2^53), and each file's header names the
version.

## Regenerate at each Codex bump

The bump is a deploy (`deploy/codex/`, plan C10). With the new CLI on PATH (or its path as the argument):

```sh
cd sbrain
pnpm exec tsx ../scripts/vendor-codex-protocol.ts [path/to/codex]
pnpm -s typecheck && pnpm -s vitest run test/codex.rpc.test.ts
```

The script runs only `codex --version` and `codex app-server generate-ts` (no account, no daemon). It fails before
writing anything if a listed method is gone or its response type is missing. To use a new method, notification or
server request, add it to the lists at the top of the script and run it again; a protocol change then shows up as a
type error in the client, the driver or the fake app-server (`test/support/codex-app-server-fake.ts`), not in a live
session.
