import { randomUUID } from 'node:crypto';
import { SwitchDecisionSchema } from '@ensem/shared';
import type {
  ModelId,
  ModelProfile,
  Project,
  Requirement,
  RequirementPhasePayload,
  ScoreSummary,
  SwitchDecision,
} from '@ensem/shared';
import type { AgentRunner, RunResult } from '../agents/runner.ts';
import type { Availability } from '../models/availability.ts';
import type { Inbox } from '../inbox.ts';
import { selectProjectMain } from './role-selection.ts';
import type { Store } from '../store/repos.ts';
import { WorkspaceStateError } from '../workspace/git.ts';
import type { WorkspaceApi } from '../workspace/git.ts';
import { settleAbortedDispatch, settleNonCurrentDispatch } from './invocation.ts';
import type { BudgetMeta, BudgetScope, RequirementRunContext, StepOutcome } from './invocation.ts';
import { buildTakeoverContext, formatDiffForPrompt } from './prompts.ts';
import { MAX_REJECTIONS, computeRejectionPlan } from './transitions.ts';
import { applyWriterRedo } from './workspace-protection.ts';

export interface WriterSwitchDeps {
  readonly store: Store;
  readonly runner: AgentRunner;
  readonly workspace: WorkspaceApi;
  readonly inbox: Inbox;
  readonly availability: Availability;
  readonly ownerId: string;
  readonly timeoutMs: number;
  readonly historyFn: ((projectId: string) => ScoreSummary) | undefined;
  readonly hasCallBudget: (projectId: string) => boolean;
  readonly isProjectActive: (projectId: string) => boolean;
  readonly canWriteProfile: (profile: ModelProfile) => boolean;
  readonly createBudgetScope: (projectId: string, defaultMeta?: BudgetMeta) => BudgetScope;
  readonly selectWriter: (
    req: Pick<Requirement, 'kind' | 'modelPlan'>,
    project: Project,
    allowed: ModelProfile[],
    history: ScoreSummary,
    exclude?: ModelId[],
  ) => ModelProfile | null;
  readonly getContributors: (req: Requirement) => Set<ModelId>;
}

export function selectReviewWriters(
  deps: WriterSwitchDeps,
  ctx: RequirementRunContext,
  req: Requirement,
  latest: Requirement,
  currentWriter: ModelProfile | null,
  history: ScoreSummary,
  contributors: ReadonlySet<ModelId>,
): { fallbackWriter: ModelProfile; nextWriterId: ModelId | null } {
  const fallbackWriter =
    currentWriter ??
    ctx.allowed.find((p) => p.id === latest.writerModel) ??
    ctx.allowed.find((p) => deps.canWriteProfile(p)) ??
    ctx.allowed[0]!;
  const excluded = new Set<ModelId>([
    ...contributors,
    ...(latest.phasePayload.failedWriters ?? []),
    fallbackWriter.id,
  ]);
  const nextWriter = latest.phasePayload.hasSwitchedWriter
    ? null
    : deps.selectWriter(req, ctx.project, ctx.allowed, history, [...excluded]);
  return { fallbackWriter, nextWriterId: nextWriter?.id ?? null };
}

export async function handleWriterRejection(
  deps: WriterSwitchDeps,
  ctx: RequirementRunContext,
  req: Requirement,
  currentWriter: ModelProfile,
  reason: string,
  failureSignature?: string,
): Promise<StepOutcome> {
  const latest = deps.store.getRequirement(req.id) ?? req;
  const contributors = deps.getContributors(latest);
  const history = deps.historyFn ? deps.historyFn(ctx.project.id) : {};
  const excluded = new Set<ModelId>([
    ...contributors,
    ...(latest.phasePayload.failedWriters ?? []),
    currentWriter.id,
  ]);
  const nextWriter = latest.phasePayload.hasSwitchedWriter
    ? null
    : deps.selectWriter(req, ctx.project, ctx.allowed, history, [...excluded]);

  const plan = computeRejectionPlan({
    req: latest,
    currentWriterId: currentWriter.id,
    reason,
    nextWriterId: nextWriter?.id ?? null,
    contributors,
    ...(failureSignature !== undefined ? { failureSignature } : {}),
  });

  const ok = deps.store.transitionRequirement(req.id, deps.ownerId, plan.patch);
  if (!ok) return 'blocked';

  if (
    plan.kind === 'escalate_repeated_failure' ||
    plan.kind === 'escalate_exhausted' ||
    plan.kind === 'escalate_no_alternative'
  ) {
    return ctx.blockWithEscalation(
      ctx.mainProfile?.id ?? currentWriter.id,
      plan.escalationText,
      buildTakeoverContext(ctx.ws.path, currentWriter, latest.writerSessionId),
    );
  }

  return 'continue';
}

