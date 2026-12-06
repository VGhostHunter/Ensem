import { describe, expect, it } from 'vitest';
import type { InboxItem, Requirement } from '@ensem/shared';
import {
  buildCriticPrompt,
  buildReviewPrompt,
  buildWriterPrompt,
  collectRequirementClarifications,
} from './prompts.ts';

function makeReq(overrides?: Partial<Requirement>): Requirement {
  return {
    id: 'req-1',
    projectId: 'proj-1',
    title: 'Implement obstacle mode',
    detail: 'Support classic, pillars, and cross board presets.',
    kind: 'code',
    acceptance: ['Exports OBSTACLE_PRESETS', 'Collision stops game immediately'],
    highRisk: false,
    status: 'running',
    phase: 'writing',
    phasePayload: {},
    ord: 1,
    merged: false,
    createdAt: 1_000,
    ...overrides,
  };
}

describe('orchestrator prompt builders (T2.6)', () => {
  it('buildWriterPrompt injects non-empty structured handoff targetFiles, relatedTests, and constraints on fresh writer sessions and omits empty fields or resumed sessions', () => {
    const reqWithFullMap = makeReq({
      targetFiles: ['src/board.ts', '  src/game.ts  ', ''],
      relatedTests: ['test/board.test.ts'],
      constraints: ['Do not break classic wrap-around mode'],
    });

    const freshPrompt = buildWriterPrompt({
      writerId: 'gpt-codex',
      req: reqWithFullMap,
      pendingNotes: [],
      inboxNotes: [],
    });
    expect(freshPrompt).toContain('[Task Handoff Map]');
    expect(freshPrompt).toContain('src/board.ts');
    expect(freshPrompt).toContain('src/game.ts');
    expect(freshPrompt).toContain('test/board.test.ts');
    expect(freshPrompt).toContain('Do not break classic wrap-around mode');

    // Partial map: empty relatedTests & constraints omitted cleanly
    const partialPrompt = buildWriterPrompt({
      writerId: 'gpt-codex',
      req: makeReq({
        targetFiles: ['src/only-target.ts'],
        relatedTests: ['   '],
        constraints: [],
      }),
      pendingNotes: [],
      inboxNotes: [],
    });
    expect(partialPrompt).toContain('[Task Handoff Map]');
    expect(partialPrompt).toContain('src/only-target.ts');
    expect(partialPrompt).not.toContain('关联测试');
    expect(partialPrompt).not.toContain('实现约束');

    // Empty map: entire block omitted
    const emptyMapPrompt = buildWriterPrompt({
      writerId: 'gpt-codex',
      req: makeReq({ targetFiles: [], relatedTests: [], constraints: [] }),
      pendingNotes: [],
      inboxNotes: [],
    });
    expect(emptyMapPrompt).not.toContain('[Task Handoff Map]');

    // Resumed writer session: does not re-inject static handoff map
    const resumedPrompt = buildWriterPrompt({
      writerId: 'gpt-codex',
      req: reqWithFullMap,
      writerSessionId: 'w-session-123',
      pendingNotes: [],
      inboxNotes: [],
    });
    expect(resumedPrompt).not.toContain('[Task Handoff Map]');
  });

  it('buildReviewPrompt specifies structured acceptanceChecks indices, blocking/non-blocking separation, and strict uncertain boundary', () => {
    const req = makeReq();
    const freshReview = buildReviewPrompt({
      reviewerId: 'claude-opus',
      req,
      candidateHeadSha: '1234567890abcdef',
      diff: 'diff --git a/src/board.ts b/src/board.ts\n+export const OBSTACLE_PRESETS = {};\n',
    });

    expect(freshReview).toContain('acceptanceChecks');
    expect(freshReview).toContain('criterionIndex');
    expect(freshReview).toContain('blockingIssues');
    expect(freshReview).toContain('nonBlockingNotes');
    expect(freshReview).toContain('uncertain');
    expect(freshReview).toContain('docs/plans/');
  });

  it('injects user clarifications and latest writerSummary into both fresh and resumed review/critic prompts', () => {
    const answeredItems: InboxItem[] = [
      {
        id: 'q-1',
        projectId: 'proj-1',
        requirementId: 'req-1',
        kind: 'question',
        reason: 'other',
        from: 'claude-opus',
        text: 'Should zero format as "$0" or "$0.00"?',
        status: 'answered',
        answer: 'Keep "$0" without decimals',
        answerKind: 'text',
        createdAt: 100,
        answeredAt: 110,
        consumedAt: 120,
      },
      {
        id: 'esc-budget',
        projectId: 'proj-1',
        requirementId: 'req-1',
        kind: 'escalation',
        reason: 'budget',
        from: 'system',
        text: 'Budget reached',
        status: 'answered',
        answer: '+5',
        answerKind: 'budget_increase',
        answerDelta: 5,
        createdAt: 130,
        answeredAt: 135,
        consumedAt: 140,
      },
      {
        id: 'q-unconsumed',
        projectId: 'proj-1',
        requirementId: 'req-1',
        kind: 'question',
        reason: 'other',
        from: 'claude-opus',
        text: 'UNCONSUMED_QUESTION',
        status: 'answered',
        answer: 'UNCONSUMED_ANSWER',
        answerKind: 'text',
        createdAt: 150,
        answeredAt: 155,
      },
    ];

    answeredItems.push({ ...answeredItems[0]!, kind: 'escalation', answerKind: 'retry' });
    const clarifications = collectRequirementClarifications(answeredItems, 'req-1');
    expect(clarifications).toEqual([
      '问：Should zero format as "$0" or "$0.00"?\n答：Keep "$0" without decimals',
    ]);

    const req = makeReq({
      phasePayload: {
        writerSummary: 'Confirmed existing "$0" implementation matches user ruling; no file edit needed.',
      },
    });
    const resumedReview = buildReviewPrompt({
      reviewerId: 'claude-opus',
      req,
      candidateHeadSha: 'abcdef1234567890',
      diff: 'diff --git a/fmt.ts b/fmt.ts\n+export const zero = "$0";\n',
      reviewerSessionId: 'rev-sess-1',
      clarifications,
    });
    expect(resumedReview).toContain('Confirmed existing "$0" implementation matches user ruling');
    expect(resumedReview).toContain('Should zero format as "$0" or "$0.00"?');
    expect(resumedReview).toContain('Keep "$0" without decimals');
    expect(resumedReview).not.toContain('UNCONSUMED_ANSWER');
    expect(resumedReview).not.toContain('+5');

    const criticPrompt = buildCriticPrompt({
      stage: 'requirement',
      subject: 'diff body',
      acceptance: req.acceptance,
      clarifications,
    });
    expect(criticPrompt).toContain('Keep "$0" without decimals');
  });
});
