import { randomUUID } from 'node:crypto';
import type {
  AgentRole,
  Channel,
  InboxReason,
  InvocationScope,
  ModelId,
  ModelProfile,
  ReasoningEffort,
  Project,
  Requirement,
  RequirementPhase,
} from '@ensem/shared';
import type { RunErrorKind, RunResult } from '../agents/runner.ts';
import { DEFAULT_RENEWAL_POLICY, redactSecrets } from '@ensem/shared';
import type { InvocationActivity, InvocationLease } from '../agents/types.ts';
import { canonicalModelIdentity, canonicalModelIdentityFromRaw, isDeepReviewModel } from '../models/select.ts';
import { DispatchChangedError } from '../store/repos.ts';
import type { Store } from '../store/repos.ts';
import type { CandidateSnapshot, Workspace } from '../workspace/git.ts';
import type { Snapshot } from '../workspace/guard.ts';
import { isDispatchStateCurrent } from './transitions.ts';
import type { ExpectedDispatchState } from './transitions.ts';

export interface DispatchTicket {
  readonly attemptId: string;
  readonly requirementId: string;
  readonly expected: ExpectedDispatchState;
  readonly signal: AbortSignal;
  abort(): void;
  isCurrent(latestReq: Requirement | undefined): boolean;
  dispose(): void;
}

export class DispatchTracker {
  readonly #activeByReq = new Map<string, { attemptId: string; controller: AbortController }>();

  get activeCount(): number {
    return this.#activeByReq.size;
  }

  begin(
    requirementId: string,
    expected: ExpectedDispatchState,
    parentSignal?: AbortSignal,
  ): DispatchTicket {
    const prev = this.#activeByReq.get(requirementId);
    if (prev) {
      prev.controller.abort();
    }
    const attemptId = randomUUID();
    const controller = new AbortController();
    let onParentAbort: (() => void) | undefined;
    if (parentSignal) {
      if (parentSignal.aborted) {
        controller.abort();
      } else {
        onParentAbort = () => controller.abort();
        parentSignal.addEventListener('abort', onParentAbort, { once: true });
      }
    }
    this.#activeByReq.set(requirementId, { attemptId, controller });
    let disposed = false;
    return {
      attemptId,
      requirementId,
      expected,
      signal: controller.signal,
      abort: () => controller.abort(),
      isCurrent: (latestReq) =>
        this.#activeByReq.get(requirementId)?.attemptId === attemptId &&
        isDispatchStateCurrent(latestReq, expected),
      dispose: () => {
        if (disposed) return;
        disposed = true;
        if (parentSignal && onParentAbort) {
          parentSignal.removeEventListener('abort', onParentAbort);
        }
        if (this.#activeByReq.get(requirementId)?.attemptId === attemptId) {
          this.#activeByReq.delete(requirementId);
        }
      },
    };
  }

  clearAll(): void {
    for (const { controller } of this.#activeByReq.values()) {
      controller.abort();
    }
    this.#activeByReq.clear();
  }
}

export function settleNonCurrentDispatch(args: {
  store: Store;
  ownerId: string;
  projectId: string;
  requirementId: string;
  role: AgentRole;
  modelId: ModelId;
  round: number;
  ticket: DispatchTicket;
  latestReq: Requirement | undefined;
  result:
    | Pick<RunResult<unknown>, 'error' | 'invocations' | 'durationMs' | 'costUsd' | 'sessionId'>
    | undefined;
  takeReservedIds: () => string[];
}): StepOutcome {
  if ((args.result?.invocations ?? 0) > 0) {
    args.store.insertCall(
      {
        id: randomUUID(),
        projectId: args.projectId,
        requirementId: args.requirementId,
        modelId: args.modelId,
        role: args.role,
        round: args.round,
        verdict: 'interrupted',
        durationMs: args.result?.durationMs ?? 0,
        invocations: args.result?.invocations ?? 1,
        ...(args.result?.costUsd !== undefined ? { costUsd: args.result.costUsd } : {}),
        ...(args.result?.sessionId !== undefined ? { sessionId: args.result.sessionId } : {}),
      },
      { releaseReservationIds: args.takeReservedIds() },
    );
    args.store.insertEvent({
      id: randomUUID(),
      projectId: args.projectId,
      requirementId: args.requirementId,
      type: 'dispatch.late_callback_ignored',
      payload: {
        attemptId: args.ticket.attemptId,
        role: args.role,
        modelId: args.modelId,
        expectedPhase: args.ticket.expected.phase,
        expectedCandidateHeadSha: args.ticket.expected.candidateHeadSha ?? null,
        actualPhase: args.latestReq?.phase ?? null,
      },
    });
  }
  return 'blocked';
}

