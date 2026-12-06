import { allowedProjectProfiles } from '@ensem/shared';
import type {
  DiscussionQaEntry,
  InboxReason,
  ModelId,
  ModelProfile,
  Project,
  Requirement,
  ScoreSummary,
} from '@ensem/shared';
import type { AgentRunner } from '../agents/runner.ts';
import { toBooleanAnswer } from '../answer.ts';
import { InboxWaitAbortedError } from '../inbox.ts';
import type { Inbox } from '../inbox.ts';
import type { Availability } from '../models/availability.ts';
import { defaultProfiles } from '../models/registry.ts';
import { pickWriter } from '../models/select.ts';
import { chooseRoleModel, selectProjectMain } from './role-selection.ts';
import { DispatchChangedError, registerLiveOwner, unregisterLiveOwner } from '../store/repos.ts';
import type { Store } from '../store/repos.ts';
import { WorkspaceStateError } from '../workspace/git.ts';
import type { CandidateSnapshot, Workspace, WorkspaceApi } from '../workspace/git.ts';
import { processProjectResumeInbox, waitForRequirementInboxReply } from './inbox-flow.ts';
import { cleanupPublishedWorkspace } from './workspace-protection.ts';
import type { InboxFlowDeps } from './inbox-flow.ts';
import { createProjectBudgetScope, DispatchTracker } from './invocation.ts';
import type {
  BudgetMeta,
  BudgetScope,
  CriticHook,
  CriticHookArgs,
  CriticHookResult,
  RequirementRunContext,
  StepOutcome,
} from './invocation.ts';
import { stepCritic, stepPublishing, stepReviewing } from './phase-review.ts';
import {
  getContributors,
  stepAwaitingUser,
  stepEscapeCheck,
  stepGating,
  stepWriting,
} from './phase-writing.ts';
import type { PhaseRunnerDeps } from './phase-writing.ts';
import { splitPlanIntoRequirements } from './planner.ts';
import { buildTakeoverContext, formatNativeTakeoverCommand } from './prompts.ts';
import { MAX_REJECTIONS } from './transitions.ts';
import { holdUnconfirmedWriterLaunches } from './writer-recovery.ts';
import type { WriterSwitchDeps } from './writer-switch.ts';

export { MAX_REJECTIONS, formatNativeTakeoverCommand };
export type { BudgetMeta, BudgetScope, CriticHook, CriticHookArgs, CriticHookResult };

const DEFAULT_STEP_TIMEOUT_MS = 240_000;

export type PlanRequirementsResult =
  | { status: 'created'; requirements: Requirement[] }
  | { status: 'budget_exhausted'; requirements: [] }
  | { status: 'split_failed'; requirements: [] }
  | { status: 'paused'; requirements: [] };

export interface OrchestratorDeps {
  store: Store;
  runner: AgentRunner;
  inbox: Inbox;
  workspace: WorkspaceApi;
  availability: Availability;
  profiles?: ModelProfile[];
  history?: (projectId: string) => ScoreSummary;
  rng?: () => number;
  strictCritic?: boolean;
  critic?: CriticHook;
  ownerId?: string;
  signal?: AbortSignal;
  onInterrupt?: (requirementId: string, reason: string) => void;
  onProgress?: (msg: string) => void;
  onRequirementChange?: (req: Requirement) => void;
  timeoutMs?: number;
}

export class Orchestrator {
  readonly #store: Store;
  readonly #runner: AgentRunner;
  readonly #inbox: Inbox;
  readonly #workspace: WorkspaceApi;
  readonly #availability: Availability;
  readonly #profiles: ModelProfile[];
  readonly #historyFn: ((projectId: string) => ScoreSummary) | undefined;
  readonly #rng: () => number;
  readonly #strictCritic: boolean;
  readonly #customCritic: CriticHook | undefined;
  readonly #ownerId: string;
  readonly #externalSignal: AbortSignal | undefined;
  readonly #onInterrupt: ((requirementId: string, reason: string) => void) | undefined;
  readonly #onProgress: ((msg: string) => void) | undefined;
  readonly #onRequirementChange: ((req: Requirement) => void) | undefined;
  readonly #timeoutMs: number;
  readonly #fixedTimeout: boolean;
  readonly #projectRunControllers = new Map<string, Set<AbortController>>();
  readonly #dispatchTracker = new DispatchTracker();

