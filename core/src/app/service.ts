import { allowedProjectProfiles } from '@ensem/shared';
import type {
  Channel,
  InboxItem,
  InboxStatus,
  ModelDiscoverySnapshot,
  ModelId,
  ModelProfile,
  PendingDelegation,
  Project,
  ProjectActivityRange,
  QualityScoreValue,
  Requirement,
} from '@ensem/shared';
import type { AgentRunner } from '../agents/runner.ts';
import { isRetryAnswer, isWorktreeNotice, toBooleanAnswer } from '../answer.ts';
import { Inbox, InboxAlreadyAnsweredError } from '../inbox.ts';
import { Availability } from '../models/availability.ts';
import { HostModelDiscoveryCache } from '../models/discover.ts';
import {
  defaultModelsConfigPath,
  defaultProfiles,
  saveProfiles as persistProfiles,
} from '../models/registry.ts';
import { retryRetainedWorktrees } from '../orchestrator/inbox-flow.ts';
import { computeInboxRecoveryPatch } from '../orchestrator/transitions.ts';
import type {
  ProjectAdmissionEvent,
  RecoverInboxInput,
  RecoverInboxResult,
  Store,
} from '../store/repos.ts';
import type { WorkspaceApi } from '../workspace/git.ts';
import { ChannelProbeCoordinator, defaultExecProbe } from './probe.ts';
import { ChatOperations } from './chat-ops.ts';
import {
  executeAddProject,
  executeDeliver,
  executeGetReports,
  executePrepareDelivery,
  executeRequestDeliveryApproval,
  executeUpdateProjectConfig,
  getProjectBusyReason,
} from './project-ops.ts';
import { ProjectRunDispatcher } from './run-dispatch.ts';
import { readCandidateDiff, readProjectActivity, readRequirementEvidence, recordUserRating } from './workbench.ts';
import type {
  AddProjectInput,
  AddProjectResult,
  AnyListInboxResult,
  AnswerInboxInput,
  AnswerInboxResult,
  AppServiceDeps,
  DeliverResult,
  DiscoverModelsOptions,
  DispatchRequestResult,
  DispatchResumeResult,
  ExecutionResult,
  GetReportsResult,
  ListInboxOptions,
  ListInboxResult,
  ListModelsOptions,
  ListThreadInboxResult,
  ModelStatusEntry,
  PrepareDeliveryResult,
  ProgressEvent,
  ProjectsChangedEvent,
  RequestDeliveryApprovalResult,
  RequirementCallsResult,
  ResolveWorktreeResult,
  ResumeProjectInput,
  SaveProfilesResult,
  SelectProjectResult,
  SubmitRequestInput,
  UpdateProjectConfigInput,
  UpdateProjectConfigResult,
  UseProjectResult,
} from './types.ts';

const DEFAULT_PROBE_CACHE_TTL_MS = 60_000;

type StartInboxResume<T> = (
  projectId: string,
  dispatch: (admissionEvent?: ProjectAdmissionEvent) => DispatchResumeResult,
) => T;

export class AppService {
  readonly #store: Store;
  readonly #runner: AgentRunner;
  readonly #workspace: WorkspaceApi;
  readonly #inbox: Inbox;
  readonly #ownsInbox: boolean;
  readonly #availability: Availability;
  readonly #modelsConfigPath: string;
  readonly #profiles: ModelProfile[];
  readonly #probeCoordinator: ChannelProbeCoordinator;
  readonly #discoveryCache: HostModelDiscoveryCache;
  readonly #deliveryShutdown = new AbortController();
  readonly #dispatcher: ProjectRunDispatcher;
  readonly chats: ChatOperations;
  readonly #progressListeners = new Set<(event: ProgressEvent) => void>();
  readonly #requirementListeners = new Set<(req: Requirement) => void>();
  readonly #projectsListeners = new Set<(event: ProjectsChangedEvent) => void>();