export function settleAbortedDispatch(args: {
  store: Store;
  ownerId: string;
  projectId: string;
  requirementId: string;
  role: AgentRole;
  modelId: ModelId;
  round: number;
  result:
    | Pick<RunResult<unknown>, 'invocations' | 'durationMs' | 'costUsd' | 'sessionId'>
    | undefined;
  takeReservedIds: () => string[];
}): StepOutcome {
  if ((args.result?.invocations ?? 0) > 0) {
    args.store.insertCall(
      {
        id: randomUUID(),
        projectId: args.projectId,
        requirementId: args.requirementId,
        modelId: args.modelId,
        role: args.role,
        round: args.round,
        verdict: 'interrupted',
        durationMs: args.result?.durationMs ?? 0,
        invocations: args.result?.invocations ?? 1,
        ...(args.result?.costUsd !== undefined ? { costUsd: args.result.costUsd } : {}),
        ...(args.result?.sessionId !== undefined ? { sessionId: args.result.sessionId } : {}),
      },
      { releaseReservationIds: args.takeReservedIds() },
    );
  }
  args.store.releaseRequirementClaim(args.requirementId, 'pending', args.ownerId);
  return 'blocked';
}

export interface CriticHookArgs {
  requirement: Requirement;
  workspace: Workspace;
  diff: string;
  contributors: readonly ModelId[];
  allowed: ModelProfile[];
  main: ModelProfile;
}

export interface CriticHookResult {
  action: 'ignore' | 'amend' | 'interrupt';
  reason?: string;
  amendInstructions?: string;
}

export type CriticHook = (args: CriticHookArgs) => Promise<CriticHookResult>;

export type StepOutcome = 'continue' | 'done' | 'blocked';

export interface ApprovalMeta {
  approvalSource: 'tags' | 'pre_gate_escape' | 'post_gate_escape';
  resumePhase: RequirementPhase;
  writerSessionId?: string;
}

export interface RequirementRunContext {
  project: Project;
  allowed: ModelProfile[];
  mainProfile: ModelProfile | undefined;
  readonly runSignal: AbortSignal;
  ws: Workspace;
  round: number;
  readonly candidateCache: Map<string, CandidateSnapshot>;
  readonly stillOwns: () => boolean;
  readonly beginDispatch: (expected: Omit<ExpectedDispatchState, 'ownerId'>) => DispatchTicket;
  readonly registerWorkspaceProcess: (pgid: number) => void;
  readonly blockWithEscalation: (
    from: ModelId,
    text: string,
    context?: string,
    reason?: InboxReason,
  ) => 'blocked';
  readonly observeProject: () => Promise<Snapshot | null>;
  readonly prepareIntegratedCandidate: () => Promise<CandidateSnapshot | null>;
  readonly approveChanges: (
    changes: string[],
    writer: ModelProfile | null,
    refusedCallId: string | undefined,
    meta: ApprovalMeta,
  ) => Promise<'approved' | 'retry' | 'blocked'>;
  readonly markDownIfChannelError: (
    modelId: ModelId,
    err: RunErrorKind | undefined,
    retryAfterMs?: number,
    resetAt?: number,
  ) => boolean;
}

