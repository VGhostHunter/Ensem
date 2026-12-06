import { randomUUID } from 'node:crypto';
import { allowedProjectProfiles, redactSecrets } from '@ensem/shared';
import type {
  ModelProfile,
  Project,
  Requirement,
} from '@ensem/shared';
import type { AgentRunner } from '../agents/runner.ts';
import type { Inbox } from '../inbox.ts';
import type { Availability } from '../models/availability.ts';
import { Orchestrator } from '../orchestrator/orchestrator.ts';
import type { CriticHook } from '../orchestrator/orchestrator.ts';
import { historySummary } from '../stats/scoring.ts';
import { deriveRequirementTitle, matchesFastPlan, normalizeFastPlan } from '../store/fast-plan.ts';
import type { ProjectAdmissionEvent, Store } from '../store/repos.ts';
import type { WorkspaceApi } from '../workspace/git.ts';
import {
  buildPausedResult,
  evaluateExecutionOutcome,
  executeDelegationFlow,
  resumeSavedDelegation,
} from './delegation.ts';
import type { ChannelProbeCoordinator } from './probe.ts';
import { getProjectBusyReason, mapRejectedClaimResult } from './project-ops.ts';
import type {
  DispatchRequestResult,
  DispatchResumeResult,
  ExecutionResult,
  ProgressEvent,
  ResumeProjectInput,
  SubmitRequestInput,
} from './types.ts';

export interface ProjectRunDispatcherDeps {
  readonly store: Store;
  readonly runner: AgentRunner;
  readonly workspace: WorkspaceApi;
  readonly inbox: Inbox;
  readonly availability: Availability;
  readonly profiles: readonly ModelProfile[];
  readonly probeChannelsDefault: boolean;
  readonly probeCoordinator: ChannelProbeCoordinator;
  readonly timeoutMs: number | undefined;
  readonly rng: (() => number) | undefined;
  readonly critic: CriticHook | undefined;
  readonly onActiveTasksChange: (() => void) | undefined;
  readonly onBackgroundError: ((event: string, error: unknown) => void) | undefined;
  readonly emitProgress: (event: ProgressEvent) => void;
  readonly emitRequirementChange: (req: Requirement) => void;
  readonly getTargetProject: (projectId?: string) => Project | undefined;
}

export class ProjectRunDispatcher {
  readonly #deps: ProjectRunDispatcherDeps;
  readonly #runControllers = new Map<string, Set<AbortController>>();
  readonly #inFlightRequestIds = new Map<AbortController, string | undefined>();
  readonly #activeTasks = new Set<Promise<unknown>>();
  readonly #activeOrchestrators = new Set<Orchestrator>();
  readonly #directoryLocks = new Map<string, Promise<unknown>>();
  #closed = false;

  constructor(deps: ProjectRunDispatcherDeps) {
    this.#deps = deps;
  }

  get isClosed(): boolean {
    return this.#closed;
  }

  /**
   * Returns true when tracked background work exceeds passive human-reply waiters.
   * Non-waiting tasks (such as group chat turns, project init, or active agent runs)
   * keep `activeTasks.size > waitingCount`.
   */
  isBusy(inboxWaitingCount: number): boolean {
    return this.#activeTasks.size > inboxWaitingCount;
  }

  /**
   * Returns true whenever any background task, orchestrator, active controller,
   * or directory lock is in flight (including runs suspended on human inbox waiters).
   */
  hasLiveWork(): boolean {
    if (
      this.#activeTasks.size > 0 ||
      this.#activeOrchestrators.size > 0 ||
      this.#directoryLocks.size > 0
    ) {
      return true;
    }
    for (const pid of this.#runControllers.keys()) {
      if (this.hasLiveRunController(pid)) return true;
    }
    return false;
  }

