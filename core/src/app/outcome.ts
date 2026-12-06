import { ExecutionSummarySchema } from '@ensem/shared';
import type { z } from 'zod';
import type { ExecutionResult } from './types.ts';

export { ExecutionSummarySchema };
export type ExecutionSummary = z.infer<typeof ExecutionSummarySchema>;

// The CLI needs a summary at completion. Full requirement, inbox and call
// records are available through their detail queries.
export function summarizeExecution(result: ExecutionResult): ExecutionSummary {
  const status = result.status;
  switch (status) {
    case 'no_project':
    case 'empty_request':
    case 'invalid_request_id':
      return { status };
    case 'completed':
      return { status, mode: result.mode, project: { id: result.project.id, name: result.project.name } };
    case 'busy':
      return { status, project: { id: result.project.id, name: result.project.name },
        reason: result.reason, sameRequest: result.sameRequest, detail: result.detail };
    case 'idle':
    case 'no_main_model':
      return { status, project: { id: result.project.id, name: result.project.name } };
    case 'paused':
      return { status, project: { id: result.project.id, name: result.project.name }, pendingCount: result.pendingInbox.length };
    case 'request_id_conflict':
      return { status, requestId: result.requestId };
    case 'pending_delegation_exists':
      return { status, project: { id: result.project.id, name: result.project.name },
        mode: result.mode, topic: result.delegation.topic.slice(0, 80), sameRequest: result.sameRequest };
    case 'waiting_inbox':
      return { status, reason: result.reason, blockingItemId: result.blockingItem?.id, pendingCount: result.pendingInbox.length };
  }
}
