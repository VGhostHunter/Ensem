import { randomUUID } from 'node:crypto';
import { CriticDecisionSchema, CriticReportSchema } from '@ensem/shared';
import type {
  CriticDecision,
  CriticReport,
  DiffRiskSignal,
  ModelId,
  ModelProfile,
  Objection,
  Requirement,
  ScoreSummary,
} from '@ensem/shared';
import type { AgentRunner, RunRequest, RunResult } from '../agents/runner.ts';
import type { Availability } from '../models/availability.ts';
import { pickCritic } from '../models/select.ts';
import { selectProjectMain } from './role-selection.ts';
import type { Store } from '../store/repos.ts';
import type { Workspace } from '../workspace/git.ts';
import {
  classifyCallFailure,
  isReviewerConflicted,
  settleNonCurrentDispatch,
} from './invocation.ts';
import type {
  BudgetMeta,
  BudgetScope,
  CriticHookResult,
  InspectionFailureKind,
  RequirementRunContext,
} from './invocation.ts';
import { buildCriticPrompt } from './prompts.ts';

const DEFAULT_CRITIC_TIMEOUT_MS = 120_000;

export interface RunCriticOptions {
  stage: 'plan' | 'requirement';
  subject: string;
  author: ModelId | readonly ModelId[];
  /** 调用方已选定挑刺员时直接复用（如 stepCritic 绑定候选围栏后），否则内部按 pickCritic 选模。 */
  profile?: ModelProfile;
  reviewers?: readonly ModelId[];
  reviewersActualModels?: readonly string[];
  history?: ScoreSummary;
  acceptance?: readonly string[];
  riskSignals?: readonly DiffRiskSignal[];
  clarifications?: readonly string[];
  allowed: ModelProfile[];
  runner: AgentRunner;
  rng: () => number;
  cwd: string;
  availability: Availability;
  allKnownProfiles?: readonly ModelProfile[];
  extraActualModels?: readonly string[];
  timeoutMs?: number;
  signal?: AbortSignal;
  reserveInvocation?: NonNullable<RunRequest<unknown>['reserveInvocation']>;
  registerWorkspaceProcess?: (pgid: number) => void;
}

export interface RunCriticOutcome {
  critic: ModelId | null;
  objections: Objection[];
  nonBlockingNotes: string[];
  failureKind?: InspectionFailureKind;
  /** 仅在真正输出不合 schema（failureKind === 'invalid_output'）时为 true。 */
  invalidOutput?: boolean;
  result?: RunResult<CriticReport>;
}

export async function runCritic(o: RunCriticOptions): Promise<RunCriticOutcome> {
  const picked =
    o.profile ??
    pickCritic(
      o.author,
      o.allowed,
      o.rng,
      o.availability,
      Date.now(),
      o.allKnownProfiles,
      o.extraActualModels,
      {
        ...(o.reviewers !== undefined ? { preferExclude: o.reviewers } : {}),
        ...(o.reviewersActualModels !== undefined
          ? { preferExcludeActualModels: o.reviewersActualModels }
          : {}),
        ...(o.history !== undefined ? { history: o.history } : {}),
      },
    );
  if (!picked) {
    return { critic: null, objections: [], nonBlockingNotes: [] };
  }

  const res = await o.runner.run({
    profile: picked,
    cwd: o.cwd,
    sandbox: 'read-only',
    timeoutMs: o.timeoutMs ?? DEFAULT_CRITIC_TIMEOUT_MS,
    schema: CriticReportSchema,
    prompt: buildCriticPrompt({
      stage: o.stage,
      subject: o.subject,
      ...(o.acceptance !== undefined ? { acceptance: o.acceptance } : {}),
      ...(o.riskSignals !== undefined ? { riskSignals: o.riskSignals } : {}),
      ...(o.clarifications !== undefined ? { clarifications: o.clarifications } : {}),
    }),
    ...(o.signal !== undefined ? { signal: o.signal } : {}),
    ...(o.reserveInvocation !== undefined ? { reserveInvocation: o.reserveInvocation } : {}),
    ...(o.registerWorkspaceProcess !== undefined
      ? { registerWorkspaceProcess: o.registerWorkspaceProcess }
      : {}),
  });

  if (!res.ok || !res.json) {
    const failureKind = classifyCallFailure(res);
    o.availability.recordError(picked.id, res.error, res.retryAfterMs, res.resetAt);
    return {
      critic: picked.id,
      objections: [],
      nonBlockingNotes: [],
      failureKind,
      ...(failureKind === 'invalid_output' ? { invalidOutput: true } : {}),
      result: res,
    };
  }

  return {
    critic: picked.id,
    objections: res.json.objections,
    nonBlockingNotes: res.json.nonBlockingNotes,
    result: res,
  };
}

