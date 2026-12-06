import type {
  CallRecord,
  LatestReviewSummary,
  ModelId,
  ModelReport,
  OutcomeCounts,
  QualityNoteGroup,
  RequirementReport,
} from '@ensem/shared';
import type { Store } from '../store/repos.ts';
import { computeAutoScore, computeFinalScore, computeQualityOnlyScore } from './math.ts';

export interface CallHistorySummary {
  calls: CallRecord[];
  totalCalls: number;
  durationMs: number;
  outcomes: OutcomeCounts;
  costUsd?: number;
}

/**
 * 按 `calls.id` 去重汇总群聊与转立项后项目的历史调用与费用，确保同一条调用记录绝不被重复计入。
 */
export function summarizeCallHistory(
  store: Store,
  filter: { projectId?: string; threadId?: string },
): CallHistorySummary {
  const byId = new Map<string, CallRecord>();
  if (filter.threadId) {
    for (const c of store.listThreadCalls(filter.threadId)) {
      byId.set(c.id, c);
    }
  }
  if (filter.projectId) {
    for (const c of store.listProjectCalls(filter.projectId)) {
      byId.set(c.id, c);
    }
  }
  const calls = [...byId.values()].sort(
    (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id),
  );
  let totalCalls = 0;
  let durationMs = 0;
  let costSum = 0;
  let hasCost = false;
  const outcomes: OutcomeCounts = {};
  for (const c of calls) {
    totalCalls += c.invocations ?? 1;
    durationMs += c.durationMs;
    if (c.costUsd !== undefined) {
      hasCost = true;
      costSum += c.costUsd;
    }
    for (const attempt of c.attempts ?? []) {
      outcomes[attempt.outcome] = (outcomes[attempt.outcome] ?? 0) + 1;
    }
    const unknown = (c.invocations ?? 1) - (c.attempts?.length ?? 0);
    if (unknown > 0) {
      outcomes.unknown = (outcomes.unknown ?? 0) + unknown;
    }
  }
  return {
    calls,
    totalCalls,
    durationMs,
    outcomes,
    ...(hasCost ? { costUsd: costSum } : {}),
  };
}

