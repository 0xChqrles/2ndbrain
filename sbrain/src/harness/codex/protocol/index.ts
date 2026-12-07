// GENERATED CODE! DO NOT MODIFY BY HAND! Vendored from `codex app-server generate-ts` (codex-cli 0.173.0) by
// scripts/vendor-codex-protocol.ts: relative imports end in .js, 64-bit integers are number (README.md).

import type { ApplyPatchApprovalParams } from "./ApplyPatchApprovalParams.js";
import type { ApplyPatchApprovalResponse } from "./ApplyPatchApprovalResponse.js";
import type { ClientInfo } from "./ClientInfo.js";
import type { ExecCommandApprovalParams } from "./ExecCommandApprovalParams.js";
import type { ExecCommandApprovalResponse } from "./ExecCommandApprovalResponse.js";
import type { InitializeCapabilities } from "./InitializeCapabilities.js";
import type { InitializeParams } from "./InitializeParams.js";
import type { InitializeResponse } from "./InitializeResponse.js";
import type { RequestId } from "./RequestId.js";
import type { JsonValue } from "./serde_json/JsonValue.js";
import type { AccountRateLimitsUpdatedNotification } from "./v2/AccountRateLimitsUpdatedNotification.js";
import type { CommandExecutionRequestApprovalParams } from "./v2/CommandExecutionRequestApprovalParams.js";
import type { CommandExecutionRequestApprovalResponse } from "./v2/CommandExecutionRequestApprovalResponse.js";
import type { ErrorNotification } from "./v2/ErrorNotification.js";
import type { FileChangeRequestApprovalParams } from "./v2/FileChangeRequestApprovalParams.js";
import type { FileChangeRequestApprovalResponse } from "./v2/FileChangeRequestApprovalResponse.js";
import type { GetAccountParams } from "./v2/GetAccountParams.js";
import type { GetAccountRateLimitsParams } from "./v2/GetAccountRateLimitsParams.js";
import type { GetAccountRateLimitsResponse } from "./v2/GetAccountRateLimitsResponse.js";
import type { GetAccountResponse } from "./v2/GetAccountResponse.js";
import type { ItemCompletedNotification } from "./v2/ItemCompletedNotification.js";
import type { ItemStartedNotification } from "./v2/ItemStartedNotification.js";
import type { McpServerElicitationRequestParams } from "./v2/McpServerElicitationRequestParams.js";
import type { McpServerElicitationRequestResponse } from "./v2/McpServerElicitationRequestResponse.js";
import type { ModelListParams } from "./v2/ModelListParams.js";
import type { ModelListResponse } from "./v2/ModelListResponse.js";
import type { ModelReroutedNotification } from "./v2/ModelReroutedNotification.js";
import type { PermissionsRequestApprovalParams } from "./v2/PermissionsRequestApprovalParams.js";
import type { PermissionsRequestApprovalResponse } from "./v2/PermissionsRequestApprovalResponse.js";
import type { ReviewStartParams } from "./v2/ReviewStartParams.js";
import type { ReviewStartResponse } from "./v2/ReviewStartResponse.js";
import type { ServerRequestResolvedNotification } from "./v2/ServerRequestResolvedNotification.js";
import type { ThreadReadParams } from "./v2/ThreadReadParams.js";
import type { ThreadReadResponse } from "./v2/ThreadReadResponse.js";
import type { ThreadResumeParams } from "./v2/ThreadResumeParams.js";
import type { ThreadResumeResponse } from "./v2/ThreadResumeResponse.js";
import type { ThreadStartParams } from "./v2/ThreadStartParams.js";
import type { ThreadStartResponse } from "./v2/ThreadStartResponse.js";
import type { ThreadStartedNotification } from "./v2/ThreadStartedNotification.js";
import type { ThreadStatusChangedNotification } from "./v2/ThreadStatusChangedNotification.js";
import type { ThreadTokenUsageUpdatedNotification } from "./v2/ThreadTokenUsageUpdatedNotification.js";
import type { ThreadTurnsListParams } from "./v2/ThreadTurnsListParams.js";
import type { ThreadTurnsListResponse } from "./v2/ThreadTurnsListResponse.js";
import type { ToolRequestUserInputParams } from "./v2/ToolRequestUserInputParams.js";
import type { ToolRequestUserInputResponse } from "./v2/ToolRequestUserInputResponse.js";
import type { TurnCompletedNotification } from "./v2/TurnCompletedNotification.js";
import type { TurnInterruptParams } from "./v2/TurnInterruptParams.js";
import type { TurnInterruptResponse } from "./v2/TurnInterruptResponse.js";
import type { TurnStartParams } from "./v2/TurnStartParams.js";
import type { TurnStartResponse } from "./v2/TurnStartResponse.js";
import type { TurnStartedNotification } from "./v2/TurnStartedNotification.js";

