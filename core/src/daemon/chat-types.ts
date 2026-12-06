import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  Channel,
  ChatMembershipSettings,
  ChatMessage,
  ChatThread,
  ChatTurn,
  ConfirmedDecision,
  ModelId,
  ModelProfile,
} from '@ensem/shared';
import type { AgentRunner } from '../agents/runner.ts';
import type { Inbox } from '../inbox.ts';
import type { Availability } from '../models/availability.ts';
import type { Store } from '../store/repos.ts';
import { formatTranscriptMarkdown } from './chat-context.ts';

export interface TranscriptExportHooks {
  beforeTempWrite?: () => void | Promise<void>;
  afterAtomicRename?: () => void | Promise<void>;
}

export interface ChatEngineDeps {
  readonly store: Store;
  readonly runner: AgentRunner;
  readonly inbox: Inbox;
  readonly availability: Availability;
  readonly profiles?: readonly ModelProfile[];
  readonly chatsRoot?: string;
  readonly timeoutMs?: number;
  readonly maxBackfillChars?: number;
  readonly trackTask?: <T>(task: Promise<T>) => Promise<T>;
  readonly onBackgroundError?: (event: string, error: unknown) => void;
  readonly exportHooks?: TranscriptExportHooks;
}

export interface CreateChatThreadInput {
  id?: string;
  title?: string;
  participants?: ModelId[];
  mainModel?: ModelId;
  callBudget?: number;
  strictNoToolsOnly?: boolean;
  projectId?: string;
}

export type CreateChatThreadResult =
  | { ok: true; thread: ChatThread }
  | {
      ok: false;
      reason: 'invalid_models' | 'strict_channel_violation' | 'invalid_budget' | 'project_not_found';
      message: string;
      modelId?: ModelId;
      channel?: Channel;
    };

export interface UpdateChatThreadInput {
  expectedSettings?: ChatMembershipSettings;
  title?: string;
  participants?: ModelId[];
  mainModel?: ModelId;
  callBudget?: number;
  strictNoToolsOnly?: boolean;
  resetSessions?: ModelId[];
  confirmedDecisions?: ConfirmedDecision[];
}

export type UpdateChatThreadResult =
  | { ok: true; thread: ChatThread }
  | {
      ok: false;
      reason:
        | 'not_found'
        | 'archived'
        | 'invalid_state'
        | 'invalid_models'
        | 'strict_channel_violation'
        | 'invalid_budget'
        | 'invalid_decision_provenance';
      message: string;
      modelId?: ModelId;
      channel?: Channel;
    };

export interface SendChatMessageInput {
  requestId?: string;
  text: string;
}

export type ChatTurnOutcome =
  | { status: 'completed'; thread: ChatThread; turn: ChatTurn; messages: ChatMessage[] }
  | { status: 'stopped'; thread: ChatThread; turn: ChatTurn; messages: ChatMessage[] }
  | { status: 'budget_exhausted'; thread: ChatThread; turn: ChatTurn; messages: ChatMessage[] }
  | { status: 'failed'; thread: ChatThread; turn: ChatTurn; messages: ChatMessage[]; error: string }
  | { status: 'running'; thread: ChatThread; turn: ChatTurn; messages: ChatMessage[] };

export type DispatchChatMessageResult =
  | {
      status: 'accepted';
      thread: ChatThread;
      turn: ChatTurn;
      userMessage: ChatMessage;
      completion: Promise<ChatTurnOutcome>;
    }
  | {
      status: 'deduplicated';
      thread: ChatThread;
      turn: ChatTurn;
      userMessage: ChatMessage;
      completion: Promise<ChatTurnOutcome>;
    }
  | { status: 'busy'; activeTurnId: string }
  | { status: 'request_id_conflict'; existingTurn: ChatTurn }
  | {
      status: 'invalid_queue';
      reason: 'empty' | 'duplicate_member' | 'not_participant';
      modelId?: ModelId;
    }
  | { status: 'empty_message' }
  | { status: 'invalid_request_id' }
  | { status: 'invalid_models' | 'strict_channel_violation'; message: string; modelId?: ModelId; channel?: Channel }
  | { status: 'not_found' }
  | { status: 'archived' };