export function buildRequirementReport(store: Store, requirementId: string): RequirementReport {
  const calls = store.listCalls(requirementId, true);
  const scores = store.listQualityScores(requirementId);

  const modelIds: ModelId[] = [];
  const seen = new Set<ModelId>();
  for (const c of calls) {
    if (!seen.has(c.modelId)) {
      seen.add(c.modelId);
      modelIds.push(c.modelId);
    }
  }
  for (const s of scores) {
    if (!seen.has(s.modelId)) {
      seen.add(s.modelId);
      modelIds.push(s.modelId);
    }
  }

  let totalInvocations = 0;
  let totalRejections = 0;
  let totalCostSum = 0;
  let hasAnyCost = false;
  let maxRound = 0;
  const outcomes: OutcomeCounts = {};

  for (const c of calls) {
    totalInvocations += c.invocations ?? 1;
    if (c.round > maxRound) maxRound = c.round;
    if (c.role === 'writer' && c.verdict === 'reject') {
      totalRejections += 1;
    }
    if (c.costUsd !== undefined) {
      hasAnyCost = true;
      totalCostSum += c.costUsd;
    }
  }

  const byModel: ModelReport[] = modelIds.map((modelId) => {
    const modelCalls = calls.filter((c) => c.modelId === modelId);
    const writerCalls = modelCalls.filter(c => c.role === 'writer' && (c.verdict === 'pass' || c.verdict === 'reject'));
    const rejections = writerCalls.filter((c) => c.verdict === 'reject').length;
    const firstPassRate =
      writerCalls.length === 0 ? null : writerCalls[0]!.verdict === 'pass' ? 1 : 0;

    let callCount = 0;
    let durationMs = 0;
    let modelCostSum = 0;
    let modelHasCost = false;
    const modelOutcomes: OutcomeCounts = {};
    for (const c of modelCalls) {
      callCount += c.invocations ?? 1;
      for (const attempt of c.attempts ?? []) {
        modelOutcomes[attempt.outcome] = (modelOutcomes[attempt.outcome] ?? 0) + 1;
        outcomes[attempt.outcome] = (outcomes[attempt.outcome] ?? 0) + 1;
      }
      const unknown = (c.invocations ?? 1) - (c.attempts?.length ?? 0);
      if (unknown > 0) {
        modelOutcomes.unknown = (modelOutcomes.unknown ?? 0) + unknown;
        outcomes.unknown = (outcomes.unknown ?? 0) + unknown;
      }
      durationMs += c.durationMs;
      if (c.costUsd !== undefined) {
        modelHasCost = true;
        modelCostSum += c.costUsd;
      }
    }

    const quality = scores
      .filter((s) => s.modelId === modelId)
      .map((s) => ({ score: s.score, reason: s.reason, by: s.by }));

    const autoScore = writerCalls.length ? computeAutoScore(rejections) : null;
    const finalScore = autoScore !== null ? computeFinalScore(autoScore, quality)
      : quality.length ? computeQualityOnlyScore(quality) : null;

    return {
      modelId,
      outcomes: modelOutcomes,
      calls: callCount,
      rejections,
      firstPassRate,
      durationMs,
      autoScore,
      quality,
      finalScore,
      ...(modelHasCost ? { costUsd: modelCostSum } : {}),
    };
  });

  const req = store.getRequirement(requirementId);
  let latestReview: LatestReviewSummary | undefined;
  const nonBlockingNotes: QualityNoteGroup[] = [];
  if (req) {
    for (const ev of store.listEvents(req.projectId, requirementId)) {
      if (ev.requirementId !== requirementId || !ev.payload || typeof ev.payload !== 'object') {
        continue;
      }
      const p = ev.payload as Record<string, unknown>;
      if (ev.type === 'review.verdict' && typeof p.modelId === 'string' && typeof p.verdict === 'string') {
        latestReview = {
          modelId: p.modelId,
          ...(typeof p.candidateHeadSha === 'string' ? { candidateHeadSha: p.candidateHeadSha } : {}),
          ...(typeof p.candidateBaseSha === 'string' ? { candidateBaseSha: p.candidateBaseSha } : {}),
          verdict: p.verdict as LatestReviewSummary['verdict'],
          score: p.score as LatestReviewSummary['score'],
          acceptanceChecks: Array.isArray(p.acceptanceChecks)
            ? (p.acceptanceChecks as LatestReviewSummary['acceptanceChecks'])
            : [],
          blockingIssues: Array.isArray(p.blockingIssues) ? (p.blockingIssues as string[]) : [],
          nonBlockingNotes: Array.isArray(p.nonBlockingNotes) ? (p.nonBlockingNotes as string[]) : [],
          questionsForUser: Array.isArray(p.questionsForUser) ? (p.questionsForUser as string[]) : [],
        };
      } else if (
        ev.type === 'quality.notes' &&
        (p.role === 'reviewer' || p.role === 'critic') &&
        typeof p.modelId === 'string' &&
        Array.isArray(p.notes) &&
        p.notes.length > 0
      ) {
        nonBlockingNotes.push({
          role: p.role,
          modelId: p.modelId,
          ...(typeof p.candidateHeadSha === 'string' ? { candidateHeadSha: p.candidateHeadSha } : {}),
          ...(typeof p.candidateBaseSha === 'string' ? { candidateBaseSha: p.candidateBaseSha } : {}),
          notes: p.notes as string[],
        });
      }
    }
  }

  return {
    requirementId,
    outcomes,
    totalCalls: totalInvocations,
    totalRounds: maxRound,
    totalRejections,
    byModel,
    ...(hasAnyCost ? { costUsd: totalCostSum } : {}),
    ...(latestReview ? { latestReview } : {}),
    ...(nonBlockingNotes.length > 0 ? { nonBlockingNotes } : {}),
  };
}