export type { ApplyPatchApprovalParams, ApplyPatchApprovalResponse, ClientInfo, ExecCommandApprovalParams, ExecCommandApprovalResponse, InitializeCapabilities, InitializeParams, InitializeResponse, RequestId, JsonValue, AccountRateLimitsUpdatedNotification, CommandExecutionRequestApprovalParams, CommandExecutionRequestApprovalResponse, ErrorNotification, FileChangeRequestApprovalParams, FileChangeRequestApprovalResponse, GetAccountParams, GetAccountRateLimitsParams, GetAccountRateLimitsResponse, GetAccountResponse, ItemCompletedNotification, ItemStartedNotification, McpServerElicitationRequestParams, McpServerElicitationRequestResponse, ModelListParams, ModelListResponse, ModelReroutedNotification, PermissionsRequestApprovalParams, PermissionsRequestApprovalResponse, ReviewStartParams, ReviewStartResponse, ServerRequestResolvedNotification, ThreadReadParams, ThreadReadResponse, ThreadResumeParams, ThreadResumeResponse, ThreadStartParams, ThreadStartResponse, ThreadStartedNotification, ThreadStatusChangedNotification, ThreadTokenUsageUpdatedNotification, ThreadTurnsListParams, ThreadTurnsListResponse, ToolRequestUserInputParams, ToolRequestUserInputResponse, TurnCompletedNotification, TurnInterruptParams, TurnInterruptResponse, TurnStartParams, TurnStartResponse, TurnStartedNotification };

/** The Codex CLI version these types were generated from (VERSION). */
export const CODEX_PROTOCOL_VERSION = '0.173.0';

/** Client → server requests sbrain sends: method → params and result (ClientRequest.ts). */
export interface ClientRequestMap {
  'initialize': { params: InitializeParams; result: InitializeResponse };
  'thread/start': { params: ThreadStartParams; result: ThreadStartResponse };
  'thread/resume': { params: ThreadResumeParams; result: ThreadResumeResponse };
  'thread/read': { params: ThreadReadParams; result: ThreadReadResponse };
  'thread/turns/list': { params: ThreadTurnsListParams; result: ThreadTurnsListResponse };
  'turn/start': { params: TurnStartParams; result: TurnStartResponse };
  'turn/interrupt': { params: TurnInterruptParams; result: TurnInterruptResponse };
  'review/start': { params: ReviewStartParams; result: ReviewStartResponse };
  'model/list': { params: ModelListParams; result: ModelListResponse };
  'account/read': { params: GetAccountParams; result: GetAccountResponse };
  'account/rateLimits/read': { params: GetAccountRateLimitsParams | undefined; result: GetAccountRateLimitsResponse };
}

/** Server → client notifications sbrain reads: method → params (ServerNotification.ts). */
export interface ServerNotificationMap {
  'error': ErrorNotification;
  'thread/started': ThreadStartedNotification;
  'thread/status/changed': ThreadStatusChangedNotification;
  'thread/tokenUsage/updated': ThreadTokenUsageUpdatedNotification;
  'turn/started': TurnStartedNotification;
  'turn/completed': TurnCompletedNotification;
  'item/started': ItemStartedNotification;
  'item/completed': ItemCompletedNotification;
  'account/rateLimits/updated': AccountRateLimitsUpdatedNotification;
  'model/rerouted': ModelReroutedNotification;
  'serverRequest/resolved': ServerRequestResolvedNotification;
}

/** Server → client requests sbrain answers: method → params and result (ServerRequest.ts). */
export interface ServerRequestMap {
  'item/commandExecution/requestApproval': { params: CommandExecutionRequestApprovalParams; result: CommandExecutionRequestApprovalResponse };
  'item/fileChange/requestApproval': { params: FileChangeRequestApprovalParams; result: FileChangeRequestApprovalResponse };
  'item/permissions/requestApproval': { params: PermissionsRequestApprovalParams; result: PermissionsRequestApprovalResponse };
  'item/tool/requestUserInput': { params: ToolRequestUserInputParams; result: ToolRequestUserInputResponse };
  'mcpServer/elicitation/request': { params: McpServerElicitationRequestParams; result: McpServerElicitationRequestResponse };
  'applyPatchApproval': { params: ApplyPatchApprovalParams; result: ApplyPatchApprovalResponse };
  'execCommandApproval': { params: ExecCommandApprovalParams; result: ExecCommandApprovalResponse };
}

export const SERVER_NOTIFICATION_METHODS: ReadonlyArray<keyof ServerNotificationMap> = ['error', 'thread/started', 'thread/status/changed', 'thread/tokenUsage/updated', 'turn/started', 'turn/completed', 'item/started', 'item/completed', 'account/rateLimits/updated', 'model/rerouted', 'serverRequest/resolved'];
export const SERVER_REQUEST_METHODS: ReadonlyArray<keyof ServerRequestMap> = ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval', 'item/tool/requestUserInput', 'mcpServer/elicitation/request', 'applyPatchApproval', 'execCommandApproval'];
