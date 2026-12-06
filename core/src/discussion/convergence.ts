import type { DraftReview, ModelId, ModelProfile } from '@ensem/shared';
import type { RunResult } from '../agents/runner.ts';

export interface PeerObjection {
  from: ModelId;
  text: string;
}

export interface ReviewConvergenceOptions {
  initialDraft: string;
  maxRounds?: number;
  getPeers: () => readonly ModelProfile[];
  expectedVoterCount: () => number;
  reviewPeer: (
    peer: ModelProfile,
    draft: string,
    round: number,
  ) => Promise<RunResult<DraftReview>>;
  reviseDraft: (args: {
    draft: string;
    round: number;
    objections: readonly PeerObjection[];
  }) => Promise<string>;
  onPeerReview?: (ev: {
    peer: ModelProfile;
    round: number;
    result: RunResult<DraftReview>;
  }) => void | Promise<void>;
  onQuestions?: (questions: readonly string[], from: ModelId) => Promise<void>;
  unwrapBatch?: <T>(settled: ReadonlyArray<PromiseSettledResult<T>>) => T[];
}

export interface ReviewConvergenceResult {
  draft: string;
  rounds: number;
  consensus: boolean;
  objections: PeerObjection[];
  expectedVoters: number;
  respondedVotes: number;
  approvedVotes: number;
}

function defaultUnwrapBatch<T>(settled: ReadonlyArray<PromiseSettledResult<T>>): T[] {
  for (const item of settled) {
    if (item.status === 'rejected') {
      throw item.reason;
    }
  }
  return settled.map((item) => (item as PromiseFulfilledResult<T>).value);
}

/**
 * 共享审阅收敛原语（供 discussion/engine.ts 与 daemon/incubate.ts 共用）：
 * 群友并行对照当前草案返回 DraftReviewSchema（approve / object）；
 * 全员无异议即收敛，存在异议时由主控吸收修订并进入下一轮复核，超出轮次上限则保留残留异议。
 */
export async function runReviewConvergence(
  o: ReviewConvergenceOptions,
): Promise<ReviewConvergenceResult> {
  const maxRounds = Math.max(0, o.maxRounds ?? 2);
  const unwrap = o.unwrapBatch ?? defaultUnwrapBatch;

  let currentDraft = o.initialDraft;
  let roundsExecuted = 0;
  let critiquePeers = [...o.getPeers()];
  let consensus = false;
  let latestObjections: PeerObjection[] = [];
  let lastExpectedVoters = o.expectedVoterCount();
  let lastRespondedVotes = 0;
  let lastApprovedVotes = 0;

  for (let round = 1; round <= maxRounds && critiquePeers.length > 0; round += 1) {
    roundsExecuted = round;
    const roundObjections: PeerObjection[] = [];
    let respondedVotes = 0;
    let approvedVotes = 0;
    const expectedVoters = o.expectedVoterCount();

    const settled = await Promise.allSettled(
      critiquePeers.map((peer) => o.reviewPeer(peer, currentDraft, round)),
    );
    const results = unwrap(settled);

    for (let i = 0; i < critiquePeers.length; i += 1) {
      const peer = critiquePeers[i]!;
      const reviewRes = results[i]!;
      await o.onPeerReview?.({ peer, round, result: reviewRes });
      if (!reviewRes.ok || !reviewRes.json) {
        continue;
      }
      respondedVotes += 1;

      if (o.onQuestions && reviewRes.json.questionsForUser.length > 0) {
        await o.onQuestions(reviewRes.json.questionsForUser, peer.id);
      }

      if (reviewRes.json.verdict === 'object') {
        const items =
          reviewRes.json.objections.length > 0
            ? reviewRes.json.objections
            : ['Objected without detail'];
        for (const text of items) {
          roundObjections.push({ from: peer.id, text });
        }
      } else {
        approvedVotes += 1;
      }
    }

    latestObjections = roundObjections;
    lastExpectedVoters = expectedVoters;
    lastRespondedVotes = respondedVotes;
    lastApprovedVotes = approvedVotes;

    if (
      expectedVoters > 0 &&
      roundObjections.length === 0 &&
      respondedVotes === expectedVoters &&
      approvedVotes === expectedVoters
    ) {
      consensus = true;
      break;
    }
    if (roundObjections.length === 0) {
      consensus = false;
      break;
    }

    if (round < maxRounds) {
      currentDraft = await o.reviseDraft({
        draft: currentDraft,
        round,
        objections: roundObjections,
      });
      critiquePeers = [...o.getPeers()];
    }
  }

  return {
    draft: currentDraft,
    rounds: roundsExecuted,
    consensus,
    objections: latestObjections,
    expectedVoters: lastExpectedVoters,
    respondedVotes: lastRespondedVotes,
    approvedVotes: lastApprovedVotes,
  };
}
