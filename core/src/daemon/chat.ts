import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allowedProjectProfiles, CallBudgetSchema, MAX_CALL_BUDGET, projectRoleAllows, redactSecrets } from '@ensem/shared';
import type {
  Channel,
  ChatMessage,
  ChatThread,
  ChatTurn,
  ModelId,
  ModelProfile,
  Project,
} from '@ensem/shared';
import type { AgentRunner, RunResult } from '../agents/runner.ts';
import type { Inbox } from '../inbox.ts';
import type { Availability } from '../models/availability.ts';
import { defaultProfiles } from '../models/registry.ts';
import { createBudgetScope } from '../orchestrator/invocation.ts';
import { orderedProfiles, primaryRolePool, projectMainOrder } from '../orchestrator/role-selection.ts';
import {
  ChatThreadStateError,
  registerLiveOwner,
  unregisterLiveOwner,
} from '../store/repos.ts';
import type { StopChatTurnResult, Store, UpdateChatThreadPatch } from '../store/repos.ts';
import {
  DEFAULT_MAX_BACKFILL_CHARS,
  resolveTurnQueue,
} from './chat-context.ts';
import { readMemberChatPrompt } from './chat-context-read.ts';
import type { ChatOmittedRange } from './chat-context.ts';
import { ChatTranscriptExporter } from './chat-types.ts';
import type {
  ChatEngineDeps,
  ChatThreadDetail,
  ChatTurnOutcome,
  ChatUpdatedEvent,
  CreateChatThreadInput,
  CreateChatThreadResult,
  DispatchChatMessageResult,
  MessageAddedEvent,
  SendChatMessageInput,
  SendChatMessageResult,
  TranscriptExportHooks,
  UpdateChatThreadInput,
  UpdateChatThreadResult,
} from './chat-types.ts';

export type {
  ChatEngineDeps,
  ChatThreadDetail,
  ChatTurnOutcome,
  ChatUpdatedEvent,
  CreateChatThreadInput,
  CreateChatThreadResult,
  DispatchChatMessageResult,
  MessageAddedEvent,
  SendChatMessageInput,
  SendChatMessageResult,
  TranscriptExportHooks,
  UpdateChatThreadInput,
  UpdateChatThreadResult,
};

const DEFAULT_CHAT_TIMEOUT_MS = 180_000;
const MAX_RECENT_OUTCOMES = 64;

export class ChatEngine {
  readonly #store: Store;
  readonly #runner: AgentRunner;
  readonly #inbox: Inbox;
  readonly #availability: Availability;
  readonly #profiles: readonly ModelProfile[];
  readonly #configuredChatsRoot: string | undefined;
  #lazyFallbackRoot: string | undefined;
  readonly #timeoutMs: number;
  readonly #fixedTimeout: boolean;
  readonly #maxBackfillChars: number;
  readonly #externalTrackTask: (<T>(task: Promise<T>) => Promise<T>) | undefined;
  readonly #onBackgroundError: ChatEngineDeps['onBackgroundError'];
  readonly #exporter: ChatTranscriptExporter;

  readonly #turnControllers = new Map<string, { threadId: string; controller: AbortController }>();
  readonly #inFlightTurns = new Map<string, Promise<ChatTurnOutcome>>();
  readonly #recentOutcomes = new Map<string, ChatTurnOutcome>();
  readonly #activeTasks = new Set<Promise<unknown>>();
  readonly #messageListeners = new Set<(ev: MessageAddedEvent) => void>();
  readonly #chatListeners = new Set<(ev: ChatUpdatedEvent) => void>();
  #closed = false;

