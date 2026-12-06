import { z } from 'zod';
import { DAEMON_STOPPING } from './protocol.ts';
import { ChatMessageSchema, RunStateSchema } from './results.ts';

const str = z.string();

export const RpcNotificationSchemas = {
  [DAEMON_STOPPING]: z.object({ instanceId: str.min(1) }),
  'run.updated': RunStateSchema,
  'projects.changed': z.looseObject({
    reason: str.exactOptional(),
    projectId: str.exactOptional(),
  }),
  'inbox.changed': z.object({
    id: str,
    projectId: str.nullable(),
    threadId: str.exactOptional(),
    incubationId: str.exactOptional(),
    kind: z.enum(['question', 'approval', 'escalation']),
    status: z.enum(['pending', 'answered']),
  }),
  'requirement.updated': z.object({
    id: str,
    projectId: str,
    phase: str,
    status: z.enum(['pending', 'running', 'blocked', 'done']),
  }),
  'project.progress': z.object({
    projectId: str,
    message: str,
  }),
  'message.added': z.object({
    threadId: str,
    message: ChatMessageSchema,
  }),
  'chat.updated': z.object({
    threadId: str,
    status: z.enum(['chatting', 'incubating', 'converted', 'archived']),
    turn: z
      .object({
        id: str,
        status: z.enum(['running', 'stopped', 'completed']),
        nextIndex: z.number(),
      })
      .exactOptional(),
  }),
};

export type RpcNotificationMethod = keyof typeof RpcNotificationSchemas;
export type RpcNotificationParams<M extends RpcNotificationMethod> = z.infer<
  (typeof RpcNotificationSchemas)[M]
>;

export type ParsedRpcNotification =
  | {
      [M in RpcNotificationMethod]: {
        known: true;
        method: M;
        params: RpcNotificationParams<M>;
      };
    }[RpcNotificationMethod]
  | { known: false; method: string; params: Record<string, unknown> };

export function parseRpcNotification(
  method: string,
  params: Record<string, unknown>,
): ParsedRpcNotification {
  if (!Object.hasOwn(RpcNotificationSchemas, method)) {
    return { known: false, method, params };
  }
  const key = method as RpcNotificationMethod;
  const parsed = RpcNotificationSchemas[key].safeParse(params);
  if (!parsed.success) {
    return { known: false, method, params };
  }
  return {
    known: true,
    method: key,
    params: parsed.data,
  } as ParsedRpcNotification;
}
