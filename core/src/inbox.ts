import { randomUUID } from 'node:crypto';
import { redactSecrets } from '@ensem/shared';
import type {
  InboxItem,
  InboxKind,
  InboxReason,
  InboxStatus,
  InvocationScope,
  ModelId,
  RequirementPhasePayload,
} from '@ensem/shared';
import { isBudgetEscalation, isRefusedApproval, toBooleanAnswer } from './answer.ts';
import type { Store } from './store/repos.ts';

export { isBudgetEscalation, isRefusedApproval };

export class InboxAlreadyAnsweredError extends Error {
  readonly itemId: string;
  constructor(itemId: string) {
    super(`Inbox item already answered: ${itemId}`);
    this.name = 'InboxAlreadyAnsweredError';
    this.itemId = itemId;
  }
}

export class InboxWaitAbortedError extends Error {
  readonly itemId: string;
  constructor(itemId: string, message = `Inbox wait aborted for item: ${itemId}`) {
    super(message);
    this.name = 'InboxWaitAbortedError';
    this.itemId = itemId;
  }
}

export interface CreateInboxInput {
  projectId?: string | null;
  threadId?: string | null;
  incubationId?: string | null;
  designVersion?: number;
  requirementId?: string | null;
  delegationId?: string | null;
  reason?: InboxReason;
  from: ModelId;
  text: string;
  context?: string;
  /** 可选：与插入该收件箱项在同一事务内合并写入 requirements.phase_payload_json（如弹出 pendingQuestions[0]）。 */
  requirementPayloadPatch?: Partial<RequirementPhasePayload>;
  /** 可选：在 question / approval 挂起需求时同事务校验需求领取所有权，所有权变更则抛 DispatchChangedError 回滚。 */
  expectedOwnerId?: string;
}

export interface InboxWaitOptions {
  signal?: AbortSignal;
}

export interface InboxOptions {
  pollIntervalMs?: number;
  onWaitingChange?: () => void;
}

interface WaiterEntry {
  resolve: (val: string | boolean) => void;
  reject: (err: Error) => void;
  cleanupSignal?: () => void;
}

const DEFAULT_POLL_INTERVAL_MS = 300;

export class Inbox {
  readonly #store: Store;
  readonly #pollIntervalMs: number;
  readonly #onWaitingChange: (() => void) | undefined;
  readonly #waiters = new Map<string, Set<WaiterEntry>>();
  readonly #listeners = new Set<(item: InboxItem) => void>();
  #pollTimer: ReturnType<typeof setInterval> | undefined;

  constructor(store: Store, opts?: InboxOptions) {
    this.#store = store;
    this.#pollIntervalMs = opts?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.#onWaitingChange = opts?.onWaitingChange;
  }

  /** 当前正在内存态挂起等待人工答复的 waiter 总数（供 T2.2 防休眠判定区分“真忙”与“被动等待”）。 */
  get waitingCount(): number {
    let total = 0;
    for (const entries of this.#waiters.values()) {
      total += entries.size;
    }
    return total;
  }

