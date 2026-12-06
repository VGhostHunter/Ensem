import { join } from 'node:path';
import type { Channel, ChatMessage, ChatThread, ChatTurn, IncubationOptions, IncubationRecord, ModelId } from '@ensem/shared';
import { ChatEngine } from '../daemon/chat.ts';
import type {
  ChatEngineDeps,
  ChatThreadDetail,
  ChatTurnOutcome,
  ChatUpdatedEvent,
  CreateChatThreadInput,
  CreateChatThreadResult,
  DispatchChatMessageResult,
  MessageAddedEvent,
  SendChatMessageResult,
  UpdateChatThreadInput,
  UpdateChatThreadResult,
} from '../daemon/chat.ts';
import { IncubationEngine } from '../daemon/incubate.ts';
import type {
  CancelIncubationResult,
  IncubateThreadInput,
  IncubateToProjectResult,
} from '../daemon/incubate.ts';
import type { StopChatTurnResult } from '../store/repos.ts';
import type { WorkspaceApi } from '../workspace/git.ts';

export type {
  CancelIncubationResult,
  ChatThreadDetail,
  ChatTurnOutcome,
  ChatUpdatedEvent,
  CreateChatThreadInput,
  CreateChatThreadResult,
  DispatchChatMessageResult,
  IncubateThreadInput,
  IncubateToProjectResult,
  IncubationOptions,
  IncubationRecord,
  MessageAddedEvent,
  SendChatMessageResult,
  UpdateChatThreadInput,
  UpdateChatThreadResult,
};

export type ArchiveChatThreadResult =
  | { ok: true; thread: ChatThread }
  | { ok: false; reason: 'not_found' | 'incubating'; message: string };

export interface ChatSendTargetInput {
  threadId?: string;
  projectId?: string;
  requestId?: string;
  text: string;
}

export interface ProjectChatOpenError {
  status: 'project_not_found' | 'strict_channel_violation' | 'invalid_models' | 'invalid_budget';
  message: string;
  modelId?: ModelId;
  channel?: Channel;
}

export type ChatSendReceipt =
  | {
      status: 'accepted';
      thread: ChatThread;
      turn: ChatTurn;
      userMessage: ChatMessage;
    }
  | {
      status: 'deduplicated';
      thread: ChatThread;
      turn: ChatTurn;
      userMessage: ChatMessage;
    }
  | Exclude<DispatchChatMessageResult, { status: 'accepted' } | { status: 'deduplicated' }>
  | ProjectChatOpenError;

export type DispatchChatTargetResult = DispatchChatMessageResult | ProjectChatOpenError;

export type SendChatTargetResult = SendChatMessageResult | ProjectChatOpenError;

export interface ChatOperationsDeps extends ChatEngineDeps {
  workspace?: WorkspaceApi;
  skillsDir?: string;
  withDirLock?: <T>(dir: string, fn: () => Promise<T>) => Promise<T>;
  onAbortOtherProjectRuns?: (activeProjectId: string) => void;
  onProjectsChanged?: (projectId: string) => void;
  onProjectReadyToRun?: (projectId: string) => void;
}

export class ChatOperations {
  readonly #engine: ChatEngine;
  readonly #incubate: IncubationEngine | undefined;
  readonly #store: ChatEngineDeps['store'];
  readonly #messageListeners = new Set<(ev: MessageAddedEvent) => void>();
  readonly #chatListeners = new Set<(ev: ChatUpdatedEvent) => void>();

