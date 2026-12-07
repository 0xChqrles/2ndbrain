// GENERATED CODE! DO NOT MODIFY BY HAND! Vendored from `codex app-server generate-ts` (codex-cli 0.173.0) by
// scripts/vendor-codex-protocol.ts: relative imports end in .js, 64-bit integers are number (README.md).

/**
 * Classifies assistant text as commentary, a partial answer, or a terminal answer.
 *
 * Providers do not emit this consistently, so callers must treat `None` as
 * "phase unknown" and keep compatibility behavior for legacy models.
 */
export type MessagePhase = "commentary" | "partial_answer" | "final_answer";