export interface BudgetMeta {
  phase?: 'planning' | 'discussing' | 'chatting' | 'incubating';
  requirementId?: string | null;
  modelId?: ModelId;
  role?: AgentRole;
  round?: number;
  actualModel?: string;
  reasoningEffort?: ReasoningEffort;
  channel?: Channel;
  resumedSession?: boolean;
  promptChars?: number;
  incrementalChars?: number;
  cumulativeHistoryChars?: number;
  reviewCandidate?: { headSha: string; baseSha: string; phase?: 'reviewing' | 'critic' };
}

export type InspectionFailureKind =
  | 'aborted'
  | 'budget_exhausted'
  | 'timeout'
  | 'unavailable'
  | 'invalid_output'
  | 'failed';

export function classifyCallFailure(
  res: Pick<RunResult<unknown>, 'ok' | 'json' | 'error'> | undefined,
): InspectionFailureKind {
  if (!res) return 'failed';
  if (res.error === 'aborted') return 'aborted';
  if (res.error === 'budget_exhausted') return 'budget_exhausted';
  if (res.error === 'timeout') return 'timeout';
  if (
    res.error === 'rate_limited' ||
    res.error === 'usage_limit' ||
    res.error === 'not_logged_in' ||
    res.error === 'not_installed' ||
    res.error === 'model_unavailable'
  ) {
    return 'unavailable';
  }
  if (res.error === 'schema_invalid' || (res.ok && res.json === undefined)) {
    return 'invalid_output';
  }
  return 'failed';
}

export function isRetryableInspectionFailure(kind: InspectionFailureKind): boolean {
  return kind === 'timeout' || kind === 'unavailable';
}

