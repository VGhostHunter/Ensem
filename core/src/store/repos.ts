import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type {
  CallRecord,
  CallVerdict,
  ChatMessage,
  ChatScope,
  ChatThread,
  ChatTurn,
  InboxItem,
  InboxKind,
  InboxStatus,
  IncubationRecord,
  InvocationScope,
  PendingDelegation,
  Project,
  ProjectConfig,
  QualityEntry,
  RequestLedgerEntry,
  Requirement,
  RequirementStatus,
  WorkbenchEvent,
} from '@ensem/shared';
import {
  beginInvocationLaunchRow,
  confirmInvocationLaunchRow,
  countBudgetUsageRow,
  countCallsRow,
  countProjectBudgetUsageRow,
  countProjectCallsRow,
  finalizeInterruptedInvocationsRow,
  insertCallRow,
  insertMessageRow,
  insertQualityScoreRow,
  listCallsRows,
  listMessagesRows,
  listProjectCallsRows,
  listProjectQualityScoresRows,
  listQualityScoresRows,
  listThreadCallsRows,
  listUnconfirmedCallsRows,
  reconcileInvocationsRow,
  reconcileProjectInvocationsRow,
  releaseOwnerInvocationsRow,
  releaseProjectInvocationsRow,
  releaseUnstartedInvocationRow,
  reserveInvocationRow,
  reserveProjectInvocationRow,
  updateCallRow,
} from './budget-telemetry-repo.ts';
import {
  ChatDecisionProvenanceError,
  ChatThreadStateError,
  archiveChatThreadRow,
  claimChatTurnRow,
  commitChatTurnSlotRow,
  convertChatThreadToProjectRow,
  deleteChatThreadRow,
  getChatThreadRow,
  getChatContextBacklogRow,
  getChatTurnRow,
  getIncubationRow,
  insertChatThreadRow,
  insertIncubationRow,
  listChatThreadsRows,
  listChatTurnsRows,
  listIncubationsRows,
  reclaimRunningChatTurnRow,
  stopChatTurnRow,
  updateChatThreadRow,
  updateIncubationRow,
} from './chats-repo.ts';
import { getEventRow, listEventsRows, writeEventRow } from './events-repo.ts';
import { getSchemaVersion, openDatabase } from './db.ts';
import {
  claimIncubationAdmissionRow,
  findRunningChatTurnId,
  readLiveIncubationAdmissionId,
  releaseIncubationAdmissionRow,
  reapIncubationAdmissionRows,
} from './incubation-admission.ts';
import {
  claimExistingDelegationRow,
  claimNewDelegationRow,
  isDelegationActivelyClaimedRow,
  putDelegationRow,
  readDelegationRow,
  updatePendingDelegationRow,
} from './delegations-repo.ts';
import {
  answerInboxItemRow,
  consumeAnsweredChatBudgetsInTx,
  consumeAnsweredInboxItemsRow,
  consumeBudgetEscalationAnswerRow,
  consumeInboxAndTransitionRow,
  consumeInboxAnswerIntoDelegationRow,
  countVisiblePendingInboxRows,
  getInboxItemRow,
  insertInboxItemRow,
  listInboxItemsRows,
  listRequirementFeedbackRows,
  recoverInboxRow,
  updateInboxItemRow,
} from './inbox-repo.ts';
import {
  findProjectByDirRow,
  getProjectRow,
  getSelectedProjectRow,
  insertProjectRow,
  listProjectsRows,
  patchProjectConfigRow,
  prepareProjectResumeRow,
  readRequestLedgerRow,
  selectProjectRow,
  setActiveProjectRow,
  updateProjectRow,
} from './projects-repo.ts';
import {
  appendRequirementInterruptNoteRow,
  claimRequirementRow,
  commitRequirementSplitRow,
  enqueueFastRequirementRow,
  getRequirementRow,
  insertRequirementRow,
  isRequirementActivelyClaimedRow,
  listRequirementsRows,
  listUnrecordedPublications,
  ownsRequirementClaimRow,
  recordRecoveredPublication,
  registerWorkspaceProcessRow,
  releaseRequirementClaimRow,
  requeueInterruptedRequirements,
  transitionRequirementRow,
  updateRequirementInTx,
  withActiveClaimRow,
} from './requirements-repo.ts';
import {
  DispatchChangedError,
  inImmediateTx,
  isClaimOwnerAlive,
  mergeDiscussionQa,
  registerLiveOwner,
  setProcessBirthProbe,
  unregisterLiveOwner,
} from './tx.ts';
import type { ProcessBirthProbe } from './tx.ts';
import type {
  ClaimChatTurnInput,
  ClaimChatTurnResult,
  ClaimIncubationAdmissionInput,
  ClaimIncubationAdmissionResult,
  ClaimNewDelegationOptions,
  CommitChatTurnSlotInput,
  CommitChatTurnSlotResult,
  CommitRequirementSplitInput,
  ConsumeBudgetResult,
  ConsumeDelegationAnswerResult,
  ConsumeInboxAndTransitionInput,
  ConsumeInboxAndTransitionResult,
  DelegationClaimResult,
  EnqueueFastRequirementInput,
  EnqueueFastRequirementResult,
  ExistingDelegationClaimResult,
  InsertCallInput,
  InsertCallOptions,
  InsertChatThreadInput,
  InsertEventInput,
  InsertInboxItemInput,
  InsertInboxItemOptions,
  InsertIncubationInput,
  InsertMessageInput,
  InsertProjectInput,
  InsertQualityScoreInput,
  InsertRequirementInput,
  InboxRequirementClaim,
  InvocationUpdate,
  ListMessagesOptions,
  PrepareResumeOptions,
  PrepareResumeResult,
  RecoverInboxInput,
  RecoverInboxResult,
  ReserveInvocationOptions,
  StopChatTurnResult,
  Store,
  UpdateCallPatch,
  UpdateChatThreadPatch,
  UpdateInboxItemPatch,
  UpdateIncubationPatch,
  UpdateProjectPatch,
  UpdateRequirementPatch,
} from './types.ts';