  hasWaiters(itemId: string): boolean {
    return (this.#waiters.get(itemId)?.size ?? 0) > 0;
  }

  createQuestion(input: CreateInboxInput): InboxItem {
    return this.#createItem('question', input);
  }

  createApproval(input: CreateInboxInput): InboxItem {
    return this.#createItem('approval', input);
  }

  ask(input: CreateInboxInput, opts?: InboxWaitOptions): Promise<string> {
    return this.askWithItem(input, opts).then((r) => r.answer);
  }

  askWithItem(
    input: CreateInboxInput,
    opts?: InboxWaitOptions,
  ): Promise<{ item: InboxItem; answer: string }> {
    if (opts?.signal?.aborted) {
      return Promise.reject(
        new InboxWaitAbortedError('aborted', 'Inbox wait aborted before creating question'),
      );
    }
    const item = this.createQuestion(input);
    return this.waitFor(item.id, opts).then((ans) => ({ item, answer: String(ans) }));
  }

  requestApproval(input: CreateInboxInput, opts?: InboxWaitOptions): Promise<boolean> {
    return this.requestApprovalWithItem(input, opts).then((r) => r.approved);
  }

  requestApprovalWithItem(
    input: CreateInboxInput,
    opts?: InboxWaitOptions,
  ): Promise<{ item: InboxItem; approved: boolean }> {
    if (opts?.signal?.aborted) {
      return Promise.reject(
        new InboxWaitAbortedError('aborted', 'Inbox wait aborted before creating approval'),
      );
    }
    const item = this.createApproval(input);
    return this.waitFor(item.id, opts).then((ans) => ({ item, approved: toBooleanAnswer(ans) }));
  }

  /**
   * 同步发送单向升级单并触发 onChange 监听，不挂起等待轮询定时器（避免常驻服务无人 await 时泄漏定时器）。
   */
  emitEscalation(input: CreateInboxInput, releaseOwnerId?: string): InboxItem {
    // 同一需求/委托/孵化同内容的未处理升级去重，避免重试或巡检期间刷屏（按脱敏后文本对齐）。
    const scope: InvocationScope | null = input.threadId
      ? { threadId: input.threadId }
      : input.projectId
        ? { projectId: input.projectId }
        : null;
    if (!scope) {
      throw new Error('Inbox escalation requires projectId or threadId');
    }
    const safeText = redactSecrets(input.text);
    // 纯告知类升级（写手阻塞、交付失败）按「需求 + 原因」去重：重试会带来新的错误细节，
    // 但用户面对的还是同一件事，应该原地刷新文案而不是叠一张新卡。
    const informational =
      input.reason === 'writer_blocked' || input.reason === 'delivery_blocked';
    if (informational && input.requirementId) {
      const same = this.#store
        .listInboxItems(scope, 'pending')
        .find(
          (it) =>
            it.kind === 'escalation' &&
            it.requirementId === input.requirementId &&
            it.reason === input.reason,
        );
      if (same) {
        if (same.text !== safeText) this.#store.updateInboxItem(same.id, { text: safeText });
        if (releaseOwnerId && input.requirementId) {
          this.#store.releaseRequirementClaim(input.requirementId, 'blocked', releaseOwnerId);
        }
        return this.#store.getInboxItem(same.id) ?? same;
      }
    }
    const existing = this.#store
      .listInboxItems(scope, 'pending')
      .find(
        (it) =>
          it.kind === 'escalation' &&
          (it.requirementId ?? null) === (input.requirementId ?? null) &&
          (it.delegationId ?? null) === (input.delegationId ?? null) &&
          (it.incubationId ?? null) === (input.incubationId ?? null) &&
          (it.designVersion ?? null) === (input.designVersion ?? null) &&
          it.text === safeText,
      );
    if (existing) {
      if (releaseOwnerId && input.requirementId) {
        this.#store.releaseRequirementClaim(input.requirementId, 'blocked', releaseOwnerId);
      }
      return existing;
    }
    return this.#createItem('escalation', input, releaseOwnerId);
  }

  escalate(
    input: CreateInboxInput,
    releaseOwnerId?: string,
    opts?: InboxWaitOptions,
  ): Promise<string> {
    const item = this.emitEscalation(input, releaseOwnerId);
    return this.waitFor(item.id, opts).then((ans) => String(ans));
  }

  /** 允许协调器在事务内附带创建升级单后同步通知订阅者。 */
  notifyItem(item: InboxItem): void {
    this.#emit(item);
  }

  waitFor(itemId: string, opts?: InboxWaitOptions): Promise<string | boolean> {
    if (opts?.signal?.aborted) {
      return Promise.reject(new InboxWaitAbortedError(itemId));
    }

    const current = this.#store.getInboxItem(itemId);
    if (!current) {
      return Promise.reject(new Error(`Inbox item not found: ${itemId}`));
    }
    if (current.status === 'answered' && current.answer !== undefined) {
      return Promise.resolve(current.answer);
    }

    return new Promise<string | boolean>((resolve, reject) => {
      const entry: WaiterEntry = {
        resolve,
        reject,
      };

      if (opts?.signal) {
        const onAbort = () => {
          this.#removeWaiter(itemId, entry);
          reject(new InboxWaitAbortedError(itemId));
        };
        opts.signal.addEventListener('abort', onAbort, { once: true });
        entry.cleanupSignal = () => {
          opts.signal?.removeEventListener('abort', onAbort);
        };
      }

      let bucket = this.#waiters.get(itemId);
      if (!bucket) {
        bucket = new Set<WaiterEntry>();
        this.#waiters.set(itemId, bucket);
      }
      bucket.add(entry);
      this.#ensurePolling();
      this.#notifyWaitingChange();
    });
  }

  list(scopeOrProjectId: string | InvocationScope, status?: InboxStatus): InboxItem[] {
    return this.#store.listInboxItems(scopeOrProjectId, status);
  }

  answer(itemId: string, value: string | boolean): InboxItem {
    const updated = this.#store.answerInboxItem(itemId, value);
    if (!updated) {
      throw new InboxAlreadyAnsweredError(itemId);
    }
    const fresh = this.#store.getInboxItem(itemId)!;
    this.#resolveWaiters(itemId, fresh.answer!);
    this.#emit(fresh);
    return fresh;
  }

  onChange(listener: (item: InboxItem) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  close(): void {
    this.#stopPolling();
    this.#listeners.clear();
    const pendingBuckets = [...this.#waiters.entries()];
    this.#waiters.clear();
    if (pendingBuckets.length > 0) this.#notifyWaitingChange();
    for (const [itemId, entries] of pendingBuckets) {
      for (const entry of entries) {
        entry.cleanupSignal?.();
        entry.reject(new InboxWaitAbortedError(itemId, `Inbox closed while waiting for ${itemId}`));
      }
    }
  }

  #createItem(kind: InboxKind, input: CreateInboxInput, releaseOwnerId?: string): InboxItem {
    const item = this.#store.insertInboxItem(
      {
        id: randomUUID(),
        ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
        ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
        ...(input.incubationId !== undefined ? { incubationId: input.incubationId } : {}),
        ...(input.designVersion !== undefined ? { designVersion: input.designVersion } : {}),
        requirementId: input.requirementId ?? null,
        ...(input.delegationId !== undefined ? { delegationId: input.delegationId } : {}),
        kind,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
        from: input.from,
        text: redactSecrets(input.text),
        status: 'pending',
        ...(input.context !== undefined ? { context: redactSecrets(input.context) } : {}),
      },
      {
        ...(releaseOwnerId !== undefined ? { releaseOwnerId } : {}),
        ...(input.expectedOwnerId !== undefined ? { expectedOwnerId: input.expectedOwnerId } : {}),
        ...(input.requirementPayloadPatch !== undefined
          ? { requirementPayloadPatch: input.requirementPayloadPatch }
          : {}),
      },
    );
    this.#emit(item);
    return item;
  }

  #emit(item: InboxItem): void {
    // 拷贝快照并逐个隔离订阅者异常，防止断连 WebSocket 抛错中断后续客户端推送或污染 answer() 事务返回。
    for (const fn of [...this.#listeners]) {
      try {
        fn(item);
      } catch {
        // Listener errors are intentionally isolated from core state transitions.
      }
    }
  }

  #removeWaiter(itemId: string, entry: WaiterEntry): void {
    entry.cleanupSignal?.();
    const bucket = this.#waiters.get(itemId);
    if (!bucket) return;
    bucket.delete(entry);
    if (bucket.size === 0) {
      this.#waiters.delete(itemId);
    }
    if (this.waitingCount === 0) {
      this.#stopPolling();
    }
    this.#notifyWaitingChange();
  }