  constructor(deps: OrchestratorDeps) {
    this.#store = deps.store;
    this.#runner = deps.runner;
    this.#inbox = deps.inbox;
    this.#workspace = deps.workspace;
    this.#availability = deps.availability;
    this.#profiles = deps.profiles ?? defaultProfiles();
    this.#historyFn = deps.history;
    this.#rng = deps.rng ?? Math.random;
    this.#strictCritic = deps.strictCritic ?? false;
    this.#customCritic = deps.critic;
    const rawOwner = deps.ownerId ?? deps.store.createOwnerId();
    this.#ownerId = rawOwner.startsWith('pid:') ? rawOwner : `pid:${process.pid}:${rawOwner}`;
    registerLiveOwner(this.#ownerId);
    this.#externalSignal = deps.signal;
    this.#onInterrupt = deps.onInterrupt;
    this.#onProgress = deps.onProgress;
    this.#onRequirementChange = deps.onRequirementChange;
    this.#timeoutMs = deps.timeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
    this.#fixedTimeout = deps.timeoutMs !== undefined;
  }

  get ownerId(): string {
    return this.#ownerId;
  }

  close(): void {
    this.#dispatchTracker.clearAll();
    for (const set of this.#projectRunControllers.values()) {
      for (const ac of [...set]) {
        ac.abort();
      }
    }
    this.#projectRunControllers.clear();
    this.#store.releaseOwnerInvocations(this.#ownerId);
    unregisterLiveOwner(this.#ownerId);
  }

  createBudgetScope(projectId: string, defaultMeta?: BudgetMeta): BudgetScope {
    return createProjectBudgetScope(this.#store, projectId, this.#ownerId, defaultMeta, {
      fixedTimeout: this.#fixedTimeout,
      ...(this.#onProgress ? { onProgress: this.#onProgress } : {}),
    });
  }

  pause(projectId: string): void {
    const proj = this.#store.getProject(projectId);
    if (proj && proj.status === 'active') {
      this.#store.updateProject(projectId, { status: 'paused' });
    }
    const set = this.#projectRunControllers.get(projectId);
    if (set) {
      for (const ac of [...set]) {
        ac.abort();
      }
      this.#projectRunControllers.delete(projectId);
    }
  }

  #inboxFlowDeps(): InboxFlowDeps {
    return {
      store: this.#store,
      inbox: this.#inbox,
      workspace: this.#workspace,
      ownerId: this.#ownerId,
      isProjectActive: (pid) => this.#isProjectActive(pid),
      notifyReq: (rid) => this.#notifyReq(rid),
    };
  }

  #writerSwitchDeps(): WriterSwitchDeps {
    return {
      store: this.#store,
      runner: this.#runner,
      workspace: this.#workspace,
      inbox: this.#inbox,
      availability: this.#availability,
      ownerId: this.#ownerId,
      timeoutMs: this.#timeoutMs,
      historyFn: this.#historyFn,
      hasCallBudget: (pid) => this.#hasCallBudget(pid),
      isProjectActive: (pid) => this.#isProjectActive(pid),
      canWriteProfile: (p) => this.#canWriteProfile(p),
      createBudgetScope: (pid, meta) => this.createBudgetScope(pid, meta),
      selectWriter: (req, project, allowed, history, exclude) =>
        this.#selectWriter(req, project, allowed, history, exclude),
      getContributors: (req) => getContributors(this.#store, req),
    };
  }

  #phaseRunnerDeps(): PhaseRunnerDeps {
    return {
      store: this.#store,
      runner: this.#runner,
      inbox: this.#inbox,
      workspace: this.#workspace,
      availability: this.#availability,
      profiles: this.#profiles,
      rng: this.#rng,
      strictCritic: this.#strictCritic,
      customCritic: this.#customCritic,
      ownerId: this.#ownerId,
      timeoutMs: this.#timeoutMs,
      historyFn: this.#historyFn,
      onProgress: this.#onProgress,
      onInterrupt: this.#onInterrupt,
      pauseProject: (pid) => this.pause(pid),
      hasCallBudget: (pid) => this.#hasCallBudget(pid),
      isProjectActive: (pid) => this.#isProjectActive(pid),
      notifyReq: (rid) => this.#notifyReq(rid),
      canWriteProfile: (p) => this.#canWriteProfile(p),
      createBudgetScope: (pid, meta) => this.createBudgetScope(pid, meta),
      selectWriter: (req, project, allowed, history, exclude) =>
        this.#selectWriter(req, project, allowed, history, exclude),
      inboxFlowDeps: () => this.#inboxFlowDeps(),
      writerSwitchDeps: () => this.#writerSwitchDeps(),
    };
  }

