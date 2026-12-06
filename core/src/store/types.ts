import type {
  AgentRole,
  CallAttempt,
  CallRecord,
  CallVerdict,
  Channel,
  ChatMembershipSettings,
  ChatMessage,
  ChatScope,
  ChatThread,
  ChatTurn,
  ConfirmedDecision,
  DiscussionQaEntry,
  DiscussionStep,
  InboxAnswerKind,
  InboxItem,
  InboxKind,
  InboxReason,
  InboxStatus,
  IncubationOptions,
  IncubationRecord,
  IncubationStage,
  InvocationScope,
  ModelId,
  PendingDelegation,
  Project,
  ProjectConfig,
  ProjectStatus,
  QualityEntry,
  QualityRater,
  QualityScoreValue,
  ReasoningEffort,
  RequestLedgerEntry,
  Requirement,
  RequirementModelPlan,
  RequirementPhase,
  RequirementPhasePayload,
  RequirementStatus,
  WorkbenchEvent,
} from '@ensem/shared';

export interface InsertProjectInput {
  id: string;
  name: string;
  dir: string;
  status: ProjectStatus;
  selected?: boolean;
  allowedModels: ModelId[];
  mainModel: ModelId;
  config: ProjectConfig;
  createdAt?: number;
}

export interface UpdateProjectPatch {
  name?: string;
  status?: ProjectStatus;
  selected?: boolean;
  allowedModels?: ModelId[];
  mainModel?: ModelId;
  config?: ProjectConfig | ((current: ProjectConfig) => ProjectConfig);
}

export interface InsertChatThreadInput {
  id?: string;
  title: string;
  participants: ModelId[];
  mainModel: ModelId;
  callBudget?: number;
  /** 默认 `true`（仅允许严格无工具通道进群）；显式传 `false` 放行只读工具通道。 */
  strictNoToolsOnly?: boolean;
  sessions?: Record<ModelId, string>;
  lastSeenSeq?: Record<ModelId, number>;
  summaryText?: string;
  summaryUpToSeq?: number;
  confirmedDecisions?: ConfirmedDecision[];
  exportedUpToSeq?: number;
  createdAt?: number;
  updatedAt?: number;
}

export interface UpdateChatThreadPatch {
  expectedSettings?: ChatMembershipSettings;
  title?: string;
  participants?: ModelId[];
  mainModel?: ModelId;
  callBudget?: number;
  strictNoToolsOnly?: boolean;
  /** 按成员合并：给出的成员覆盖旧值，`null` 删除该成员，未给出的成员保持不变。 */
  sessions?: Record<ModelId, string | null>;
  /** 同 `sessions`：按成员合并，`null` 删除该成员的已读游标。 */
  lastSeenSeq?: Record<ModelId, number | null>;
  summaryText?: string | null;
  summaryUpToSeq?: number | null;
  confirmedDecisions?: ConfirmedDecision[];
  exportedUpToSeq?: number;
  /** 仅允许在活跃聊天与孵化态之间切换；转立项走 `convertChatThreadToProject`，归档走 `archiveChatThread`。 */
  status?: 'chatting' | 'incubating';
  updatedAt?: number;
}

export interface ClaimChatTurnInput {
  id?: string;
  userMessageId?: string;
  requestId: string;
  text: string;
  queue: ModelId[];
  ownerId?: string;
  createdAt?: number;
}

export type ClaimChatTurnResult =
  | { status: 'created'; turn: ChatTurn; userMessage: ChatMessage }
  | { status: 'deduplicated'; turn: ChatTurn; userMessage: ChatMessage }
  | { status: 'busy'; activeTurnId: string }
  | { status: 'request_id_conflict'; existingTurn: ChatTurn }
  | {
      status: 'invalid_queue';
      reason: 'empty' | 'duplicate_member' | 'not_participant';
      modelId?: ModelId;
    }
  | { status: 'not_found' }
  | { status: 'archived' };

export interface CommitChatTurnSlotInput {
  turnId: string;
  expectedNextIndex: number;
  expectedOwnerId: string;
  memberId?: ModelId;
  sessionId?: string | null;
  lastSeenSeq?: number;
  omittedRanges?: readonly { fromSeq: number; toSeq: number }[];
  message?: {
    id?: string;
    sender: ModelId;
    roleTag?: 'main' | 'critic';
    text: string;
    createdAt?: number;
  };
  call?: InsertCallInput;
  releaseReservationIds?: readonly string[];
  updatedAt?: number;
}

