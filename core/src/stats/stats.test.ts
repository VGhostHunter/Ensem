import { describe, expect, it } from 'vitest';
import { openStore } from '../store/repos.ts';
import { createProjectBudgetScope } from '../orchestrator/invocation.ts';
import { parseRpcResult } from '../daemon/results.ts';
import { buildRequirementReport } from './calls.ts';
import { computeAutoScore, computeFinalScore, historySummary } from './scoring.ts';

function seedBase() {
  const store = openStore(':memory:');
  store.insertProject({
    id: 'p1',
    name: 'Demo',
    dir: '/tmp/demo',
    status: 'active',
    allowedModels: ['claude-opus', 'gpt-codex', 'gemini-pro'],
    mainModel: 'claude-opus',
    config: { callBudget: 50 },
  });
  store.insertRequirement({
    id: 'r1',
    projectId: 'p1',
    title: 'Feature 1',
    detail: 'Detail 1',
    kind: 'code',
    acceptance: ['ok'],
    status: 'done',
    ord: 1,
    merged: true,
  });
  store.insertRequirement({
    id: 'r2',
    projectId: 'p1',
    title: 'Feature 2',
    detail: 'Detail 2',
    kind: 'code',
    acceptance: ['ok'],
    status: 'done',
    ord: 2,
    merged: true,
  });
  return store;
}