  close(): void {
    this.#closed = true;
    for (const projectId of [...this.#runControllers.keys()]) {
      this.abortProjectRuns(projectId);
    }
    for (const orch of [...this.#activeOrchestrators]) {
      this.#disposeOrchestrator(orch);
    }
  }

  async waitForIdle(): Promise<void> {
    while (this.#activeTasks.size > 0) {
      await Promise.allSettled([...this.#activeTasks]);
    }
  }

  trackTask<T>(task: Promise<T>, event = 'backgroundTaskFailed'): Promise<T> {
    if (this.#activeTasks.has(task)) return task;
    this.#activeTasks.add(task);
    this.#notifyTaskChange();
    const remove = () => {
      this.#activeTasks.delete(task);
      this.#notifyTaskChange();
    };
    void task.then(remove, error => {
      remove();
      try {
        this.#deps.onBackgroundError?.(event, error);
      } catch {
        // A diagnostics observer is independent of the tracked task.
      }
    });
    return task;
  }

  async withDirLock<T>(dir: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#directoryLocks.get(dir) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const chained = prev.then(() => gate);
    this.#directoryLocks.set(dir, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.#directoryLocks.get(dir) === chained) {
        this.#directoryLocks.delete(dir);
      }
    }
  }

  hasLiveRunController(projectId: string): boolean {
    const set = this.#runControllers.get(projectId);
    if (!set) return false;
    for (const ac of set) {
      if (!ac.signal.aborted) return true;
    }
    return false;
  }

  abortProjectRuns(projectId: string): void {
    const set = this.#runControllers.get(projectId);
    if (!set) return;
    this.#runControllers.delete(projectId);
    for (const ac of [...set]) {
      this.#inFlightRequestIds.delete(ac);
      ac.abort();
    }
  }

  abortOtherProjectRuns(exceptProjectId?: string): void {
    for (const pid of [...this.#runControllers.keys()]) {
      if (pid !== exceptProjectId) {
        this.abortProjectRuns(pid);
      }
    }
  }

  async dispatchRequest(
    input: SubmitRequestInput,
    admissionEvent?: ProjectAdmissionEvent,
  ): Promise<DispatchRequestResult> {
    const store = this.#deps.store;
    const inbox = this.#deps.inbox;
    const requestText = input.text.trim();
    if (!requestText) {
      return { accepted: false, result: { status: 'empty_request' } };
    }
    if (input.requestId !== undefined && !input.requestId.trim()) {
      return { accepted: false, result: { status: 'invalid_request_id' } };
    }
    const explicitReqId = input.requestId?.trim();

    const target = this.#deps.getTargetProject(input.projectId);
    if (!target) {
      return { accepted: false, result: { status: 'no_project' } };
    }
    if (this.#closed) {
      return { accepted: false, result: this.#safePausedResult(target, []) };
    }

    const expectedMode = input.fast ? 'fast' : 'discussion';
    if (
      !input.fast &&
      (input.title !== undefined ||
        input.kind !== undefined ||
        input.acceptance !== undefined ||
        input.modelPlan !== undefined)
    ) {
      throw new Error('Requirement options require --fast');
    }
    const fastPlan = input.fast ? normalizeFastPlan(input) : undefined;
    if (explicitReqId !== undefined) {
      const ledger = store.getRequestLedgerEntry(explicitReqId);
      if (ledger) {
        if (
          ledger.projectId !== target.id ||
          ledger.mode !== expectedMode ||
          ledger.requestText !== redactSecrets(requestText) ||
          (input.fast &&
            (ledger.strictCritic !== Boolean(input.strictCritic) ||
              !matchesFastPlan(ledger.planJson, fastPlan!)))
        ) {
          return {
            accepted: false,
            result: {
              status: 'request_id_conflict',
              project: target,
              requestId: explicitReqId,
            },
          };
        }
        const boundReqs = store
          .listRequirements(target.id)
          .filter((r) => r.delegationId === explicitReqId);
        const pendingDel = store.getDelegation(target.id);
        if (
          boundReqs.length > 0 &&
          boundReqs.every((r) => r.status === 'done' && r.merged) &&
          pendingDel?.id !== explicitReqId
        ) {
          return {
            accepted: false,
            result: {
              status: 'completed',
              mode: expectedMode,
              project: target,
              requirements: store.listRequirements(target.id),
              createdRequirements: boundReqs,
            },
          };
        }
      }
    }

    if (this.hasLiveRunController(target.id)) {
      const sameRequest =
        explicitReqId !== undefined && this.#hasInFlightRequestId(target.id, explicitReqId);
      const reason = getProjectBusyReason(store, target.id, true) ?? 'active_requirement';
      return {
        accepted: false,
        result: {
          status: 'busy',
          project: target,
          reason,
          ...(sameRequest ? { sameRequest: true } : {}),
        },
      };
    }

    const runAc = this.#registerRunController(target.id);
    this.#inFlightRequestIds.set(runAc, explicitReqId);
    let backgroundLaunched = false;
    try {
      const shouldProbe = input.probeChannels ?? this.#deps.probeChannelsDefault;
      if (shouldProbe) {
        await this.#probeProfiles(target, input.probeChannels === true);
      }
      if (this.#closed || runAc.signal.aborted) {
        return { accepted: false, result: this.#safePausedResult(target, []) };
      }

      const ownerId = store.createOwnerId();
      const emitProgress = this.#buildProgressEmitter(target.id, input.onProgress);

      if (input.fast) {
        const enqueued = store.enqueueFastRequirement(target.id, {
          admissionEvent,
          ownerId,
          ...(explicitReqId !== undefined ? { requestId: explicitReqId } : {}),
          title: deriveRequirementTitle(requestText, fastPlan!.title),
          ...(fastPlan!.title !== undefined ? { explicitTitle: fastPlan!.title } : {}),
          detail: requestText,
          kind: fastPlan!.kind,
          acceptance: fastPlan!.acceptance,
          ...(fastPlan!.modelPlan !== undefined ? { modelPlan: fastPlan!.modelPlan } : {}),
          highRisk: false,
          strictCritic: Boolean(input.strictCritic),
          activateIfPaused: true,
        });

        if (!enqueued.ok) {
          return {
            accepted: false,
            result: mapRejectedClaimResult(
              store,
              inbox,
              target.id,
              enqueued,
              'fast',
              explicitReqId,
            ),
          };
        }

        if (
          enqueued.deduplicated &&
          enqueued.requirement.status === 'done' &&
          enqueued.requirement.merged
        ) {
          return {
            accepted: false,
            result: {
              status: 'completed',
              mode: 'fast',
              project: store.getProject(target.id)!,
              requirements: store.listRequirements(target.id),
              createdRequirements: [enqueued.requirement],
            },
          };
        }

        if (store.getProject(target.id)?.status === 'active') {
          this.abortOtherProjectRuns(target.id);
        }
        if (!enqueued.deduplicated) {
          this.#deps.emitRequirementChange(enqueued.requirement);
        }

        const activeProj = store.getProject(target.id)!;
        backgroundLaunched = true;
        const completion = this.#runWithOrchestrator({
          projectId: target.id,
          runAc,
          fallbackProject: activeProj,
          createdRequirements: [enqueued.requirement],
          ownerId,
          strictCritic: Boolean(input.strictCritic),
          emitProgress,
          execute: async (orch) => {
            if (!enqueued.deduplicated) {
              emitProgress(
                `[fast] Created requirement "${enqueued.requirement.title}" (${enqueued.requirement.id}), starting execution...`,
              );
            }
            await orch.runProject(target.id);
            if (this.#closed) {
              return this.#safePausedResult(activeProj, [enqueued.requirement]);
            }
            return evaluateExecutionOutcome({
              mode: 'fast',
              projectId: target.id,
              ownerId: orch.ownerId,
              signal: runAc.signal,
              store,
              inbox,
              createdRequirements: [enqueued.requirement],
            });
          },
        });
        return {
          accepted: true,
          mode: 'fast',
          project: activeProj,
          createdRequirements: [enqueued.requirement],
          completion,
        };
      }

      const claimed = store.claimNewDelegation(
        target.id,
        {
          id: explicitReqId ?? randomUUID(),
          topic: requestText,
          strictCritic: Boolean(input.strictCritic),
          qaHistory: [],
          ownerId,
        },
        {
          ...(explicitReqId !== undefined ? { explicitRequestId: true } : {}),
          admissionEvent,
          activateIfPaused: true,
        },
      );

      if (!claimed.ok) {
        if (claimed.reason === 'already_split') {
          const splitReqs = claimed.requirements ?? [];
          if (splitReqs.length > 0 && splitReqs.every((r) => r.status === 'done' && r.merged)) {
            return {
              accepted: false,
              result: {
                status: 'completed',
                mode: 'discussion',
                project: store.getProject(target.id)!,
                requirements: store.listRequirements(target.id),
                createdRequirements: splitReqs,
              },
            };
          }
          const prep = store.prepareProjectResume(target.id, {
            admissionEvent,
            strictCritic: Boolean(input.strictCritic),
            activateIfPaused: true,
          });
          if (!prep.ok) {
            return {
              accepted: false,
              result: this.#safePausedResult(target, splitReqs),
            };
          }
          this.abortOtherProjectRuns(target.id);
          backgroundLaunched = true;
          const completion = this.#runWithOrchestrator({
            projectId: target.id,
            runAc,
            fallbackProject: prep.project,
            createdRequirements: splitReqs,
            ownerId,
            strictCritic: Boolean(input.strictCritic),
            emitProgress,
            execute: async (orch) => {
              await orch.runProject(target.id);
              if (this.#closed) {
                return this.#safePausedResult(prep.project, splitReqs);
              }
              const outcome = evaluateExecutionOutcome({
                mode: 'discussion',
                projectId: target.id,
                ownerId: orch.ownerId,
                signal: runAc.signal,
                store,
                inbox,
                createdRequirements: splitReqs,
              });
              return outcome.status === 'busy' ? { ...outcome, sameRequest: true } : outcome;
            },
          });
          return {
            accepted: true,
            mode: 'discussion',
            project: prep.project,
            createdRequirements: splitReqs,
            completion,
          };
        }
        return {
          accepted: false,
          result: mapRejectedClaimResult(
            store,
            inbox,
            target.id,
            {
              reason: claimed.reason,
              ...(claimed.existing !== undefined ? { existing: claimed.existing } : {}),
              ...(claimed.sameRequest ? { sameRequest: true } : {}),
            },
            'discussion',
            explicitReqId,
          ),
        };
      }

      this.abortOtherProjectRuns(target.id);
      const activeProj = store.getProject(target.id)!;
      backgroundLaunched = true;
      const completion = this.#runWithOrchestrator({
        projectId: target.id,
        runAc,
        fallbackProject: activeProj,
        createdRequirements: [],
        ownerId,
        strictCritic: claimed.delegation.strictCritic,
        emitProgress,
        execute: async (orch) => {
          const flow = await executeDelegationFlow({
            projectId: target.id,
            delegation: claimed.delegation,
            store,
            runner: this.#deps.runner,
            inbox,
            availability: this.#deps.availability,
            profiles: this.#deps.profiles,
            orchestrator: orch,
            signal: runAc.signal,
            emitProgress,
          });
          if (this.#closed) {
            return this.#safePausedResult(activeProj, []);
          }
          if (flow.earlyExit !== null) {
            return flow.earlyExit;
          }
          return evaluateExecutionOutcome({
            mode: 'discussion',
            projectId: target.id,
            ownerId: orch.ownerId,
            signal: runAc.signal,
            store,
            inbox,
            createdRequirements: flow.createdRequirements,
          });
        },
      });
      return {
        accepted: true,
        mode: 'discussion',
        project: activeProj,
        delegation: claimed.delegation,
        createdRequirements: [],
        completion,
      };
    } finally {
      if (!backgroundLaunched) {
        this.#inFlightRequestIds.delete(runAc);
        this.#unregisterRunController(target.id, runAc);
      }
    }
  }

