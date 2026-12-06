import { randomUUID } from 'node:crypto';
import { projectRoleAllows, WriterReportSchema } from '@ensem/shared';
import type {
  ModelId,
  ModelProfile,
  Project,
  Requirement,
  RequirementPhase,
  RequirementPhasePayload,
  ScoreSummary,
} from '@ensem/shared';
import type { AgentRunner, RunResult } from '../agents/runner.ts';
import type { Inbox } from '../inbox.ts';
import type { Availability } from '../models/availability.ts';
import type { Store, UpdateRequirementPatch } from '../store/repos.ts';
import { runGate } from '../workspace/gate.ts';
import { WorkspaceStateError } from '../workspace/git.ts';
import type { CandidateSnapshot, WorkspaceApi } from '../workspace/git.ts';
import { changedSharedGit } from '../workspace/guard.ts';
import {
  consumeRequirementInboxItem,
  waitForRequirementInboxReply,
} from './inbox-flow.ts';
import type { InboxFlowDeps } from './inbox-flow.ts';
import { settleAbortedDispatch, settleNonCurrentDispatch } from './invocation.ts';
import type {
  BudgetMeta,
  BudgetScope,
  CriticHook,
  RequirementRunContext,
  StepOutcome,
} from './invocation.ts';
import {
  buildTakeoverContext,
  buildWriterPrompt,
  collectWriterInboxNotes,
  formatDiffForPrompt,
} from './prompts.ts';
import {
  carryOverPayload,
  computeWriterSessionHealPatch,
  normalizeFailureSignature,
} from './transitions.ts';
import { holdUnconfirmedWriterLaunches } from './writer-recovery.ts';
import { executePendingWriterSwitch, handleWriterRejection } from './writer-switch.ts';
import type { WriterSwitchDeps } from './writer-switch.ts';

export interface PhaseRunnerDeps {
  readonly store: Store;
  readonly runner: AgentRunner;
  readonly inbox: Inbox;
  readonly workspace: WorkspaceApi;
  readonly availability: Availability;
  readonly profiles: readonly ModelProfile[];
  readonly rng: () => number;
  readonly strictCritic: boolean;
  readonly customCritic: CriticHook | undefined;
  readonly ownerId: string;
  readonly timeoutMs: number;
  readonly historyFn: ((projectId: string) => ScoreSummary) | undefined;
  readonly onProgress: ((msg: string) => void) | undefined;
  readonly onInterrupt: ((requirementId: string, reason: string) => void) | undefined;
  readonly pauseProject: (projectId: string) => void;
  readonly hasCallBudget: (projectId: string) => boolean;
  readonly isProjectActive: (projectId: string) => boolean;
  readonly notifyReq: (requirementId: string) => void;
  readonly canWriteProfile: (profile: ModelProfile) => boolean;
  readonly createBudgetScope: (projectId: string, defaultMeta?: BudgetMeta) => BudgetScope;
  readonly selectWriter: (
    req: Pick<Requirement, 'kind' | 'modelPlan'>,
    project: Project,
    allowed: ModelProfile[],
    history: ScoreSummary,
    exclude?: ModelId[],
  ) => ModelProfile | null;
  readonly inboxFlowDeps: () => InboxFlowDeps;
  readonly writerSwitchDeps: () => WriterSwitchDeps;
}

export function getContributors(store: Store, req: Requirement): Set<ModelId> {
  if (req.phasePayload.contributors !== undefined) {
    return new Set(req.phasePayload.contributors);
  }
  const prior = store
    .listCalls(req.id)
    .filter((c) => c.role === 'writer' && c.invocations !== 0)
    .map((c) => c.modelId);
  return new Set(prior);
}

export function getRoleActualModels(
  store: Store,
  reqId: string,
  role: 'writer' | 'reviewer' | 'critic',
  modelIds?: ReadonlySet<ModelId>,
): string[] {
  const actual = new Set<string>();
  for (const call of store.listCalls(reqId)) {
    if (call.role !== role) continue;
    if (modelIds && !modelIds.has(call.modelId)) continue;
    for (const attempt of call.attempts ?? []) {
      if (attempt.actualModel) actual.add(attempt.actualModel);
    }
  }
  return [...actual];
}

export function getContributorActualModels(
  store: Store,
  reqId: string,
  contributorIds?: ReadonlySet<ModelId>,
): string[] {
  return getRoleActualModels(store, reqId, 'writer', contributorIds);
}