  #resolveWaiters(itemId: string, value: string | boolean): void {
    const bucket = this.#waiters.get(itemId);
    if (!bucket) return;
    this.#waiters.delete(itemId);
    if (this.waitingCount === 0) {
      this.#stopPolling();
    }
    this.#notifyWaitingChange();
    for (const entry of [...bucket]) {
      entry.cleanupSignal?.();
      entry.resolve(value);
    }
  }

  #notifyWaitingChange(): void {
    try { this.#onWaitingChange?.(); } catch {
      // Waiter observers cannot interrupt delivery of a reply.
    }
  }

  #ensurePolling(): void {
    if (this.#pollIntervalMs <= 0 || this.#pollTimer !== undefined || this.waitingCount === 0) {
      return;
    }
    // 注意：不能调用 .unref()！独立 CLI 进程在等待跨终端回答时，必须靠该定时器维持事件循环不提前退出；
    // 当所有等待项完成、被 abort 取消或 close() 时会立即 clearInterval，不会阻塞正常退出。
    this.#pollTimer = setInterval(() => {
      this.#pollDatabase();
    }, this.#pollIntervalMs);
  }

  #stopPolling(): void {
    if (this.#pollTimer !== undefined) {
      clearInterval(this.#pollTimer);
      this.#pollTimer = undefined;
    }
  }

  #pollDatabase(): void {
    for (const itemId of [...this.#waiters.keys()]) {
      let item: InboxItem | undefined;
      try {
        item = this.#store.getInboxItem(itemId);
      } catch {
        this.#stopPolling();
        return;
      }
      if (item && item.status === 'answered' && item.answer !== undefined) {
        this.#resolveWaiters(itemId, item.answer);
        this.#emit(item);
      }
    }
  }
}