export type CommitChatTurnSlotResult =
  | {
      committed: true;
      turn: ChatTurn;
      message?: ChatMessage;
      call?: CallRecord;
    }
  | {
      committed: false;
      reason: 'not_found' | 'not_running' | 'slot_mismatch' | 'owner_mismatch';
      turn?: ChatTurn;
      call?: CallRecord;
    };

export interface StopChatTurnResult {
  stopped: boolean;
  turn?: ChatTurn;
}

export interface ClaimIncubationAdmissionInput {
  threadId: string;
  targetDir: string;
  ownerId: string;
  expectedIncubationId?: string;
}

export type ClaimIncubationAdmissionResult =
  | { status: 'claimed'; incubationId: string }
  | { status: 'not_found' | 'archived' }
  | { status: 'turn_busy'; turnId: string }
  | { status: 'thread_busy' | 'target_dir_busy'; incubationId: string };

export interface InsertIncubationInput {
  id?: string;
  threadId: string;
  requestId?: string;
  projectId?: string | null;
  targetDir: string;
  slug: string;
  stage?: IncubationStage;
  strictCritic?: boolean;
  allowInit?: boolean;
  designVersion?: number;
  approvedDesignVersion?: number;
  pendingInboxId?: string | null;
  designPath?: string;
  planPath?: string;
  designSpec?: string;
  implementationPlan?: string;
  dissent?: string[];
  commitSha?: string;
  options?: IncubationOptions;
  ownerId?: string;
  claimedAt?: number;
  createdAt?: number;
  updatedAt?: number;
}

export interface UpdateIncubationPatch {
  /** 可选原子所有权围栏：传入时要求当前记录仍处于活跃态且 ownerId 精确匹配（null 要求当前未认领），否则抛 DispatchChangedError。 */
  expectedOwnerId?: string | null;
  projectId?: string | null;
  stage?: IncubationStage;
  strictCritic?: boolean;
  allowInit?: boolean;
  designVersion?: number;
  approvedDesignVersion?: number | null;
  pendingInboxId?: string | null;
  designPath?: string | null;
  planPath?: string | null;
  designSpec?: string | null;
  implementationPlan?: string | null;
  dissent?: string[];
  commitSha?: string | null;
  options?: IncubationOptions | null;
  ownerId?: string | null;
  claimedAt?: number | null;
  updatedAt?: number;
}

export interface InsertRequirementInput {
  id: string;
  projectId: string;
  title: string;
  detail?: string;
  kind?: string;
  acceptance?: string[];
  targetFiles?: string[];
  relatedTests?: string[];
  constraints?: string[];
  modelPlan?: RequirementModelPlan;
  highRisk?: boolean;
  strictCritic?: boolean;
  approvedCommit?: string;
  criticApprovedCommit?: string;
  delegationId?: string;
  splitIndex?: number;
  status: RequirementStatus;
  phase?: RequirementPhase;
  phasePayload?: RequirementPhasePayload;
  ord: number;
  merged: boolean;
  createdAt?: number;
}

export interface UpdateRequirementPatch {
  title?: string;
  detail?: string;
  kind?: string;
  acceptance?: string[];
  targetFiles?: string[];
  relatedTests?: string[];
  constraints?: string[];
  highRisk?: boolean;
  strictCritic?: boolean;
  modelPlan?: RequirementModelPlan;
  approvedCommit?: string | null;
  approvedBase?: string | null;
  writerModel?: ModelId | null;
  writerSessionId?: string | null;
  criticApprovedCommit?: string | null;
  claimedBy?: string | null;
  claimedAt?: number | null;
  status?: RequirementStatus;
  phase?: RequirementPhase;
  phasePayload?: RequirementPhasePayload;
  ord?: number;
  merged?: boolean;
}

export interface InsertCallInput {
  id: string;
  projectId: string | null;
  threadId?: string | null;
  requirementId: string | null;
  modelId: ModelId;
  role: AgentRole;
  round: number;
  verdict?: CallVerdict;
  durationMs: number;
  invocations?: number;
  costUsd?: number;
  sessionId?: string;
  createdAt?: number;
}

