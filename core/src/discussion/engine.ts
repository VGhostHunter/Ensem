import type { ZodType } from 'zod';
import {
  DiscussionProposalSchema,
  DraftReviewSchema,
  MainDraftSchema,
  MainSynthesisSchema,
} from '@ensem/shared';
import type { DiscussionQaEntry, DiscussionStep, ModelId, ModelProfile } from '@ensem/shared';
import type { AgentRunner, InvocationLease, RunErrorKind, RunRequest, RunResult } from '../agents/runner.ts';
import type { Availability } from '../models/availability.ts';
import { runReviewConvergence } from './convergence.ts';

export const DEFAULT_MAX_CRITIQUE_ROUNDS = 2;
const DEFAULT_DISCUSSION_TIMEOUT_MS = 180_000;

export class BudgetExhaustedError extends Error {
  constructor(message = 'Project call budget reached during discussion') {
    super(message);
    this.name = 'BudgetExhaustedError';
  }
}

export class DiscussionAbortedError extends Error {
  constructor(message = 'Discussion aborted or project paused') {
    super(message);
    this.name = 'DiscussionAbortedError';
  }
}

class LeadUnavailableError extends Error {}

type DiscussionStage =
  | 'solo'
  | 'proposal'
  | 'draft'
  | 'vote'
  | 'revise'
  | 'final'
  | 'apply-final-answers';

function stepKey(stage: DiscussionStage, round: number, modelId: ModelId): string {
  return JSON.stringify([stage, round, modelId]);
}

export interface CallBudgetHandle {
  reserve: NonNullable<RunRequest<unknown>['reserveInvocation']>;
  takeReservedIds: () => string[];
  release: () => void;
}

export interface DiscussionCallEvent {
  modelId: ModelId;
  role: 'discussant' | 'main';
  round: number;
  result: RunResult<unknown>;
  reservationIds?: string[];
  checkpoint?: { key: string; step: DiscussionStep };
}

export interface RunDiscussionOptions {
  topic: string;
  projectDir: string;
  main: ModelProfile;
  participants: ModelProfile[];
  mainCandidates?: ModelProfile[];
  participantBackups?: ModelProfile[];
  runner: AgentRunner;
  ask: (q: string, from: ModelId) => Promise<string>;
  maxCritiqueRounds?: number;
  timeoutMs?: number;
  availability?: Availability;
  canInvoke?: () => boolean;
  reserveInvocation?: (meta?: {
    modelId?: ModelId;
    actualModel?: string;
    channel?: ModelProfile['channel'];
    role?: 'discussant' | 'main';
    round?: number;
  }) => boolean | InvocationLease;
  createCallBudget?: (meta: {
    modelId: ModelId;
    role: 'discussant' | 'main';
    round: number;
  }) => CallBudgetHandle;
  initialQa?: ReadonlyArray<DiscussionQaEntry>;
  completedSteps?: Readonly<Record<string, DiscussionStep>>;
  onCall?: (ev: DiscussionCallEvent) => void;
  signal?: AbortSignal;
  shouldStop?: () => boolean;
}

export interface DiscussionResult {
  plan: string;
  rounds: number;
  consensus: boolean;
  dissent: string[];
  effectiveMainId: ModelId;
}

function recordAvailabilityIfDown(
  availability: Availability | undefined,
  modelId: ModelId,
  error: RunErrorKind | undefined,
  retryAfterMs?: number,
  resetAt?: number,
): boolean {
  return availability ? availability.recordError(modelId, error, retryAfterMs, resetAt) : false;
}

function formatQaPairs(pairs: ReadonlyArray<{ question: string; answer: string }>): string {
  if (pairs.length === 0) return '';
  return [
    '用户已确认的决策答复：',
    ...pairs.map((qa, idx) => `${idx + 1}. 问：${qa.question}\n   答：${qa.answer}`),
  ].join('\n');
}