export function resolveWriterProfile(
  deps: Pick<PhaseRunnerDeps, 'availability' | 'canWriteProfile'>,
  ctx: RequirementRunContext,
  req: Requirement,
): ModelProfile | null {
  if (!req.writerModel) return null;
  if (!projectRoleAllows(ctx.project, 'writer', req.writerModel)) return null;
  if (!ctx.project.config.roleModels?.writer && req.modelPlan?.writers && !req.modelPlan.writers.includes(req.writerModel)) return null;
  const failed = new Set(req.phasePayload.failedWriters ?? []);
  if (failed.has(req.writerModel)) return null;
  return (
    ctx.allowed.find(
      (p) =>
        p.id === req.writerModel &&
        deps.availability.isUp(p.id) &&
        deps.canWriteProfile(p),
    ) ?? null
  );
}

export function returnForChanges(
  deps: Pick<PhaseRunnerDeps, 'store' | 'ownerId'>,
  req: Requirement,
  opts?: {
    feedbackForWriter?: string;
    event?: { type: string; payload: unknown };
  },
): StepOutcome {
  const latest = deps.store.getRequirement(req.id) ?? req;
  const basePayload = carryOverPayload(latest.phasePayload);
  const feedback = opts?.feedbackForWriter ?? latest.phasePayload.feedbackForWriter;
  const nextPayload: RequirementPhasePayload = latest.phasePayload.manualDraft
    ? {
        ...latest.phasePayload,
        feedbackForWriter: feedback ?? '送审草稿已发生变化，请核对后重新提交。',
      }
    : {
        ...basePayload,
        ...(feedback !== undefined ? { feedbackForWriter: feedback } : {}),
      };
  const ok = deps.store.transitionRequirement(
    req.id,
    deps.ownerId,
    {
      approvedCommit: null,
      criticApprovedCommit: null,
      ...(latest.phasePayload.manualDraft ? {} : { phase: 'writing' }),
      phasePayload: nextPayload,
    },
    opts?.event
      ? {
          event: {
            id: randomUUID(),
            projectId: req.projectId,
            requirementId: req.id,
            type: opts.event.type,
            payload: opts.event.payload,
          },
        }
      : undefined,
  );
  return ok ? 'continue' : 'blocked';
}

export async function verifyCheckpointCandidate(
  deps: Pick<PhaseRunnerDeps, 'store' | 'workspace' | 'ownerId'>,
  ctx: RequirementRunContext,
  req: Requirement,
  expectedHeadSha: string | undefined,
  expectedBaseSha: string | undefined,
): Promise<
  | { ok: true; candidate: CandidateSnapshot }
  | { ok: false; outcome: StepOutcome }
> {
  if (
    (req.phasePayload.interruptNotes?.length ?? 0) > 0 ||
    req.phasePayload.feedbackForWriter
  ) {
    return { ok: false, outcome: returnForChanges(deps, req) };
  }
  if (!expectedHeadSha) {
    return { ok: false, outcome: returnForChanges(deps, req) };
  }

  let dirty: boolean;
  let workHead: string;
  let currentHead: string;
  try {
    dirty = await deps.workspace.hasUncommittedChanges(ctx.ws);
    workHead = await deps.workspace.headOf(ctx.ws, 'refs/heads/ensem/work');
    const baseChanged = expectedBaseSha !== undefined && expectedBaseSha !== workHead;
    if (baseChanged) {
      if (!req.phasePayload.manualDraft && !(await ctx.prepareIntegratedCandidate())) {
        return { ok: false, outcome: 'blocked' };
      }
      return {
        ok: false,
        outcome: returnForChanges(deps, req, {
          feedbackForWriter: '工作分支已更新，请核对改动并重新验证。',
        }),
      };
    }
    if (dirty) {
      return { ok: false, outcome: returnForChanges(deps, req) };
    }
    currentHead = await deps.workspace.headOf(ctx.ws, 'HEAD');
  } catch (err) {
    if (err instanceof WorkspaceStateError) {
      return {
        ok: false,
        outcome: ctx.blockWithEscalation(
          req.writerModel ?? ctx.mainProfile?.id ?? 'system',
          err.message,
          buildTakeoverContext(ctx.ws.path),
        ),
      };
    }
    throw err;
  }

  if (currentHead !== expectedHeadSha) {
    return { ok: false, outcome: returnForChanges(deps, req) };
  }

  const cacheKey = `${workHead}:${expectedHeadSha}`;
  let candidate = ctx.candidateCache.get(cacheKey);
  if (!candidate) {
    try {
      candidate = await deps.workspace.prepareCandidate(ctx.ws, false);
      ctx.candidateCache.set(cacheKey, candidate);
    } catch (err) {
      if (err instanceof WorkspaceStateError) {
        return {
          ok: false,
          outcome: ctx.blockWithEscalation(
            req.writerModel ?? ctx.mainProfile?.id ?? 'system',
            err.message,
            buildTakeoverContext(ctx.ws.path),
          ),
        };
      }
      throw err;
    }
  }
  return { ok: true, candidate };
}