export interface UpdateCallPatch {
  verdict?: CallVerdict;
  durationMs?: number;
  invocations?: number;
  costUsd?: number;
  sessionId?: string;
}

export interface InsertMessageInput {
  id: string;
  scope: ChatScope;
  sender: 'user' | ModelId;
  roleTag?: 'main' | 'critic';
  text: string;
  createdAt?: number;
}

export interface ListMessagesOptions {
  afterSeq?: number;
  throughSeq?: number;
}

export interface InsertEventInput {
  id: string;
  projectId: string | null;
  requirementId?: string | null;
  type: string;
  payload: unknown;
  createdAt?: number;
}

export interface InsertInboxItemInput {
  id: string;
  projectId?: string | null;
  threadId?: string | null;
  incubationId?: string | null;
  designVersion?: number;
  requirementId?: string | null;
  delegationId?: string | null;
  kind: InboxKind;
  reason?: InboxReason;
  from: ModelId;
  text: string;
  context?: string;
  status: InboxStatus;
  answer?: string | boolean;
  answerKind?: InboxAnswerKind;
  answerDelta?: number;
  answerBudget?: number;
  createdAt?: number;
  answeredAt?: number;
  consumedAt?: number;
}

export interface InsertInboxItemOptions {
  releaseOwnerId?: string;
  expectedOwnerId?: string;
  requirementPayloadPatch?: Partial<RequirementPhasePayload>;
  blockAbandonedRequirement?: Pick<Requirement, 'claimedBy' | 'claimedAt' | 'status' | 'phase'>;
}

export interface InboxTransitionPlan {
  patch: UpdateRequirementPatch;
  callVerdict?: { callId: string; verdict: CallVerdict };
  followUpEscalation?: {
    from: ModelId;
    text: string;
    context?: string;
    reason?: InboxReason;
  };
}

export interface ConsumeInboxAndTransitionInput {
  itemId: string;
  requirementId: string;
  ownerId: string;
  online: boolean;
  computePlan: (freshReq: Requirement, freshItem: InboxItem) => InboxTransitionPlan;
}

export interface ConsumeInboxAndTransitionResult {
  consumed: boolean;
  escalation?: InboxItem;
  stillBlocked?: boolean;
}

export interface InboxRequirementClaim {
  itemId: string;
  canClaim: (req: Requirement, item: InboxItem) => boolean;
}

export type InboxRecoveryAction =
  | { kind: 'submit_draft' }
  | { kind: 'assign_writer'; modelId: ModelId };

export interface RecoverInboxInput {
  projectId: string;
  itemId: string;
  action: InboxRecoveryAction;
}

export type RecoverInboxResult =
  | { ok: true; item: InboxItem; requirement: Requirement }
  | { ok: false; reason: 'not_found' | 'not_recoverable' | 'busy' | 'invalid_writer'; message: string };

export type ConsumeBudgetResult =
  | { status: 'skipped' }
  | { status: 'applied'; nextBudget: number }
  | { status: 'unauthorized'; currentBudget: number; item: InboxItem };

export interface UpdateInboxItemPatch {
  status?: InboxStatus;
  answer?: string | boolean;
  answeredAt?: number;
  consumedAt?: number | null;
  /** 仅用于刷新纯告知类升级的文案（同一需求同一原因原地更新）。 */
  text?: string;
}

export interface InsertQualityScoreInput {
  id: string;
  requirementId: string;
  modelId: ModelId;
  score: QualityScoreValue;
  reason: string;
  by: QualityRater;
  createdAt?: number;
}

export type ProjectAdmissionEvent = Pick<InsertEventInput, 'id' | 'type' | 'payload'>;

interface ProjectAdmissionOptions {
  activateIfPaused?: boolean;
  requireActive?: boolean;
  /** Persisted with the first accepted mutation, bound to its actual project. */
  admissionEvent?: ProjectAdmissionEvent | undefined;
}

export interface ClaimNewDelegationOptions extends ProjectAdmissionOptions {
  explicitRequestId?: boolean;
}

export type DelegationClaimResult =
  | { ok: true; delegation: PendingDelegation; pausedProjectIds: string[] }
  | {
      ok: false;
      reason:
        | 'active_delegation'
        | 'pending_delegation'
        | 'active_requirement'
        | 'already_split'
        | 'request_id_conflict'
        | 'invalid_request_id'
        | 'project_paused';
      existing?: PendingDelegation;
      requirements?: Requirement[];
      sameRequest?: boolean;
    };

