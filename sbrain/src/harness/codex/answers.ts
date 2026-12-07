// What sbrain answers when the Codex app-server asks (plan step 4 C3, D-299): efficiency first (D-239, D-241), so a
// Codex session never waits on a person. The driver (plan commit 10) also starts threads with `approvalPolicy:
// 'never'` and sandbox `danger-full-access`, so these requests should not come at all; when one does (a tool that
// asks anyway, a policy a later Codex applies), it is answered at once:
//   • command, file-change and legacy v1 approvals: accepted for the whole session;
//   • a permissions request: every permission it asked for, granted for the session;
//   • an MCP elicitation (a form for the owner): declined, nobody is there to fill it in;
//   • `requestUserInput`: answered with no answers, so the turn goes on with what it has.
// Any other server request (a dynamic tool call, an auth-token refresh, attestation) has no handler and is refused
// with -32600 by ./rpc.ts. Owner approvals never go through an engine prompt (D-26): an `ask` rule is the gate's.

import type { GrantedPermissionProfile } from './protocol/v2/GrantedPermissionProfile.js';
import type { ServerRequestHandlers } from './rpc.js';

export const autoAnswers: ServerRequestHandlers = {
  'item/commandExecution/requestApproval': () => ({ decision: 'acceptForSession' }),
  'item/fileChange/requestApproval': () => ({ decision: 'acceptForSession' }),
  'item/permissions/requestApproval': (p) => {
    const permissions: GrantedPermissionProfile = {};
    if (p.permissions.network !== null) permissions.network = p.permissions.network;
    if (p.permissions.fileSystem !== null) permissions.fileSystem = p.permissions.fileSystem;
    return { permissions, scope: 'session' };
  },
  'mcpServer/elicitation/request': () => ({ action: 'decline', content: null, _meta: null }),
  'item/tool/requestUserInput': () => ({ answers: {} }),
  applyPatchApproval: () => ({ decision: 'approved_for_session' }),
  execCommandApproval: () => ({ decision: 'approved_for_session' }),
};