  constructor(deps: AppServiceDeps) {
    this.#store = deps.store;
    this.#runner = deps.runner;
    this.#workspace = deps.workspace;
    if (deps.inbox) {
      this.#inbox = deps.inbox;
      this.#ownsInbox = false;
    } else {
      this.#inbox = new Inbox(deps.store);
      this.#ownsInbox = true;
    }
    this.#availability = deps.availability ?? new Availability();
    this.#modelsConfigPath = deps.modelsConfigPath ?? defaultModelsConfigPath();
    this.#profiles = [...(deps.profiles ?? defaultProfiles(this.#modelsConfigPath))];
    this.#probeCoordinator = new ChannelProbeCoordinator({
      profiles: this.#profiles,
      availability: this.#availability,
      execProbe: deps.execProbe ?? defaultExecProbe,
      ttlMs: deps.probeCacheTtlMs ?? DEFAULT_PROBE_CACHE_TTL_MS,
    });
    this.#discoveryCache = new HostModelDiscoveryCache({
      ...(deps.execDiscover !== undefined ? { exec: deps.execDiscover } : {}),
      ...(deps.discoveryCacheTtlMs !== undefined ? { ttlMs: deps.discoveryCacheTtlMs } : {}),
    });
    this.#dispatcher = new ProjectRunDispatcher({
      store: this.#store,
      runner: this.#runner,
      workspace: this.#workspace,
      inbox: this.#inbox,
      availability: this.#availability,
      profiles: this.#profiles,
      probeChannelsDefault: deps.probeChannels ?? false,
      probeCoordinator: this.#probeCoordinator,
      timeoutMs: deps.timeoutMs,
      rng: deps.rng,
      critic: deps.critic,
      onActiveTasksChange: deps.onActiveTasksChange,
      onBackgroundError: deps.onBackgroundError,
      emitProgress: (ev) => this.#emitProgress(ev),
      emitRequirementChange: (req) => this.#emitRequirementChange(req),
      getTargetProject: (pid) => this.getTargetProject(pid),
    });
    this.chats = new ChatOperations({
      store: this.#store,
      runner: this.#runner,
      workspace: this.#workspace,
      inbox: this.#inbox,
      availability: this.#availability,
      profiles: this.#profiles,
      trackTask: (task) => this.#dispatcher.trackTask(task),
      ...(deps.onBackgroundError ? { onBackgroundError: deps.onBackgroundError } : {}),
      withDirLock: (dir, fn) => this.#dispatcher.withDirLock(dir, fn),
      onAbortOtherProjectRuns: (pid) => this.#dispatcher.abortOtherProjectRuns(pid),
      onProjectsChanged: (pid) => this.#emitProjectsChanged({ reason: 'incubated', projectId: pid }),
      ...(deps.chatsRoot !== undefined ? { chatsRoot: deps.chatsRoot } : {}),
      ...(deps.skillsDir !== undefined ? { skillsDir: deps.skillsDir } : {}),
      ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
      ...(deps.maxChatBackfillChars !== undefined
        ? { maxBackfillChars: deps.maxChatBackfillChars }
        : {}),
      onProjectReadyToRun: (projectId) => {
        if (this.#dispatcher.isClosed) return;
        this.#dispatcher.abortOtherProjectRuns(projectId);
        const dispatched = this.#dispatcher.startProjectResume({ projectId });
        if (dispatched.accepted) {
          void dispatched.completion.catch(() => {});
        }
      },
    });
  }

  get isBusy(): boolean {
    return this.#dispatcher.isBusy(this.#inbox.waitingCount);
  }

  get needsKeepAwake(): boolean {
    return this.#dispatcher.isBusy(this.#inbox.waitingCount);
  }

  hasLiveWork(): boolean {
    return (
      this.#dispatcher.hasLiveWork() ||
      this.#inbox.waitingCount > 0 ||
      this.chats.hasLiveWork()
    );
  }

  get inbox(): Inbox {
    return this.#inbox;
  }

  get availability(): Availability {
    return this.#availability;
  }

  get profiles(): readonly ModelProfile[] {
    return this.#profiles;
  }

  onInboxChange(listener: (item: InboxItem) => void): () => void {
    return this.#inbox.onChange(listener);
  }

  onProgress(listener: (event: ProgressEvent) => void): () => void {
    this.#progressListeners.add(listener);
    return () => {
      this.#progressListeners.delete(listener);
    };
  }

  onRequirementChange(listener: (req: Requirement) => void): () => void {
    this.#requirementListeners.add(listener);
    return () => {
      this.#requirementListeners.delete(listener);
    };
  }

  onProjectsChange(listener: (event: ProjectsChangedEvent) => void): () => void {
    this.#projectsListeners.add(listener);
    return () => {
      this.#projectsListeners.delete(listener);
    };
  }

  close(): void {
    this.#deliveryShutdown.abort();
    this.#dispatcher.close();
    this.chats.abortAll();
    this.#progressListeners.clear();
    this.#requirementListeners.clear();
    this.#projectsListeners.clear();
    if (this.#ownsInbox) {
      this.#inbox.close();
    }
  }

  async waitForIdle(): Promise<void> {
    await Promise.all([this.#dispatcher.waitForIdle(), this.chats.waitForIdle()]);
  }

  listProjects(): Project[] {
    return this.#store.listProjects();
  }

  getProject(projectId: string): Project | undefined {
    return this.#store.getProject(projectId);
  }

  getTargetProject(projectId?: string): Project | undefined {
    return projectId !== undefined
      ? this.#store.getProject(projectId)
      : this.#store.getSelectedProject();
  }

  listRequirements(projectId?: string): Requirement[] {
    const project = this.getTargetProject(projectId);
    if (!project) return [];
    const requirements = this.#store.listRequirements(project.id);
    const delivered = new Set(this.#store.deliveredRequirementIds(project.id));
    if (delivered.size === 0) return requirements;
    return requirements.map((requirement) =>
      requirement.merged && delivered.has(requirement.id) ? { ...requirement, delivered: true } : requirement,
    );
  }

  getRequirement(requirementId: string): Requirement | undefined {
    return this.#store.getRequirement(requirementId);
  }

  listRequirementCalls(requirementId: string): RequirementCallsResult {
    const requirement = this.#store.getRequirement(requirementId);
    if (!requirement) {
      return { ok: false, reason: 'not_found', requirementId };
    }
    return {
      ok: true,
      requirement,
      calls: this.#store.listCalls(requirementId, true),
    };
  }

  getProjectActivity(projectId: string, range?: ProjectActivityRange) {
    return readProjectActivity(this.#store, projectId, Date.now(), range);
  }

  getRequirementEvidence(input: { projectId: string; requirementId: string }) {
    return readRequirementEvidence(this.#store, input, this.#workspace);
  }

  getCandidateDiff(input: { projectId: string; requirementId: string; headSha: string; baseSha: string; path: string }) {
    return readCandidateDiff(this.#store, input);
  }

  rateRequirement(input: { projectId: string; requirementId: string; modelId: string; score: QualityScoreValue; reason: string }) {
    const saved = recordUserRating(this.#store, input);
    if (saved) this.#emitRequirementChange(this.#store.getRequirement(input.requirementId)!);
    return saved;
  }

  getDelegation(projectId?: string): PendingDelegation | undefined {
    const project = this.getTargetProject(projectId);
    if (!project) return undefined;
    return this.#store.getDelegation(project.id);
  }

  addProject(input: AddProjectInput): Promise<AddProjectResult> {
    if (this.#dispatcher.isClosed) {
      return Promise.reject(new Error('Application service is closing'));
    }
    return this.#dispatcher.trackTask(
      executeAddProject({
        input,
        store: this.#store,
        workspace: this.#workspace,
        profiles: this.#profiles,
        withDirLock: (dir, fn) => this.#dispatcher.withDirLock(dir, fn),
        abortOtherProjectRuns: (pid) => this.#dispatcher.abortOtherProjectRuns(pid),
      }).then((res) => {
        if (res.status === 'created' || res.status === 'reused') {
          this.#emitProjectsChanged({ reason: 'added', projectId: res.project.id });
        }
        return res;
      }),
    );
  }

  useProject(nameOrId: string): UseProjectResult {
    const found =
      this.#store.getProject(nameOrId) ??
      this.#store.listProjects().find((p) => p.name === nameOrId);
    if (!found) {
      return { ok: false, reason: 'not_found', target: nameOrId };
    }
    this.#store.setActiveProject(found.id);
    this.#dispatcher.abortOtherProjectRuns(found.id);
    this.#emitProjectsChanged({ reason: 'activated', projectId: found.id });
    return { ok: true, project: this.#store.getProject(found.id)! };
  }

  selectProject(projectId: string): SelectProjectResult {
    const existing = this.#store.getProject(projectId);
    if (!existing) {
      return { ok: false, reason: 'not_found', projectId };
    }
    this.#store.selectProject(projectId);
    return { ok: true, project: this.#store.getProject(projectId)! };
  }

  pauseProject(projectId: string): boolean {
    const proj = this.#store.getProject(projectId);
    if (!proj) return false;
    if (proj.status === 'active') {
      this.#store.updateProject(projectId, { status: 'paused' });
    }
    this.#dispatcher.abortProjectRuns(projectId);
    this.#emitProjectsChanged({ reason: 'paused', projectId });
    return true;
  }

  updateProjectConfig(
    projectId: string,
    patch: UpdateProjectConfigInput,
    expectedSettings?: string,
  ): UpdateProjectConfigResult {
    const res = executeUpdateProjectConfig(this.#store, projectId, patch, this.#profiles, expectedSettings);
    if (res.ok) {
      this.#emitProjectsChanged({ reason: 'updated', projectId });
    }
    return res;
  }

  async resolveWorktree(input: {
    projectId: string;
    requirementId: string;
  }): Promise<ResolveWorktreeResult> {
    const project = this.#store.getProject(input.projectId);
    if (!project) {
      return {
        ok: false,
        reason: 'project_not_found',
        message: `Project not found: ${input.projectId}`,
      };
    }
    const req = this.#store.getRequirement(input.requirementId);
    if (!req || req.projectId !== project.id) {
      return {
        ok: false,
        reason: 'requirement_not_found',
        message: `Requirement "${input.requirementId}" does not belong to project "${project.id}".`,
      };
    }
    if (!this.#workspace.resolveWorkspace) {
      return {
        ok: false,
        reason: 'ownership_mismatch',
        message: 'Workspace manager does not support worktree resolution.',
      };
    }
    return this.#workspace.resolveWorkspace(project.dir, req.id, { projectId: project.id });
  }

  resetModelAvailability(
    target?: ModelId | Channel,
    opts?: { includeRateLimits?: boolean },
  ): void {
    for (const profile of this.#profiles) {
      if (target !== undefined && profile.id !== target && profile.channel !== target) {
        continue;
      }
      const cur = this.#availability.statusOf(profile.id);
      if (
        !cur.up &&
        (opts?.includeRateLimits || (cur.reason !== 'rate_limited' && cur.reason !== 'usage_limit'))
      ) {
        this.#availability.clear(profile.id);
      }
      this.#probeCoordinator.invalidate(profile.channel);
    }
  }

  async listModels(opts?: ListModelsOptions): Promise<ModelStatusEntry[]> {
    if (opts?.probe) {
      await this.#probeCoordinator.probeForProfiles(this.#profiles, {
        force: true,
        ...(opts.resetAuthErrors ? { resetAuthErrors: true } : {}),
      });
    } else if (opts?.resetAuthErrors) {
      this.resetModelAvailability();
    }
    const now = opts?.now ?? Date.now();
    return this.#profiles.map((profile) => {
      const status = this.#availability.statusOf(profile.id, now);
      const chatIsolation = this.#runner.chatIsolation?.(profile.channel);
      const cooldownRemainingSec =
        !status.up &&
        (status.reason === 'rate_limited' || status.reason === 'usage_limit') &&
        status.untilMs !== undefined
          ? Math.max(0, Math.ceil((status.untilMs - now) / 1000))
          : undefined;
      return {
        profile,
        status,
        ...(chatIsolation ? { chatIsolation } : {}),
        ...(cooldownRemainingSec !== undefined ? { cooldownRemainingSec } : {}),
      };
    });
  }

  async discoverModels(opts?: DiscoverModelsOptions): Promise<ModelDiscoverySnapshot> {
    return this.#discoveryCache.discover(opts);
  }

  saveProfiles(profiles: readonly ModelProfile[], mode?: 'enable'): SaveProfilesResult {
    let saved: ModelProfile[];
    try {
      const existing = new Set(this.#profiles.map(profile => profile.id));
      const next = mode === 'enable'
        ? [...this.#profiles, ...profiles.filter(profile => !existing.has(profile.id))]
        : profiles;
      saved = persistProfiles(next, this.#modelsConfigPath);
    } catch (err) {
      return {
        ok: false,
        reason: 'invalid_profiles',
        message: err instanceof Error ? err.message : String(err),
      };
    }
    const nextById = new Map(saved.map((p) => [p.id, p]));
    for (const prev of this.#profiles) {
      const next = nextById.get(prev.id);
      if (!next || next.channel !== prev.channel || next.model !== prev.model) {
        this.#availability.clear(prev.id);
      }
    }
    this.#profiles.splice(0, this.#profiles.length, ...saved);
    this.#probeCoordinator.invalidate();
    return { ok: true, profiles: saved, configPath: this.#modelsConfigPath };
  }

  getInboxItem(itemId: string): InboxItem | undefined {
    return this.#store.getInboxItem(itemId);
  }

  countPendingInbox(): number {
    return this.#store.countVisiblePendingInbox();
  }

  listInbox(opts: { threadId: string; status?: InboxStatus }): ListThreadInboxResult;
  listInbox(opts?: { projectId?: string; status?: InboxStatus }): ListInboxResult;
  listInbox(opts?: ListInboxOptions): AnyListInboxResult;
  listInbox(opts?: ListInboxOptions): AnyListInboxResult {
    if (opts?.threadId !== undefined) {
      const thread = this.#store.getChatThread(opts.threadId);
      if (!thread) {
        return { ok: false, reason: 'no_thread' };
      }
      return {
        ok: true,
        thread,
        items: this.#inbox.list({ threadId: thread.id }, opts.status),
      };
    }
    const project = this.getTargetProject(opts?.projectId);
    if (!project) {
      return { ok: false, reason: 'no_project' };
    }
    return {
      ok: true,
      project,
      items: this.#inbox.list(project.id, opts?.status),
    };
  }

  answerInbox(input: AnswerInboxInput): AnswerInboxResult;
  answerInbox<T>(input: AnswerInboxInput, startResume: StartInboxResume<T>): AnswerInboxResult<T>;
  answerInbox<T>(
    input: AnswerInboxInput,
    startResume?: StartInboxResume<T>,
  ): AnswerInboxResult<T | DispatchResumeResult> {
    const existing = this.#store.getInboxItem(input.itemId);
    if (!existing || (input.threadId !== undefined && existing.threadId !== input.threadId)) {
      return { ok: false, reason: 'not_found', itemId: input.itemId };
    }
    if (existing.status === 'answered') {
      return { ok: false, reason: 'already_answered', itemId: input.itemId, item: existing };
    }
    if (input.expectedDesign) {
      const { incubationId, version } = input.expectedDesign;
      const incubation = this.#store.getIncubation(incubationId);
      if (existing.reason !== 'design_approval' || existing.incubationId !== incubationId ||
        existing.designVersion !== version || incubation?.stage !== 'awaiting_design_approval' ||
        incubation.designVersion !== version || incubation.pendingInboxId !== existing.id) {
        return { ok: false, reason: 'invalid_answer', itemId: input.itemId, message: '审批版本已变更，请重新打开当前方案。' };
      }
    }

    if (existing.kind !== 'approval') {
      const text = typeof input.answer === 'boolean' ? String(input.answer) : input.answer;
      if (existing.reason === 'writer_launch_unconfirmed' && !isRetryAnswer(text)) {
        return { ok: false, reason: 'invalid_answer', itemId: input.itemId,
          message: 'Reply "retry" to authorize another writer call, or use draft recovery.' };
      }
      if (isWorktreeNotice(existing) && !isRetryAnswer(text)) {
        return { ok: false, reason: 'invalid_answer', itemId: input.itemId,
          message: '处理工作树的桥接文件后，请回复 retry 重新检查。' };
      }
      if (!text.trim()) {
        return {
          ok: false,
          reason: 'invalid_answer',
          itemId: input.itemId,
          message: 'Answer text cannot be empty.',
        };
      }
    }

    const hadInMemoryWaiter = this.#inbox.hasWaiters(input.itemId);
    const normalized =
      existing.kind === 'approval' ? toBooleanAnswer(input.answer) : input.answer;
    try {
      const updated = this.#inbox.answer(input.itemId, normalized);
      let resumed: T | DispatchResumeResult | undefined;
      if (
        input.autoResume &&
        updated.threadId &&
        !hadInMemoryWaiter &&
        !this.#dispatcher.isClosed
      ) {
        const linkedInc = updated.incubationId
          ? this.#store.getIncubation(updated.incubationId)
          : undefined;
        const incActive =
          linkedInc !== undefined &&
          linkedInc.stage !== 'completed' &&
          linkedInc.stage !== 'failed';
        if (incActive && (updated.reason === 'design_approval' || updated.reason === 'budget')) {
          void this.chats.incubateToProject({ threadId: updated.threadId }).catch(() => {});
        } else if (updated.reason === 'budget') {
          const resumedChat = this.chats.dispatchBudgetResume(updated.threadId, updated.id);
          if (resumedChat) this.#dispatcher.trackTask(resumedChat, 'chatBudgetResumeFailed');
        }
      }
      // 群聊归属的答复（含转立项后的 projectId 归因）不触发项目续跑；
      // 若为项目级拆单预算升级单且关联活跃孵化，则恢复该孵化拆单。
      if (
        input.autoResume &&
        updated.projectId &&
        !updated.threadId &&
        !hadInMemoryWaiter &&
        !this.#dispatcher.isClosed &&
        // 交付类升级单是「告知 + 处理完再点按钮」，答复本身不重启调度队列。
        updated.reason !== 'delivery_blocked'
      ) {
        const linkedInc = updated.incubationId
          ? this.#store.getIncubation(updated.incubationId)
          : undefined;
        if (
          linkedInc &&
          linkedInc.stage !== 'completed' &&
          linkedInc.stage !== 'failed' &&
          updated.reason === 'budget'
        ) {
          void this.chats.incubateToProject({ threadId: linkedInc.threadId }).catch(() => {});
        } else {
          const pid = updated.projectId;
          const proj = this.#store.getProject(pid);
          const busy = getProjectBusyReason(
            this.#store,
            pid,
            this.#dispatcher.hasLiveRunController(pid),
          );
          if (proj && proj.status === 'active' && busy === null) {
            const dispatch = (admissionEvent?: ProjectAdmissionEvent) =>
              this.#dispatcher.startProjectResume({ projectId: pid }, { admissionEvent });
            resumed = startResume ? startResume(pid, dispatch) : dispatch();
          }
        }
      }
      if (resumed === undefined && isWorktreeNotice(updated) && updated.projectId && !updated.threadId && !this.#dispatcher.isClosed) {
        const project = this.#store.getProject(updated.projectId);
        if (project) {
          const task = retryRetainedWorktrees({ store: this.#store, inbox: this.#inbox, workspace: this.#workspace }, project, {
            itemId: updated.id,
            notifyReq: (id) => {
              const req = this.#store.getRequirement(id);
              if (req) this.#emitRequirementChange(req);
            },
          });
          this.#dispatcher.trackTask(task, 'worktreeNoticeRetryFailed');
        }
      }
      return {
        ok: true,
        item: updated,
        ...(resumed !== undefined ? { resumed } : {}),
      };
    } catch (err) {
      if (err instanceof InboxAlreadyAnsweredError) {
        const latest = this.#store.getInboxItem(input.itemId);
        return {
          ok: false,
          reason: 'already_answered',
          itemId: input.itemId,
          ...(latest !== undefined ? { item: latest } : {}),
        };
      }
      throw err;
    }
  }

  recoverInbox(input: RecoverInboxInput): RecoverInboxResult {
    if (this.#dispatcher.isClosed) {
      return { ok: false, reason: 'busy', message: 'Application service is closing.' };
    }
    const { action } = input;
    const result = this.#store.recoverInbox(input, (req, project) => {
      if (action.kind === 'assign_writer') {
        // 显式指派是用户的直接决定，不受角色策略（primary/backups）限制：
        // 只要模型在本项目许可范围内、且所在渠道能写，就接受。
        const target = allowedProjectProfiles(project, this.#profiles)
          .find(profile => profile.id === action.modelId);
        if (!target || !(this.#runner.canWrite?.(target.channel) ?? true)) {
          return null;
        }
      }
      const writers = this.#store
        .listCalls(req.id)
        .filter((call) => call.role === 'writer' && call.invocations !== 0)
        .map((call) => call.modelId);
      return computeInboxRecoveryPatch(req, action, writers);
    });
    if (result.ok) {
      this.#inbox.notifyItem(result.item);
      this.#emitRequirementChange(result.requirement);
    }
    return result;
  }

  getReports(opts?: { projectId?: string; requirementId?: string }): GetReportsResult {
    return executeGetReports(
      this.#store,
      this.getTargetProject(opts?.projectId),
      opts?.requirementId,
    );
  }

  prepareDelivery(opts?: {
    projectId?: string;
    targetBranch?: string;
  }): Promise<PrepareDeliveryResult> {
    return executePrepareDelivery(
      this.#workspace,
      this.getTargetProject(opts?.projectId),
      opts?.targetBranch,
    );
  }

  requestDeliveryApproval(opts?: {
    projectId?: string;
    targetBranch?: string;
  }): Promise<RequestDeliveryApprovalResult> {
    return executeRequestDeliveryApproval({
      workspace: this.#workspace,
      store: this.#store,
      inbox: this.#inbox,
      project: this.getTargetProject(opts?.projectId),
      ...(opts?.targetBranch !== undefined ? { targetBranch: opts.targetBranch } : {}),
    });
  }

  deliver(input?: {
    projectId?: string;
    targetBranch?: string;
    expectedWorkSha?: string;
    expectedTargetSha?: string;
    expectedTreeSha?: string;
    approvalItemId?: string;
    requireApproval?: boolean;
  }): Promise<DeliverResult> {
    if (this.#dispatcher.isClosed) {
      return Promise.reject(new Error('Application service is closing'));
    }
    const project = this.getTargetProject(input?.projectId);
    if (!project) return Promise.resolve({ status: 'no_project' });
    return this.#dispatcher.trackTask(
      this.#dispatcher.withDirLock(project.dir, () =>
        executeDeliver(this.#workspace, project, {
          ...input,
          signal: this.#deliveryShutdown.signal,
          store: this.#store,
          inbox: this.#inbox,
        }),
      ),
    );
  }

  interruptRequirement(requirementId: string, note: string): boolean {
    const trimmed = note.trim();
    if (!trimmed) return false;
    const req = this.#store.getRequirement(requirementId);
    if (!req || req.merged || req.status === 'done') return false;
    this.#store.appendRequirementInterruptNote(requirementId, trimmed);
    const updated = this.#store.getRequirement(requirementId);
    if (updated) {
      this.#emitRequirementChange(updated);
    }
    return true;
  }

  dispatchRequest(
    input: SubmitRequestInput,
    admissionEvent?: ProjectAdmissionEvent,
  ): Promise<DispatchRequestResult> {
    return this.#dispatcher.dispatchRequest(input, admissionEvent);
  }

  async submitRequest(input: SubmitRequestInput): Promise<ExecutionResult> {
    const dispatched = await this.dispatchRequest(input);
    return dispatched.accepted ? dispatched.completion : dispatched.result;
  }

  dispatchResume(
    input?: ResumeProjectInput,
    admissionEvent?: ProjectAdmissionEvent,
  ): Promise<DispatchResumeResult> {
    return this.#dispatcher.dispatchResume(input, admissionEvent);
  }

  async resumeProject(input?: ResumeProjectInput): Promise<ExecutionResult> {
    const dispatched = await this.dispatchResume(input);
    return dispatched.accepted ? dispatched.completion : dispatched.result;
  }

  #emitProgress(event: ProgressEvent): void {
    for (const fn of [...this.#progressListeners]) {
      try {
        fn(event);
      } catch {
        // Isolate subscriber exceptions.
      }
    }
  }

  #emitRequirementChange(req: Requirement): void {
    for (const fn of [...this.#requirementListeners]) {
      try {
        fn(req);
      } catch {
        // Isolate subscriber exceptions.
      }
    }
  }

  #emitProjectsChanged(event: ProjectsChangedEvent): void {
    for (const fn of [...this.#projectsListeners]) {
      try {
        fn(event);
      } catch {
        // Isolate subscriber exceptions.
      }
    }
  }
}