export async function stepWriting(
  deps: PhaseRunnerDeps,
  ctx: RequirementRunContext,
  req: Requirement,
): Promise<StepOutcome> {
  if (req.phasePayload.pendingWriterSwitch) {
    return executePendingWriterSwitch(deps.writerSwitchDeps(), ctx, req);
  }

  if (req.approvedCommit || req.criticApprovedCommit) {
    deps.store.transitionRequirement(req.id, deps.ownerId, {
      approvedCommit: null,
      criticApprovedCommit: null,
    });
  }

  const history = deps.historyFn ? deps.historyFn(ctx.project.id) : {};
  const contributors = getContributors(deps.store, req);
  const failedWriters = new Set(req.phasePayload.failedWriters ?? []);

  if (!deps.hasCallBudget(ctx.project.id)) {
    const freshProj = deps.store.getProject(ctx.project.id)!;
    const existingWriter = resolveWriterProfile(deps, ctx, req);
    return ctx.blockWithEscalation(
      ctx.mainProfile?.id ?? 'system',
      `Project call budget (${freshProj.config.callBudget}) reached before completing "${req.title}"`,
      buildTakeoverContext(
        ctx.ws.path,
        existingWriter,
        existingWriter ? req.writerSessionId : undefined,
      ),
      'budget',
    );
  }

  let currentWriter = resolveWriterProfile(deps, ctx, req);
  let writerSessionId = currentWriter ? req.writerSessionId : undefined;
  if (!currentWriter) {
    currentWriter = deps.selectWriter(
      req,
      ctx.project,
      ctx.allowed,
      history,
      failedWriters.size > 0 ? [...failedWriters] : undefined,
    );
    writerSessionId = undefined;
  }

  if (!currentWriter) {
    const candidates = ctx.allowed
      .filter(profile => deps.canWriteProfile(profile))
      .map(profile => profile.id);
    return ctx.blockWithEscalation(
      ctx.mainProfile?.id ?? 'system',
      `没有可用的写手模型：「${req.title}」当前的写手候选都不可用（缺凭据、额度用尽、请求过快、模型未登记或渠道不能写）。` +
        '在下面指派一个项目已许可的模型继续，或提交工作区里已有的草稿；' +
        '也可以到项目设置里给「写手」角色补一个备份模型。' +
        (candidates.length > 0 ? `\n可指派：${candidates.join('、')}` : '\n项目里目前没有可写的模型，请先到「许可模型」添加。'),
      buildTakeoverContext(ctx.ws.path),
      'writer_blocked',
    );
  }

  const pendingNotes = req.phasePayload.interruptNotes ?? [];
  const { notes: inboxNotes, includedIds: newlyDeliveredIds } = collectWriterInboxNotes(
    deps.store.listRequirementFeedback(ctx.project.id, req.id),
    req.id,
    writerSessionId !== undefined,
    req.phasePayload.deliveredInboxIds,
  );
  const writerPrompt = buildWriterPrompt({
    writerId: currentWriter.id,
    req,
    ...(writerSessionId !== undefined ? { writerSessionId } : {}),
    pendingNotes,
    inboxNotes,
  });

  deps.onProgress?.(`[${req.title}] writer=${currentWriter.id} running...`);
  const before = await ctx.observeProject();
  if (!before || !ctx.stillOwns()) return 'blocked';

  ctx.round += 1;
  const writerBudget = deps.createBudgetScope(ctx.project.id, {
    requirementId: req.id,
    modelId: currentWriter.id,
    role: 'writer',
    round: ctx.round,
    resumedSession: writerSessionId !== undefined,
  });
  let writerRes: RunResult<unknown>;
  let writerCallId: string | undefined;
  let writerSucceeded = false;
  let writerMarkedDown = false;
  let healedBrokenWriterSession = false;
  let nextSessionId = writerSessionId;
  let nextPhaseAfterWrite: RequirementPhase = 'writing';

  const writerTicket = ctx.beginDispatch({ phase: 'writing' });
  try {
    writerRes = await deps.runner.run({
      profile: currentWriter,
      cwd: ctx.ws.path,
      sandbox: 'workspace-write',
      timeoutMs: deps.timeoutMs,
      schema: WriterReportSchema,
      prompt: writerPrompt,
      signal: writerTicket.signal,
      reserveInvocation: writerBudget.reserve,
      registerWorkspaceProcess: ctx.registerWorkspaceProcess,
      ...(writerSessionId !== undefined ? { resumeSessionId: writerSessionId } : {}),
    });
    const freshAfterWrite = deps.store.getRequirement(req.id);
    if (!writerTicket.isCurrent(freshAfterWrite)) {
      return settleNonCurrentDispatch({
        store: deps.store,
        ownerId: deps.ownerId,
        projectId: ctx.project.id,
        requirementId: req.id,
        role: 'writer',
        modelId: currentWriter.id,
        round: ctx.round,
        ticket: writerTicket,
        latestReq: freshAfterWrite,
        result: writerRes,
        takeReservedIds: writerBudget.takeReservedIds,
      });
    }
    if (!ctx.stillOwns()) return 'blocked';
    if (writerRes.error === 'aborted' || writerRes.launchUnconfirmed) {
      const settled = settleAbortedDispatch({
        store: deps.store,
        ownerId: deps.ownerId,
        projectId: ctx.project.id,
        requirementId: req.id,
        role: 'writer',
        modelId: currentWriter.id,
        round: ctx.round,
        result: writerRes,
        takeReservedIds: writerBudget.takeReservedIds,
      });
      if (writerRes.launchUnconfirmed) {
        writerBudget.release();
        const recovery = await holdUnconfirmedWriterLaunches(deps.store, deps.workspace, ctx.project, req.id);
        for (const item of recovery.inserted) {
          deps.inbox.notifyItem(item);
        }
      }
      return settled;
    }
    if (writerRes.error === 'budget_exhausted' && (writerRes.invocations ?? 0) === 0) {
      const freshProj = deps.store.getProject(ctx.project.id)!;
      return ctx.blockWithEscalation(
        ctx.mainProfile?.id ?? 'system',
        `Project call budget (${freshProj.config.callBudget}) reached before completing "${req.title}"`,
        buildTakeoverContext(ctx.ws.path, currentWriter, writerSessionId),
        'budget',
      );
    }
    if (!writerRes.ok && writerRes.invocations === 0 && writerRes.error !== 'not_installed') {
      return ctx.blockWithEscalation(
        currentWriter.id,
        writerRes.text,
        buildTakeoverContext(ctx.ws.path, currentWriter, writerSessionId),
      );
    }

    const typedWriterJson = writerRes.json as
      | { summary: string; filesTouched: string[]; questionsForUser: string[] }
      | undefined;
    writerSucceeded = writerRes.ok && typedWriterJson !== undefined;
    writerCallId = randomUUID();

    const latestReq = deps.store.getRequirement(req.id) ?? req;
    const { manualDraft: _manualDraft, ...latestBase } = carryOverPayload(latestReq.phasePayload);

    if (writerSucceeded && typedWriterJson) {
      nextSessionId = writerRes.sessionId ?? writerSessionId;
      contributors.add(currentWriter.id);
      const remainingNotes = (latestReq.phasePayload.interruptNotes ?? []).slice(
        pendingNotes.length,
      );
      const hasQuestions = typedWriterJson.questionsForUser.length > 0;
      nextPhaseAfterWrite = hasQuestions ? 'awaiting_user' : 'escape_check';

      const mergedDeliveredIds =
        writerSessionId !== undefined
          ? [...new Set([...(latestBase.deliveredInboxIds ?? []), ...newlyDeliveredIds])]
          : [...newlyDeliveredIds];

      const nextPayload: RequirementPhasePayload = {
        ...latestBase,
        contributors: [...contributors],
        ...(mergedDeliveredIds.length > 0 ? { deliveredInboxIds: mergedDeliveredIds } : {}),
        ...(remainingNotes.length > 0 ? { interruptNotes: remainingNotes } : {}),
        writerCallId,
        writerSummary: typedWriterJson.summary,
        ...(hasQuestions
          ? { pendingQuestions: typedWriterJson.questionsForUser }
          : { escapeStage: 'pre_gate' as const }),
      };
      if (mergedDeliveredIds.length === 0) {
        delete nextPayload.deliveredInboxIds;
      }
      if (remainingNotes.length === 0) {
        delete nextPayload.interruptNotes;
      }

      deps.store.insertCall(
        {
          id: writerCallId,
          projectId: ctx.project.id,
          requirementId: req.id,
          modelId: currentWriter.id,
          role: 'writer',
          round: ctx.round,
          durationMs: writerRes.durationMs,
          invocations: writerRes.invocations ?? 1,
          ...(writerRes.costUsd !== undefined ? { costUsd: writerRes.costUsd } : {}),
          ...(writerRes.sessionId !== undefined ? { sessionId: writerRes.sessionId } : {}),
        },
        {
          releaseReservationIds: writerBudget.takeReservedIds(),
          requirement: {
            id: req.id,
            expectedOwnerId: deps.ownerId,
            patch: {
              writerModel: currentWriter.id,
              writerSessionId: nextSessionId ?? null,
              approvedCommit: null,
              criticApprovedCommit: null,
              phase: nextPhaseAfterWrite,
              phasePayload: nextPayload,
            },
          },
        },
      );
    } else {
      writerMarkedDown = ctx.markDownIfChannelError(
        currentWriter.id,
        writerRes.error,
        writerRes.retryAfterMs,
        writerRes.resetAt,
      );
      healedBrokenWriterSession =
        !writerMarkedDown &&
        writerSessionId !== undefined &&
        writerRes.error === 'failed';
      let healPatch: UpdateRequirementPatch | undefined;
      if (healedBrokenWriterSession) {
        nextSessionId = undefined;
        let carryOverDiffContext =
          '原写手会话已失效，已为你开启新会话；请在当前工作区现有改动基础上继续完成需求与最新反馈。';
        try {
          const existingDiff = await deps.workspace.diffOf(ctx.ws, { readOnly: true });
          if (existingDiff) {
            carryOverDiffContext = [
              '原写手会话已失效，已为你开启新会话并保留当前工作区改动；请在现有草稿基础上继续完成需求与最新反馈：',
              formatDiffForPrompt(existingDiff, 16_384),
            ].join('\n\n');
          }
        } catch {
          // Keep fallback context if diff inspection fails.
        }
        healPatch = computeWriterSessionHealPatch({
          req: latestReq,
          writerId: currentWriter.id,
          carryOverDiffContext,
        });
      }
      deps.store.insertCall(
        {
          id: writerCallId,
          projectId: ctx.project.id,
          requirementId: req.id,
          modelId: currentWriter.id,
          role: 'writer',
          round: ctx.round,
          ...(!writerMarkedDown && !healedBrokenWriterSession ? { verdict: 'reject' as const } : {}),
          durationMs: writerRes.durationMs,
          invocations: writerRes.invocations ?? 1,
          ...(writerRes.costUsd !== undefined ? { costUsd: writerRes.costUsd } : {}),
          ...(writerRes.sessionId !== undefined && !healedBrokenWriterSession
            ? { sessionId: writerRes.sessionId }
            : {}),
        },
        {
          releaseReservationIds: writerBudget.takeReservedIds(),
          requirement: {
            id: req.id,
            expectedOwnerId: deps.ownerId,
            ...(healedBrokenWriterSession
              ? {
                  event: {
                    id: randomUUID(),
                    projectId: ctx.project.id,
                    requirementId: req.id,
                    type: 'session.healed',
                    payload: {
                      role: 'writer',
                      modelId: currentWriter.id,
                      staleSessionId: writerSessionId,
                    },
                  },
                }
              : {}),
            patch: writerMarkedDown
              ? { writerModel: null, writerSessionId: null, phase: 'writing' }
              : healPatch ?? { phase: 'writing' },
          },
        },
      );
    }
  } finally {
    writerTicket.dispose();
    writerBudget.release();
  }

  const after = await ctx.observeProject();
  if (!after || !ctx.stillOwns()) return 'blocked';
  if (before.status !== after.status) {
    deps.store.insertEvent({
      id: randomUUID(),
      projectId: ctx.project.id,
      requirementId: req.id,
      type: 'project.status_changed',
      payload: { round: ctx.round },
    });
  }

  const gitDecision = await ctx.approveChanges(
    changedSharedGit(before, after, ctx.ws.branch),
    currentWriter,
    undefined,
    {
      approvalSource: 'tags',
      resumePhase: writerSucceeded ? nextPhaseAfterWrite : 'writing',
      ...(nextSessionId !== undefined ? { writerSessionId: nextSessionId } : {}),
    },
  );
  if (gitDecision === 'blocked') return 'blocked';

  if (!writerSucceeded) {
    if (writerMarkedDown) {
      return 'continue';
    }
    if (healedBrokenWriterSession) {
      deps.onProgress?.(
        `[${req.title}] writer=${currentWriter.id} resumed session failed; retrying once with fresh session`,
      );
      return 'continue';
    }
    const freshReq = deps.store.getRequirement(req.id) ?? req;
    return handleWriterRejection(
      deps.writerSwitchDeps(),
      ctx,
      freshReq,
      currentWriter,
      `Writer execution failed: ${writerRes.text}`,
      normalizeFailureSignature('writer_exec', writerRes.text),
    );
  }

  return 'continue';
}