export async function executePendingWriterSwitch(
  deps: WriterSwitchDeps,
  ctx: RequirementRunContext,
  req: Requirement,
): Promise<StepOutcome> {
  const sw = req.phasePayload.pendingWriterSwitch;
  if (!sw) return 'continue';
  if (!ctx.stillOwns()) return 'blocked';
  if (!deps.isProjectActive(ctx.project.id) || ctx.runSignal.aborted) {
    deps.store.releaseRequirementClaim(req.id, 'pending', deps.ownerId);
    return 'blocked';
  }

  if (sw.redo && sw.redo.draftDecision !== 'declined') return finishRedo(deps, ctx, req);

  if (!sw.redo && ctx.mainProfile && !deps.hasCallBudget(ctx.project.id)) {
    const freshProj = deps.store.getProject(ctx.project.id)!;
    return ctx.blockWithEscalation(
      ctx.mainProfile.id,
      `Project call budget (${freshProj.config.callBudget}) reached before deciding writer switch for "${req.title}"`,
      buildTakeoverContext(ctx.ws.path),
      'budget',
    );
  }

  let switchMode: 'CONTINUE' | 'REDO' = 'CONTINUE';
  let switchReason = 'Switching writer after consecutive rejections';
  let currentDiff: string;
  try {
    currentDiff = await deps.workspace.diffOf(ctx.ws, { readOnly: true });
  } catch (err) {
    if (err instanceof WorkspaceStateError) {
      return ctx.blockWithEscalation(
        ctx.mainProfile?.id ?? 'system',
        err.message,
        buildTakeoverContext(ctx.ws.path),
      );
    }
    throw err;
  }

  if (sw.redo?.draftDecision === 'declined') {
    return finishContinue(deps, req, currentDiff, '用户选择保留现有草稿');
  }

  const triedSwitchLeads = new Set<ModelId>();
  while (true) {
    if (!ctx.stillOwns()) return 'blocked';
    if (!deps.isProjectActive(ctx.project.id) || ctx.runSignal.aborted) {
      deps.store.releaseRequirementClaim(req.id, 'pending', deps.ownerId);
      return 'blocked';
    }
    const lead = selectProjectMain(
      deps.store.getProject(ctx.project.id)!,
      ctx.allowed,
      deps.availability,
      triedSwitchLeads,
    );
    if (!lead || triedSwitchLeads.has(lead.id)) {
      break;
    }
    triedSwitchLeads.add(lead.id);

    const switchBudget = deps.createBudgetScope(ctx.project.id, {
      requirementId: req.id,
      modelId: lead.id,
      role: 'main',
      round: 1,
    });
    const switchTicket = ctx.beginDispatch({ phase: 'writing' });
    let switchBudgetExhausted = false;
    let switchRes: RunResult<SwitchDecision>;
    try {
      switchRes = await deps.runner.run({
        profile: lead,
        cwd: ctx.ws.path,
        sandbox: 'read-only',
        timeoutMs: deps.timeoutMs,
        schema: SwitchDecisionSchema,
        signal: switchTicket.signal,
        reserveInvocation: switchBudget.reserve,
        prompt: [
          `开发模型 ${sw.fromWriter} 在需求「${req.title}」上已连续 ${MAX_REJECTIONS} 次被打回，即将换由 ${sw.toWriter} 接手。`,
          `最近打回原因：\n${sw.reason}`,
          `当前工作区改动 Diff：\n${currentDiff ? formatDiffForPrompt(currentDiff) : '(empty)'}`,
          '请决定新模型是 CONTINUE（保留现有工作区改动在其基础上修复）还是 REDO（丢弃工作区彻底重写）。',
        ].join('\n\n'),
      });
      const freshAfterSwitch = deps.store.getRequirement(req.id);
      if (!switchTicket.isCurrent(freshAfterSwitch)) {
        return settleNonCurrentDispatch({
          store: deps.store,
          ownerId: deps.ownerId,
          projectId: ctx.project.id,
          requirementId: req.id,
          role: 'main',
          modelId: lead.id,
          round: ++ctx.round,
          ticket: switchTicket,
          latestReq: freshAfterSwitch,
          result: switchRes,
          takeReservedIds: switchBudget.takeReservedIds,
        });
      }
      if (switchRes.error === 'aborted') {
        return settleAbortedDispatch({
          store: deps.store,
          ownerId: deps.ownerId,
          projectId: ctx.project.id,
          requirementId: req.id,
          role: 'main',
          modelId: lead.id,
          round: ++ctx.round,
          result: switchRes,
          takeReservedIds: switchBudget.takeReservedIds,
        });
      }
      if (switchRes.error === 'budget_exhausted' && (switchRes.invocations ?? 0) === 0) {
        switchBudgetExhausted = true;
      } else {
        deps.store.insertCall(
          {
            id: randomUUID(),
            projectId: ctx.project.id,
            requirementId: req.id,
            modelId: lead.id,
            role: 'main',
            round: ++ctx.round,
            durationMs: switchRes.durationMs,
            invocations: switchRes.invocations ?? 1,
            ...(switchRes.costUsd !== undefined ? { costUsd: switchRes.costUsd } : {}),
            ...(switchRes.sessionId !== undefined ? { sessionId: switchRes.sessionId } : {}),
          },
          { releaseReservationIds: switchBudget.takeReservedIds() },
        );
        if (switchRes.ok && switchRes.json) {
          switchMode = switchRes.json.decision;
          switchReason = switchRes.json.reason;
          break;
        }
      }
    } finally {
      switchTicket.dispose();
      switchBudget.release();
    }
    if (switchBudgetExhausted) {
      const freshProj = deps.store.getProject(ctx.project.id)!;
      return ctx.blockWithEscalation(
        lead.id,
        `Project call budget (${freshProj.config.callBudget}) reached before deciding writer switch for "${req.title}"`,
        buildTakeoverContext(ctx.ws.path),
        'budget',
      );
    }
    ctx.markDownIfChannelError(lead.id, switchRes.error, switchRes.retryAfterMs, switchRes.resetAt);
    if (!deps.hasCallBudget(ctx.project.id)) {
      const freshProj = deps.store.getProject(ctx.project.id)!;
      return ctx.blockWithEscalation(
        lead.id,
        `Project call budget (${freshProj.config.callBudget}) reached before deciding writer switch for "${req.title}"`,
        buildTakeoverContext(ctx.ws.path),
        'budget',
      );
    }
  }

  if (!ctx.stillOwns()) return 'blocked';
  if (!deps.isProjectActive(ctx.project.id) || ctx.runSignal.aborted) {
    deps.store.releaseRequirementClaim(req.id, 'pending', deps.ownerId);
    return 'blocked';
  }

  if (switchMode === 'REDO') {
    const latest = deps.store.getRequirement(req.id);
    if (!latest || latest.phasePayload.pendingWriterSwitch?.toWriter !== sw.toWriter) return 'blocked';
    const ok = deps.store.transitionRequirement(req.id, deps.ownerId, {
      phasePayload: { ...latest.phasePayload, pendingWriterSwitch: { ...sw, redo: { reason: switchReason } } },
    });
    const persisted = ok ? deps.store.getRequirement(req.id) : undefined;
    return persisted ? finishRedo(deps, ctx, persisted) : 'blocked';
  }

  return finishContinue(deps, req, currentDiff, switchReason);
}