export interface DecideOnObjectionsOptions {
  main: ModelProfile;
  objections: Objection[];
  runner: AgentRunner;
  cwd: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  reserveInvocation?: NonNullable<RunRequest<unknown>['reserveInvocation']>;
  registerWorkspaceProcess?: (pgid: number) => void;
}

export interface DecideOutcome {
  ok: boolean;
  decision: 'ignore' | 'amend' | 'interrupt';
  reason: string;
  result?: RunResult<CriticDecision>;
}

export async function decideOnObjections(o: DecideOnObjectionsOptions): Promise<DecideOutcome> {
  if (o.objections.length === 0) {
    return { ok: true, decision: 'ignore', reason: 'No objections raised' };
  }

  const formatted = o.objections
    .map((obj, idx) => `${idx + 1}. [${obj.severity}] ${obj.text}`)
    .join('\n');

  const res = await o.runner.run({
    profile: o.main,
    cwd: o.cwd,
    sandbox: 'read-only',
    timeoutMs: o.timeoutMs ?? DEFAULT_CRITIC_TIMEOUT_MS,
    schema: CriticDecisionSchema,
    prompt: [
      '挑刺 agent 提出了以下实质异议，请作为项目负责人判断处理方式：',
      '- ignore：误报或当前阶段无需改动，直接放行合并',
      '- amend：异议合理，让开发 agent 在当前需求内补充修正一次（不计打回）',
      '- interrupt：发现根本性方向错误，暂停项目并升级交由用户定夺',
      '',
      formatted,
    ].join('\n'),
    ...(o.signal !== undefined ? { signal: o.signal } : {}),
    ...(o.reserveInvocation !== undefined ? { reserveInvocation: o.reserveInvocation } : {}),
    ...(o.registerWorkspaceProcess !== undefined
      ? { registerWorkspaceProcess: o.registerWorkspaceProcess }
      : {}),
  });

  if (!res.ok || !res.json) {
    const hasHigh = o.objections.some((obj) => obj.severity === 'high');
    return {
      ok: false,
      decision: hasHigh ? 'interrupt' : 'ignore',
      reason: `Main decision call failed: ${res.text}`,
      result: res,
    };
  }

  return {
    ok: true,
    decision: res.json.decision,
    reason: res.json.reason,
    result: res,
  };
}

export interface BuiltinCriticDeps {
  readonly store: Store;
  readonly ownerId: string;
  readonly runner: AgentRunner;
  readonly availability: Availability;
  readonly profiles: readonly ModelProfile[];
  readonly timeoutMs: number;
  readonly hasCallBudget: (projectId: string) => boolean;
  readonly createBudgetScope: (projectId: string, defaultMeta?: BudgetMeta) => BudgetScope;
}

export type BuiltinCriticOutcome =
  | CriticHookResult
  | { action: 'unavailable' | 'budget_exhausted' | 'aborted' | 'superseded'; reason: string };