export async function stepAwaitingUser(
  deps: PhaseRunnerDeps,
  ctx: RequirementRunContext,
  req: Requirement,
): Promise<StepOutcome> {
  if (req.phasePayload.pendingInboxId) {
    const existingItem = deps.store.getInboxItem(req.phasePayload.pendingInboxId);
    if (existingItem && existingItem.status === 'pending') {
      deps.store.releaseRequirementClaim(req.id, 'blocked', deps.ownerId);
      return 'blocked';
    }
    if (
      existingItem &&
      existingItem.status === 'answered' &&
      existingItem.consumedAt === undefined
    ) {
      const applied = await consumeRequirementInboxItem(
        deps.inboxFlowDeps(),
        ctx.project,
        req,
        existingItem,
        {
          online: true,
          onWorkspaceReset: (freshWs) => {
            ctx.ws = freshWs;
            ctx.candidateCache.clear();
          },
        },
      );
      if (!applied.consumed || applied.escalation || applied.stillBlocked) return 'blocked';
      return 'continue';
    }
  }

  const questions = req.phasePayload.pendingQuestions ?? [];
  if (questions.length === 0) {
    const {
      pendingInboxId: _pi,
      waitingKind,
      approvalSource: _as,
      approvalResumePhase: _arp,
      pendingQuestions: _pq,
      questionFrom: _qf,
      resumePhase,
      ...rest
    } = req.phasePayload;
    const defaultResumePhase: RequirementPhase = rest.manualDraft ? 'reviewing' : 'writing';
    const targetPhase: RequirementPhase =
      waitingKind === 'approval'
        ? defaultResumePhase
        : resumePhase &&
            resumePhase !== 'awaiting_user' &&
            resumePhase !== 'blocked' &&
            resumePhase !== 'done'
          ? resumePhase
          : defaultResumePhase;
    const ok = deps.store.transitionRequirement(req.id, deps.ownerId, {
      phase: targetPhase,
      phasePayload: rest,
    });
    return ok ? 'continue' : 'blocked';
  }

  if (!ctx.stillOwns() || !deps.isProjectActive(ctx.project.id) || ctx.runSignal.aborted) {
    deps.store.releaseRequirementClaim(req.id, 'pending', deps.ownerId);
    return 'blocked';
  }
  const [question, ...remaining] = questions;
  const currentWriter = resolveWriterProfile(deps, ctx, req);
  const fromModel =
    req.phasePayload.questionFrom ??
    req.writerModel ??
    currentWriter?.id ??
    ctx.mainProfile?.id ??
    'system';
  const resumeAfterQuestion: RequirementPhase =
    req.phasePayload.resumePhase ?? (req.phasePayload.manualDraft ? 'reviewing' : 'writing');
  const questionItem = deps.inbox.createQuestion({
    projectId: ctx.project.id,
    requirementId: req.id,
    from: fromModel,
    text: question!,
    context: buildTakeoverContext(ctx.ws.path, currentWriter, req.writerSessionId),
    expectedOwnerId: deps.ownerId,
    requirementPayloadPatch: {
      pendingQuestions: remaining,
      ...(remaining.length > 0 && req.phasePayload.questionFrom
        ? { questionFrom: req.phasePayload.questionFrom }
        : {}),
      resumePhase: resumeAfterQuestion,
    },
  });
  deps.notifyReq(req.id);

  const waited = await waitForRequirementInboxReply(deps.inboxFlowDeps(), {
    project: ctx.project,
    reqId: req.id,
    itemId: questionItem.id,
    runSignal: ctx.runSignal,
    stillOwns: ctx.stillOwns,
  });
  return waited.ok ? 'continue' : 'blocked';
}