export {
  ChatDecisionProvenanceError,
  ChatThreadStateError,
  DispatchChangedError,
  isClaimOwnerAlive,
  mergeDiscussionQa,
  registerLiveOwner,
  unregisterLiveOwner,
};
export type * from './types.ts';

class SqliteStore implements Store {
  readonly #db: DatabaseSync;
  readonly #daemonInstance: string | undefined;
  readonly dataDir?: string;

  constructor(db: DatabaseSync, daemonInstance?: string, dataDir?: string) {
    this.#db = db;
    this.#daemonInstance = daemonInstance;
    if (dataDir !== undefined) {
      this.dataDir = dataDir;
    }
  }

  createOwnerId(): string {
    const owner = `pid:${process.pid}:orch-${randomUUID()}`;
    return this.#daemonInstance ? owner + ':daemon:' + this.#daemonInstance : owner;
  }

  schemaVersion(): number {
    return getSchemaVersion(this.#db);
  }

  getKeepAwake(): boolean {
    return this.#db.prepare("SELECT value FROM schema_meta WHERE key = 'daemon_keep_awake'").get()?.value === '1';
  }

  setKeepAwake(enabled: boolean): void {
    this.#db.prepare(
      "INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('daemon_keep_awake', ?)",
    ).run(enabled ? '1' : '0');
  }

  close(): void {
    this.#db.close();
  }