export interface EnqueueFastRequirementInput extends ProjectAdmissionOptions {
  id?: string;
  requestId?: string;
  ownerId?: string;
  title?: string;
  explicitTitle?: string;
  detail: string;
  kind?: string;
  acceptance?: string[];
  modelPlan?: RequirementModelPlan;
  highRisk?: boolean;
  strictCritic?: boolean;
}

export type EnqueueFastRequirementResult =
  | {
      ok: true;
      requirement: Requirement;
      deduplicated: boolean;
      pausedProjectIds: string[];
    }
  | {
      ok: false;
      reason:
        | 'active_delegation'
        | 'pending_delegation'
        | 'active_requirement'
        | 'request_id_conflict'
        | 'invalid_request_id'
        | 'project_paused';
      existing?: PendingDelegation;
      sameRequest?: boolean;
    };

export interface PrepareResumeOptions extends ProjectAdmissionOptions {
  strictCritic?: boolean;
}

export type PrepareResumeResult =
  | { ok: true; project: Project; pausedProjectIds: string[] }
  | { ok: false; reason: 'not_found' | 'project_paused' };

export type ExistingDelegationClaimResult =
  | { ok: true; delegation: PendingDelegation }
  | {
      ok: false;
      reason: 'none' | 'active_delegation' | 'active_requirement' | 'project_paused';
      existing?: PendingDelegation;
    };

export interface ReserveInvocationOptions {
  phase?: 'planning' | 'discussing' | 'chatting' | 'incubating';
  actualModel?: string;
  reasoningEffort?: ReasoningEffort;
  channel?: Channel;
  resumedSession?: boolean;
  promptChars?: number;
  incrementalChars?: number;
  cumulativeHistoryChars?: number;
  reviewCandidate?: { headSha: string; baseSha: string; repair: boolean; phase?: 'reviewing' | 'critic' };
  requirementId?: string | null;
  modelId?: ModelId;
  role?: AgentRole;
  round?: number;
  state?: 'reserved' | 'dispatched';
}

export type InvocationUpdate = Partial<Pick<CallAttempt,
  'firstOutputAt' | 'firstProgressAt' | 'lastProgressAt' | 'deadlineAt' | 'extensions' | 'outcome' | 'endedAt' | 'diagnostic'>>;

export interface RequirementCallTransition {
  id: string;
  expectedOwnerId: string;
  patch: UpdateRequirementPatch;
  callVerdict?: { callId: string; verdict: CallVerdict };
  score?: InsertQualityScoreInput;
  event?: InsertEventInput;
  events?: readonly InsertEventInput[];
}

export interface InsertCallOptions {
  releaseReservationIds?: readonly string[];
  discussion?: { delegationId: string; ownerId: string; key: string; step: DiscussionStep };
  requirement?: RequirementCallTransition;
}

export interface CommitRequirementSplitInput {
  projectId: string;
  call?: InsertCallInput;
  releaseReservationIds?: readonly string[];
  delegationId?: string;
  expectedDelegationOwnerId?: string;
  keepStrictCritic?: boolean;
  items: ReadonlyArray<{
    id?: string;
    title: string;
    detail: string;
    kind: string;
    acceptance: string[];
    targetFiles?: string[];
    relatedTests?: string[];
    constraints?: string[];
    modelPlan?: RequirementModelPlan;
    highRisk: boolean;
  }>;
}

export interface ConsumeDelegationAnswerResult {
  consumed: boolean;
  item?: InboxItem;
  qaHistory?: DiscussionQaEntry[];
}

export interface Store {
  readonly dataDir?: string;
  createOwnerId(): string;
  schemaVersion(): number;
  getKeepAwake(): boolean;
  setKeepAwake(enabled: boolean): void;
  close(): void;

  insertProject(input: InsertProjectInput): Project;
  getProject(id: string, includeDefaultRenewal?: boolean): Project | undefined;
  findProjectByDir(dir: string): Project | undefined;
  getSelectedProject(): Project | undefined;
  selectProject(id: string): void;
  listProjects(): Project[];
  setActiveProject(id: string): void;
  updateProject(id: string, patch: UpdateProjectPatch): void;
  patchProjectConfig(id: string, updater: (cfg: ProjectConfig) => ProjectConfig): ProjectConfig;
  prepareProjectResume(projectId: string, opts?: PrepareResumeOptions): PrepareResumeResult;
  getRequestLedgerEntry(requestId: string): RequestLedgerEntry | undefined;