  startProjectResume(
    input?: ResumeProjectInput,
    opts?: {
      preRegisteredController?: AbortController;
      skipProbe?: boolean;
      admissionEvent?: ProjectAdmissionEvent | undefined;
    },
  ): DispatchResumeResult {
    const store = this.#deps.store;
    const inbox = this.#deps.inbox;
    const target = this.#deps.getTargetProject(input?.projectId);
    if (!target) {
      return { accepted: false, result: { status: 'no_project' } };
    }
    if (this.#closed) {
      return { accepted: false, result: this.#safePausedResult(target, []) };
    }

    if (!opts?.preRegisteredController) {
      const busyReason = getProjectBusyReason(
        store,
        target.id,
        this.hasLiveRunController(target.id),
      );
      if (busyReason !== null) {
        return {
          accepted: false,
          result: { status: 'busy', project: target, reason: busyReason },
        };
      }
    }

    const prep = store.prepareProjectResume(target.id, {
      admissionEvent: opts?.admissionEvent,
      strictCritic: Boolean(input?.strictCritic),
      activateIfPaused: true,
    });
    if (!prep.ok) {
      return { accepted: false, result: { status: 'no_project' } };
    }
    this.abortOtherProjectRuns(target.id);

    const project = prep.project;
    const savedBefore = store.getDelegation(project.id);
    const strictCritic = Boolean(input?.strictCritic) || savedBefore?.strictCritic === true;
    const runAc = opts?.preRegisteredController ?? this.#registerRunController(project.id);
    const emitProgress = this.#buildProgressEmitter(project.id, input?.onProgress);

    const completion = this.#trackBackgroundRun(project.id, runAc, project, [], async () => {
      const shouldProbe =
        !opts?.skipProbe && (input?.probeChannels ?? this.#deps.probeChannelsDefault);
      if (shouldProbe) {
        await this.#probeProfiles(project, input?.probeChannels === true);
      }
      if (this.#closed || runAc.signal.aborted) {
        return this.#safePausedResult(project, []);
      }

      const orch = this.#createOrchestrator({
        strictCritic,
        signal: runAc.signal,
        onProgress: emitProgress,
      });
      let createdRequirements: Requirement[] = [];

      try {
        await orch.processResumeInbox(project.id, false);
        if (this.#closed) {
          return this.#safePausedResult(project, []);
        }
        const refreshedProj = store.getProject(project.id)!;
        if (runAc.signal.aborted || refreshedProj.status !== 'active') {
          return this.#safePausedResult(refreshedProj, []);
        }

        const savedDelegation = store.getDelegation(project.id);
        if (savedDelegation) {
          const flow = await resumeSavedDelegation({
            projectId: project.id,
            delegation: savedDelegation,
            store,
            runner: this.#deps.runner,
            inbox,
            availability: this.#deps.availability,
            profiles: this.#deps.profiles,
            orchestrator: orch,
            signal: runAc.signal,
            emitProgress,
          });
          if (this.#closed) {
            return this.#safePausedResult(refreshedProj, []);
          }
          if (flow.earlyExit !== null) {
            return flow.earlyExit;
          }
          createdRequirements = flow.createdRequirements;
        } else {
          await orch.runProject(project.id);
        }

        if (this.#closed) {
          return this.#safePausedResult(refreshedProj, createdRequirements);
        }
        return evaluateExecutionOutcome({
          mode: 'resume',
          projectId: project.id,
          ownerId: orch.ownerId,
          signal: runAc.signal,
          store,
          inbox,
          createdRequirements,
        });
      } finally {
        this.#disposeOrchestrator(orch);
      }
    });

    return {
      accepted: true,
      project,
      ...(savedBefore !== undefined ? { delegation: savedBefore } : {}),
      completion,
    };
  }

  async dispatchResume(
    input?: ResumeProjectInput,
    admissionEvent?: ProjectAdmissionEvent,
  ): Promise<DispatchResumeResult> {
    const target = this.#deps.getTargetProject(input?.projectId);
    if (!target) {
      return { accepted: false, result: { status: 'no_project' } };
    }
    if (this.#closed) {
      return { accepted: false, result: this.#safePausedResult(target, []) };
    }

    const busyReason = getProjectBusyReason(
      this.#deps.store,
      target.id,
      this.hasLiveRunController(target.id),
    );
    if (busyReason !== null) {
      return {
        accepted: false,
        result: { status: 'busy', project: target, reason: busyReason },
      };
    }

    const runAc = this.#registerRunController(target.id);
    let handedOff = false;
    try {
      const shouldProbe = input?.probeChannels ?? this.#deps.probeChannelsDefault;
      if (shouldProbe) {
        await this.#probeProfiles(target, input?.probeChannels === true);
        if (this.#closed || runAc.signal.aborted) {
          return { accepted: false, result: this.#safePausedResult(target, []) };
        }
      }
      const res = this.startProjectResume(
        { ...input, projectId: target.id },
        {
          admissionEvent,
          preRegisteredController: runAc,
          skipProbe: true,
        },
      );
      handedOff = res.accepted;
      return res;
    } finally {
      if (!handedOff) {
        this.#unregisterRunController(target.id, runAc);
      }
    }
  }

  #runWithOrchestrator(args: {
    projectId: string;
    runAc: AbortController;
    fallbackProject: Project;
    createdRequirements: Requirement[];
    ownerId?: string;
    strictCritic: boolean;
    emitProgress: (msg: string) => void;
    execute: (orch: Orchestrator) => Promise<ExecutionResult>;
  }): Promise<ExecutionResult> {
    return this.#trackBackgroundRun(
      args.projectId,
      args.runAc,
      args.fallbackProject,
      args.createdRequirements,
      async () => {
        const orch = this.#createOrchestrator({
          ...(args.ownerId !== undefined ? { ownerId: args.ownerId } : {}),
          strictCritic: args.strictCritic,
          signal: args.runAc.signal,
          onProgress: args.emitProgress,
        });
        try {
          return await args.execute(orch);
        } finally {
          this.#disposeOrchestrator(orch);
        }
      },
    );
  }

  async #probeProfiles(project: Project, force: boolean): Promise<void> {
    const allowed = allowedProjectProfiles(project, this.#deps.profiles);
    await this.#deps.probeCoordinator.probeForProfiles(allowed, { force });
  }

  #safePausedResult(fallbackProject: Project, createdRequirements: Requirement[]): ExecutionResult {
    if (this.#closed) {
      return {
        status: 'paused',
        project: { ...fallbackProject, status: 'paused' },
        pendingInbox: [],
        createdRequirements,
      };
    }
    try {
      return buildPausedResult(
        fallbackProject.id,
        this.#deps.store,
        this.#deps.inbox,
        createdRequirements,
      );
    } catch {
      return {
        status: 'paused',
        project: { ...fallbackProject, status: 'paused' },
        pendingInbox: [],
        createdRequirements,
      };
    }
  }

  #trackBackgroundRun(
    projectId: string,
    runAc: AbortController,
    fallbackProject: Project,
    createdRequirements: Requirement[],
    fn: () => Promise<ExecutionResult>,
  ): Promise<ExecutionResult> {
    const task = (async (): Promise<ExecutionResult> => {
      try {
        return await fn();
      } catch (err) {
        if (this.#closed) {
          return this.#safePausedResult(fallbackProject, createdRequirements);
        }
        throw err;
      } finally {
        this.#inFlightRequestIds.delete(runAc);
        this.#unregisterRunController(projectId, runAc);
      }
    })();
    return this.trackTask(task);
  }

  #notifyTaskChange(): void {
    try {
      this.#deps.onActiveTasksChange?.();
    } catch {
      // Task observers cannot affect the result of tracked work.
    }
  }

  #buildProgressEmitter(
    projectId: string,
    perCall?: (msg: string) => void,
  ): (msg: string) => void {
    return (msg: string) => {
      try {
        perCall?.(msg);
      } catch {
        // Isolate per-request callback exceptions from core orchestration.
      }
      this.#deps.emitProgress({ projectId, message: msg });
    };
  }

  #hasInFlightRequestId(projectId: string, requestId: string): boolean {
    const set = this.#runControllers.get(projectId);
    if (!set) return false;
    for (const ac of set) {
      if (!ac.signal.aborted && this.#inFlightRequestIds.get(ac) === requestId) {
        return true;
      }
    }
    return false;
  }

  #registerRunController(projectId: string): AbortController {
    const ac = new AbortController();
    let set = this.#runControllers.get(projectId);
    if (!set) {
      set = new Set<AbortController>();
      this.#runControllers.set(projectId, set);
    }
    set.add(ac);
    return ac;
  }

  #unregisterRunController(projectId: string, ac: AbortController): void {
    this.#inFlightRequestIds.delete(ac);
    const set = this.#runControllers.get(projectId);
    if (!set) return;
    set.delete(ac);
    if (set.size === 0) {
      this.#runControllers.delete(projectId);
    }
  }

  #createOrchestrator(opts: {
    ownerId?: string;
    strictCritic: boolean;
    signal: AbortSignal;
    onProgress: (msg: string) => void;
  }): Orchestrator {
    const orch = new Orchestrator({
      store: this.#deps.store,
      runner: this.#deps.runner,
      inbox: this.#deps.inbox,
      workspace: this.#deps.workspace,
      availability: this.#deps.availability,
      profiles: [...this.#deps.profiles],
      strictCritic: opts.strictCritic,
      signal: opts.signal,
      history: (pid) => historySummary(this.#deps.store, pid),
      onProgress: opts.onProgress,
      onRequirementChange: (req) => this.#deps.emitRequirementChange(req),
      ...(opts.ownerId !== undefined ? { ownerId: opts.ownerId } : {}),
      ...(this.#deps.timeoutMs !== undefined ? { timeoutMs: this.#deps.timeoutMs } : {}),
      ...(this.#deps.rng !== undefined ? { rng: this.#deps.rng } : {}),
      ...(this.#deps.critic !== undefined ? { critic: this.#deps.critic } : {}),
    });
    this.#activeOrchestrators.add(orch);
    return orch;
  }

  #disposeOrchestrator(orch: Orchestrator): void {
    if (!this.#activeOrchestrators.delete(orch)) return;
    orch.close();
  }
}