  constructor(deps: ChatOperationsDeps) {
    this.#store = deps.store;
    this.#engine = new ChatEngine(deps);
    this.#engine.onMessageAdded((ev) => this.#emitMessage(ev));
    this.#engine.onChatUpdated((ev) => this.#emitChatUpdated(ev));
    if (deps.workspace) {
      this.#incubate = new IncubationEngine({
        store: deps.store,
        runner: deps.runner,
        workspace: deps.workspace,
        inbox: deps.inbox,
        availability: deps.availability,
        profiles: deps.profiles ?? [],
        ...(deps.skillsDir !== undefined ? { skillsDir: deps.skillsDir } : {}),
        ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
        resolveThreadDir: (threadId) => join(this.#engine.chatsRoot, threadId),
        ...(deps.trackTask !== undefined ? { trackTask: deps.trackTask } : {}),
        ...(deps.withDirLock !== undefined ? { withDirLock: deps.withDirLock } : {}),
        ...(deps.onAbortOtherProjectRuns !== undefined
          ? { onAbortOtherProjectRuns: deps.onAbortOtherProjectRuns }
          : {}),
        onMessageAdded: (ev) => this.#emitMessage(ev),
        onChatUpdated: (ev) => this.#emitChatUpdated(ev),
        ...(deps.onProjectsChanged !== undefined
          ? { onProjectsChanged: deps.onProjectsChanged }
          : {}),
        ...(deps.onProjectReadyToRun !== undefined
          ? { onProjectReadyToRun: deps.onProjectReadyToRun }
          : {}),
        onSyncTranscript: (threadId) => this.#engine.syncTranscript(threadId),
      });
    }
  }

  #emitMessage(ev: MessageAddedEvent): void {
    for (const listener of [...this.#messageListeners]) {
      try {
        listener(ev);
      } catch {}
    }
  }

  #emitChatUpdated(ev: ChatUpdatedEvent): void {
    for (const listener of [...this.#chatListeners]) {
      try {
        listener(ev);
      } catch {}
    }
  }

  abortAll(): void {
    this.#incubate?.abortAll();
    this.#engine.abortAll();
    this.#messageListeners.clear();
    this.#chatListeners.clear();
  }

  async waitForIdle(): Promise<void> {
    await Promise.all([this.#engine.waitForIdle(), this.#incubate?.waitForIdle() ?? Promise.resolve()]);
  }

  hasLiveWork(): boolean {
    return this.#engine.hasLiveWork() || (this.#incubate?.hasLiveWork() ?? false);
  }

  recover(): Promise<void> {
    return this.#engine.recover();
  }

  onMessageAdded(listener: (ev: MessageAddedEvent) => void): () => void {
    this.#messageListeners.add(listener);
    return () => {
      this.#messageListeners.delete(listener);
    };
  }

  onChatUpdated(listener: (ev: ChatUpdatedEvent) => void): () => void {
    this.#chatListeners.add(listener);
    return () => {
      this.#chatListeners.delete(listener);
    };
  }

  create(input?: CreateChatThreadInput): CreateChatThreadResult {
    if (input?.projectId !== undefined && input.participants === undefined && input.title === undefined) {
      return this.#engine.getOrCreateProjectThread(input.projectId, {
        ...(input.callBudget !== undefined ? { callBudget: input.callBudget } : {}),
        ...(input.strictNoToolsOnly !== undefined
          ? { strictNoToolsOnly: input.strictNoToolsOnly }
          : {}),
      });
    }
    return this.#engine.createThread(input);
  }

  openProjectChat(
    projectId: string,
    opts?: { title?: string; callBudget?: number; strictNoToolsOnly?: boolean },
  ): CreateChatThreadResult {
    return this.#engine.getOrCreateProjectThread(projectId, opts);
  }

  list(opts?: { includeArchived?: boolean }): ChatThread[] {
    return this.#engine.listThreads(opts);
  }

  get(threadId: string, opts?: { afterSeq?: number }): (ChatThreadDetail & {
    budgetUsed: number;
    incubationAdmissionId?: string;
  }) | undefined {
    const detail = this.#engine.getThreadDetail(threadId, opts);
    if (!detail) return undefined;
    const incubationAdmissionId = this.#store.getLiveIncubationAdmissionId(threadId);
    return {
      ...detail,
      budgetUsed: this.#store.countBudgetUsage({ threadId }),
      ...(incubationAdmissionId ? { incubationAdmissionId } : {}),
    };
  }

  getTurn(turnId: string): ChatTurn | undefined {
    return this.#engine.getTurn(turnId);
  }

  waitTurn(threadId: string, turnId: string): Promise<ChatTurnOutcome | null> {
    return this.#engine.waitTurnOutcome(threadId, turnId);
  }

  updateMembers(threadId: string, input: UpdateChatThreadInput): UpdateChatThreadResult {
    return this.#engine.updateThread(threadId, input);
  }

  dispatch(input: ChatSendTargetInput): DispatchChatTargetResult {
    let targetThreadId = input.threadId?.trim();
    if (!targetThreadId) {
      if (!input.projectId?.trim()) {
        return { status: 'not_found' };
      }
      const resolved = this.#engine.getOrCreateProjectThread(input.projectId.trim());
      if (!resolved.ok) {
        return {
          status: resolved.reason,
          message: resolved.message,
          ...(resolved.modelId !== undefined ? { modelId: resolved.modelId } : {}),
          ...(resolved.channel !== undefined ? { channel: resolved.channel } : {}),
        };
      }
      targetThreadId = resolved.thread.id;
    }
    return this.#engine.dispatchMessage(targetThreadId, {
      ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
      text: input.text,
    });
  }

  dispatchReceipt(input: ChatSendTargetInput): ChatSendReceipt {
    const dispatched = this.dispatch(input);
    if (dispatched.status === 'accepted' || dispatched.status === 'deduplicated') {
      void dispatched.completion.catch(() => {});
      return {
        status: dispatched.status,
        thread: dispatched.thread,
        turn: dispatched.turn,
        userMessage: dispatched.userMessage,
      };
    }
    return dispatched;
  }

  async send(
    input: ChatSendTargetInput & { onMessage?: (msg: ChatMessage) => void },
  ): Promise<SendChatTargetResult> {
    const dispatched = this.dispatch(input);
    if (dispatched.status !== 'accepted' && dispatched.status !== 'deduplicated') {
      return dispatched;
    }
    const targetThreadId = dispatched.thread.id;
    const minSeq = dispatched.userMessage.seq;
    const unsub = input.onMessage
      ? this.#engine.onMessageAdded((ev) => {
          if (
            ev.threadId === targetThreadId &&
            ev.message.sender !== 'user' &&
            ev.message.seq > minSeq
          ) {
            input.onMessage!(ev.message);
          }
        })
      : undefined;
    try {
      return await dispatched.completion;
    } finally {
      unsub?.();
    }
  }

  stop(threadId: string, turnId: string): StopChatTurnResult {
    return this.#engine.stopTurn(threadId, turnId);
  }

  archive(threadId: string): ArchiveChatThreadResult {
    return this.#engine.archiveThread(threadId);
  }

  dispatchBudgetResume(threadId: string, itemId?: string): Promise<ChatTurnOutcome> | undefined {
    return this.#engine.dispatchBudgetResume(threadId, itemId);
  }

  syncTranscript(threadId: string): Promise<boolean> {
    return this.#engine.syncTranscript(threadId);
  }

  async incubateToProject(input: IncubateThreadInput): Promise<IncubateToProjectResult> {
    if (!this.#incubate) {
      return {
        status: 'failed',
        message: 'Incubation requires a workspace manager.',
      };
    }
    return this.#incubate.incubateToProject(input);
  }

  cancelIncubation(threadId: string): CancelIncubationResult {
    if (!this.#incubate) {
      return {
        ok: false,
        reason: 'no_active_incubation',
        message: 'Incubation requires a workspace manager.',
      };
    }
    return this.#incubate.cancelIncubation(threadId);
  }

  listIncubations(threadId?: string): IncubationRecord[] {
    return this.#incubate?.listIncubations(threadId) ?? this.#store.listIncubations(threadId);
  }

  getIncubation(id: string): IncubationRecord | undefined {
    return this.#incubate ? this.#incubate.getIncubation(id) : this.#store.getIncubation(id);
  }
}

export type { ModelId, StopChatTurnResult };
