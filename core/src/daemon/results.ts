import type { z } from 'zod';
import { RpcEntitySchemas } from '@ensem/shared';
import type {
  ArchiveChatThreadResult,
  CancelIncubationResult,
  ChatSendReceipt,
  ChatThreadDetail,
  ChatTurnOutcome,
  CreateChatThreadResult,
  DeliverResult,
  IncubateToProjectResult,
  IncubationOptions,
  IncubationRecord,
  ModelStatusEntry,
  RequestDeliveryApprovalResult,
  ResolveWorktreeResult,
  SaveProfilesResult,
  StopChatTurnResult,
  UpdateChatThreadResult,
} from '../app/index.ts';

// The RPC result schemas live in @ensem/shared so the CLI, Electron and jsdom
// clients validate the same wire contract. App-layer result types live in
// core, so each schema is pinned to its core type here at compile time.
export {
  ChatMessageSchema,
  parseRpcResult,
  RpcResultSchemas,
  RunStateSchema,
} from '@ensem/shared';
export type { RpcMethod, RpcResult, RunReceipt, RunState } from '@ensem/shared';

export const ResultTypeAnchors: {
  archiveChatResult: z.ZodType<ArchiveChatThreadResult>;
  cancelIncubationResult: z.ZodType<CancelIncubationResult>;
  chatSendReceipt: z.ZodType<ChatSendReceipt>;
  chatThreadDetail: z.ZodType<ChatThreadDetail>;
  chatTurnOutcome: z.ZodType<ChatTurnOutcome>;
  createChatResult: z.ZodType<CreateChatThreadResult>;
  deliverResult: z.ZodType<DeliverResult>;
  incubateToProjectResult: z.ZodType<IncubateToProjectResult>;
  incubationOptions: z.ZodType<IncubationOptions>;
  incubationRecord: z.ZodType<IncubationRecord>;
  modelStatus: z.ZodType<ModelStatusEntry>;
  requestDeliveryApprovalResult: z.ZodType<RequestDeliveryApprovalResult>;
  resolveWorktreeResult: z.ZodType<ResolveWorktreeResult>;
  saveProfilesResult: z.ZodType<SaveProfilesResult>;
  stopChatTurnResult: z.ZodType<StopChatTurnResult>;
  updateChatResult: z.ZodType<UpdateChatThreadResult>;
} = RpcEntitySchemas;