  insertChatThread(input: InsertChatThreadInput): ChatThread;
  getChatThread(id: string): ChatThread | undefined;
  listChatThreads(): ChatThread[];
  updateChatThread(id: string, patch: UpdateChatThreadPatch): ChatThread;
  archiveChatThread(id: string): ChatThread;
  deleteChatThread(id: string): void;
  claimChatTurn(threadId: string, input: ClaimChatTurnInput): ClaimChatTurnResult;
  getChatTurn(id: string): ChatTurn | undefined;
  listChatTurns(threadId: string): ChatTurn[];
  getChatContextBacklog(threadId: string, memberId: ModelId): { ranges: Array<{ fromSeq: number; toSeq: number }>; historyChars: number };
  commitChatTurnSlot(input: CommitChatTurnSlotInput): CommitChatTurnSlotResult;
  stopChatTurn(threadId: string, turnId: string, expectedOwnerId?: string): StopChatTurnResult;
  reclaimRunningChatTurn(turnId: string, nextOwnerId: string): ChatTurn | null;
  prepareChatTurnResume(
    threadId: string, ownerId: string, opts?: { turnId?: string; itemId?: string },
  ): { thread: ChatThread; turn: ChatTurn | null; activeTurnId?: string; budgetChanged: boolean } | undefined;
  claimIncubationAdmission(input: ClaimIncubationAdmissionInput): ClaimIncubationAdmissionResult;
  getLiveIncubationAdmissionId(threadId: string): string | undefined;
  releaseIncubationAdmission(threadId: string, ownerId: string): void;
  reapIncubationAdmissions(): void;
  insertIncubation(input: InsertIncubationInput): IncubationRecord;
  getIncubation(id: string): IncubationRecord | undefined;
  listIncubations(threadId?: string): IncubationRecord[];
  updateIncubation(id: string, patch: UpdateIncubationPatch): IncubationRecord;
  convertChatThreadToProject(threadId: string, projectId: string): ChatThread;

  getDelegation(projectId: string): PendingDelegation | undefined;
  putDelegation(projectId: string, delegation: PendingDelegation): PendingDelegation;
  claimNewDelegation(
    projectId: string,
    delegation: PendingDelegation,
    opts?: ClaimNewDelegationOptions,
  ): DelegationClaimResult;
  claimExistingDelegation(
    projectId: string,
    ownerId: string,
    opts?: { requireActive?: boolean },
  ): ExistingDelegationClaimResult;
  updatePendingDelegation(
    projectId: string,
    expectedOwnerId: string,
    updater: (cur: PendingDelegation) => PendingDelegation | null,
  ): boolean;
  isDelegationActivelyClaimed(projectId: string, excludeOwnerId?: string): boolean;

  insertRequirement(input: InsertRequirementInput): Requirement;
  enqueueFastRequirement(
    projectId: string,
    input: EnqueueFastRequirementInput,
  ): EnqueueFastRequirementResult;
  commitRequirementSplit(input: CommitRequirementSplitInput): Requirement[];
  getRequirement(id: string): Requirement | undefined;
  listRequirements(projectId: string): Requirement[];
  /** 已随成功交付进入目标分支的需求 id（来自 delivery.delivered 审计事件）。 */
  deliveredRequirementIds(projectId: string): string[];
  updateRequirement(id: string, patch: UpdateRequirementPatch): void;
  transitionRequirement(
    id: string,
    expectedOwnerId: string,
    patch: UpdateRequirementPatch,
    opts?: { callVerdict?: { callId: string; verdict: CallVerdict }; event?: InsertEventInput },
  ): boolean;
  appendRequirementInterruptNote(id: string, note: string): void;
  claimRequirement(id: string, ownerId: string, inbox?: string | InboxRequirementClaim): boolean;
  ownsRequirementClaim(id: string, ownerId: string): boolean;
  withActiveClaim(id: string, ownerId: string, operation: () => boolean): boolean;
  registerWorkspaceProcess(id: string, ownerId: string, pgid: number): boolean;
  consumeInboxAndTransition(input: ConsumeInboxAndTransitionInput): ConsumeInboxAndTransitionResult;
  recoverInbox(
    input: RecoverInboxInput,
    computePatch: (req: Requirement, project: Project) => UpdateRequirementPatch | null,
  ): RecoverInboxResult;
  isRequirementActivelyClaimed(id: string, excludeOwnerId?: string): boolean;
  releaseRequirementClaim(id: string, nextStatus?: RequirementStatus, expectedOwnerId?: string): boolean;
  requeueInterruptedRequirements(projectId: string): number;
  listUnrecordedPublications(projectId: string): Array<{ id: string; commitSha: string }>;
  recordRecoveredPublication(id: string, commitSha: string): boolean;

