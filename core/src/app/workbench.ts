import { randomUUID } from 'node:crypto';
import type { CallAttempt, CallRecord, ProjectActivityRange, QualityScoreValue, Requirement } from '@ensem/shared';
import type { Store } from '../store/repos.ts';
import type { WorkspaceApi } from '../workspace/git.ts';
import { changedRevisionFiles, readRegisteredCheckout, readRevisionPatch, validRevision } from '../workspace/revision-view.ts';
import type { RevisionPair } from '../workspace/revision-view.ts';

interface RequirementRef {
  projectId: string;
  requirementId: string;
}

function candidateOf(requirement: Requirement | undefined): RevisionPair | undefined {
  if (!requirement) return undefined;
  const p = requirement.phasePayload;
  const headSha = p.candidateHeadSha ?? requirement.approvedCommit;
  const baseSha = p.candidateHeadSha ? p.candidateBaseSha : requirement.approvedBase;
  if (!headSha || !baseSha) return undefined;
  const pair = { baseSha, headSha };
  return validRevision(pair) ? pair : undefined;
}

function projectRequirement(store: Store, input: RequirementRef) {
  const requirement = store.getRequirement(input.requirementId);
  if (requirement?.projectId === input.projectId) return requirement;
  return undefined;
}

function stillMatches(store: Store, input: RequirementRef & RevisionPair) {
  const candidate = candidateOf(projectRequirement(store, input));
  return candidate?.headSha === input.headSha && candidate.baseSha === input.baseSha;
}

export async function readRequirementEvidence(store: Store, input: RequirementRef, workspace?: WorkspaceApi) {
  const requirement = projectRequirement(store, input);
  const project = store.getProject(input.projectId);
  if (!project || !requirement) return { ok: false, reason: 'not_found' } as const;

  const revision = candidateOf(requirement);
  const [files, checkout] = await Promise.all([
    revision && changedRevisionFiles(project.dir, revision),
    readRegisteredCheckout(workspace, project.dir, input.requirementId, input.projectId),
  ]);
  const fresh = candidateOf(projectRequirement(store, input));
  if (fresh?.headSha !== revision?.headSha || fresh?.baseSha !== revision?.baseSha) {
    return { ok: false, reason: 'candidate_changed' } as const;
  }
  return {
    ok: true as const, checkout,
    candidate: revision ? { ...revision, files: files?.slice(0, 1000) ?? [], unavailable: files === undefined,
      truncated: (files?.length ?? 0) > 1000 } : null,
    events: store.listEvents(project.id, requirement.id).slice(-80),
  };
}

export async function readCandidateDiff(store: Store, input: RequirementRef & RevisionPair & { path: string }) {
  const requirement = projectRequirement(store, input);
  const project = store.getProject(input.projectId);
  if (!project || !requirement) return { ok: false, reason: 'not_found' } as const;
  if (!stillMatches(store, input)) return { ok: false, reason: 'candidate_changed' } as const;
  if (input.path.startsWith('/') || input.path.split('/').some(part => part === '..' || part === '.')) {
    return { ok: false, reason: 'file_not_found' } as const;
  }
  const files = await changedRevisionFiles(project.dir, input, input.path);
  if (!files) return { ok: false, reason: 'unavailable' } as const;
  if (!files.some(file => file.path === input.path)) return { ok: false, reason: 'file_not_found' } as const;
  const patch = await readRevisionPatch(project.dir, input, input.path);
  if (!stillMatches(store, input)) return { ok: false, reason: 'candidate_changed' } as const;
  if (!patch) return { ok: false, reason: 'unavailable' } as const;
  return { ok: true as const, path: input.path, baseSha: input.baseSha, headSha: input.headSha, ...patch };
}

const HALF_HOUR_MS = 30 * 60_000;
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

function activityBuckets(now: number, range: ProjectActivityRange): number[] {
  if (range === 'week' || range === 'month') {
    const days = range === 'week' ? 7 : 30;
    return Array.from({ length: days }, (_, index) => {
      const date = new Date(now);
      date.setHours(0, 0, 0, 0);
      return date.setDate(date.getDate() - (days - 1 - index));
    });
  }
  const step = range === 'hour' ? HOUR_MS / 6 : HALF_HOUR_MS;
  const count = range === 'hour' ? 7 : 13;
  const end = Math.floor(now / step) * step;
  return Array.from({ length: count }, (_, index) => end - (count - 1 - index) * step);
}

