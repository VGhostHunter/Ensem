import type { CallRecord, ModelId, QualityEntry, ScoreSummary } from '@ensem/shared';
import type { Store } from '../store/repos.ts';
import {
  computeAutoScore,
  computeFinalScore,
  computeQualityOnlyScore,
} from './math.ts';
import type { QualityRatingItem } from './math.ts';

export { computeAutoScore, computeFinalScore };
export type { QualityRatingItem };

export function historySummary(store: Store, projectId?: string): ScoreSummary {
  const projects =
    projectId !== undefined
      ? [store.getProject(projectId)].filter((p): p is NonNullable<typeof p> => p !== undefined)
      : store.listProjects();

  const buckets = new Map<string, { sum: number; count: number }>();

  for (const proj of projects) {
    const reqs = store.listRequirements(proj.id);
    if (reqs.length === 0) continue;
    const reqSet = new Set(reqs.map((r) => r.id));

    const callsByReq = new Map<string, CallRecord[]>();
    for (const c of store.listProjectCalls(proj.id)) {
      if (!c.requirementId || !reqSet.has(c.requirementId)) continue;
      let list = callsByReq.get(c.requirementId);
      if (!list) {
        list = [];
        callsByReq.set(c.requirementId, list);
      }
      list.push(c);
    }

    const scoresByReq = new Map<string, QualityEntry[]>();
    for (const s of store.listProjectQualityScores(proj.id)) {
      if (!reqSet.has(s.requirementId)) continue;
      let list = scoresByReq.get(s.requirementId);
      if (!list) {
        list = [];
        scoresByReq.set(s.requirementId, list);
      }
      list.push(s);
    }

    for (const req of reqs) {
      const reqCalls = callsByReq.get(req.id) ?? [];
      const reqScores = scoresByReq.get(req.id) ?? [];
      const modelIds = new Set<ModelId>();
      for (const c of reqCalls) {
        if (c.role === 'writer') modelIds.add(c.modelId);
      }
      for (const s of reqScores) {
        modelIds.add(s.modelId);
      }

      for (const modelId of modelIds) {
        const settledWriterCalls = reqCalls.filter(
          (c) =>
            c.modelId === modelId &&
            c.role === 'writer' &&
            (c.verdict === 'pass' || c.verdict === 'reject'),
        );
        const quality = reqScores
          .filter((s) => s.modelId === modelId)
          .map((s) => ({ score: s.score, reason: s.reason, by: s.by }));
        // 仅汇总已有明确结论（pass/reject）的写手调用或显式评分样本，杜绝未评分角色或半途中断/限流调用白拿 5.0 污染选型。
        if (settledWriterCalls.length === 0 && quality.length === 0) continue;

        let finalScore: number;
        if (settledWriterCalls.length === 0) {
          finalScore = computeQualityOnlyScore(quality);
        } else {
          const rejections = settledWriterCalls.filter((c) => c.verdict === 'reject').length;
          finalScore = computeFinalScore(computeAutoScore(rejections), quality);
        }

        const cur = buckets.get(modelId) ?? { sum: 0, count: 0 };
        cur.sum += finalScore;
        cur.count += 1;
        buckets.set(modelId, cur);
      }
    }
  }

  const out: ScoreSummary = {};
  for (const [modelId, b] of buckets) {
    if (b.count > 0) {
      out[modelId] = {
        avgQuality: b.sum / b.count,
        samples: b.count,
      };
    }
  }
  return out;
}