function unwrapBatchResults<T>(settled: ReadonlyArray<PromiseSettledResult<T>>): T[] {
  let abortErr: unknown;
  let budgetErr: unknown;
  let otherErr: unknown;

  for (const item of settled) {
    if (item.status === 'rejected') {
      if (item.reason instanceof DiscussionAbortedError && abortErr === undefined) {
        abortErr = item.reason;
      } else if (item.reason instanceof BudgetExhaustedError && budgetErr === undefined) {
        budgetErr = item.reason;
      } else if (otherErr === undefined) {
        otherErr = item.reason;
      }
    }
  }

  if (abortErr !== undefined) throw abortErr;
  if (budgetErr !== undefined) throw budgetErr;
  if (otherErr !== undefined) throw otherErr;

  return settled.map((item) => (item as PromiseFulfilledResult<T>).value);
}

export async function runDiscussion(o: RunDiscussionOptions): Promise<DiscussionResult> {
  const maxCritiqueRounds = o.maxCritiqueRounds ?? DEFAULT_MAX_CRITIQUE_ROUNDS;
  const timeoutMs = o.timeoutMs ?? DEFAULT_DISCUSSION_TIMEOUT_MS;
  const sessionIds = new Map<ModelId, string>();
  const mainSessionIds = new Map<ModelId, string>();
  const answeredByNorm = new Map<string, string>();
  const qaHistory: DiscussionQaEntry[] = [];

  for (const entry of o.initialQa ?? []) {
    const q = entry.question.trim();
    if (!q) continue;
    const norm = q.toLowerCase();
    const prevIdx = qaHistory.findIndex((it) => it.question.trim().toLowerCase() === norm);
    if (prevIdx >= 0) {
      qaHistory[prevIdx] = { question: q, answer: entry.answer };
    } else {
      qaHistory.push({ question: q, answer: entry.answer });
    }
    answeredByNorm.set(norm, entry.answer);
  }

  const allCandidates: ModelProfile[] = [
    o.main,
    ...(o.mainCandidates ?? o.participants).filter((p) => p.id !== o.main.id),
  ];
  let currentMain: ModelProfile = o.main;

  const ensureActive = (): void => {
    if (o.signal?.aborted || o.shouldStop?.()) {
      throw new DiscussionAbortedError();
    }
  };

  const steps = { ...o.completedSteps };
  const runStep = async <T>(
    stage: DiscussionStage,
    round: number,
    role: DiscussionCallEvent['role'],
    req: RunRequest<T> & { schema: ZodType<T> },
    canSkipFailure = true,
  ): Promise<RunResult<T>> => {
    ensureActive();
    const modelId = req.profile.id;
    const key = stepKey(stage, round, modelId);
    const saved = steps[key];
    if (saved) {
      const data = req.schema.safeParse(saved.json);
      if (data.success || (saved.skipped && canSkipFailure)) {
        return {
          ok: data.success,
          text: '',
          durationMs: 0,
          exitCode: data.success ? 0 : null,
          ...(data.success ? { json: data.data } : {}),
          ...(saved.sessionId ? { sessionId: saved.sessionId } : {}),
        };
      }
    }

    if (o.canInvoke && !o.canInvoke()) throw new BudgetExhaustedError();

    const callBudget = o.createCallBudget?.({ modelId, role, round });
    try {
      const reserveFn: RunRequest<T>['reserveInvocation'] = callBudget
        ? callBudget.reserve
        : o.reserveInvocation
          ? meta => o.reserveInvocation!({ ...meta, modelId, role, round })
          : undefined;

      const result = await o.runner.run({
        ...req,
        ...(o.signal !== undefined ? { signal: o.signal } : {}),
        ...(reserveFn ? { reserveInvocation: reserveFn } : {}),
      });
      if (result.error === 'aborted') throw new DiscussionAbortedError();
      if (result.error === 'budget_exhausted' && !result.invocations) {
        throw new BudgetExhaustedError();
      }

      const save = result.ok || canSkipFailure;
      const step: DiscussionStep = {
        ...(result.ok ? { json: result.json } : { skipped: true }),
        ...(result.sessionId ? { sessionId: result.sessionId } : {}),
        ...(stage === 'final' || stage === 'solo'
          ? { knownQuestions: [...answeredByNorm.keys()] }
          : {}),
      };
      if (save) steps[key] = step;
      const reservationIds = callBudget?.takeReservedIds();
      o.onCall?.({
        modelId,
        role,
        round,
        result,
        ...(reservationIds !== undefined ? { reservationIds } : {}),
        ...(save ? { checkpoint: { key, step } } : {}),
      });
      return result;
    } finally {
      callBudget?.release();
    }
  };

  const runMainStep = async <T>(args: {
    stage: DiscussionStage;
    round: number;
    schema: ZodType<T>;
    buildPrompt: (lead: ModelProfile, isResume: boolean) => string;
  }): Promise<T> => {
    const savedLead = allCandidates.find(
      (p) => steps[stepKey(args.stage, args.round, p.id)]?.json !== undefined,
    );
    if (savedLead) currentMain = savedLead;
    const tried = new Set<ModelId>();
    let lastErrorText = 'No available main model';

    while (true) {
      if (!savedLead && o.availability && !o.availability.isUp(currentMain.id)) {
        const next = allCandidates.find(
          (p) => !tried.has(p.id) && o.availability!.isUp(p.id),
        );
        if (!next) {
          throw new LeadUnavailableError(
            `Main agent failed (all candidates unavailable): ${lastErrorText}`,
          );
        }
        currentMain = next;
      }

      tried.add(currentMain.id);
      const prevMainSess = mainSessionIds.get(currentMain.id);
      const hasFallback = allCandidates.some(
        (p) => !tried.has(p.id) && (!o.availability || o.availability.isUp(p.id)),
      );
      const res = await runStep(
        args.stage,
        args.round,
        'main',
        {
          profile: currentMain,
          cwd: o.projectDir,
          sandbox: 'read-only',
          timeoutMs,
          schema: args.schema,
          prompt: args.buildPrompt(currentMain, prevMainSess !== undefined),
          ...(prevMainSess !== undefined ? { resumeSessionId: prevMainSess } : {}),
        },
        hasFallback,
      );

      if (res.ok && res.json !== undefined) {
        if (res.sessionId) {
          mainSessionIds.set(currentMain.id, res.sessionId);
        }
        return res.json;
      }

      if (o.canInvoke && !o.canInvoke()) {
        throw new BudgetExhaustedError();
      }

      lastErrorText = res.text;
      recordAvailabilityIfDown(o.availability, currentMain.id, res.error, res.retryAfterMs, res.resetAt);
      const fallback = allCandidates.find(p => !tried.has(p.id) && (!o.availability || o.availability.isUp(p.id)));
      if (!fallback || tried.has(fallback.id)) {
        throw new LeadUnavailableError(`Main agent failed: ${lastErrorText}`);
      }
      currentMain = fallback;
    }
  };

  const askDeduped = async (questions: readonly string[], from: ModelId) => {
    const newlyAnswered: DiscussionQaEntry[] = [];
    for (const rawQ of questions) {
      ensureActive();
      const q = rawQ.trim();
      if (!q) continue;
      const norm = q.toLowerCase();
      if (answeredByNorm.has(norm)) {
        continue;
      }
      const ans = await o.ask(q, from);
      ensureActive();
      answeredByNorm.set(norm, ans);
      const pair = { question: q, answer: ans };
      qaHistory.push(pair);
      newlyAnswered.push(pair);
    }
    return newlyAnswered;
  };

  const finalizeWithUserAnswers = async (
    initialFinal: { plan: string; dissent: string[]; questionsForUser: string[] },
    roundNum: number,
    stage: 'solo' | 'final',
  ): Promise<{ plan: string; dissent: string[] }> => {
    await askDeduped(initialFinal.questionsForUser, currentMain.id);
    const known = steps[stepKey(stage, roundNum, currentMain.id)]?.knownQuestions ?? [];
    const requested = new Set(initialFinal.questionsForUser.map((q) => q.trim().toLowerCase()));
    const newFinalAnswers = qaHistory.filter((qa) => {
      const q = qa.question.trim().toLowerCase();
      return requested.has(q) && !known.includes(q);
    });
    if (newFinalAnswers.length === 0) {
      return { plan: initialFinal.plan, dissent: initialFinal.dissent };
    }
    const priorQa = qaHistory.filter((entry) => !newFinalAnswers.includes(entry));
    try {
      const updated = await runMainStep({
        stage: 'apply-final-answers',
        round: roundNum + 1,
        schema: MainSynthesisSchema,
        buildPrompt: (_lead, isResume) =>
          [
            ...(isResume
              ? []
              : [
                  `议题：${o.topic}`,
                  `当前定稿草案：\n${initialFinal.plan}`,
                  ...(priorQa.length > 0 ? [formatQaPairs(priorQa)] : []),
                ]),
            '用户在定稿确认阶段给出了以下最终决策，请据此更新并输出最终定稿方案（questionsForUser 置空数组）：',
            formatQaPairs(newFinalAnswers),
          ].join('\n\n'),
      });
      return {
        plan: updated.plan,
        dissent: updated.dissent.length > 0 ? updated.dissent : initialFinal.dissent,
      };
    } catch (err) {
      if (!(err instanceof LeadUnavailableError)) throw err;
      return {
        plan: `${initialFinal.plan}\n\n${formatQaPairs(newFinalAnswers)}`,
        dissent: initialFinal.dissent,
      };
    }
  };

  const peerAvailable = (p: ModelProfile) => p.id !== currentMain.id && (!o.availability || o.availability.isUp(p.id));
  const peers = o.participants.filter(peerAvailable);
  const backups = (o.participantBackups ?? []).filter(peerAvailable);

  if (peers.length === 0 && backups.length === 0) {
    const soloJson = await runMainStep({
      stage: 'solo',
      round: 1,
      schema: MainSynthesisSchema,
      buildPrompt: () =>
        [
          '你现在作为本项目的负责人主持需求方案制定（当前环境为只读沙箱，请阅读现有代码与规范，不要修改文件）。',
          `需求主题：${o.topic}`,
          ...(qaHistory.length > 0
            ? [
                formatQaPairs(qaHistory),
                '请严格遵守以上用户已确认的决策答复，不要在 questionsForUser 中重复询问已确认事项。',
              ]
            : []),
          '请直接给出可落地实现方案、潜在分歧说明以及必须向用户确认的问题。',
        ].join('\n\n'),
    });
    const finalized = await finalizeWithUserAnswers(soloJson, 1, 'solo');
    return {
      plan: finalized.plan,
      rounds: 1,
      consensus: true,
      dissent: finalized.dissent,
      effectiveMainId: currentMain.id,
    };
  }

  // 第 1 步：各参会者在项目只读沙箱中并行独立阅读代码并提出方案与疑点（互不可见，单调用独立预算句柄）。
  const activePeers: ModelProfile[] = [];
  const proposals: Array<{
    modelId: ModelId;
    proposal: string;
    risks: string[];
    questions: string[];
  }> = [];

  const initialQaSnapshot = [...qaHistory];
  const propose = (peer: ModelProfile) =>
    runStep('proposal', 1, 'discussant', {
        profile: peer,
        cwd: o.projectDir,
        sandbox: 'read-only',
        timeoutMs,
        schema: DiscussionProposalSchema,
        prompt: [
          `你现在作为团队工程成员（${peer.id}）参加本项目的需求讨论会。`,
          '当前为需求讨论阶段（只读沙箱），请阅读项目现有代码结构与文档，切勿尝试修改任何文件。',
          `议题：${o.topic}`,
          ...(initialQaSnapshot.length > 0
            ? [
                formatQaPairs(initialQaSnapshot),
                '请基于以上用户已确认的决策提出实现思路，不要在 questionsForUser 中重复询问已确认事项。',
              ]
            : []),
          '请独立给出你的技术实现思路、潜在风险点，以及无法通过读代码确定、必须问用户的问题。',
        ].join('\n\n'),
    });
  const acceptProposal = (peer: ModelProfile, res: Awaited<ReturnType<typeof propose>>) => {
    if (!res.ok || !res.json) {
      recordAvailabilityIfDown(o.availability, peer.id, res.error, res.retryAfterMs, res.resetAt);
      return;
    }
    if (res.sessionId) {
      sessionIds.set(peer.id, res.sessionId);
    }
    activePeers.push(peer);
    proposals.push({
      modelId: peer.id,
      proposal: res.json.proposal,
      risks: res.json.risks,
      questions: res.json.questionsForUser,
    });
  };
  const initialProposals = unwrapBatchResults(await Promise.allSettled(peers.map(propose)));
  initialProposals.forEach((result, index) => acceptProposal(peers[index]!, result));
  for (const backup of backups) {
    if (activePeers.length) break;
    acceptProposal(backup, await propose(backup));
  }

  // 第 2 步：主 agent 综合各方提案产出候选初稿并合并提问。
  const proposalSummary = proposals
    .map((p) => {
      const risksLine = p.risks.length > 0 ? `\n风险提示：${p.risks.join('；')}` : '';
      const qLine = p.questions.length > 0 ? `\n建议向用户提问：${p.questions.join('；')}` : '';
      return `### 成员 ${p.modelId} 提案\n${p.proposal}${risksLine}${qLine}`;
    })
    .join('\n\n');

  const draftJson = await runMainStep({
    stage: 'draft',
    round: 1,
    schema: MainDraftSchema,
    buildPrompt: (lead) =>
      [
        `你现在作为项目负责人（${lead.id}）主持需求讨论会（只读沙箱，不要改文件）。`,
        `议题：${o.topic}`,
        proposals.length > 0
          ? `以下是团队成员各自独立调研代码后提交的首轮方案：\n\n${proposalSummary}`
          : '暂无其他成员提案，请直接起草候选方案。',
        ...(qaHistory.length > 0
          ? [
              formatQaPairs(qaHistory),
              '候选方案初稿必须体现以上用户已确认的决策，不要在 mergedQuestions 中重复询问已确认事项。',
            ]
          : []),
        '请综合出一份结构清晰、包含明确验收标准的候选方案初稿（draftPlan）；若各成员有必须由用户拍板的问题，请合并去重后放入 mergedQuestions（能靠读代码自决的不要打扰用户）。',
      ].join('\n\n'),
  });

  await askDeduped(draftJson.mergedQuestions, currentMain.id);

  const getCritiquePeers = () => {
    const others = activePeers.filter(
      (p) => p.id !== currentMain.id && (!o.availability || o.availability.isUp(p.id)),
    );
    return others.length > 0
      ? others
      : activePeers.filter((p) => !o.availability || o.availability.isUp(p.id));
  };

  // 第 3 步：复用共享审阅收敛原语，各参会者并行续用各自会话挑刺确认。
  const convergence = await runReviewConvergence({
    initialDraft: draftJson.draftPlan,
    maxRounds: maxCritiqueRounds,
    getPeers: getCritiquePeers,
    expectedVoterCount: () => Math.max(
      peers.filter(p => p.id !== currentMain.id).length,
      activePeers.filter(p => p.id !== currentMain.id).length,
    ),
    unwrapBatch: unwrapBatchResults,
    reviewPeer: (peer, draft, round) => {
      const qaBlock = formatQaPairs(qaHistory);
      const critiquePrompt = [
        `项目负责人汇总后的候选方案（第 ${round} 版）：\n${draft}`,
        ...(qaBlock ? [qaBlock] : []),
        '请对照项目代码审视该候选方案是否存在架构硬伤、边界遗漏或更好的轻量做法。若认可请返回 verdict="approve"，若有实质漏洞请返回 verdict="object" 并列出具体 objections。',
      ].join('\n\n');
      const prevSession = sessionIds.get(peer.id);
      return runStep('vote', round + 1, 'discussant', {
        profile: peer,
        cwd: o.projectDir,
        sandbox: 'read-only',
        timeoutMs,
        schema: DraftReviewSchema,
        prompt: critiquePrompt,
        ...(prevSession !== undefined ? { resumeSessionId: prevSession } : {}),
      });
    },
    onPeerReview: ({ peer, result }) => {
      if (!result.ok || !result.json) {
        recordAvailabilityIfDown(o.availability, peer.id, result.error, result.retryAfterMs, result.resetAt);
        return;
      }
      if (result.sessionId) {
        sessionIds.set(peer.id, result.sessionId);
      }
    },
    onQuestions: async (qs, from) => {
      await askDeduped(qs, from);
    },
    reviseDraft: async ({ draft, round, objections }) => {
      const objectionLines = objections.map((it) => `- [${it.from}] ${it.text}`).join('\n');
      const reviseJson = await runMainStep({
        stage: 'revise',
        round: round + 1,
        schema: MainDraftSchema,
        buildPrompt: (_lead, isResume) =>
          [
            ...(isResume ? [] : [`议题：${o.topic}\n当前候选方案：\n${draft}`]),
            `团队成员对第 ${round} 版候选方案提出了以下异议：\n${objectionLines}`,
            ...(qaHistory.length > 0 ? [formatQaPairs(qaHistory)] : []),
            '请吸收合理意见更新候选方案（draftPlan）；如有新的必问问题放入 mergedQuestions。',
          ].join('\n\n'),
      });
      await askDeduped(reviseJson.mergedQuestions, currentMain.id);
      return reviseJson.draftPlan;
    },
  });

  const currentDraft = convergence.draft;
  const roundsExecuted = convergence.rounds;
  const consensus = convergence.consensus;
  const latestObjections = convergence.objections;
  const lastExpectedVoters = convergence.expectedVoters;
  const lastRespondedVotes = convergence.respondedVotes;
  const lastApprovedVotes = convergence.approvedVotes;

  const remainingText =
    latestObjections.length > 0
      ? `尚存未完全消解的成员异议（请拍板定稿并在 dissent 中如实记录）：\n${latestObjections.map((it) => `- [${it.from}] ${it.text}`).join('\n')}`
      : consensus
        ? `全体 ${lastExpectedVoters} 位参会成员已确认通过候选方案，请输出最终定稿方案（dissent 置空数组）。`
        : `参会成员共 ${lastExpectedVoters} 位，实际返回有效票 ${lastRespondedVotes} 位，其中同意 ${lastApprovedVotes} 位（部分成员超时或未完成投票，未达成全员共识），请作为项目负责人拍板输出最终定稿方案。`;

  const finalRoundNum = Math.max(1, roundsExecuted) + 1;
  const rawFinal = await runMainStep({
    stage: 'final',
    round: finalRoundNum,
    schema: MainSynthesisSchema,
    buildPrompt: (_lead, isResume) =>
      [
        ...(isResume ? [] : [`议题：${o.topic}\n候选方案：\n${currentDraft}`]),
        remainingText,
        ...(qaHistory.length > 0 ? [formatQaPairs(qaHistory)] : []),
      ].join('\n\n'),
  });

  const finalized = await finalizeWithUserAnswers(rawFinal, finalRoundNum, 'final');

  const dissent =
    !consensus && finalized.dissent.length === 0 && latestObjections.length > 0
      ? latestObjections.map((it) => `[${it.from}] ${it.text}`)
      : finalized.dissent;

  return {
    plan: finalized.plan,
    rounds: Math.max(1, roundsExecuted),
    consensus,
    dissent,
    effectiveMainId: currentMain.id,
  };
}
