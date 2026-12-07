// GENERATED CODE! DO NOT MODIFY BY HAND! Vendored from `codex app-server generate-ts` (codex-cli 0.173.0) by
// scripts/vendor-codex-protocol.ts: relative imports end in .js, 64-bit integers are number (README.md).

import type { CyberAccessProgram } from "./CyberAccessProgram.js";
import type { DaybreakAvailability } from "./DaybreakAvailability.js";

/**
 * Caller-specific access programs and Daybreak availability from model discovery.
 */
export type ModelAccessPrograms = {
/**
 * Accepted explicit selections.
 */
cyber: Array<CyberAccessProgram>,
/**
 * Server-resolved Daybreak availability for this caller and model.
 */
daybreakAvailability: DaybreakAvailability, };