export async function adjudicateCriticObjections(
  deps: BuiltinCriticDeps,
  args: {
    projectId: string;
    req: Requirement;
    ws: Workspace;
    candidateHeadSha: string;
    objections: Objection[];
    contributors: readonly ModelId[];
    contributorActualModels?: readonly string[];
    allowed: ModelProfile[];
    beginDispatch: RequirementRunContext['beginDispatch'];
    registerWorkspaceProcess?: (pgid: number) => void;
    roundRef: () => number;
  },
): Promise<BuiltinCriticOutcome> {
  if (args.objections.length === 0) {
    return { action: 'ignore' };
  }

  const bulletList = args.objections.map((o) => `- [${o.severity}] ${o.text}`).join('\n');
  const hasHigh = args.objections.some((o) => o.severity === 'high');

  const project = deps.store.getProject(args.projectId)!;
  const contributorSet = new Set<ModelId>(args.contributors);
  const excludedJudges = new Set<ModelId>(
    deps.profiles
      .filter((p) =>
        isReviewerConflicted(p, contributorSet, deps.profiles, args.contributorActualModels),
      )
      .map((p) => p.id),
  );

  while (true) {
    if (!deps.hasCallBudget(args.projectId)) {
      const freshProj = deps.store.getProject(args.projectId)!;
      return hasHigh
        ? {
            action: 'budget_exhausted',
            reason: `Project call budget (${freshProj.config.callBudget}) reached with unresolved high-severity critic objections:\n${bulletList}`,
          }
        : { action: 'amend', amendInstructions: `挑刺建议修正：\n${bulletList}` };
    }

    const lead = selectProjectMain(project, args.allowed, deps.availability, excludedJudges);
    if (!lead || excludedJudges.has(lead.id)) {
      return hasHigh
        ? {
            action: 'interrupt',
            reason: `Unable to adjudicate high-severity critic objections (all non-author main models failed):\n${bulletList}`,
          }
        : { action: 'ignore', reason: 'Low-severity objections skipped after main failure' };
    }
    excludedJudges.add(lead.id);

    const round = args.roundRef();
    const judgeBudget = deps.createBudgetScope(args.projectId, {
      requirementId: args.req.id,
      modelId: lead.id,
      role: 'main',
      round,
    });
    const judgeTicket = args.beginDispatch({
      phase: 'critic',
      candidateHeadSha: args.candidateHeadSha,
    });
    let decision: DecideOutcome;
    try {
      decision = await decideOnObjections({
        main: lead,
        objections: args.objections,
        runner: deps.runner,
        cwd: args.ws.path,
        timeoutMs: deps.timeoutMs,
        signal: judgeTicket.signal,
        reserveInvocation: judgeBudget.reserve,
        ...(args.registerWorkspaceProcess !== undefined
          ? { registerWorkspaceProcess: args.registerWorkspaceProcess }
          : {}),
      });

      const freshAfterJudge = deps.store.getRequirement(args.req.id);
      if (!judgeTicket.isCurrent(freshAfterJudge)) {
        settleNonCurrentDispatch({
          store: deps.store,
          ownerId: deps.ownerId,
          projectId: args.projectId,
          requirementId: args.req.id,
          role: 'main',
          modelId: lead.id,
          round,
          ticket: judgeTicket,
          latestReq: freshAfterJudge,
          result: decision.result,
          takeReservedIds: judgeBudget.takeReservedIds,
        });
        return { action: 'superseded', reason: 'Critic adjudication superseded' };
      }

      if (
        decision.result &&
        ((decision.result.error !== 'budget_exhausted' && decision.result.error !== 'aborted') ||
          (decision.result.invocations ?? 0) > 0)
      ) {
        deps.store.insertCall(
          {
            id: randomUUID(),
            projectId: args.projectId,
            requirementId: args.req.id,
            modelId: lead.id,
            role: 'main',
            round,
            ...(decision.result.error === 'aborted' ? { verdict: 'interrupted' as const } : {}),
            durationMs: decision.result.durationMs,
            invocations: decision.result.invocations ?? 1,
            ...(decision.result.costUsd !== undefined ? { costUsd: decision.result.costUsd } : {}),
            ...(decision.result.sessionId !== undefined
              ? { sessionId: decision.result.sessionId }
              : {}),
          },
          { releaseReservationIds: judgeBudget.takeReservedIds() },
        );
      }
    } finally {
      judgeTicket.dispose();
      judgeBudget.release();
    }

    if (decision.result?.error === 'aborted') {
      return { action: 'aborted', reason: 'Critic decision aborted' };
    }

    if (decision.result?.error === 'budget_exhausted') {
      const freshProj = deps.store.getProject(args.projectId)!;
      return hasHigh
        ? {
            action: 'budget_exhausted',
            reason: `Project call budget (${freshProj.config.callBudget}) reached with unresolved high-severity critic objections:\n${bulletList}`,
          }
        : { action: 'amend', amendInstructions: `挑刺建议修正：\n${bulletList}` };
    }

    if (!decision.ok) {
      deps.availability.recordError(
        lead.id,
        decision.result?.error,
        decision.result?.retryAfterMs,
        decision.result?.resetAt,
      );
      continue;
    }

    if (decision.decision === 'amend') {
      return {
        action: 'amend',
        reason: decision.reason,
        amendInstructions: `挑刺员指出以下风险（主控判定需修正：${decision.reason}）：\n${bulletList}`,
      };
    }

    if (decision.decision === 'interrupt') {
      return { action: 'interrupt', reason: decision.reason };
    }

    return { action: 'ignore', reason: decision.reason };
  }
}