  insertProject(input: InsertProjectInput): Project {
    return insertProjectRow(this.#db, input);
  }

  getProject(id: string, includeDefaultRenewal = true): Project | undefined {
    return getProjectRow(this.#db, id, includeDefaultRenewal);
  }

  findProjectByDir(dir: string): Project | undefined {
    return findProjectByDirRow(this.#db, dir);
  }

  getSelectedProject(): Project | undefined {
    return getSelectedProjectRow(this.#db);
  }

  selectProject(id: string): void {
    selectProjectRow(this.#db, id);
  }

  listProjects(): Project[] {
    return listProjectsRows(this.#db);
  }

  setActiveProject(id: string): void {
    setActiveProjectRow(this.#db, id);
  }

  updateProject(id: string, patch: UpdateProjectPatch): void {
    updateProjectRow(this.#db, id, patch);
  }

  patchProjectConfig(id: string, updater: (cfg: ProjectConfig) => ProjectConfig): ProjectConfig {
    return patchProjectConfigRow(this.#db, id, updater);
  }

  prepareProjectResume(projectId: string, opts?: PrepareResumeOptions): PrepareResumeResult {
    return prepareProjectResumeRow(this.#db, projectId, opts);
  }

  getRequestLedgerEntry(requestId: string): RequestLedgerEntry | undefined {
    return readRequestLedgerRow(this.#db, requestId);
  }

  insertChatThread(input: InsertChatThreadInput): ChatThread {
    return insertChatThreadRow(this.#db, input);
  }

  getChatThread(id: string): ChatThread | undefined {
    return getChatThreadRow(this.#db, id);
  }

  listChatThreads(): ChatThread[] {
    return listChatThreadsRows(this.#db);
  }

  updateChatThread(id: string, patch: UpdateChatThreadPatch): ChatThread {
    return updateChatThreadRow(this.#db, id, patch);
  }

  archiveChatThread(id: string): ChatThread {
    return archiveChatThreadRow(this.#db, id);
  }

  deleteChatThread(id: string): void {
    deleteChatThreadRow(this.#db, id);
  }

  claimChatTurn(threadId: string, input: ClaimChatTurnInput): ClaimChatTurnResult {
    return inImmediateTx(this.#db, () => {
      const claim = claimChatTurnRow(this.#db, threadId, input);
      if (claim.status === 'created') consumeAnsweredChatBudgetsInTx(this.#db, threadId);
      return claim;
    });
  }

  getChatTurn(id: string): ChatTurn | undefined {
    return getChatTurnRow(this.#db, id);
  }

  listChatTurns(threadId: string): ChatTurn[] {
    return listChatTurnsRows(this.#db, threadId);
  }

  getChatContextBacklog(threadId: string, memberId: string) {
    return getChatContextBacklogRow(this.#db, threadId, memberId);
  }

  commitChatTurnSlot(input: CommitChatTurnSlotInput): CommitChatTurnSlotResult {
    return commitChatTurnSlotRow(this.#db, input);
  }

  stopChatTurn(threadId: string, turnId: string, expectedOwnerId?: string): StopChatTurnResult {
    return stopChatTurnRow(this.#db, threadId, turnId, expectedOwnerId);
  }

  reclaimRunningChatTurn(turnId: string, nextOwnerId: string): ChatTurn | null {
    return reclaimRunningChatTurnRow(this.#db, turnId, nextOwnerId);
  }

  prepareChatTurnResume(threadId: string, ownerId: string, opts?: { turnId?: string; itemId?: string }) {
    return inImmediateTx(this.#db, () => {
      const initial = getChatThreadRow(this.#db, threadId);
      if (!initial || initial.status === 'archived') return undefined;
      const activeTurnId = findRunningChatTurnId(this.#db, threadId);
      if (opts?.turnId !== undefined && opts.turnId !== activeTurnId) return undefined;
      consumeAnsweredChatBudgetsInTx(this.#db, threadId, opts?.itemId);
      const thread = getChatThreadRow(this.#db, threadId)!;
      const active = activeTurnId ? getChatTurnRow(this.#db, activeTurnId) : undefined;
      const turn = active && (active.nextIndex >= active.queue.length ||
        countBudgetUsageRow(this.#db, { threadId }) < thread.callBudget)
        ? reclaimRunningChatTurnRow(this.#db, active.id, ownerId) : null;
      return {
        thread, turn, budgetChanged: thread.callBudget !== initial.callBudget,
        ...(activeTurnId ? { activeTurnId } : {}),
      };
    });
  }

  claimIncubationAdmission(input: ClaimIncubationAdmissionInput): ClaimIncubationAdmissionResult {
    return claimIncubationAdmissionRow(this.#db, input);
  }

  getLiveIncubationAdmissionId(threadId: string): string | undefined {
    return readLiveIncubationAdmissionId(this.#db, threadId);
  }

  releaseIncubationAdmission(threadId: string, ownerId: string): void {
    releaseIncubationAdmissionRow(this.#db, threadId, ownerId);
  }

  reapIncubationAdmissions(): void {
    reapIncubationAdmissionRows(this.#db);
  }

  insertIncubation(input: InsertIncubationInput): IncubationRecord {
    return insertIncubationRow(this.#db, input);
  }

  getIncubation(id: string): IncubationRecord | undefined {
    return getIncubationRow(this.#db, id);
  }

  listIncubations(threadId?: string): IncubationRecord[] {
    return listIncubationsRows(this.#db, threadId);
  }

  updateIncubation(id: string, patch: UpdateIncubationPatch): IncubationRecord {
    return updateIncubationRow(this.#db, id, patch);
  }

  convertChatThreadToProject(threadId: string, projectId: string): ChatThread {
    return convertChatThreadToProjectRow(this.#db, threadId, projectId);
  }

  getDelegation(projectId: string): PendingDelegation | undefined {
    return readDelegationRow(this.#db, projectId);
  }

  putDelegation(projectId: string, delegation: PendingDelegation): PendingDelegation {
    return putDelegationRow(this.#db, projectId, delegation);
  }

  claimNewDelegation(
    projectId: string,
    delegation: PendingDelegation,
    opts?: ClaimNewDelegationOptions,
  ): DelegationClaimResult {
    return claimNewDelegationRow(this.#db, projectId, delegation, opts);
  }

  claimExistingDelegation(
    projectId: string,
    ownerId: string,
    opts?: { requireActive?: boolean },
  ): ExistingDelegationClaimResult {
    return claimExistingDelegationRow(this.#db, projectId, ownerId, opts);
  }

  updatePendingDelegation(
    projectId: string,
    expectedOwnerId: string,
    updater: (cur: PendingDelegation) => PendingDelegation | null,
  ): boolean {
    return updatePendingDelegationRow(this.#db, projectId, expectedOwnerId, updater);
  }

  isDelegationActivelyClaimed(projectId: string, excludeOwnerId?: string): boolean {
    return isDelegationActivelyClaimedRow(this.#db, projectId, excludeOwnerId);
  }

  insertRequirement(input: InsertRequirementInput): Requirement {
    return insertRequirementRow(this.#db, input);
  }

  enqueueFastRequirement(
    projectId: string,
    input: EnqueueFastRequirementInput,
  ): EnqueueFastRequirementResult {
    return enqueueFastRequirementRow(this.#db, projectId, input);
  }

  commitRequirementSplit(input: CommitRequirementSplitInput): Requirement[] {
    return commitRequirementSplitRow(this.#db, input);
  }

  getRequirement(id: string): Requirement | undefined {
    return getRequirementRow(this.#db, id);
  }

  listRequirements(projectId: string): Requirement[] {
    return listRequirementsRows(this.#db, projectId);
  }

  deliveredRequirementIds(projectId: string): string[] {
    const rows = this.#db
      .prepare("SELECT payload_json FROM events WHERE project_id = ? AND type = 'delivery.delivered' ORDER BY rowid")
      .all(projectId) as Array<{ payload_json: string }>;
    const ids = new Set<string>();
    for (const row of rows) {
      try {
        const payload = JSON.parse(row.payload_json) as { requirementIds?: unknown };
        if (Array.isArray(payload.requirementIds)) {
          for (const id of payload.requirementIds) if (typeof id === 'string') ids.add(id);
        }
      } catch {}
    }
    return [...ids];
  }

  updateRequirement(id: string, patch: UpdateRequirementPatch): void {
    updateRequirementInTx(this.#db, id, patch);
  }

  transitionRequirement(
    id: string,
    expectedOwnerId: string,
    patch: UpdateRequirementPatch,
    opts?: { callVerdict?: { callId: string; verdict: CallVerdict }; event?: InsertEventInput },
  ): boolean {
    return transitionRequirementRow(this.#db, id, expectedOwnerId, patch, opts);
  }

  appendRequirementInterruptNote(id: string, note: string): void {
    appendRequirementInterruptNoteRow(this.#db, id, note);
  }

  claimRequirement(id: string, ownerId: string, inbox?: string | InboxRequirementClaim): boolean {
    return claimRequirementRow(this.#db, id, ownerId, inbox);
  }

  ownsRequirementClaim(id: string, ownerId: string): boolean {
    return ownsRequirementClaimRow(this.#db, id, ownerId);
  }

  withActiveClaim(id: string, ownerId: string, operation: () => boolean): boolean {
    return withActiveClaimRow(this.#db, id, ownerId, operation);
  }

  registerWorkspaceProcess(id: string, ownerId: string, pgid: number): boolean {
    return registerWorkspaceProcessRow(this.#db, id, ownerId, pgid);
  }

  consumeInboxAndTransition(input: ConsumeInboxAndTransitionInput): ConsumeInboxAndTransitionResult {
    return consumeInboxAndTransitionRow(this.#db, input);
  }

  recoverInbox(input: RecoverInboxInput, computePatch: Parameters<Store['recoverInbox']>[1]): RecoverInboxResult {
    return recoverInboxRow(this.#db, input, computePatch);
  }

  isRequirementActivelyClaimed(id: string, excludeOwnerId?: string): boolean {
    return isRequirementActivelyClaimedRow(this.#db, id, excludeOwnerId);
  }

  releaseRequirementClaim(
    id: string,
    nextStatus?: RequirementStatus,
    expectedOwnerId?: string,
  ): boolean {
    return releaseRequirementClaimRow(this.#db, id, nextStatus, expectedOwnerId);
  }

  reserveInvocation(
    scope: InvocationScope,
    ownerId: string,
    opts?: ReserveInvocationOptions,
  ): string | null {
    return reserveInvocationRow(this.#db, scope, ownerId, opts);
  }

  reconcileInvocations(scope: InvocationScope): number {
    return reconcileInvocationsRow(this.#db, scope);
  }

  countBudgetUsage(scope: InvocationScope): number {
    return countBudgetUsageRow(this.#db, scope);
  }

  countCalls(scope: InvocationScope): number {
    return countCallsRow(this.#db, scope);
  }

  reserveProjectInvocation(
    projectId: string,
    ownerId: string,
    opts?: ReserveInvocationOptions,
  ): string | null {
    return reserveProjectInvocationRow(this.#db, projectId, ownerId, opts);
  }

  releaseProjectInvocations(reservationIds: readonly string[]): void {
    releaseProjectInvocationsRow(this.#db, reservationIds);
  }

  beginInvocationLaunch(id: string): boolean {
    return beginInvocationLaunchRow(this.#db, id);
  }

  confirmInvocationLaunch(id: string): boolean {
    return confirmInvocationLaunchRow(this.#db, id);
  }

  releaseUnstartedInvocation(id: string): void {
    releaseUnstartedInvocationRow(this.#db, id);
  }

  updateInvocation(id: string, patch: InvocationUpdate): void {
    // JSON Merge Patch removes null-valued keys. Keep an explicit null when the output stream was silent.
    const updatedJson = patch.firstOutputAt === null
      ? "json_set(json_patch(attempt_json, ?), '$.firstOutputAt', NULL)"
      : 'json_patch(attempt_json, ?)';
    this.#db.prepare(`UPDATE call_reservations SET attempt_json = ${updatedJson}
      WHERE id = ? AND state = 'dispatched' AND json_extract(attempt_json, '$.outcome') = 'running'`).run(JSON.stringify(patch), id);
  }

  finalizeInterruptedInvocations(reservationIds: readonly string[]): number {
    return finalizeInterruptedInvocationsRow(this.#db, reservationIds);
  }

  reconcileProjectInvocations(projectId: string): number {
    return reconcileProjectInvocationsRow(this.#db, projectId);
  }

  releaseOwnerInvocations(ownerId: string): void {
    releaseOwnerInvocationsRow(this.#db, ownerId);
  }

  countProjectBudgetUsage(projectId: string): number {
    return countProjectBudgetUsageRow(this.#db, projectId);
  }

  insertCall(input: InsertCallInput, opts?: InsertCallOptions): CallRecord {
    return insertCallRow(this.#db, input, opts);
  }

  updateCall(id: string, patch: UpdateCallPatch): void {
    updateCallRow(this.#db, id, patch);
  }

  listCalls(requirementId: string, includeRunning?: boolean): CallRecord[] {
    return listCallsRows(this.#db, requirementId, includeRunning);
  }

  listUnconfirmedCalls(scope: InvocationScope, requirementId?: string): CallRecord[] {
    return listUnconfirmedCallsRows(this.#db, scope, requirementId);
  }

  listProjectCalls(projectId: string, since?: number): CallRecord[] {
    return listProjectCallsRows(this.#db, projectId, since);
  }

  listThreadCalls(threadId: string): CallRecord[] {
    return listThreadCallsRows(this.#db, threadId);
  }

  countProjectCalls(projectId: string): number {
    return countProjectCallsRow(this.#db, projectId);
  }

  insertMessage(input: InsertMessageInput): ChatMessage {
    return insertMessageRow(this.#db, input);
  }

  listMessages(scope: ChatScope, opts?: ListMessagesOptions): ChatMessage[] {
    return listMessagesRows(this.#db, scope, opts);
  }

  insertEvent(input: InsertEventInput): WorkbenchEvent {
    writeEventRow(this.#db, input);
    return getEventRow(this.#db, input.id)!;
  }

  listEvents(projectId?: string, requirementId?: string): WorkbenchEvent[] {
    return listEventsRows(this.#db, projectId, requirementId);
  }

  getEvent(id: string): WorkbenchEvent | undefined {
    return getEventRow(this.#db, id);
  }

  requeueInterruptedRequirements(projectId: string): number {
    return requeueInterruptedRequirements(this.#db, projectId);
  }

  listUnrecordedPublications(projectId: string) {
    return listUnrecordedPublications(this.#db, projectId);
  }

  recordRecoveredPublication(id: string, commitSha: string): boolean {
    return recordRecoveredPublication(this.#db, id, commitSha);
  }

  insertInboxItem(
    input: InsertInboxItemInput,
    opts?: string | InsertInboxItemOptions,
  ): InboxItem {
    return insertInboxItemRow(this.#db, input, opts);
  }

  getInboxItem(id: string): InboxItem | undefined {
    return getInboxItemRow(this.#db, id);
  }

  listRequirementFeedback(projectId: string, requirementId: string): InboxItem[] {
    return listRequirementFeedbackRows(this.#db, projectId, requirementId);
  }

  listInboxItems(scopeOrProjectId: string | InvocationScope, status?: InboxStatus): InboxItem[] {
    return listInboxItemsRows(this.#db, scopeOrProjectId, status);
  }

  countVisiblePendingInbox(): number {
    return countVisiblePendingInboxRows(this.#db);
  }

  updateInboxItem(id: string, patch: UpdateInboxItemPatch): void {
    updateInboxItemRow(this.#db, id, patch);
  }

  answerInboxItem(id: string, answer: string | boolean, answeredAt?: number): boolean {
    return answerInboxItemRow(this.#db, id, answer, answeredAt);
  }

  consumeAnsweredInboxItems(
    scopeOrProjectId: string | InvocationScope,
    opts?: { requirementId?: string; kind?: InboxKind; itemId?: string },
  ): InboxItem[] {
    return consumeAnsweredInboxItemsRow(this.#db, scopeOrProjectId, opts);
  }

  consumeInboxAnswerIntoDelegation(
    projectId: string,
    itemId: string,
    opts?: { expectedOwnerId?: string; delegationId?: string },
  ): ConsumeDelegationAnswerResult {
    return consumeInboxAnswerIntoDelegationRow(this.#db, projectId, itemId, opts);
  }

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
  ): ConsumeBudgetResult {
    return consumeBudgetEscalationAnswerRow(
      this.#db,
      scopeOrProjectId,
      itemId,
      excludeActiveOwnerId,
      computeRequirementPatch,
    );
  }

  insertQualityScore(input: InsertQualityScoreInput): QualityEntry {
    return insertQualityScoreRow(this.#db, input);
  }

  listQualityScores(requirementId: string): QualityEntry[] {
    return listQualityScoresRows(this.#db, requirementId);
  }

  listProjectQualityScores(projectId: string): QualityEntry[] {
    return listProjectQualityScoresRows(this.#db, projectId);
  }
}

export function openStore(path: string, opts?: { daemonInstance?: string; processBirth?: ProcessBirthProbe; busyTimeoutMs?: number }): Store {
  const db = openDatabase(path, opts?.busyTimeoutMs);
  const dataDir = path === ':memory:' ? undefined : dirname(resolve(path));
  try {
    // Only the holder of daemon.lock supplies a new instance, before startup recovery.
    if (opts?.daemonInstance !== undefined) {
      db.prepare("INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('daemon_instance', ?)").run(opts.daemonInstance);
    }
    if (opts?.processBirth) setProcessBirthProbe(db, opts.processBirth);
    return new SqliteStore(db, opts?.daemonInstance, dataDir);
  } catch (error) { db.close(); throw error; }
}