async function finishRedo(deps: WriterSwitchDeps, ctx: RequirementRunContext, req: Requirement): Promise<StepOutcome> {
  const ws = await applyWriterRedo(deps, ctx.project, req, deps.ownerId, { online: true, workspacePath: ctx.ws.path });
  if (!ws || !ctx.stillOwns()) return 'blocked';
  ctx.ws = ws;
  ctx.candidateCache.clear();
  return 'continue';
}

function finishContinue(deps: WriterSwitchDeps, req: Requirement, currentDiff: string, switchReason: string): StepOutcome {
  const postSwitch = deps.store.getRequirement(req.id) ?? req;
  const sw = postSwitch.phasePayload.pendingWriterSwitch;
  if (!sw) return 'blocked';
  const contributors = deps.getContributors(postSwitch);
  contributors.add(sw.fromWriter);
  const nextPayload: RequirementPhasePayload = {
    consecutiveRejections: 0,
    hasSwitchedWriter: true,
    contributors: [...contributors],
    failedWriters: [...new Set([...(postSwitch.phasePayload.failedWriters ?? []), sw.fromWriter])],
    ...(postSwitch.phasePayload.interruptNotes?.length
      ? { interruptNotes: postSwitch.phasePayload.interruptNotes }
      : {}),
    feedbackForWriter: sw.reason,
    carryOverDiffContext: [
      `你正在接手前任模型（${sw.fromWriter}）留下的工作区（主控决策 CONTINUE：${switchReason}）。`,
      `当前工作区已有 Diff：\n${currentDiff ? formatDiffForPrompt(currentDiff) : '(empty)'}`,
    ].join('\n\n'),
  };
  const ok = deps.store.transitionRequirement(req.id, deps.ownerId, {
    writerModel: sw.toWriter,
    writerSessionId: null,
    approvedCommit: null,
    criticApprovedCommit: null,
    phase: 'writing',
    phasePayload: nextPayload,
  });
  return ok ? 'continue' : 'blocked';
}