function launchedTimes(call: CallRecord): number[] {
  if (!call.attempts?.length) return Array.from({ length: call.invocations ?? 1 }, () => call.createdAt);
  return call.attempts.slice(0, call.invocations ?? call.attempts.length).map(attempt => attempt.startedAt);
}

function recentHandoff(calls: readonly CallRecord[]) {
  const previous = new Map<string, { modelId: string; attempt: CallAttempt }>();
  let handoff: { requirementId: string; from: string; to: string; reason: CallAttempt['outcome']; at: number } | null = null;
  for (const call of calls) {
    if (!call.requirementId || (call.role !== 'reviewer' && call.role !== 'critic')) continue;
    for (const attempt of call.attempts ?? []) {
      if (!attempt.candidateHeadSha || !attempt.candidateBaseSha) continue;
      const key = JSON.stringify([call.requirementId, call.role, attempt.candidateBaseSha, attempt.candidateHeadSha]);
      const prior = previous.get(key);
      const reason = prior?.attempt.outcome;
      if (prior && prior.modelId !== call.modelId && (reason === 'timeout' || reason === 'rate_limited' ||
        reason === 'usage_limit' || reason === 'not_installed' || reason === 'not_logged_in')) {
        handoff = { requirementId: call.requirementId, from: prior.modelId, to: call.modelId, reason, at: attempt.startedAt };
      }
      previous.set(key, { modelId: call.modelId, attempt });
    }
  }
  return handoff;
}

export function readProjectActivity(store: Store, projectId: string, now = Date.now(), range: ProjectActivityRange = 'today') {
  if (!store.getProject(projectId)) return null;
  const today = new Date(now).setHours(0, 0, 0, 0);
  const bucketTimes = activityBuckets(now, range);
  const since = range === 'hour' ? now - HOUR_MS : bucketTimes[0]!;
  const calls = store.listProjectCalls(projectId, Math.min(today, since, now - DAY_MS))
    .filter(call => !call.threadId);
  const bins = new Map<string, number[]>();
  const reviewDurations: number[] = [];
  let todayCalls = 0;
  let lastHourCalls = 0;
  let todayRejections = 0;
  for (const call of calls) {
    for (const startedAt of launchedTimes(call)) {
      if (startedAt > now) continue;
      if (startedAt >= today) todayCalls += 1;
      if (startedAt >= now - HOUR_MS) lastHourCalls += 1;
      if (startedAt < since) continue;
      const i = bucketTimes.findLastIndex(time => time <= startedAt);
      const series = bins.get(call.modelId) ?? Array<number>(bucketTimes.length).fill(0);
      series[i] = (series[i] ?? 0) + 1;
      bins.set(call.modelId, series);
    }
    if ((call.role === 'reviewer' || call.role === 'critic') && call.verdict === 'reject' && call.createdAt >= today) {
      todayRejections++;
    }
    if (call.role === 'reviewer' && call.createdAt >= now - DAY_MS && call.invocations !== 0) {
      reviewDurations.push(call.durationMs);
    }
  }
  reviewDurations.sort((a, b) => a - b);
  const origin = store.listIncubations().findLast(record => record.projectId === projectId && record.stage === 'completed');
  return {
    range, todayCalls, lastHourCalls, todayRejections, budgetUsed: store.countProjectBudgetUsage(projectId),
    reviewP95Ms: reviewDurations[Math.ceil(reviewDurations.length * 0.95) - 1] ?? null,
    bucketTimes,
    heatmap: Array.from(bins, ([modelId, counts]) => ({ modelId, counts })),
    handoff: recentHandoff(calls.filter(call => call.createdAt >= since)),
    origin: origin ? {
      threadId: origin.threadId, designSpec: origin.designSpec ?? null, designPath: origin.designPath ?? null,
      implementationPlan: origin.implementationPlan ?? null, planPath: origin.planPath ?? null,
    } : null,
  };
}

export function recordUserRating(
  store: Store,
  input: RequirementRef & { modelId: string; score: QualityScoreValue; reason: string },
): boolean {
  const requirement = projectRequirement(store, input);
  if (!requirement || !store.listCalls(requirement.id).some(call => call.modelId === input.modelId && call.invocations !== 0)) {
    return false;
  }
  store.insertQualityScore({
    id: randomUUID(), requirementId: requirement.id, modelId: input.modelId,
    score: input.score, reason: input.reason, by: 'user',
  });
  return true;
}
