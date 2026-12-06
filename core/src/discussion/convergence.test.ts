import { describe, expect, it } from 'vitest';
import type { DraftReview, ModelProfile } from '@ensem/shared';
import type { RunResult } from '../agents/runner.ts';
import { runReviewConvergence } from './convergence.ts';

const PEER_A: ModelProfile = {
  id: 'peer-a',
  channel: 'agy',
  model: 'gemini-2.5-flash',
  strengths: ['review'],
  costTier: 1,
  speedTier: 3,
};
const PEER_B: ModelProfile = {
  id: 'peer-b',
  channel: 'claude',
  model: 'claude-sonnet-4-6',
  strengths: ['design'],
  costTier: 2,
  speedTier: 2,
};

const okReview = (json: DraftReview): RunResult<DraftReview> => ({
  ok: true,
  text: JSON.stringify(json),
  json,
  durationMs: 10,
  exitCode: 0,
});

describe('runReviewConvergence (T2.5 shared primitive)', () => {
  it('converges on round 1 when all peers reply approve concisely', async () => {
    let reviseCalls = 0;
    const out = await runReviewConvergence({
      initialDraft: 'Draft v1',
      maxRounds: 2,
      getPeers: () => [PEER_A, PEER_B],
      expectedVoterCount: () => 2,
      reviewPeer: async () => okReview({ verdict: 'approve', objections: [], questionsForUser: [] }),
      reviseDraft: async () => {
        reviseCalls += 1;
        return 'Draft v2';
      },
    });

    expect(out.consensus).toBe(true);
    expect(out.rounds).toBe(1);
    expect(out.draft).toBe('Draft v1');
    expect(out.objections).toEqual([]);
    expect(out.approvedVotes).toBe(2);
    expect(reviseCalls).toBe(0);
  });

  it('triggers revision when any peer objects and records residual dissent if unresolved', async () => {
    const seenDrafts: string[] = [];
    const asked: Array<{ q: string; from: string }> = [];
    const out = await runReviewConvergence({
      initialDraft: 'Draft v1',
      maxRounds: 2,
      getPeers: () => [PEER_A, PEER_B],
      expectedVoterCount: () => 2,
      reviewPeer: async (peer, draft, round) => {
        seenDrafts.push(`${peer.id}@r${round}:${draft}`);
        if (peer.id === 'peer-a') {
          return okReview({ verdict: 'approve', objections: [], questionsForUser: [] });
        }
        return okReview({
          verdict: 'object',
          objections: [round === 1 ? 'Missing rollback path' : 'Still missing timeout bound'],
          questionsForUser: round === 1 ? ['Need rollback?'] : [],
        });
      },
      onQuestions: async (qs, from) => {
        for (const q of qs) asked.push({ q, from });
      },
      reviseDraft: async ({ draft, objections }) => `${draft} + fixed(${objections[0]!.text})`,
    });

    expect(out.consensus).toBe(false);
    expect(out.rounds).toBe(2);
    expect(out.draft).toBe('Draft v1 + fixed(Missing rollback path)');
    expect(out.objections).toEqual([{ from: 'peer-b', text: 'Still missing timeout bound' }]);
    expect(asked).toEqual([{ q: 'Need rollback?', from: 'peer-b' }]);
    expect(seenDrafts).toContain('peer-a@r2:Draft v1 + fixed(Missing rollback path)');
  });

  it('skips peer review rounds when maxRounds is 0', async () => {
    let reviewCalls = 0;
    const out = await runReviewConvergence({
      initialDraft: 'Draft v1',
      maxRounds: 0,
      getPeers: () => [PEER_A, PEER_B],
      expectedVoterCount: () => 2,
      reviewPeer: async () => {
        reviewCalls += 1;
        return okReview({ verdict: 'approve', objections: [], questionsForUser: [] });
      },
      reviseDraft: async () => 'unreachable',
    });

    expect(reviewCalls).toBe(0);
    expect(out.rounds).toBe(0);
    expect(out.draft).toBe('Draft v1');
    expect(out.consensus).toBe(false);
  });
});
