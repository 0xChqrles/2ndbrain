// GENERATED CODE! DO NOT MODIFY BY HAND! Vendored from `codex app-server generate-ts` (codex-cli 0.173.0) by
// scripts/vendor-codex-protocol.ts: relative imports end in .js, 64-bit integers are number (README.md).

import type { AnswerAnnotation } from "./AnswerAnnotation.js";
import type { AnswerReplacement } from "./AnswerReplacement.js";
import type { BlockReason } from "./BlockReason.js";
import type { TrustedContacts } from "./TrustedContacts.js";

/**
 * How Chat should present a recovered answer.
 */
export type AgentMessageDisplay = { "mode": "show", version: 1, annotation?: AnswerAnnotation, trustedContacts: TrustedContacts, } | { "mode": "hide", version: 1, replacement: AnswerReplacement, } | { "mode": "block", version: 1, reason: BlockReason, };