export type SendChatMessageResult =
  | ChatTurnOutcome
  | Exclude<DispatchChatMessageResult, { status: 'accepted' } | { status: 'deduplicated' }>;

export interface MessageAddedEvent {
  threadId: string;
  message: ChatMessage;
}

export interface ChatUpdatedEvent {
  threadId: string;
  thread: ChatThread;
  turn?: ChatTurn;
}

export interface ChatThreadDetail {
  thread: ChatThread;
  messages: ChatMessage[];
  turns: ChatTurn[];
  activeTurn: ChatTurn | null;
}

/** 按群串行将已提交消息原子导出为 `chats/<threadId>/transcript.md` 并在成功后推进游标。 */
export class ChatTranscriptExporter {
  readonly #store: Store;
  readonly #resolveChatsRoot: () => string;
  readonly #hooks: TranscriptExportHooks | undefined;
  readonly #chains = new Map<string, Promise<void>>();

  constructor(store: Store, chatsRoot: string | (() => string), hooks?: TranscriptExportHooks) {
    this.#store = store;
    this.#resolveChatsRoot = typeof chatsRoot === 'function' ? chatsRoot : () => chatsRoot;
    this.#hooks = hooks;
  }

  async waitForIdle(): Promise<void> {
    while (this.#chains.size > 0) {
      await Promise.allSettled([...this.#chains.values()]);
    }
  }

  get hasPending(): boolean {
    return this.#chains.size > 0;
  }

  async exportSafe(threadId: string): Promise<void> {
    try {
      await this.enqueue(threadId);
    } catch {
      // Disk full or post-rename crash leaves SQLite cursor behind; startup/next turn rebuilds cleanly.
    }
  }

  async syncIfNeeded(threadId: string): Promise<boolean> {
    const thread = this.#store.getChatThread(threadId);
    if (!thread) return false;
    const messages = this.#store.listMessages({ threadId });
    const maxSeq = messages.at(-1)?.seq ?? 0;
    if (maxSeq === 0) return false;
    const transcriptPath = join(this.#resolveChatsRoot(), threadId, 'transcript.md');
    if ((thread.exportedUpToSeq ?? 0) >= maxSeq && existsSync(transcriptPath)) {
      return false;
    }
    await this.enqueue(threadId);
    return true;
  }

  enqueue(threadId: string): Promise<void> {
    const prev = this.#chains.get(threadId) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(() => this.#writeAtomic(threadId));
    this.#chains.set(threadId, next);
    const cleanup = () => {
      if (this.#chains.get(threadId) === next) {
        this.#chains.delete(threadId);
      }
    };
    void next.then(cleanup, cleanup);
    return next;
  }

  async #writeAtomic(threadId: string): Promise<void> {
    const thread = this.#store.getChatThread(threadId);
    if (!thread) return;
    const messages = this.#store.listMessages({ threadId });
    const maxSeq = messages.at(-1)?.seq ?? 0;
    const threadDir = join(this.#resolveChatsRoot(), threadId);
    await mkdir(threadDir, { recursive: true });
    const transcriptPath = join(threadDir, 'transcript.md');
    const tmpPath = join(threadDir, `.transcript.${randomUUID()}.tmp`);

    try {
      await this.#hooks?.beforeTempWrite?.();
      const markdown = formatTranscriptMarkdown(thread, messages);
      await writeFile(tmpPath, markdown, 'utf8');
      await rename(tmpPath, transcriptPath);
      await this.#hooks?.afterAtomicRename?.();
      if (maxSeq > 0) {
        const latest = this.#store.getChatThread(threadId);
        if (latest && latest.status !== 'archived' && (latest.exportedUpToSeq ?? 0) < maxSeq) {
          this.#store.updateChatThread(threadId, { exportedUpToSeq: maxSeq });
        }
      }
    } catch (err) {
      await rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    }
  }
}
