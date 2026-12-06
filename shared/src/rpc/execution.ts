import { z } from 'zod';

// Compact run outcome returned by `project.submitRequest` / `project.resume`.
const project = z.object({ id: z.string(), name: z.string() });
export const ExecutionSummarySchema = z.discriminatedUnion('status', [
  z.object({ status: z.enum(['no_project', 'empty_request', 'invalid_request_id']) }),
  z.object({ status: z.enum(['idle', 'no_main_model']), project }),
  z.object({ status: z.literal('completed'), project, mode: z.enum(['fast', 'discussion', 'resume']) }),
  z.object({ status: z.literal('busy'), project, reason: z.enum(['active_delegation', 'active_requirement', 'dispatch_changed']),
    sameRequest: z.boolean().optional(), detail: z.string().optional() }),
  z.object({ status: z.literal('paused'), project, pendingCount: z.number() }),
  z.object({ status: z.literal('request_id_conflict'), requestId: z.string() }),
  z.object({ status: z.literal('pending_delegation_exists'), project, mode: z.enum(['fast', 'discussion']),
    topic: z.string(), sameRequest: z.boolean().optional() }),
  z.object({ status: z.literal('waiting_inbox'), reason: z.enum(['delegation_inbox', 'split_failed', 'blocked']),
    blockingItemId: z.string().optional(), pendingCount: z.number() }),
]);