  async processResumeInbox(projectId: string, activate = true): Promise<void> {
    await processProjectResumeInbox(this.#inboxFlowDeps(), projectId, activate);
  }

  async resume(projectId: string): Promise<void> {
    await this.processResumeInbox(projectId);
    await this.runProject(projectId);
  }

  interrupt(requirementId: string, note: string): void {
    this.#store.appendRequirementInterruptNote(requirementId, note);
  }

  async planRequirements(
    projectId: string,
    plan: string,
    qaHistory?: ReadonlyArray<DiscussionQaEntry>,
    opts?: { delegationId?: string; keepStrictCritic?: boolean },
  ): Promise<Requirement[]> {
    const res = await this.planRequirementsWithOutcome(projectId, plan, qaHistory, opts);
    return res.requirements;
  }

  async planRequirementsWithOutcome(
    projectId: string,
    plan: string,
    qaHistory?: ReadonlyArray<DiscussionQaEntry>,
    opts?: { delegationId?: string; keepStrictCritic?: boolean },
  ): Promise<PlanRequirementsResult> {
    const project = this.#requireProject(projectId);
    const tried = new Set<ModelId>();
    let lastErrorText = 'Main agent produced an empty requirement split';

    while (true) {
      if (!this.#isProjectActive(projectId)) {
        return { status: 'paused', requirements: [] };
      }

      if (!this.#hasCallBudget(projectId)) {
        const fresh = this.#requireProject(projectId);
        this.#inbox.emitEscalation({
          projectId,
          requirementId: null,
          ...(opts?.delegationId ? { delegationId: opts.delegationId } : {}),
          from: project.mainModel,
          reason: 'budget',
          text: `Project call budget (${fresh.config.callBudget}) reached before splitting requirements`,
        });
        return { status: 'budget_exhausted', requirements: [] };
      }

      const main = this.#resolveMainProfile(project, tried);
      if (!main) {
        this.#inbox.emitEscalation({
          projectId,
          requirementId: null,
          ...(opts?.delegationId ? { delegationId: opts.delegationId } : {}),
          from: project.mainModel,
          reason: 'split_failed',
          text: lastErrorText,
        });
        return { status: 'split_failed', requirements: [] };
      }
      tried.add(main.id);

      const scope = this.createBudgetScope(projectId, {
        phase: 'planning',
        requirementId: null,
        modelId: main.id,
        role: 'main',
        round: 1,
      });
      let outcome: Awaited<ReturnType<typeof splitPlanIntoRequirements>>;
      try {
        outcome = await splitPlanIntoRequirements({
          projectId,
          allowedProfiles: this.#allowedProfiles(this.#requireProject(projectId)),
          projectDir: project.dir,
          plan,
          ...(qaHistory && qaHistory.length > 0 ? { qaHistory } : {}),
          ...(opts?.delegationId !== undefined ? { delegationId: opts.delegationId } : {}),
          ...(opts?.delegationId !== undefined ? { expectedDelegationOwnerId: this.#ownerId } : {}),
          ...(opts?.keepStrictCritic !== undefined
            ? { keepStrictCritic: opts.keepStrictCritic }
            : {}),
          main,
          runner: this.#runner,
          store: this.#store,
          availability: this.#availability,
          timeoutMs: this.#timeoutMs,
          ...(this.#externalSignal !== undefined ? { signal: this.#externalSignal } : {}),
          reserveInvocation: scope.reserve,
          takeReservedIds: scope.takeReservedIds,
        });
      } finally {
        scope.release();
      }

      if (outcome.ok && outcome.requirements.length > 0) {
        for (const r of outcome.requirements) {
          this.#emitRequirementChange(r);
        }
        return { status: 'created', requirements: outcome.requirements };
      }

      if (
        outcome.callResult.error === 'aborted' ||
        this.#externalSignal?.aborted ||
        !this.#isProjectActive(projectId)
      ) {
        return { status: 'paused', requirements: [] };
      }

      if (outcome.callResult.error === 'budget_exhausted') {
        const fresh = this.#requireProject(projectId);
        this.#inbox.emitEscalation({
          projectId,
          requirementId: null,
          ...(opts?.delegationId ? { delegationId: opts.delegationId } : {}),
          from: main.id,
          reason: 'budget',
          text: `Project call budget (${fresh.config.callBudget}) reached before splitting requirements`,
        });
        return { status: 'budget_exhausted', requirements: [] };
      }

      if (outcome.ok && outcome.requirements.length === 0) {
        this.#inbox.emitEscalation({
          projectId,
          requirementId: null,
          ...(opts?.delegationId ? { delegationId: opts.delegationId } : {}),
          from: main.id,
          reason: 'split_failed',
          text: 'Main agent produced an empty requirement split',
        });
        return { status: 'split_failed', requirements: [] };
      }

      lastErrorText = `Failed to split requirements: ${outcome.callResult.text}`;
      if (this.#availability.isUp(main.id)) {
        this.#inbox.emitEscalation({
          projectId,
          requirementId: null,
          ...(opts?.delegationId ? { delegationId: opts.delegationId } : {}),
          from: main.id,
          reason: 'split_failed',
          text: lastErrorText,
        });
        return { status: 'split_failed', requirements: [] };
      }
    }
  }

  async runProject(projectId: string): Promise<void> {
    if (!this.#isProjectActive(projectId)) {
      return;
    }

    const requirements = this.#store.listRequirements(projectId);
    for (const req of requirements) {
      if (!this.#isProjectActive(projectId)) {
        return;
      }
      const freshReq = this.#store.getRequirement(req.id) ?? req;
      if (freshReq.status === 'done' && freshReq.merged) {
        continue;
      }
      if (this.#store.isRequirementActivelyClaimed(freshReq.id, this.#ownerId)) {
        return;
      }
      if (freshReq.status === 'blocked') {
        return;
      }
      const res = await this.runRequirement(freshReq.id);
      if (res === 'blocked' || !this.#isProjectActive(projectId)) {
        return;
      }
    }
  }

  async runRequirement(requirementId: string): Promise<'done' | 'blocked'> {
    try {
      const outcome = await this.#executeRequirement(requirementId);
      this.#notifyReq(requirementId);
      return outcome;
    } catch (err) {
      if (err instanceof InboxWaitAbortedError) {
        this.#store.releaseRequirementClaim(requirementId, 'blocked', this.#ownerId);
        this.#notifyReq(requirementId);
        return 'blocked';
      }
      if (err instanceof DispatchChangedError) {
        this.#store.releaseRequirementClaim(requirementId, 'pending', this.#ownerId);
        this.#notifyReq(requirementId);
        return 'blocked';
      }
      if (this.#store.ownsRequirementClaim(requirementId, this.#ownerId)) {
        const cur = this.#store.getRequirement(requirementId);
        if (cur) {
          const msg = err instanceof Error ? err.message : String(err);
          try {
            this.#inbox.emitEscalation(
              {
                projectId: cur.projectId,
                requirementId: cur.id,
                from: 'system',
                reason: 'other',
                text: `Unexpected orchestrator error on "${cur.title}": ${msg}. Reply "retry" when ready to resume.`,
              },
              this.#ownerId,
            );
          } catch {
            this.#store.releaseRequirementClaim(requirementId, 'blocked', this.#ownerId);
          }
        } else {
          this.#store.releaseRequirementClaim(requirementId, 'blocked', this.#ownerId);
        }
        this.#notifyReq(requirementId);
      }
      throw err;
    }
  }

  async #executeRequirement(requirementId: string): Promise<'done' | 'blocked'> {
    const req = this.#store.getRequirement(requirementId);
    if (!req) throw new Error(`Requirement not found: ${requirementId}`);
    const project = this.#requireProject(req.projectId);

    if (req.merged || req.phase === 'done') {
      if (req.status !== 'done' || req.phase !== 'done') {
        this.#store.releaseRequirementClaim(req.id, 'done');
      }
      return 'done';
    }
    if (
      req.criticApprovedCommit &&
      req.approvedCommit === req.criticApprovedCommit &&
      (await this.#workspace.isMergedIntoWork(project.dir, req.criticApprovedCommit, req.id))
    ) {
      this.#store.updateRequirement(req.id, {
        status: 'done',
        phase: 'done',
        phasePayload: {},
        merged: true,
        claimedBy: null,
        claimedAt: null,
      });
      await cleanupPublishedWorkspace(this.#inboxFlowDeps(), project, req, req.criticApprovedCommit);
      return 'done';
    }

    if (!this.#isProjectActive(project.id)) {
      return 'blocked';
    }

    if (req.phase === 'writing') {
      if (req.claimedBy !== this.#ownerId && this.#store.isRequirementActivelyClaimed(req.id)) {
        return 'blocked';
      }
      if (req.claimedBy && req.claimedBy !== this.#ownerId) {
        this.#store.reconcileProjectInvocations(project.id);
      }
      const recovery = await holdUnconfirmedWriterLaunches(this.#store, this.#workspace, project, req.id);
      for (const item of recovery.inserted) this.#inbox.notifyItem(item);
      if (recovery.outstanding) return 'blocked';
    }

    if (!this.#store.claimRequirement(req.id, this.#ownerId)) {
      return 'blocked';
    }
    this.#notifyReq(req.id);

    const runAc = new AbortController();
    let controllerSet = this.#projectRunControllers.get(project.id);
    if (!controllerSet) {
      controllerSet = new Set<AbortController>();
      this.#projectRunControllers.set(project.id, controllerSet);
    }
    controllerSet.add(runAc);
    const onExternalAbort = () => runAc.abort();
    if (this.#externalSignal) {
      if (this.#externalSignal.aborted) {
        runAc.abort();
      } else {
        this.#externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    try {
      return await this.#executeClaimedRequirement(req, project, runAc.signal);
    } finally {
      this.#externalSignal?.removeEventListener('abort', onExternalAbort);
      controllerSet.delete(runAc);
      if (controllerSet.size === 0) {
        this.#projectRunControllers.delete(project.id);
      }
    }
  }

  async #executeClaimedRequirement(
    req: Requirement,
    project: Project,
    runSignal: AbortSignal,
  ): Promise<'done' | 'blocked'> {
    const allowed = this.#allowedProfiles(project);
    const mainProfile = this.#resolveMainProfile(project);
    const stillOwns = (): boolean => this.#store.ownsRequirementClaim(req.id, this.#ownerId);

    const registerWorkspaceProcess = (pgid: number): void => {
      if (!this.#store.registerWorkspaceProcess(req.id, this.#ownerId, pgid)) {
        throw new DispatchChangedError('Workspace execution ownership changed');
      }
    };

    const blockWithEscalation = (
      from: ModelId,
      text: string,
      context?: string,
      reason?: InboxReason,
    ): 'blocked' => {
      if (!stillOwns()) {
        return 'blocked';
      }
      this.#inbox.emitEscalation(
        {
          projectId: project.id,
          requirementId: req.id,
          from,
          text,
          ...(reason !== undefined ? { reason } : {}),
          ...(context !== undefined ? { context } : {}),
        },
        this.#ownerId,
      );
      return 'blocked';
    };

    const baseBranch = project.config.baseBranch ?? 'main';
    let syncStatus: 'synced' | 'current' | 'missing' = 'current';
    try {
      syncStatus = await this.#workspace.syncWorkBranch?.(project.dir, baseBranch) ?? 'current';
    } catch (err) {
      if (err instanceof WorkspaceStateError) {
        return blockWithEscalation(
          mainProfile?.id ?? 'system',
          err.message,
          buildTakeoverContext(err.workspacePath),
        );
      }
      throw err;
    }

    if (syncStatus === 'missing') {
      // 基线分支名字写错时不能静默沿用旧分支：需求从哪条分支分叉直接决定交付内容。
      const branches = (await this.#workspace.listWorkBranchNames?.(project.dir) ?? []).slice(0, 8);
      return blockWithEscalation(
        mainProfile?.id ?? 'system',
        `基线分支 "${baseBranch}" 不存在；请把项目设置里的「基线分支」改成已有分支（${branches.length ? branches.join('、') : '例如 main'}），或先在项目目录创建它，再继续这个需求。`,
        buildTakeoverContext(project.dir),
      );
    }

    let ws: Workspace;
    try {
      ws = await this.#workspace.createWorkspace(project.dir, req.id, {
        projectId: project.id,
        reset: false,
      });
    } catch (err) {
      if (err instanceof WorkspaceStateError) {
        return blockWithEscalation(
          mainProfile?.id ?? 'system',
          err.message,
          buildTakeoverContext(err.workspacePath),
        );
      }
      throw err;
    }

    const ctx: RequirementRunContext = {
      project,
      allowed,
      mainProfile,
      runSignal,
      ws,
      round: this.#store.listCalls(req.id).length,
      candidateCache: new Map<string, CandidateSnapshot>(),
      stillOwns,
      beginDispatch: (expected) =>
        this.#dispatchTracker.begin(
          req.id,
          { ...expected, ownerId: this.#ownerId },
          runSignal,
        ),
      registerWorkspaceProcess,
      blockWithEscalation,
      observeProject: async () => {
        try {
          return await this.#workspace.captureSnapshot(project.dir);
        } catch (err) {
          blockWithEscalation('system', String(err), buildTakeoverContext(ctx.ws.path));
          return null;
        }
      },
      prepareIntegratedCandidate: async () => {
        try {
          const snap = await this.#workspace.prepareCandidate(ctx.ws, true);
          ctx.candidateCache.set(`${snap.baseSha}:${snap.headSha}`, snap);
          return snap;
        } catch (err) {
          if (!(err instanceof WorkspaceStateError)) throw err;
          const latest = this.#store.getRequirement(req.id);
          blockWithEscalation(
            latest?.writerModel ?? 'system',
            err.message,
            buildTakeoverContext(ctx.ws.path),
          );
          return null;
        }
      },
      approveChanges: async (changes, writer, refusedCallId, meta) => {
        if (!stillOwns()) return 'blocked';
        if (!changes.length) return 'approved';

        const approvalInput = {
          projectId: project.id,
          requirementId: req.id,
          from: writer?.id ?? mainProfile?.id ?? 'system',
          text:
            '检测到需要确认的工作区或共享 Git 变更，是否批准保留？\n' +
            changes.map((change) => '- ' + change).join('\n'),
          context: buildTakeoverContext(ctx.ws.path, writer, meta.writerSessionId),
          expectedOwnerId: this.#ownerId,
          requirementPayloadPatch: {
            approvalSource: meta.approvalSource,
            approvalResumePhase: meta.resumePhase,
          },
        };

        if (!this.#isProjectActive(project.id) || runSignal.aborted) {
          if (meta.approvalSource !== 'tags') {
            this.#store.releaseRequirementClaim(req.id, 'pending', this.#ownerId);
            return 'blocked';
          }
          this.#inbox.createApproval(approvalInput);
          this.#store.releaseRequirementClaim(req.id, 'blocked', this.#ownerId);
          this.#notifyReq(req.id);
          return 'blocked';
        }

        const approvalItem = this.#inbox.createApproval(approvalInput);
        this.#notifyReq(req.id);

        const waited = await waitForRequirementInboxReply(this.#inboxFlowDeps(), {
          project,
          reqId: req.id,
          itemId: approvalItem.id,
          runSignal,
          stillOwns,
          ...(refusedCallId !== undefined ? { overrideRejectCallId: refusedCallId } : {}),
          onWorkspaceReset: (freshWs) => {
            ctx.ws = freshWs;
            ctx.candidateCache.clear();
          },
        });
        if (!waited.ok) return 'blocked';
        this.#notifyReq(req.id);
        return toBooleanAnswer(waited.rawAnswer) ? 'approved' : 'retry';
      },
      markDownIfChannelError: (modelId, err, retryAfterMs, resetAt) =>
        this.#availability.recordError(modelId, err, retryAfterMs, resetAt),
    };

    const phaseDeps = this.#phaseRunnerDeps();

    while (true) {
      if (!stillOwns()) return 'blocked';
      ctx.project = this.#requireProject(project.id);
      if (ctx.project.status !== 'active' || runSignal.aborted) {
        this.#store.releaseRequirementClaim(req.id, 'pending', this.#ownerId);
        return 'blocked';
      }
      ctx.allowed = this.#allowedProfiles(ctx.project);
      ctx.mainProfile = selectProjectMain(ctx.project, ctx.allowed, this.#availability);

      const current = this.#store.getRequirement(req.id);
      if (!current) throw new Error(`Requirement not found: ${req.id}`);
      if (current.merged || current.phase === 'done') {
        if (current.status !== 'done' || current.phase !== 'done') {
          this.#store.releaseRequirementClaim(current.id, 'done', this.#ownerId);
        }
        return 'done';
      }

      if (current.phasePayload.manualDraft && current.phasePayload.feedbackForWriter && !current.phasePayload.pendingWriterSwitch) {
        return blockWithEscalation(
          'system',
          current.phasePayload.feedbackForWriter +
            '\n修改工作区后重新提交草稿，或从收件箱指定写手接续。',
          buildTakeoverContext(ctx.ws.path),
        );
      }

      let outcome: StepOutcome;
      switch (current.phase) {
        case 'writing':
          outcome = await stepWriting(phaseDeps, ctx, current);
          break;
        case 'awaiting_user':
          outcome = await stepAwaitingUser(phaseDeps, ctx, current);
          break;
        case 'escape_check':
          outcome = await stepEscapeCheck(phaseDeps, ctx, current);
          break;
        case 'gating':
          outcome = await stepGating(phaseDeps, ctx, current);
          break;
        case 'reviewing':
          outcome = await stepReviewing(phaseDeps, ctx, current);
          break;
        case 'critic':
          outcome = await stepCritic(phaseDeps, ctx, current);
          break;
        case 'publishing':
          outcome = await stepPublishing(phaseDeps, ctx, current);
          break;
        case 'blocked':
          this.#store.releaseRequirementClaim(current.id, 'blocked', this.#ownerId);
          return 'blocked';
        default:
          outcome = 'blocked';
      }

      if (outcome !== 'continue') {
        return outcome;
      }
      this.#notifyReq(req.id);
    }
  }

  #canWriteProfile(profile: ModelProfile): boolean {
    return this.#runner.canWrite ? this.#runner.canWrite(profile.channel) : true;
  }

  #selectWriter(
    req: Pick<Requirement, 'kind' | 'modelPlan'>,
    project: Project,
    allowed: ModelProfile[],
    history: ScoreSummary,
    exclude?: ModelId[],
  ): ModelProfile | null {
    const pick = (pool: ModelProfile[], preferred: Pick<Requirement, 'kind' | 'modelPlan'>) =>
      pickWriter(preferred, pool, history, this.#availability, Date.now(), exclude,
        profile => this.#canWriteProfile(profile), this.#profiles);
    const policy = project.config.roleModels?.writer;
    return chooseRoleModel(allowed, policy, pool => pick(pool, req) ?? (policy ? pick(pool, { kind: req.kind }) : null),
      pool => pick(pool, { kind: req.kind }));
  }

  #hasCallBudget(projectId: string): boolean {
    const freshProj = this.#requireProject(projectId);
    return this.#store.countProjectBudgetUsage(projectId) < freshProj.config.callBudget;
  }

  #isProjectActive(projectId: string): boolean {
    if (this.#externalSignal?.aborted) return false;
    return this.#requireProject(projectId).status === 'active';
  }

  #notifyReq(requirementId: string): void {
    if (!this.#onRequirementChange) return;
    const req = this.#store.getRequirement(requirementId);
    if (req) {
      this.#emitRequirementChange(req);
    }
  }

  #emitRequirementChange(req: Requirement): void {
    if (!this.#onRequirementChange) return;
    try {
      this.#onRequirementChange(req);
    } catch {
      // Listener errors are isolated from orchestrator state transitions.
    }
  }

  #requireProject(projectId: string): Project {
    const p = this.#store.getProject(projectId);
    if (!p) throw new Error(`Project not found: ${projectId}`);
    return p;
  }

  #allowedProfiles(project: Project): ModelProfile[] {
    return allowedProjectProfiles(project, this.#profiles);
  }

  #resolveMainProfile(project: Project, exclude?: ReadonlySet<ModelId>): ModelProfile | undefined {
    return selectProjectMain(project, this.#allowedProfiles(project), this.#availability, exclude);
  }
}