  constructor(deps: ChatEngineDeps) {
    this.#store = deps.store;
    this.#runner = deps.runner;
    this.#inbox = deps.inbox;
    this.#availability = deps.availability;
    this.#profiles = deps.profiles ?? defaultProfiles();
    if (deps.chatsRoot) {
      this.#configuredChatsRoot = deps.chatsRoot;
    } else if (deps.store.dataDir) {
      this.#configuredChatsRoot = join(deps.store.dataDir, 'chats');
    }
    this.#timeoutMs = deps.timeoutMs ?? DEFAULT_CHAT_TIMEOUT_MS;
    this.#fixedTimeout = deps.timeoutMs !== undefined;
    this.#maxBackfillChars = deps.maxBackfillChars ?? DEFAULT_MAX_BACKFILL_CHARS;
    this.#externalTrackTask = deps.trackTask;
    this.#onBackgroundError = deps.onBackgroundError;
    this.#exporter = new ChatTranscriptExporter(
      this.#store,
      () => this.chatsRoot,
      deps.exportHooks,
    );
  }

  get chatsRoot(): string {
    return (
      this.#configuredChatsRoot ??
      (this.#lazyFallbackRoot ??= mkdtempSync(join(tmpdir(), 'ensem-mem-chats-')))
    );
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

  abortAll(): void {
    this.#closed = true;
    for (const entry of this.#turnControllers.values()) {
      entry.controller.abort();
    }
    this.#turnControllers.clear();
    this.#messageListeners.clear();
    this.#chatListeners.clear();
    if (this.#lazyFallbackRoot && this.#activeTasks.size === 0 && !this.#exporter.hasPending) {
      rmSync(this.#lazyFallbackRoot, { recursive: true, force: true });
      this.#lazyFallbackRoot = undefined;
    }
  }

  async waitForIdle(): Promise<void> {
    while (this.#activeTasks.size > 0) {
      await Promise.allSettled([...this.#activeTasks]);
    }
    await this.#exporter.waitForIdle();
    if (this.#closed && this.#lazyFallbackRoot) {
      rmSync(this.#lazyFallbackRoot, { recursive: true, force: true });
      this.#lazyFallbackRoot = undefined;
    }
  }

  hasLiveWork(): boolean {
    return (
      this.#activeTasks.size > 0 ||
      this.#inFlightTurns.size > 0 ||
      this.#exporter.hasPending
    );
  }

  async close(): Promise<void> {
    this.abortAll();
    await this.waitForIdle();
  }

  listThreads(opts?: { includeArchived?: boolean }): ChatThread[] {
    const all = this.#store.listChatThreads();
    return opts?.includeArchived ? all : all.filter((t) => t.status !== 'archived');
  }

  getThreadDetail(threadId: string, opts?: { afterSeq?: number }): ChatThreadDetail | undefined {
    const thread = this.#store.getChatThread(threadId);
    if (!thread) return undefined;
    const messages = this.#store.listMessages(
      { threadId },
      opts?.afterSeq !== undefined ? { afterSeq: opts.afterSeq } : undefined,
    );
    const turns = this.#store.listChatTurns(threadId);
    const activeTurn = turns.find((t) => t.status === 'running') ?? null;
    return { thread, messages, turns, activeTurn };
  }

  getTurn(turnId: string): ChatTurn | undefined {
    return this.#store.getChatTurn(turnId);
  }

  waitForTurn(turnId: string): Promise<ChatTurnOutcome> | undefined {
    return this.#inFlightTurns.get(turnId);
  }

  resolveTurnOutcome(threadId: string, turnId: string): ChatTurnOutcome | null {
    const turn = this.#store.getChatTurn(turnId);
    const thread = this.#store.getChatThread(threadId);
    if (!turn || !thread || turn.threadId !== threadId) return null;
    const messages = this.#store.listMessages({ threadId });
    const cached = this.#recentOutcomes.get(turnId);
    if (cached) {
      if (cached.status === 'failed' && turn.status === 'stopped') {
        return { status: 'failed', thread, turn, messages, error: cached.error };
      }
      if (cached.status === 'budget_exhausted' && turn.status === 'running') {
        if (
          (!this.#inFlightTurns.has(turnId) && turn.ownerId === cached.turn.ownerId) ||
          this.#store.countBudgetUsage({ threadId }) >= thread.callBudget
        ) {
          return { status: 'budget_exhausted', thread, turn, messages };
        }
      } else if (cached.status === turn.status) {
        return { status: cached.status, thread, turn, messages };
      }
    }
    const status =
      turn.status === 'completed'
        ? 'completed'
        : turn.status === 'stopped'
          ? 'stopped'
          : this.#store.countBudgetUsage({ threadId }) >= thread.callBudget
            ? 'budget_exhausted'
            : this.#closed
              ? 'stopped'
              : 'running';
    return { status, thread, turn, messages };
  }

  async waitTurnOutcome(threadId: string, turnId: string): Promise<ChatTurnOutcome | null> {
    const turn = this.#store.getChatTurn(turnId);
    const thread = this.#store.getChatThread(threadId);
    if (!turn || !thread || turn.threadId !== threadId) return null;
    const inFlight = this.#inFlightTurns.get(turnId);
    if (inFlight) return inFlight;
    return this.resolveTurnOutcome(threadId, turnId);
  }

  createThread(input?: CreateChatThreadInput): CreateChatThreadResult {
    if (input?.callBudget !== undefined && !CallBudgetSchema.safeParse(input.callBudget).success) {
      return {
        ok: false,
        reason: 'invalid_budget',
        message: 'Chat thread call budget must be an integer between 1 and ' + MAX_CALL_BUDGET + '.',
      };
    }

    const project = input?.projectId === undefined ? undefined : this.#store.getProject(input.projectId);
    if (input?.projectId !== undefined && !project) {
      return { ok: false, reason: 'project_not_found', message: `Project not found: ${input.projectId}` };
    }
    const strictNoToolsOnly = input?.strictNoToolsOnly ?? true;
    const catalog = project
      ? orderedProfiles(allowedProjectProfiles(project, this.#profiles), project.allowedModels)
      : this.#profiles;
    const eligible = catalog.filter(profile => !strictNoToolsOnly ||
      (this.#runner.canUseInChat?.(profile.channel, { strictNoToolsOnly: true }) ?? true));
    const projectMembers = project
      ? this.#defaultProjectMembers(project, eligible.length ? eligible : catalog)
      : undefined;
    const rawParticipants = input?.participants !== undefined
      ? [...new Set(input.participants.map(v => v.trim()).filter(Boolean))]
      : projectMembers?.participants ?? eligible.map(profile => profile.id);
    const mainModel = input?.mainModel?.trim() || (input?.participants === undefined ? projectMembers?.main : '') ||
      rawParticipants[0] || '';

    const modelCheck = this.#validateParticipants(rawParticipants, mainModel, strictNoToolsOnly, project);
    if (!modelCheck.ok) return modelCheck;

    let thread = this.#store.insertChatThread({
      ...(input?.id !== undefined ? { id: input.id } : {}),
      title: input?.title?.trim() || 'Untitled Chat',
      participants: rawParticipants,
      mainModel,
      ...(input?.callBudget !== undefined ? { callBudget: input.callBudget } : {}),
      strictNoToolsOnly,
    });

    if (input?.projectId !== undefined) {
      thread = this.#store.convertChatThreadToProject(thread.id, input.projectId);
    }

    this.#emitChatUpdated(thread);
    return { ok: true, thread };
  }

  getOrCreateProjectThread(
    projectId: string,
    opts?: { title?: string; callBudget?: number; strictNoToolsOnly?: boolean },
  ): CreateChatThreadResult {
    const project = this.#store.getProject(projectId);
    if (!project) {
      return {
        ok: false,
        reason: 'project_not_found',
        message: `Project not found: ${projectId}`,
      };
    }

    const existing = this.#store
      .listChatThreads()
      .find((t) => t.projectId === projectId && t.status !== 'archived');
    if (existing) {
      return { ok: true, thread: existing };
    }

    return this.createThread({
      title: opts?.title ?? `${project.name} Chat`,
      ...(opts?.callBudget !== undefined ? { callBudget: opts.callBudget } : {}),
      strictNoToolsOnly: opts?.strictNoToolsOnly ?? true,
      projectId,
    });
  }

  updateThread(threadId: string, input: UpdateChatThreadInput): UpdateChatThreadResult {
    const current = this.#store.getChatThread(threadId);
    if (!current) {
      return { ok: false, reason: 'not_found', message: `Chat thread not found: ${threadId}` };
    }
    if (current.status === 'archived') {
      return { ok: false, reason: 'archived', message: `Chat thread is archived: ${threadId}` };
    }
    if (input.callBudget !== undefined && !CallBudgetSchema.safeParse(input.callBudget).success) {
      return {
        ok: false,
        reason: 'invalid_budget',
        message: 'Chat thread call budget must be an integer between 1 and ' + MAX_CALL_BUDGET + '.',
      };
    }

    const nextParticipants =
      input.participants !== undefined
        ? [...new Set(input.participants.map((v) => v.trim()).filter(Boolean))]
        : current.participants;
    const nextMain =
      input.mainModel !== undefined
        ? input.mainModel.trim()
        : nextParticipants.includes(current.mainModel)
          ? current.mainModel
          : (nextParticipants[0] ?? '');
    const nextStrict =
      input.strictNoToolsOnly !== undefined
        ? input.strictNoToolsOnly
        : Boolean(current.strictNoToolsOnly);

    const project = current.projectId ? this.#store.getProject(current.projectId) : undefined;
    const modelCheck = this.#validateParticipants(nextParticipants, nextMain, nextStrict, project);
    if (!modelCheck.ok) return modelCheck;

    const sessionResets: Record<ModelId, string | null> = {};
    const seenResets: Record<ModelId, number | null> = {};
    for (const resetId of input.resetSessions ?? []) {
      sessionResets[resetId] = null;
      seenResets[resetId] = null;
    }

    const patch: UpdateChatThreadPatch = {
      ...(input.expectedSettings ? { expectedSettings: input.expectedSettings } : {}),
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.participants !== undefined ? { participants: nextParticipants } : {}),
      ...((input.mainModel !== undefined || nextMain !== current.mainModel) ? { mainModel: nextMain } : {}),
      ...(input.callBudget !== undefined ? { callBudget: input.callBudget } : {}),
      ...(input.strictNoToolsOnly !== undefined ? { strictNoToolsOnly: nextStrict } : {}),
      ...(Object.keys(sessionResets).length > 0
        ? { sessions: sessionResets, lastSeenSeq: seenResets }
        : {}),
      ...(input.confirmedDecisions !== undefined
        ? { confirmedDecisions: input.confirmedDecisions }
        : {}),
    };

    try {
      const updated = this.#store.updateChatThread(threadId, patch);
      this.#emitChatUpdated(updated);
      return { ok: true, thread: updated };
    } catch (err) {
      if (err instanceof Error && err.name === 'ChatDecisionProvenanceError') {
        return {
          ok: false,
          reason: 'invalid_decision_provenance',
          message: err.message,
        };
      }
      if (err instanceof ChatThreadStateError) {
        const latestStatus = this.#store.getChatThread(threadId)?.status;
        return {
          ok: false,
          reason: latestStatus === 'archived' ? 'archived' : 'invalid_state',
          message: err.message,
        };
      }
      throw err;
    }
  }

  archiveThread(threadId: string): { ok: true; thread: ChatThread } | { ok: false; reason: 'not_found' | 'incubating'; message: string } {
    const cur = this.#store.getChatThread(threadId);
    if (!cur) {
      return { ok: false, reason: 'not_found', message: `Chat thread not found: ${threadId}` };
    }
    try {
      const archived = this.#store.archiveChatThread(threadId);
      for (const [turnId, entry] of [...this.#turnControllers.entries()]) {
        if (entry.threadId === threadId) {
          entry.controller.abort();
          this.#turnControllers.delete(turnId);
          this.#recentOutcomes.delete(turnId);
        }
      }
      this.#emitChatUpdated(archived);
      return { ok: true, thread: archived };
    } catch (err) {
      if (err instanceof ChatThreadStateError) {
        return { ok: false, reason: 'incubating', message: err.message };
      }
      throw err;
    }
  }

  stopTurn(threadId: string, turnId: string): StopChatTurnResult {
    const result = this.#store.stopChatTurn(threadId, turnId);
    if (result.stopped) {
      this.#recentOutcomes.delete(turnId);
      const active = this.#turnControllers.get(turnId);
      if (active && active.threadId === threadId) {
        active.controller.abort();
        this.#turnControllers.delete(turnId);
      }
      const thread = this.#store.getChatThread(threadId);
      if (thread) {
        this.#emitChatUpdated(thread, result.turn);
      }
    }
    return result;
  }

  dispatchMessage(threadId: string, input: SendChatMessageInput): DispatchChatMessageResult {
    const text = input.text.trim();
    if (!text) return { status: 'empty_message' };
    const requestId = (input.requestId ?? randomUUID()).trim();
    if (!requestId) return { status: 'invalid_request_id' };

    const thread = this.#store.getChatThread(threadId);
    if (!thread) return { status: 'not_found' };

    const existingTurn = this.#store
      .listChatTurns(threadId)
      .find((t) => t.requestId === requestId);
    let queue: ModelId[];
    if (existingTurn) {
      const existingMsg = this.#store
        .listMessages({ threadId })
        .find((m) => m.id === existingTurn.userMessageId);
      queue =
        existingMsg && existingMsg.text === redactSecrets(text)
          ? [...existingTurn.queue]
          : resolveTurnQueue(thread.participants, thread.mainModel, text);
    } else {
      queue = resolveTurnQueue(thread.participants, thread.mainModel, text);
    }

    if (!existingTurn && thread.projectId && thread.status !== 'archived') {
      const project = this.#store.getProject(thread.projectId);
      const members = queue.includes(thread.mainModel) ? queue : [...queue, thread.mainModel];
      const check = this.#validateParticipants(members, thread.mainModel, Boolean(thread.strictNoToolsOnly), project);
      if (!check.ok) {
        return {
          status: check.reason, message: check.message,
          ...(check.modelId ? { modelId: check.modelId } : {}),
          ...(check.channel ? { channel: check.channel } : {}),
        };
      }
    }

    const ownerId = this.#store.createOwnerId();
    const claimed = this.#store.claimChatTurn(threadId, {
      requestId,
      text,
      queue,
      ownerId,
    });

    if (claimed.status === 'not_found') return { status: 'not_found' };
    if (claimed.status === 'archived') return { status: 'archived' };
    if (claimed.status === 'busy') return { status: 'busy', activeTurnId: claimed.activeTurnId };
    if (claimed.status === 'request_id_conflict') {
      return { status: 'request_id_conflict', existingTurn: claimed.existingTurn };
    }
    if (claimed.status === 'invalid_queue') {
      return {
        status: 'invalid_queue',
        reason: claimed.reason,
        ...(claimed.modelId !== undefined ? { modelId: claimed.modelId } : {}),
      };
    }

    if (claimed.status === 'deduplicated') {
      const existingFlight = this.#inFlightTurns.get(claimed.turn.id);
      if (existingFlight) {
        return {
          status: 'deduplicated',
          thread,
          turn: claimed.turn,
          userMessage: claimed.userMessage,
          completion: existingFlight,
        };
      }
      if (claimed.turn.status === 'running' && !this.#closed) {
        const resumed = this.#store.prepareChatTurnResume(threadId, ownerId, { turnId: claimed.turn.id });
        const completion = resumed?.turn ? this.#launchTurn(threadId, resumed.turn, ownerId) : undefined;
        if (resumed?.budgetChanged) this.#emitChatUpdated(resumed.thread);
        if (resumed?.turn && completion) {
          return {
            status: 'deduplicated',
            thread: resumed.thread,
            turn: resumed.turn,
            userMessage: claimed.userMessage,
            completion,
          };
        }
      }
      const resolvedOutcome = this.resolveTurnOutcome(threadId, claimed.turn.id) ?? {
        status: claimed.turn.status === 'completed' ? ('completed' as const) : ('stopped' as const),
        thread,
        turn: claimed.turn,
        messages: this.#store.listMessages({ threadId }),
      };
      return {
        status: 'deduplicated',
        thread: resolvedOutcome.thread,
        turn: resolvedOutcome.turn,
        userMessage: claimed.userMessage,
        completion: Promise.resolve(resolvedOutcome),
      };
    }

    const freshThread = this.#store.getChatThread(threadId)!;
    const completion = this.#launchTurn(threadId, claimed.turn, ownerId);
    this.#emitMessageAdded(threadId, claimed.userMessage);
    this.#emitChatUpdated(freshThread, claimed.turn);
    return {
      status: 'accepted',
      thread: freshThread,
      turn: claimed.turn,
      userMessage: claimed.userMessage,
      completion,
    };
  }

  async sendMessage(threadId: string, input: SendChatMessageInput): Promise<SendChatMessageResult> {
    const dispatched = this.dispatchMessage(threadId, input);
    if (dispatched.status === 'accepted' || dispatched.status === 'deduplicated') {
      return dispatched.completion;
    }
    return dispatched;
  }

  dispatchBudgetResume(threadId: string, itemId?: string): Promise<ChatTurnOutcome> | undefined {
    if (this.#closed) return undefined;
    const nextOwner = this.#store.createOwnerId();
    const resumed = this.#store.prepareChatTurnResume(threadId, nextOwner, itemId ? { itemId } : undefined);
    if (!resumed) return undefined;
    const completion = resumed.turn ? this.#launchTurn(threadId, resumed.turn, nextOwner) : undefined;
    if (resumed.budgetChanged) this.#emitChatUpdated(resumed.thread);
    if (completion) return completion;
    const existingFlight = resumed.activeTurnId ? this.#inFlightTurns.get(resumed.activeTurnId) : undefined;
    // Approval can arrive while the old task is flushing its budget-exhausted outcome.
    return existingFlight?.then(outcome => {
      if (outcome.status !== 'budget_exhausted' ||
          this.#store.countBudgetUsage({ threadId }) >= outcome.thread.callBudget) return outcome;
      return this.dispatchBudgetResume(threadId, itemId) ?? outcome;
    });
  }

  async resumeThreadAfterBudget(threadId: string, itemId?: string): Promise<ChatTurnOutcome> {
    const running = this.dispatchBudgetResume(threadId, itemId);
    if (running) return running;
    const thread = this.#store.getChatThread(threadId);
    if (!thread) throw new Error(`Chat thread not found: ${threadId}`);
    const lastTurn = this.#store.listChatTurns(threadId).at(-1);
    if (!lastTurn) throw new Error(`No chat turn found for thread: ${threadId}`);
    return (
      this.resolveTurnOutcome(threadId, lastTurn.id) ?? {
        status: lastTurn.status === 'completed' ? 'completed' : 'stopped',
        thread,
        turn: lastTurn,
        messages: this.#store.listMessages({ threadId }),
      }
    );
  }

  /**
   * 启动恢复：补齐缺失或落后的 `transcript.md`（零模型调用），并从 `nextIndex` 接续未跑完的 `running` 轮次。
   */
  async recover(): Promise<void> {
    if (this.#closed) return;
    const threads = this.#store.listChatThreads();
    for (const thread of threads) {
      try {
        await this.syncTranscript(thread.id);
      } catch (error) {
        this.#reportBackgroundError('chatTranscriptRecoveryFailed', error);
      }
      void this.dispatchBudgetResume(thread.id)?.catch(error => this.#reportBackgroundError('chatRecoveryFailed', error));
    }
  }

  syncTranscript(threadId: string): Promise<boolean> {
    return this.#exporter.syncIfNeeded(threadId);
  }

  #launchTurn(threadId: string, turn: ChatTurn, ownerId: string): Promise<ChatTurnOutcome> {
    const ac = new AbortController();
    this.#recentOutcomes.delete(turn.id);
    this.#turnControllers.set(turn.id, { threadId, controller: ac });
    registerLiveOwner(ownerId);

    const run = (async (): Promise<ChatTurnOutcome> => {
      try {
        const outcome = await this.#executeTurnSlots(threadId, turn.id, ownerId, ac);
        await this.#exporter.exportSafe(threadId);
        const latestThread = this.#store.getChatThread(threadId) ?? outcome.thread;
        const latestTurn = this.#store.getChatTurn(turn.id) ?? outcome.turn;
        const finalOutcome: ChatTurnOutcome = {
          ...outcome,
          thread: latestThread,
          turn: latestTurn,
          messages: this.#store.listMessages({ threadId }),
        };
        this.#recordRecentOutcome(turn.id, finalOutcome);
        return finalOutcome;
      } catch (error) {
        this.#reportBackgroundError('chatTurnFailed', error);
        const stopped = this.#store.stopChatTurn(threadId, turn.id, ownerId);
        const thread = this.#store.getChatThread(threadId);
        if (!thread) throw error;
        const latestTurn = stopped.turn ?? turn;
        if (stopped.stopped) this.#emitChatUpdated(thread, latestTurn);
        const messages = this.#store.listMessages({ threadId });
        if (!stopped.stopped) {
          return { status: latestTurn.status === 'completed' ? 'completed' : 'stopped', thread, turn: latestTurn, messages };
        }

        const message = 'Chat turn failed unexpectedly. Send a new message to retry.';
        const outcome: ChatTurnOutcome = { status: 'failed', thread, turn: latestTurn, messages, error: message };
        this.#recordRecentOutcome(turn.id, outcome);
        try {
          this.#inbox.emitEscalation({ threadId, from: thread.mainModel, reason: 'other', text: message });
        } catch (failure) {
          this.#reportBackgroundError('chatFailureNotificationFailed', failure);
        }
        return outcome;
      } finally {
        try {
          this.#store.releaseOwnerInvocations(ownerId);
        } catch (error) {
          this.#reportBackgroundError('chatInvocationCleanupFailed', error);
        }
        unregisterLiveOwner(ownerId);
        const curCtrl = this.#turnControllers.get(turn.id);
        if (curCtrl?.controller === ac) {
          this.#turnControllers.delete(turn.id);
        }
        this.#inFlightTurns.delete(turn.id);
      }
    })();

    const tracked = this.#track(run);
    this.#inFlightTurns.set(turn.id, tracked);
    return tracked;
  }

  async #executeTurnSlots(
    threadId: string,
    turnId: string,
    ownerId: string,
    ac: AbortController,
  ): Promise<ChatTurnOutcome> {
    const threadDir = join(this.chatsRoot, threadId);
    await mkdir(threadDir, { recursive: true });

    while (true) {
      const curTurn = this.#store.getChatTurn(turnId);
      const curThread = this.#store.getChatThread(threadId);
      if (!curTurn || !curThread) {
        throw new Error(`Chat turn or thread disappeared: ${threadId}/${turnId}`);
      }
      if (curTurn.status !== 'running' || curTurn.ownerId !== ownerId) {
        return {
          status: curTurn.status === 'completed' ? 'completed' : 'stopped',
          thread: curThread,
          turn: curTurn,
          messages: this.#store.listMessages({ threadId }),
        };
      }
      if (this.#closed || ac.signal.aborted) {
        return {
          status: 'stopped',
          thread: curThread,
          turn: this.#store.getChatTurn(turnId) ?? curTurn,
          messages: this.#store.listMessages({ threadId }),
        };
      }
      if (curTurn.nextIndex >= curTurn.queue.length) {
        return {
          status: 'completed',
          thread: curThread,
          turn: curTurn,
          messages: this.#store.listMessages({ threadId }),
        };
      }

      const slotIndex = curTurn.nextIndex;
      const memberId = curTurn.queue[slotIndex]!;
      const role = memberId === curThread.mainModel ? ('main' as const) : ('discussant' as const);
      const profile = this.#profiles.find((p) => p.id === memberId);

      if (!profile) {
        const stopped = this.#store.stopChatTurn(threadId, turnId, ownerId);
        if (!stopped.stopped) {
          return {
            status: stopped.turn?.status === 'completed' ? 'completed' : 'stopped',
            thread: this.#store.getChatThread(threadId) ?? curThread,
            turn: stopped.turn ?? curTurn,
            messages: this.#store.listMessages({ threadId }),
          };
        }
        const msg = `Model profile "${memberId}" is not registered`;
        this.#inbox.emitEscalation({ threadId, from: memberId, reason: 'other', text: msg });
        return {
          status: 'failed',
          thread: this.#store.getChatThread(threadId)!,
          turn: stopped.turn ?? this.#store.getChatTurn(turnId)!,
          messages: this.#store.listMessages({ threadId }),
          error: msg,
        };
      }

      const slotBudget = createBudgetScope(
        this.#store,
        { threadId },
        ownerId,
        {
          phase: 'chatting',
          requirementId: null,
          modelId: memberId,
          role,
          round: slotIndex + 1,
        },
        { fixedTimeout: this.#fixedTimeout },
      );

      if (!slotBudget.canInvoke()) {
        this.#inbox.emitEscalation({
          threadId,
          from: memberId,
          reason: 'budget',
          text: `Chat thread call budget (${curThread.callBudget}) reached before ${memberId} could reply in "${curThread.title}"`,
        });
        return {
          status: 'budget_exhausted',
          thread: this.#store.getChatThread(threadId)!,
          turn: curTurn,
          messages: this.#store.listMessages({ threadId }),
        };
      }

      let res: RunResult<unknown>;
      let usedFallbackRebuild = false;
      let reservedIds: string[] = [];
      let omittedRanges: ChatOmittedRange[] = [];
      try {
        let prepared = readMemberChatPrompt(this.#store, curThread, memberId, this.#maxBackfillChars);

        const invokeOnce = (p: typeof prepared) =>
          this.#runner.run({
            profile,
            cwd: threadDir,
            timeoutMs: this.#timeoutMs,
            sandbox: 'none',
            persistSession: true,
            strictNoToolsOnly: Boolean(curThread.strictNoToolsOnly),
            prompt: p.prompt,
            ...(p.resumeSessionId !== undefined ? { resumeSessionId: p.resumeSessionId } : {}),
            signal: ac.signal,
            reserveInvocation: (meta) =>
              slotBudget.reserve({
                ...meta,
                resumedSession: p.resumedSession,
                promptChars: p.promptChars,
                incrementalChars: p.incrementalChars,
                cumulativeHistoryChars: p.cumulativeHistoryChars,
              }),
          });

        const firstRes = await invokeOnce(prepared);
        res = firstRes;

        if (
          !firstRes.ok &&
          firstRes.error === 'failed' &&
          prepared.resumeSessionId !== undefined &&
          !this.#closed &&
          !ac.signal.aborted
        ) {
          const freshTurn = this.#store.getChatTurn(turnId);
          const freshThread = this.#store.getChatThread(threadId);
          if (
            freshTurn?.status === 'running' &&
            freshTurn.ownerId === ownerId &&
            freshTurn.nextIndex === slotIndex &&
            freshThread &&
            slotBudget.canInvoke()
          ) {
            usedFallbackRebuild = true;
            prepared = readMemberChatPrompt(this.#store, freshThread, memberId, this.#maxBackfillChars, true);
            const secondRes = await invokeOnce(prepared);
            const totalCost =
              firstRes.costUsd !== undefined || secondRes.costUsd !== undefined
                ? (firstRes.costUsd ?? 0) + (secondRes.costUsd ?? 0)
                : undefined;
            res = {
              ...secondRes,
              durationMs: firstRes.durationMs + secondRes.durationMs,
              ...(totalCost !== undefined ? { costUsd: totalCost } : {}),
            };
          }
        }

        reservedIds = slotBudget.takeReservedIds();
        omittedRanges = prepared.omittedRanges;
      } finally {
        slotBudget.release();
      }

      const totalInvocations = reservedIds.length || (res.invocations ?? 1);

      if (res.error === 'aborted') {
        if (reservedIds.length > 0) {
          this.#store.insertCall(
            {
              id: randomUUID(),
              projectId: curThread.projectId ?? null,
              threadId,
              requirementId: null,
              modelId: memberId,
              role,
              round: slotIndex + 1,
              verdict: 'interrupted',
              durationMs: res.durationMs,
              invocations: reservedIds.length,
              ...(res.costUsd !== undefined ? { costUsd: res.costUsd } : {}),
              ...(res.sessionId !== undefined ? { sessionId: res.sessionId } : {}),
            },
            { releaseReservationIds: reservedIds },
          );
        }
        if (!this.#closed && !ac.signal.aborted) throw new Error('Chat agent invocation aborted unexpectedly');
        return {
          status: 'stopped',
          thread: this.#store.getChatThread(threadId)!,
          turn: this.#store.getChatTurn(turnId) ?? curTurn,
          messages: this.#store.listMessages({ threadId }),
        };
      }

      if (res.error === 'budget_exhausted') {
        if (reservedIds.length > 0) {
          this.#store.insertCall(
            {
              id: randomUUID(),
              projectId: curThread.projectId ?? null,
              threadId,
              requirementId: null,
              modelId: memberId,
              role,
              round: slotIndex + 1,
              durationMs: res.durationMs,
              invocations: reservedIds.length,
              ...(res.costUsd !== undefined ? { costUsd: res.costUsd } : {}),
              ...(res.sessionId !== undefined ? { sessionId: res.sessionId } : {}),
            },
            { releaseReservationIds: reservedIds },
          );
        }
        const latestTurn = this.#store.getChatTurn(turnId) ?? curTurn;
        const latestThread = this.#store.getChatThread(threadId) ?? curThread;
        if (latestTurn.status !== 'running' || latestTurn.ownerId !== ownerId) {
          return {
            status: latestTurn.status === 'completed' ? 'completed' : 'stopped',
            thread: latestThread,
            turn: latestTurn,
            messages: this.#store.listMessages({ threadId }),
          };
        }
        this.#inbox.emitEscalation({
          threadId,
          from: memberId,
          reason: 'budget',
          text: `Chat thread call budget (${latestThread.callBudget}) reached before ${memberId} could reply in "${latestThread.title}"`,
        });
        return {
          status: 'budget_exhausted',
          thread: latestThread,
          turn: latestTurn,
          messages: this.#store.listMessages({ threadId }),
        };
      }

      if (!res.ok) {
        this.#availability.recordError(memberId, res.error, res.retryAfterMs, res.resetAt);
        if (reservedIds.length > 0 || (res.invocations ?? 0) > 0) {
          this.#store.insertCall(
            {
              id: randomUUID(),
              projectId: curThread.projectId ?? null,
              threadId,
              requirementId: null,
              modelId: memberId,
              role,
              round: slotIndex + 1,
              durationMs: res.durationMs,
              invocations: totalInvocations,
              ...(res.costUsd !== undefined ? { costUsd: res.costUsd } : {}),
              ...(res.sessionId !== undefined ? { sessionId: res.sessionId } : {}),
            },
            { releaseReservationIds: reservedIds },
          );
        }
        const stopped = this.#store.stopChatTurn(threadId, turnId, ownerId);
        const latestThread = this.#store.getChatThread(threadId) ?? curThread;
        const latestTurn = stopped.turn ?? this.#store.getChatTurn(turnId) ?? curTurn;
        if (!stopped.stopped) {
          return {
            status: latestTurn.status === 'completed' ? 'completed' : 'stopped',
            thread: latestThread,
            turn: latestTurn,
            messages: this.#store.listMessages({ threadId }),
          };
        }
        this.#inbox.emitEscalation({
          threadId,
          from: memberId,
          reason: 'other',
          text: `Agent "${memberId}" failed in chat "${latestThread.title}": ${res.text}`,
        });
        this.#emitChatUpdated(latestThread, latestTurn);
        return {
          status: 'failed',
          thread: latestThread,
          turn: latestTurn,
          messages: this.#store.listMessages({ threadId }),
          error: res.text,
        };
      }

      const committed = this.#store.commitChatTurnSlot({
        turnId,
        expectedNextIndex: slotIndex,
        expectedOwnerId: ownerId,
        memberId,
        omittedRanges,
        ...(res.sessionId !== undefined
          ? { sessionId: res.sessionId }
          : usedFallbackRebuild
            ? { sessionId: null }
            : {}),
        message: {
          sender: memberId,
          ...(role === 'main' ? { roleTag: 'main' } : {}),
          text: res.text.trim() || '(empty reply)',
        },
        call: {
          id: randomUUID(),
          projectId: curThread.projectId ?? null,
          threadId,
          requirementId: null,
          modelId: memberId,
          role,
          round: slotIndex + 1,
          durationMs: res.durationMs,
          invocations: totalInvocations,
          ...(res.costUsd !== undefined ? { costUsd: res.costUsd } : {}),
          ...(res.sessionId !== undefined ? { sessionId: res.sessionId } : {}),
        },
        releaseReservationIds: reservedIds,
      });

      if (!committed.committed) {
        return {
          status: 'stopped',
          thread: this.#store.getChatThread(threadId)!,
          turn: committed.turn ?? this.#store.getChatTurn(turnId) ?? curTurn,
          messages: this.#store.listMessages({ threadId }),
        };
      }

      const updatedThread = this.#store.getChatThread(threadId)!;
      if (committed.message) {
        this.#emitMessageAdded(threadId, committed.message);
      }
      this.#emitChatUpdated(updatedThread, committed.turn);

      if (committed.turn.status === 'completed') {
        return {
          status: 'completed',
          thread: updatedThread,
          turn: committed.turn,
          messages: this.#store.listMessages({ threadId }),
        };
      }
    }
  }

  #reportBackgroundError(event: string, error: unknown): void {
    try {
      this.#onBackgroundError?.(event, error);
    } catch {
      // Diagnostics must not prevent stopping or cleaning up a turn.
    }
  }

  #recordRecentOutcome(turnId: string, outcome: ChatTurnOutcome): void {
    this.#recentOutcomes.delete(turnId);
    if (this.#recentOutcomes.size >= MAX_RECENT_OUTCOMES) {
      const oldest = this.#recentOutcomes.keys().next().value;
      if (oldest !== undefined) this.#recentOutcomes.delete(oldest);
    }
    this.#recentOutcomes.set(turnId, outcome);
  }

  #defaultProjectMembers(project: Project, eligible: readonly ModelProfile[]) {
    const mainChoices = projectMainOrder(project, eligible);
    const main = mainChoices.find(profile => this.#availability.isUp(profile.id)) ?? mainChoices[0];
    const policy = project.config.roleModels?.discussant;
    const peers = eligible.filter(profile => profile.id !== main?.id);
    const preferred = policy ? primaryRolePool(peers, policy) : peers;
    const backup = policy && orderedProfiles(peers, policy.backups).find(profile => this.#availability.isUp(profile.id));
    const participants = policy && backup && !preferred.some(profile => this.#availability.isUp(profile.id))
      ? [backup] : preferred;
    return {
      main: main?.id,
      participants: main ? [main.id, ...participants.map(profile => profile.id)] : [],
    };
  }

  #validateParticipants(
    participants: readonly ModelId[],
    mainModel: ModelId,
    strictNoToolsOnly: boolean,
    project?: Project,
  ):
    | { ok: true }
    | {
        ok: false;
        reason: 'invalid_models' | 'strict_channel_violation';
        message: string;
        modelId?: ModelId;
        channel?: Channel;
      } {
    if (participants.length === 0 || !mainModel || !participants.includes(mainModel)) {
      return {
        ok: false,
        reason: 'invalid_models',
        message: 'Select at least one known participant and a main model from that list.',
      };
    }

    const allowed = project ? new Set(allowedProjectProfiles(project, this.#profiles).map(profile => profile.id)) : undefined;
    for (const id of participants) {
      if (project && (!allowed?.has(id) || !projectRoleAllows(project, id === mainModel ? 'main' : 'discussant', id))) {
        return { ok: false, reason: 'invalid_models', modelId: id, message: `Model "${id}" is outside project chat permissions. Update the members before sending again.` };
      }
      const profile = this.#profiles.find((p) => p.id === id);
      if (!profile) {
        return {
          ok: false,
          reason: 'invalid_models',
          message: `Unknown model profile: ${id}`,
          modelId: id,
        };
      }
      if (
        strictNoToolsOnly &&
        this.#runner.canUseInChat &&
        !this.#runner.canUseInChat(profile.channel, { strictNoToolsOnly: true })
      ) {
        return {
          ok: false,
          reason: 'strict_channel_violation',
          modelId: id,
          channel: profile.channel,
          message: `Model "${id}" uses channel "${profile.channel}", which does not enforce strict-no-tools in group chat. Disable strictNoToolsOnly explicitly to allow read-only tool channels.`,
        };
      }
    }

    return { ok: true };
  }

  #track<T>(task: Promise<T>): Promise<T> {
    this.#activeTasks.add(task);
    const remove = () => {
      this.#activeTasks.delete(task);
    };
    void task.then(remove, remove);
    return this.#externalTrackTask ? this.#externalTrackTask(task) : task;
  }

  #emitMessageAdded(threadId: string, message: ChatMessage): void {
    for (const fn of [...this.#messageListeners]) {
      try {
        fn({ threadId, message });
      } catch {
        // Isolate observer exceptions.
      }
    }
  }

  #emitChatUpdated(thread: ChatThread, turn?: ChatTurn): void {
    const ev: ChatUpdatedEvent = {
      threadId: thread.id,
      thread,
      ...(turn !== undefined ? { turn } : {}),
    };
    for (const fn of [...this.#chatListeners]) {
      try {
        fn(ev);
      } catch {
        // Isolate observer exceptions.
      }
    }
  }
}