export async function stepEscapeCheck(
  deps: PhaseRunnerDeps,
  ctx: RequirementRunContext,
  req: Requirement,
): Promise<StepOutcome> {
  const stage = req.phasePayload.escapeStage ?? 'pre_gate';
  const currentWriter =
    resolveWriterProfile(deps, ctx, req) ??
    ctx.allowed.find((p) => p.id === req.writerModel) ??
    null;

  if (stage === 'pre_gate') {
    const candidate = await ctx.prepareIntegratedCandidate();
    if (!candidate) return 'blocked';
    if (req.phasePayload.manualDraft && !candidate.diff) {
      return returnForChanges(deps, req, { feedbackForWriter: '当前工作区相对 ensem/work 没有可送审的改动。' });
    }

    let escapes: string[];
    try {
      escapes = await deps.workspace.findEscapes(ctx.ws, undefined, candidate);
    } catch (err) {
      if (err instanceof WorkspaceStateError) {
        return ctx.blockWithEscalation(
          currentWriter?.id ?? ctx.mainProfile?.id ?? 'system',
          err.message,
          buildTakeoverContext(ctx.ws.path),
        );
      }
      throw err;
    }

    if (escapes.length > 0) {
      const saved = deps.store.transitionRequirement(req.id, deps.ownerId, {
        phasePayload: {
          ...req.phasePayload,
          candidateHeadSha: candidate.headSha,
          candidateBaseSha: candidate.baseSha,
        },
      });
      if (!saved) return 'blocked';

      const decision = await ctx.approveChanges(
        escapes,
        currentWriter,
        req.phasePayload.writerCallId,
        {
          approvalSource: 'pre_gate_escape',
          resumePhase: 'gating',
          ...(req.writerSessionId !== undefined ? { writerSessionId: req.writerSessionId } : {}),
        },
      );
      if (decision === 'blocked') return 'blocked';
      return 'continue';
    }

    const { escapeStage: _es, postGateApproved: _pga, postGateResult: _pgr, ...rest } =
      req.phasePayload;
    const ok = deps.store.transitionRequirement(req.id, deps.ownerId, {
      phase: 'gating',
      phasePayload: {
        ...rest,
        candidateHeadSha: candidate.headSha,
        candidateBaseSha: candidate.baseSha,
      },
    });
    return ok ? 'continue' : 'blocked';
  }

  let approvedPostGateEscapes = Boolean(req.phasePayload.postGateApproved);
  if (!approvedPostGateEscapes) {
    let postGateEscapes: string[];
    try {
      deps.workspace.assertWorktreeIntegrity(ctx.ws);
      postGateEscapes = await deps.workspace.findEscapes(ctx.ws);
    } catch (err) {
      if (err instanceof WorkspaceStateError) {
        return ctx.blockWithEscalation(
          currentWriter?.id ?? ctx.mainProfile?.id ?? 'system',
          err.message,
          buildTakeoverContext(ctx.ws.path),
        );
      }
      throw err;
    }

    if (postGateEscapes.length > 0) {
      const decision = await ctx.approveChanges(
        postGateEscapes,
        currentWriter,
        req.phasePayload.writerCallId,
        {
          approvalSource: 'post_gate_escape',
          resumePhase: 'escape_check',
          ...(req.writerSessionId !== undefined ? { writerSessionId: req.writerSessionId } : {}),
        },
      );
      if (decision === 'blocked') return 'blocked';
      if (decision === 'retry') return 'continue';
      approvedPostGateEscapes = true;
    }
  }

  const latest = deps.store.getRequirement(req.id) ?? req;
  const gateResult = latest.phasePayload.postGateResult ?? { ok: true };
  if (!gateResult.ok) {
    if (latest.phasePayload.writerCallId) {
      deps.store.updateCall(latest.phasePayload.writerCallId, { verdict: 'reject' });
    }
    deps.store.insertEvent({
      id: randomUUID(),
      projectId: ctx.project.id,
      requirementId: req.id,
      type: 'gate.failed',
      payload: { log: gateResult.log ?? '' },
    });
    const feedbackForWriter = `本地验证闸门（setup/checkCommand）未通过：\n${gateResult.log ?? ''}`;
    if (latest.phasePayload.manualDraft) return returnForChanges(deps, latest, { feedbackForWriter });
    const fallbackWriter =
      currentWriter ??
      ctx.allowed.find((p) => deps.canWriteProfile(p)) ??
      ctx.allowed[0]!;
    return handleWriterRejection(
      deps.writerSwitchDeps(),
      ctx,
      latest,
      fallbackWriter,
      feedbackForWriter,
      normalizeFailureSignature('gate', gateResult.log ?? ''),
    );
  }

  let nextHeadSha = latest.phasePayload.candidateHeadSha;
  let nextBaseSha = latest.phasePayload.candidateBaseSha;
  if (approvedPostGateEscapes) {
    const refreshed = await ctx.prepareIntegratedCandidate();
    if (!refreshed) return 'blocked';
    nextHeadSha = refreshed.headSha;
    nextBaseSha = refreshed.baseSha;
  } else {
    let dirtyAfterGate: boolean;
    try {
      dirtyAfterGate = await deps.workspace.hasUncommittedChanges(ctx.ws);
    } catch (err) {
      if (err instanceof WorkspaceStateError) {
        return ctx.blockWithEscalation(
          currentWriter?.id ?? ctx.mainProfile?.id ?? 'system',
          err.message,
          buildTakeoverContext(ctx.ws.path),
        );
      }
      throw err;
    }
    if (dirtyAfterGate) {
      if (latest.phasePayload.writerCallId) {
        deps.store.updateCall(latest.phasePayload.writerCallId, { verdict: 'reject' });
      }
      deps.store.insertEvent({
        id: randomUUID(),
        projectId: ctx.project.id,
        requirementId: req.id,
        type: 'gate.dirty_workspace',
        payload: { candidateHeadSha: latest.phasePayload.candidateHeadSha ?? null },
      });
      const feedbackForWriter =
        '本地验证闸门（setup/checkCommand）虽然退出码为 0，但在工作区留下了未忽略的脏文件或临时产物（uncommitted changes）。请清理产物或将其加入 .gitignore 后重新提交。';
      if (latest.phasePayload.manualDraft) return returnForChanges(deps, latest, { feedbackForWriter });
      const fallbackWriter =
        currentWriter ??
        ctx.allowed.find((p) => deps.canWriteProfile(p)) ??
        ctx.allowed[0]!;
      return handleWriterRejection(
        deps.writerSwitchDeps(),
        ctx,
        latest,
        fallbackWriter,
        feedbackForWriter,
      );
    }
  }

  const {
    escapeStage: _es,
    postGateApproved: _pga,
    postGateResult: _pgr,
    lastFailureSignature: _lfs,
    repeatedFailureCount: _rfc,
    ...rest
  } = latest.phasePayload;
  const ok = deps.store.transitionRequirement(req.id, deps.ownerId, {
    phase: 'reviewing',
    phasePayload: {
      ...rest,
      ...(nextHeadSha !== undefined ? { candidateHeadSha: nextHeadSha } : {}),
      ...(nextBaseSha !== undefined ? { candidateBaseSha: nextBaseSha } : {}),
    },
  });
  return ok ? 'continue' : 'blocked';
}

