// GENERATED CODE! DO NOT MODIFY BY HAND! Vendored from `codex app-server generate-ts` (codex-cli 0.173.0) by
// scripts/vendor-codex-protocol.ts: relative imports end in .js, 64-bit integers are number (README.md).

export type BlockReason = { "kind": "protection",
/**
 * Identifies the same moderation row that Chat writes on the live path.
 */
protectionType: string, } | { "kind": "cyber", trustedAccess?: boolean, };
