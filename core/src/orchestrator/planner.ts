import { randomUUID } from 'node:crypto';
import { RequirementSplitSchema } from '@ensem/shared';
import type { DiscussionQaEntry, ModelProfile, Requirement } from '@ensem/shared';
import type { AgentRunner, RunRequest, RunResult } from '../agents/runner.ts';
import type { Availability } from '../models/availability.ts';
import { isDeepReviewModel } from '../models/select.ts';
import type { Store } from '../store/repos.ts';

const DEFAULT_PLANNER_TIMEOUT_MS = 180_000;

export interface PlanRequirementsArgs {
  projectId: string;
  projectDir: string;
  plan: string;
  qaHistory?: ReadonlyArray<DiscussionQaEntry>;
  delegationId?: string;
  expectedDelegationOwnerId?: string;
  keepStrictCritic?: boolean;
  main: ModelProfile;
  allowedProfiles?: readonly ModelProfile[];
  runner: AgentRunner;
  store: Store;
  availability: Availability;
  timeoutMs?: number;
  signal?: AbortSignal;
  reserveInvocation?: NonNullable<RunRequest<unknown>['reserveInvocation']>;
  takeReservedIds?: () => string[];
}

export interface PlanRequirementsOutcome {
  ok: boolean;
  requirements: Requirement[];
  callResult: RunResult<unknown>;
}

export async function splitPlanIntoRequirements(
  args: PlanRequirementsArgs,
): Promise<PlanRequirementsOutcome> {
  const catalog = args.allowedProfiles?.map(p => ({
    id: p.id, channel: p.channel, model: p.model, reasoningEffort: p.reasoningEffort,
    strengths: p.strengths, costTier: p.costTier, speedTier: p.speedTier,
    deepReview: isDeepReviewModel(p.model, p.reasoningEffort), canWrite: args.runner.canWrite?.(p.channel) ?? true,
  })) ?? args.store.getProject(args.projectId)?.allowedModels;
  const res = await args.runner.run({
    profile: args.main,
    cwd: args.projectDir,
    sandbox: 'read-only',
    timeoutMs: args.timeoutMs ?? DEFAULT_PLANNER_TIMEOUT_MS,
    schema: RequirementSplitSchema,
    prompt: [
      '请将以下已定稿的技术方案拆分为按顺序串行执行的小需求列表（requirements）。',
      '每个子需求必须职责单一、可独立通过测试验证，并填写：',
      '- title：简短标题',
      '- detail：具体实现说明与涉及模块',
      '- kind：从 code | design | refactor | test | docs | research | chore 中选最匹配的一项',
      '- acceptance：至少 1 条可观察、可由审阅者逐条核对的验收条件',
      '- highRisk：若涉及安全鉴权、数据迁移、外部边界等高风险改动填 true，常规改动填 false',
      '- targetFiles：本子需求直接涉及修改或新增的相对文件路径列表（无明确路径填 []）',
      '- relatedTests：本子需求应新增或运行的测试文件路径列表（无明确路径填 []）',
      '- constraints：本子需求必须遵守的接口契约、兼容性或边界约束列表（无则填 []）',
      '拆单前请自检跨子任务共享的文件路径、导出符号名与测试路径保持前后一致。',
      '可为子需求指定 modelPlan，writers 和 reviewers 分别按首选、备用排列档案 ID。只用本项目允许的档案，写手和审阅员应使用不同的底层模型。',
      '按任务复杂度和失误代价选档。边界清晰、结果可自动核验的步骤优先快速档（speedTier 越高越快），常规实现、排查和审阅优先有对应专长的均衡档。高风险、跨模块依赖、长链推理或审阅多次仍不确定时，再选深度档。',
      '在可选档案中选足以完成该任务的推理档位。计划应给出目标、相关文件、约束和可核验的验收条件。可用预算和模型许可内，为写审安排符合能力要求的异构备用。',
      '本项目允许的档案：' + JSON.stringify(catalog),
      '',
      '定稿方案：',
      args.plan,
      ...(args.qaHistory && args.qaHistory.length > 0
        ? [
            '',
            '用户已确认的决策答复（拆出的子需求与验收条件必须兑现以下全部决定）：',
            ...args.qaHistory.map(
              (qa, idx) => `${idx + 1}. 问：${qa.question}\n   答：${qa.answer}`,
            ),
          ]
        : []),
    ].join('\n'),
    ...(args.signal !== undefined ? { signal: args.signal } : {}),
    ...(args.reserveInvocation !== undefined ? { reserveInvocation: args.reserveInvocation } : {}),
  });

  if (
    (res.error === 'budget_exhausted' || res.error === 'aborted') &&
    (res.invocations ?? 0) === 0
  ) {
    return { ok: false, requirements: [], callResult: res };
  }

  const callRecordInput = {
    id: randomUUID(),
    projectId: args.projectId,
    requirementId: null,
    modelId: args.main.id,
    role: 'main' as const,
    round: 1,
    durationMs: res.durationMs,
    invocations: res.invocations ?? 1,
    ...(res.error === 'aborted' ? { verdict: 'interrupted' as const } : {}),
    ...(res.costUsd !== undefined ? { costUsd: res.costUsd } : {}),
    ...(res.sessionId !== undefined ? { sessionId: res.sessionId } : {}),
  };
  const releaseIds = args.takeReservedIds ? args.takeReservedIds() : undefined;

  if (!res.ok || !res.json) {
    args.store.insertCall(
      callRecordInput,
      ...(releaseIds ? [{ releaseReservationIds: releaseIds }] : []),
    );
    args.availability.recordError(args.main.id, res.error, res.retryAfterMs, res.resetAt);
    return { ok: false, requirements: [], callResult: res };
  }

  const items = res.json.requirements;
  if (items.length === 0) {
    args.store.insertCall(
      callRecordInput,
      ...(releaseIds ? [{ releaseReservationIds: releaseIds }] : []),
    );
    return { ok: true, requirements: [], callResult: res };
  }

  // 在单个 SQLite 事务中原子写入拆单调用记录、整批子需求（按 delegationId + splitIndex 去重）并清除待拆委托。
  const created = args.store.commitRequirementSplit({
    projectId: args.projectId,
    call: callRecordInput,
    ...(releaseIds ? { releaseReservationIds: releaseIds } : {}),
    ...(args.delegationId !== undefined ? { delegationId: args.delegationId } : {}),
    ...(args.expectedDelegationOwnerId !== undefined
      ? { expectedDelegationOwnerId: args.expectedDelegationOwnerId }
      : {}),
    ...(args.keepStrictCritic !== undefined ? { keepStrictCritic: args.keepStrictCritic } : {}),
    items: items.map((item) => ({
      title: item.title,
      detail: item.detail,
      kind: item.kind,
      acceptance: item.acceptance,
      targetFiles: item.targetFiles,
      relatedTests: item.relatedTests,
      constraints: item.constraints,
      highRisk: item.highRisk,
      ...('modelPlan' in item ? { modelPlan: item.modelPlan } : {}),
    })),
  });

  if (!created.length) {
    return { ok: false, requirements: [], callResult: { ...res, ok: false, error: 'schema_invalid',
      text: 'Assignment contains an ineligible model for the current project.' } };
  }
  return { ok: true, requirements: created, callResult: res };
}