export async function stepGating(
  deps: PhaseRunnerDeps,
  ctx: RequirementRunContext,
  req: Requirement,
): Promise<StepOutcome> {
  const check = await verifyCheckpointCandidate(
    deps,
    ctx,
    req,
    req.phasePayload.candidateHeadSha,
    req.phasePayload.candidateBaseSha,
  );
  if (!check.ok) return check.outcome;

  const freshProj = deps.store.getProject(ctx.project.id)!;
  const gateRes = await runGate(ctx.ws, freshProj.config, deps.timeoutMs, {
    registerWorkspaceProcess: ctx.registerWorkspaceProcess,
    signal: ctx.runSignal,
    ...(deps.store.dataDir !== undefined ? { dataDir: deps.store.dataDir } : {}),
  });
  if (!ctx.stillOwns()) return 'blocked';
  if (gateRes.aborted || !deps.isProjectActive(ctx.project.id) || ctx.runSignal.aborted) {
    deps.store.releaseRequirementClaim(req.id, 'pending', deps.ownerId);
    return 'blocked';
  }

  const latest = deps.store.getRequirement(req.id) ?? req;
  const ok = deps.store.transitionRequirement(req.id, deps.ownerId, {
    phase: 'escape_check',
    phasePayload: {
      ...latest.phasePayload,
      escapeStage: 'post_gate',
      postGateApproved: false,
      postGateResult: gateRes.ok ? { ok: true } : { ok: false, log: gateRes.log },
    },
  });
  return ok ? 'continue' : 'blocked';
}
