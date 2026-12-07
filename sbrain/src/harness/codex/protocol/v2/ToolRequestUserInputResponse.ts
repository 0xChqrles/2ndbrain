// GENERATED CODE! DO NOT MODIFY BY HAND! Vendored from `codex app-server generate-ts` (codex-cli 0.173.0) by
// scripts/vendor-codex-protocol.ts: relative imports end in .js, 64-bit integers are number (README.md).

import type { ToolRequestUserInputAnswer } from "./ToolRequestUserInputAnswer.js";

/**
 * EXPERIMENTAL. Response payload mapping question ids to answers.
 */
export type ToolRequestUserInputResponse = { answers: { [key in string]?: ToolRequestUserInputAnswer }, };