export function formatDiagnosticSnippet(raw: string | undefined, maxChars = 300): string {
  if (!raw) return '';
  const collapsed = redactSecrets(raw).replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  const chars = [...collapsed];
  if (chars.length <= maxChars) return collapsed;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`;
}

export function formatFailureDiagnostic(
  res: Pick<RunResult<unknown>, 'diagnostic' | 'text' | 'error'> | undefined,
  maxChars = 300,
): string {
  if (!res) return '';
  const primary = formatDiagnosticSnippet(res.diagnostic, maxChars);
  if (primary) return primary;
  const fallback = formatDiagnosticSnippet(res.text, maxChars);
  if (fallback) return fallback;
  return res.error ?? '';
}

export function formatCandidateEscalation(args: {
  role: 'reviewer' | 'critic';
  modelId: ModelId;
  candidateHeadSha: string;
  failureKind: InspectionFailureKind;
  error?: RunErrorKind;
  diagnostic?: string;
  previousSummary?: string;
}): string {
  const shortSha = args.candidateHeadSha.slice(0, 12);
  const roleLabel = args.role === 'critic' ? 'Required critic' : 'Reviewer';
  const reasonLabel =
    args.failureKind === 'timeout'
      ? 'timed out (timeout)'
      : args.failureKind === 'unavailable'
        ? `unavailable (${args.error ?? 'unavailable'})`
        : args.failureKind === 'invalid_output'
          ? 'returned invalid output (schema_invalid)'
          : `failed (${args.error ?? 'failed'})`;
  const diag = formatDiagnosticSnippet(args.diagnostic);
  const detail = diag ? `: ${diag}` : '';
  const prev = args.previousSummary
    ? args.previousSummary.startsWith(' ')
      ? args.previousSummary
      : ` ${args.previousSummary}`
    : '';
  const tail = args.role === 'critic' ? ' Reply retry when ready.' : '';
  return `${roleLabel} "${args.modelId}" ${reasonLabel} on ${shortSha}${detail}.${prev}${tail}`;
}

export interface BudgetScope {
  canInvoke: () => boolean;
  reserve: (meta?: BudgetMeta) => false | InvocationLease;
  takeReservedIds: () => string[];
  release: () => void;
  fork: (meta?: BudgetMeta) => BudgetScope;
}

const DEEP_REVIEW_POLICY = { ...DEFAULT_RENEWAL_POLICY, initialSeconds: 360 };
const REVIEW_PROGRESS_INTERVAL_MS = 15_000;

function formatReviewDuration(seconds: number): string {
  const whole = Math.max(0, seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

export function isReviewerConflicted(
  reviewer: ModelProfile,
  contributors: ReadonlySet<ModelId>,
  allProfiles: readonly ModelProfile[],
  extraActualModels?: readonly string[],
): boolean {
  if (contributors.has(reviewer.id)) return true;
  const reviewerIdentity = canonicalModelIdentity(reviewer);
  const matchedIds = new Set<ModelId>();
  for (const p of allProfiles) {
    if (contributors.has(p.id)) {
      matchedIds.add(p.id);
      if (canonicalModelIdentity(p) === reviewerIdentity) {
        return true;
      }
    }
  }
  for (const id of contributors) {
    if (!matchedIds.has(id) && id.trim() && canonicalModelIdentityFromRaw(id) === reviewerIdentity) {
      return true;
    }
  }
  if (extraActualModels) {
    for (const raw of extraActualModels) {
      if (raw.trim() && canonicalModelIdentityFromRaw(raw) === reviewerIdentity) {
        return true;
      }
    }
  }
  return false;
}

export function createBudgetScope(
  store: Store,
  scope: InvocationScope,
  ownerId: string,
  defaultMeta?: BudgetMeta,
  options?: { fixedTimeout: boolean; onProgress?: (message: string) => void },
): BudgetScope {
  const reservedIds = new Set<string>();
  const startedIds = new Set<string>();
  const children = new Set<BudgetScope>();
  const reviewTimers = new Map<string, ReturnType<typeof setInterval>>();

  const stopReviewProgress = (id: string) => {
    clearInterval(reviewTimers.get(id));
    reviewTimers.delete(id);
  };

  const canInvoke = (): boolean => {
    if ('threadId' in scope) {
      const thread = store.getChatThread(scope.threadId);
      if (!thread) throw new Error(`Chat thread not found: ${scope.threadId}`);
      return store.countBudgetUsage(scope) < thread.callBudget;
    }
    const proj = store.getProject(scope.projectId);
    if (!proj) throw new Error(`Project not found: ${scope.projectId}`);
    return store.countBudgetUsage(scope) < proj.config.callBudget;
  };

  const reserve = (meta?: BudgetMeta): false | InvocationLease => {
    const { reviewCandidate, ...dispatch } = { ...defaultMeta, ...meta };
    const startedAt = Date.now();
    const id = store.reserveInvocation(scope, ownerId, {
      ...dispatch,
      ...(reviewCandidate ? { reviewCandidate: { ...reviewCandidate, repair: startedIds.size > 0 } } : {}),
      state: 'reserved',
    });
    if (id === null) return false;
    reservedIds.add(id);
    const reviewRole = dispatch.role === 'reviewer' ? '审阅中' : dispatch.role === 'critic' ? '挑刺中' : undefined;
    const defaultPolicy = reviewRole && dispatch.actualModel && isDeepReviewModel(dispatch.actualModel, dispatch.reasoningEffort)
      ? DEEP_REVIEW_POLICY : DEFAULT_RENEWAL_POLICY;
    const policy = 'projectId' in scope && !options?.fixedTimeout
      ? store.getProject(scope.projectId, false)?.config.renewalPolicy ?? defaultPolicy : undefined;
    const label = `[${dispatch.role ?? 'agent'}=${dispatch.modelId ?? 'unknown'}]`;
    const emit = options?.onProgress;
    let reviewActivity: InvocationActivity | undefined;
    const showReviewProgress = () => {
      if (!reviewActivity || !emit) return;
      const now = Date.now();
      const elapsed = formatReviewDuration(Math.floor((now - startedAt) / 1000));
      const limit = formatReviewDuration(Math.round((reviewActivity.deadlineAt - startedAt) / 1000));
      const lastProgress = reviewActivity.lastProgressAt;
      const status = lastProgress !== undefined
        ? `最近进展 ${formatReviewDuration(Math.floor((now - lastProgress) / 1000))} 前`
        : reviewActivity.firstOutputAt === null ? '尚无可识别进展（尚未收到 CLI 输出）'
          : reviewActivity.firstOutputAt !== undefined ? '已收到 CLI 输出，尚无可识别进展' : '尚无可识别进展';
      emit(`${dispatch.actualModel ?? dispatch.modelId ?? 'Agent'} ${reviewRole} · 已用 ${elapsed} / ${limit} · ${status}`);
    };
    let extensions = 0;
    let seenProgress = false;
    return {
      ...(policy ? { renewalPolicy: policy } : {}),
      beginLaunch() {
        if (!store.beginInvocationLaunch(id)) throw new DispatchChangedError('Invocation reservation changed before launch');
      },
      confirmLaunch() {
        if (!store.confirmInvocationLaunch(id)) throw new DispatchChangedError('Invocation reservation changed during launch');
        startedIds.add(id);
      },
      releaseUnstarted() {
        store.releaseUnstartedInvocation(id);
        reservedIds.delete(id);
      },
      progress(activity) {
        if (!startedIds.has(id)) return;
        store.updateInvocation(id, activity);
        if (reviewRole && emit) {
          const previous = reviewActivity;
          reviewActivity = activity;
          if (!previous) reviewTimers.set(id, setInterval(showReviewProgress, REVIEW_PROGRESS_INTERVAL_MS).unref());
          if (!previous || previous.firstOutputAt !== activity.firstOutputAt ||
              previous.firstProgressAt !== activity.firstProgressAt || previous.deadlineAt !== activity.deadlineAt) {
            showReviewProgress();
          }
        }
        if (activity.extensions > extensions) {
          emit?.(`${label} deadline extended to ${new Date(activity.deadlineAt).toISOString()}`);
        } else if (activity.firstProgressAt !== undefined && !seenProgress) {
          emit?.(`${label} first progress`);
        }
        extensions = activity.extensions;
        seenProgress ||= activity.firstProgressAt !== undefined;
      },
      finish(outcome: RunErrorKind | 'succeeded', diagnostic?: string) {
        if (!startedIds.has(id)) return;
        stopReviewProgress(id);
        store.updateInvocation(id, { outcome, endedAt: Date.now(),
          ...(diagnostic ? { diagnostic: redactSecrets(diagnostic).slice(0, 1024) } : {}) });
        if (outcome !== 'succeeded') emit?.(`${label} ${outcome}`);
      },
    };
  };

  const takeReservedIds = (): string[] => {
    const ids = [...startedIds];
    store.finalizeInterruptedInvocations([...reservedIds].filter(id => !startedIds.has(id)));
    for (const id of startedIds) stopReviewProgress(id);
    reservedIds.clear();
    startedIds.clear();
    return ids;
  };

  const release = (): void => {
    for (const child of [...children]) {
      child.release();
    }
    children.clear();
    const ids = takeReservedIds();
    if (ids.length) store.finalizeInterruptedInvocations(ids);
  };

  const fork = (meta?: BudgetMeta): BudgetScope => {
    const mergedMeta: BudgetMeta = { ...defaultMeta, ...meta };
    const child = createBudgetScope(store, scope, ownerId, mergedMeta, options);
    children.add(child);
    return {
      canInvoke: child.canInvoke,
      reserve: child.reserve,
      takeReservedIds: () => {
        const ids = child.takeReservedIds();
        children.delete(child);
        return ids;
      },
      release: () => {
        children.delete(child);
        child.release();
      },
      fork: child.fork,
    };
  };

  return { canInvoke, reserve, takeReservedIds, release, fork };
}

export function createProjectBudgetScope(
  store: Store,
  projectId: string,
  ownerId: string,
  defaultMeta?: BudgetMeta,
  options?: { fixedTimeout: boolean; onProgress?: (message: string) => void },
): BudgetScope {
  return createBudgetScope(store, { projectId }, ownerId, defaultMeta, options);
}
