// GENERATED CODE! DO NOT MODIFY BY HAND! Vendored from `codex app-server generate-ts` (codex-cli 0.173.0) by
// scripts/vendor-codex-protocol.ts: relative imports end in .js, 64-bit integers are number (README.md).

import type { LegacyAppPathString } from "../LegacyAppPathString.js";
import type { RequestPermissionProfile } from "./RequestPermissionProfile.js";

export type PermissionsRequestApprovalParams = { threadId: string, turnId: string, itemId: string, environmentId: string | null,
/**
 * Unix timestamp (in milliseconds) when this approval request started.
 */
startedAtMs: number, cwd: LegacyAppPathString, reason: string | null, permissions: RequestPermissionProfile, };
