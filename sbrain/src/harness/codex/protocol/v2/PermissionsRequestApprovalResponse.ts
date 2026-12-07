// GENERATED CODE! DO NOT MODIFY BY HAND! Vendored from `codex app-server generate-ts` (codex-cli 0.173.0) by
// scripts/vendor-codex-protocol.ts: relative imports end in .js, 64-bit integers are number (README.md).

import type { GrantedPermissionProfile } from "./GrantedPermissionProfile.js";
import type { PermissionGrantScope } from "./PermissionGrantScope.js";

export type PermissionsRequestApprovalResponse = { permissions: GrantedPermissionProfile, scope: PermissionGrantScope,
/**
 * Review every subsequent command in this turn before normal sandboxed execution.
 */
strictAutoReview?: boolean, };