describe('call reports & quality scoring (T1.10)', () => {
  it('settles a late result against the same reservation already reconciled on close', () => {
    const store = seedBase();
    try {
      const owner = store.createOwnerId();
      const scope = createProjectBudgetScope(store, 'p1', owner, {
        requirementId: 'r1', modelId: 'claude-opus', role: 'reviewer', round: 1,
      });
      const lease = scope.reserve();
      if (!lease) throw Error('Expected a reservation');
      lease.beginLaunch?.();
      lease.confirmLaunch?.();
      store.releaseOwnerInvocations(owner);
      store.insertCall({ id: 'late', projectId: 'p1', requirementId: 'r1', modelId: 'claude-opus',
        role: 'reviewer', round: 1, durationMs: 75, verdict: 'interrupted' },
      { releaseReservationIds: scope.takeReservedIds() });
      expect(store.countProjectBudgetUsage('p1')).toBe(1);
      expect(store.listCalls('r1')).toHaveLength(1);
      expect(store.listCalls('r1')[0]?.attempts?.[0]?.outcome).toBe('interrupted');
    } finally { store.close(); }
  });
  it('counts each attempt once, shows live progress and separates timeouts from quality', () => {
    const store = seedBase();
    try {
      const scope = createProjectBudgetScope(store, 'p1', store.createOwnerId(), {
        requirementId: 'r1', modelId: 'claude-opus', role: 'reviewer', round: 1,
      });
      const lease = scope.reserve({ actualModel: 'opus-high', channel: 'agy' });
      if (typeof lease !== 'object') throw Error('Expected an observable invocation');
      expect(lease.renewalPolicy).toEqual({ initialSeconds: 360, extensionSeconds: 60, maxSeconds: 600 });
      expect(store.listCalls('r1', true)).toEqual([]);
      lease.beginLaunch?.();
      lease.confirmLaunch?.();
      const now = Date.now();
      lease.progress({ firstOutputAt: null, extensions: 0, deadlineAt: now + 360_000 });
      expect(store.listCalls('r1', true)[0]?.attempts?.[0]?.firstOutputAt).toBeNull();
      lease.progress({ firstOutputAt: now, firstProgressAt: now, lastProgressAt: now, extensions: 1, deadlineAt: now + 60000 });
      const live = parseRpcResult('requirements.calls', {
        ok: true, requirement: store.getRequirement('r1'), calls: store.listCalls('r1', true),
      });
      expect(live.ok && live.calls[0]?.attempts?.[0]).toMatchObject({
        phase: 'done', actualModel: 'opus-high', channel: 'agy', extensions: 1, firstOutputAt: now, lastProgressAt: now, outcome: 'running',
      });
      lease.finish('timeout');
      store.insertCall({ id: 'timed', projectId: 'p1', requirementId: 'r1', modelId: 'claude-opus',
        role: 'reviewer', round: 1, durationMs: 300000 }, { releaseReservationIds: scope.takeReservedIds() });
      store.insertCall({ id: 'legacy', projectId: 'p1', requirementId: 'r1', modelId: 'claude-opus',
        role: 'reviewer', round: 2, durationMs: 240059 });
      expect(store.listCalls('r1', true)).toEqual(store.listCalls('r1'));
      expect(store.countProjectBudgetUsage('p1')).toBe(2);
      expect(buildRequirementReport(store, 'r1')).toMatchObject({
        totalCalls: 2, totalRejections: 0,
        byModel: [{ outcomes: { timeout: 1, unknown: 1 }, autoScore: null, finalScore: null }],
      });
      store.patchProjectConfig('p1', current => ({
        ...current, renewalPolicy: { initialSeconds: 90, extensionSeconds: 30, maxSeconds: 300 },
      }));
      const next = scope.reserve();
      expect(next && next.renewalPolicy?.maxSeconds).toBe(300);
      expect(lease.renewalPolicy?.maxSeconds).toBe(600);
      scope.release();
    } finally { store.close(); }
  });
  it('one rejection then a pass gives autoScore 4 and firstPassRate 0, and non-writers have firstPassRate null', () => {
    const store = seedBase();
    try {
      store.insertCall({
        id: 'c1',
        projectId: 'p1',
        requirementId: 'r1',
        modelId: 'gpt-codex',
        role: 'writer',
        round: 1,
        verdict: 'reject',
        durationMs: 1000,
        costUsd: 0.05,
      });
      store.insertCall({
        id: 'c2',
        projectId: 'p1',
        requirementId: 'r1',
        modelId: 'claude-opus',
        role: 'reviewer',
        round: 2,
        verdict: 'reject',
        durationMs: 800,
        costUsd: 0.03,
      });
      store.insertCall({
        id: 'c3',
        projectId: 'p1',
        requirementId: 'r1',
        modelId: 'gpt-codex',
        role: 'writer',
        round: 3,
        verdict: 'pass',
        durationMs: 1200,
        costUsd: 0.04,
      });
      store.insertCall({
        id: 'c4',
        projectId: 'p1',
        requirementId: 'r1',
        modelId: 'claude-opus',
        role: 'reviewer',
        round: 4,
        verdict: 'pass',
        durationMs: 700,
        costUsd: 0.03,
      });

      const report = buildRequirementReport(store, 'r1');
      expect(report.totalCalls).toBe(4);
      expect(report.totalRounds).toBe(4);
      expect(report.totalRejections).toBe(1);
      expect(report.costUsd).toBeCloseTo(0.15, 5);

      const codexModel = report.byModel.find((m) => m.modelId === 'gpt-codex')!;
      expect(codexModel.calls).toBe(2);
      expect(codexModel.rejections).toBe(1);
      expect(codexModel.autoScore).toBe(4);
      expect(codexModel.firstPassRate).toBe(0);
      expect(codexModel.costUsd).toBeCloseTo(0.09, 5);

      const reviewerModel = report.byModel.find((m) => m.modelId === 'claude-opus')!;
      expect(reviewerModel.firstPassRate).toBeNull();
      expect(reviewerModel.rejections).toBe(0);
      expect(reviewerModel.autoScore).toBeNull();
    } finally {
      store.close();
    }
  });

  it('finalScore averages auto, reviewer and main scores, and latest user score overrides finalScore', () => {
    expect(computeAutoScore(0)).toBe(5);
    expect(computeAutoScore(1)).toBe(4);
    expect(computeAutoScore(9)).toBe(1);

    const avgScore = computeFinalScore(3, [
      { score: 4, reason: 'good', by: 'reviewer' },
      { score: 5, reason: 'clean', by: 'main' },
    ]);
    // (3 + 4 + 5) / 3 = 4
    expect(avgScore).toBe(4);

    const overridden = computeFinalScore(3, [
      { score: 4, reason: 'good', by: 'reviewer' },
      { score: 2, reason: 'first user override', by: 'user' },
      { score: 5, reason: 'latest user override', by: 'user' },
    ]);
    expect(overridden).toBe(5);
  });

  it('historySummary averages finalScore across requirements per model', () => {
    const store = seedBase();
    try {
      // r1: gpt-codex 1 次通过（auto=5），reviewer 给 5 -> finalScore = 5
      store.insertCall({
        id: 'c1',
        projectId: 'p1',
        requirementId: 'r1',
        modelId: 'gpt-codex',
        role: 'writer',
        round: 1,
        verdict: 'pass',
        durationMs: 500,
      });
      store.insertQualityScore({
        id: 'q1',
        requirementId: 'r1',
        modelId: 'gpt-codex',
        score: 5,
        reason: 'great',
        by: 'reviewer',
        createdAt: 100,
      });

      // r2: gpt-codex 被用户直接打 3 分覆盖 -> finalScore = 3
      store.insertCall({
        id: 'c2',
        projectId: 'p1',
        requirementId: 'r2',
        modelId: 'gpt-codex',
        role: 'writer',
        round: 1,
        verdict: 'pass',
        durationMs: 600,
      });
      store.insertQualityScore({
        id: 'q2',
        requirementId: 'r2',
        modelId: 'gpt-codex',
        score: 3,
        reason: 'user rated 3',
        by: 'user',
        createdAt: 200,
      });

      const summary = historySummary(store, 'p1');
      expect(summary['gpt-codex']).toEqual({
        avgQuality: 4,
        samples: 2,
      });
    } finally {
      store.close();
    }
  });

  it('T2.0c-1: excludes unrated non-writer roles from historySummary, counts invocations, and avoids N+1 queries', () => {
    const store = seedBase();
    try {
      store.insertCall({
        id: 'cw1',
        projectId: 'p1',
        requirementId: 'r1',
        modelId: 'gpt-codex',
        role: 'writer',
        round: 1,
        verdict: 'pass',
        durationMs: 400,
        invocations: 2,
      });
      store.insertCall({
        id: 'cr1',
        projectId: 'p1',
        requirementId: 'r1',
        modelId: 'gemini-pro',
        role: 'reviewer',
        round: 2,
        verdict: 'pass',
        durationMs: 300,
      });
      store.insertCall({
        id: 'cc1',
        projectId: 'p1',
        requirementId: 'r1',
        modelId: 'claude-opus',
        role: 'critic',
        round: 3,
        durationMs: 250,
      });
      store.insertQualityScore({
        id: 'qs1',
        requirementId: 'r1',
        modelId: 'gpt-codex',
        score: 4,
        reason: 'solid',
        by: 'reviewer',
      });

      const report = buildRequirementReport(store, 'r1');
      // 2 writer invocations + 1 reviewer + 1 critic = 4 total invocations
      expect(report.totalCalls).toBe(4);
      expect(report.byModel.find((m) => m.modelId === 'gpt-codex')?.calls).toBe(2);

      let perReqCallQueries = 0;
      const origListCalls = store.listCalls.bind(store);
      store.listCalls = (reqId: string) => {
        perReqCallQueries += 1;
        return origListCalls(reqId);
      };

      const summary = historySummary(store, 'p1');
      expect(perReqCallQueries).toBe(0);
      // Only gpt-codex (writer + rated) has a quality sample: (5 + 4) / 2 = 4.5
      expect(summary['gpt-codex']).toEqual({ avgQuality: 4.5, samples: 1 });
      // Unrated reviewer and critic MUST NOT get fake 5.0 samples!
      expect(summary['gemini-pro']).toBeUndefined();
      expect(summary['claude-opus']).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it('T2.0c-4: ignores interrupted or verdict-less writer calls in historySummary so transient errors do not award fake 5.0 scores', () => {
    const store = seedBase();
    try {
      store.insertCall({
        id: 'cw-rl',
        projectId: 'p1',
        requirementId: 'r1',
        modelId: 'gpt-codex',
        role: 'writer',
        round: 1,
        durationMs: 100,
      });
      store.insertCall({
        id: 'cw-int',
        projectId: 'p1',
        requirementId: 'r2',
        modelId: 'gemini-pro',
        role: 'writer',
        round: 1,
        verdict: 'interrupted',
        durationMs: 100,
      });

      const summary = historySummary(store, 'p1');
      expect(summary['gpt-codex']).toBeUndefined();
      expect(summary['gemini-pro']).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it('T2.6: surfaces latestReview and nonBlockingNotes in buildRequirementReport while ignoring uncertain calls for rejection counts', () => {
    const store = seedBase();
    try {
      store.insertCall({
        id: 'cw-1',
        projectId: 'p1',
        requirementId: 'r1',
        modelId: 'gpt-codex',
        role: 'writer',
        round: 1,
        durationMs: 200,
      });
      store.insertCall({
        id: 'cr-uncertain',
        projectId: 'p1',
        requirementId: 'r1',
        modelId: 'claude-opus',
        role: 'reviewer',
        round: 2,
        verdict: 'uncertain',
        durationMs: 150,
      });
      store.insertCall({
        id: 'cw-2',
        projectId: 'p1',
        requirementId: 'r1',
        modelId: 'gpt-codex',
        role: 'writer',
        round: 3,
        verdict: 'pass',
        durationMs: 180,
      });
      store.insertCall({
        id: 'cr-pass',
        projectId: 'p1',
        requirementId: 'r1',
        modelId: 'claude-opus',
        role: 'reviewer',
        round: 4,
        verdict: 'pass',
        durationMs: 160,
      });
      store.insertEvent({
        id: 'ev-rev-verdict',
        projectId: 'p1',
        requirementId: 'r1',
        type: 'review.verdict',
        payload: {
          modelId: 'claude-opus',
          candidateHeadSha: 'deadbeef1234',
          verdict: 'pass',
          score: 5,
          acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'src/index.ts#L12' }],
          blockingIssues: [],
          nonBlockingNotes: ['Extract constant'],
          questionsForUser: [],
        },
        createdAt: 500,
      });
      store.insertEvent({
        id: 'ev-notes-rev',
        projectId: 'p1',
        requirementId: 'r1',
        type: 'quality.notes',
        payload: {
          role: 'reviewer',
          modelId: 'claude-opus',
          candidateHeadSha: 'deadbeef1234',
          notes: ['Extract constant'],
        },
        createdAt: 501,
      });
      store.insertEvent({
        id: 'ev-notes-crit',
        projectId: 'p1',
        requirementId: 'r1',
        type: 'quality.notes',
        payload: {
          role: 'critic',
          modelId: 'gemini-pro',
          candidateHeadSha: 'deadbeef1234',
          notes: ['Add boundary comment'],
        },
        createdAt: 502,
      });

      const report = buildRequirementReport(store, 'r1');
      expect(report.totalRejections).toBe(0);
      expect(report.latestReview).toEqual({
        modelId: 'claude-opus',
        candidateHeadSha: 'deadbeef1234',
        verdict: 'pass',
        score: 5,
        acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'src/index.ts#L12' }],
        blockingIssues: [],
        nonBlockingNotes: ['Extract constant'],
        questionsForUser: [],
      });
      expect(report.nonBlockingNotes).toEqual([
        {
          role: 'reviewer',
          modelId: 'claude-opus',
          candidateHeadSha: 'deadbeef1234',
          notes: ['Extract constant'],
        },
        {
          role: 'critic',
          modelId: 'gemini-pro',
          candidateHeadSha: 'deadbeef1234',
          notes: ['Add boundary comment'],
        },
      ]);
    } finally {
      store.close();
    }
  });
});