  reserveInvocation(
    scope: InvocationScope,
    ownerId: string,
    opts?: ReserveInvocationOptions,
  ): string | null;
  reconcileInvocations(scope: InvocationScope): number;
  countBudgetUsage(scope: InvocationScope): number;
  countCalls(scope: InvocationScope): number;
  reserveProjectInvocation(
    projectId: string,
    ownerId: string,
    opts?: ReserveInvocationOptions,
  ): string | null;
  releaseProjectInvocations(reservationIds: readonly string[]): void;
  beginInvocationLaunch(id: string): boolean;
  confirmInvocationLaunch(id: string): boolean;
  releaseUnstartedInvocation(id: string): void;
  updateInvocation(id: string, patch: InvocationUpdate): void;
  finalizeInterruptedInvocations(reservationIds: readonly string[]): number;
  reconcileProjectInvocations(projectId: string): number;
  releaseOwnerInvocations(ownerId: string): void;
  countProjectBudgetUsage(projectId: string): number;

  insertCall(input: InsertCallInput, opts?: InsertCallOptions): CallRecord;
  updateCall(id: string, patch: UpdateCallPatch): void;
  listCalls(requirementId: string, includeRunning?: boolean): CallRecord[];
  listProjectCalls(projectId: string, since?: number): CallRecord[];
  listThreadCalls(threadId: string): CallRecord[];
  listUnconfirmedCalls(scope: InvocationScope, requirementId?: string): CallRecord[];
  countProjectCalls(projectId: string): number;

  insertMessage(input: InsertMessageInput): ChatMessage;
  listMessages(scope: ChatScope, opts?: ListMessagesOptions): ChatMessage[];

  insertEvent(input: InsertEventInput): WorkbenchEvent;
  getEvent(id: string): WorkbenchEvent | undefined;
  listEvents(projectId?: string, requirementId?: string): WorkbenchEvent[];

  insertInboxItem(
    input: InsertInboxItemInput,
    opts?: string | InsertInboxItemOptions,
  ): InboxItem;
  getInboxItem(id: string): InboxItem | undefined;
  listRequirementFeedback(projectId: string, requirementId: string): InboxItem[];
  listInboxItems(scopeOrProjectId: string | InvocationScope, status?: InboxStatus): InboxItem[];
  countVisiblePendingInbox(): number;
  updateInboxItem(id: string, patch: UpdateInboxItemPatch): void;
  answerInboxItem(id: string, answer: string | boolean, answeredAt?: number): boolean;
  consumeAnsweredInboxItems(
    scopeOrProjectId: string | InvocationScope,
    opts?: { requirementId?: string; kind?: InboxKind; itemId?: string },
  ): InboxItem[];
  consumeInboxAnswerIntoDelegation(
    projectId: string,
    itemId: string,
    opts?: { expectedOwnerId?: string; delegationId?: string },
  ): ConsumeDelegationAnswerResult;
  consumeBudgetEscalationAnswer(
    scopeOrProjectId: string | InvocationScope,
    itemId: string,
    excludeActiveOwnerId?: string,
    computeRequirementPatch?: (
      req: Requirement,
      ctx: {
        remainingPending: Pick<InboxItem, 'id' | 'kind'> | undefined;
        hasUnconsumedSlotAnswer: boolean;
      },
    ) => UpdateRequirementPatch,
  ): ConsumeBudgetResult;

  insertQualityScore(input: InsertQualityScoreInput): QualityEntry;
  listQualityScores(requirementId: string): QualityEntry[];
  listProjectQualityScores(projectId: string): QualityEntry[];
}
