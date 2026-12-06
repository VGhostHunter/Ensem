import { createReviewVerdictSchema, parseOutput, toStrictJsonSchema } from '@ensem/shared';
import type { InboxItem, Requirement } from '@ensem/shared';
import { describe, expect, it } from 'vitest';
import {
  computeBudgetResumeTransition,
  computeInboxReplyTransition,
  computeRejectionPlan,
  computeReviewerSessionHealPatch,
  computeReviewTransition,
  computeWriterSessionHealPatch,
  isDispatchStateCurrent,
  normalizeFailureSignature,
  resolveBudgetOutcome,
  validateReviewVerdictContract,
} from './transitions.ts';

function makeReq(overrides?: Partial<Requirement>): Requirement {
  return {
    id: 'r1',
    projectId: 'p1',
    title: 'Task',
    detail: 'Detail',
    kind: 'code',
    acceptance: ['ok'],
    highRisk: false,
    status: 'running',
    phase: 'writing',
    phasePayload: {},
    ord: 1,
    merged: false,
    createdAt: 1,
    ...overrides,
  };
}

function makeInbox(overrides?: Partial<InboxItem>): InboxItem {
  return {
    id: 'in1',
    projectId: 'p1',
    requirementId: 'r1',
    kind: 'question',
    reason: 'other',
    from: 'writer-a',
    text: 'Question?',
    status: 'answered',
    answer: 'ok',
    answerKind: 'text',
    createdAt: 1,
    answeredAt: 2,
    ...overrides,
  };
}

describe('pure requirement state transitions (transitions.ts)', () => {
  it('resolveBudgetOutcome evaluates relative deltas and absolute targets without downgrading', () => {
    expect(
      resolveBudgetOutcome(10, 10, makeInbox({ kind: 'escalation', reason: 'budget', answerKind: 'budget_increase', answerDelta: 5 })),
    ).toEqual({ authorized: true, nextBudget: 15 });

    // 连续两条 +5 累加：10 -> 15 -> 20
    expect(
      resolveBudgetOutcome(15, 10, makeInbox({ kind: 'escalation', reason: 'budget', answerKind: 'budget_increase', answerDelta: 5 })),
    ).toEqual({ authorized: true, nextBudget: 20 });

    // 绝对目标高于当前额度 -> 提升
    expect(
      resolveBudgetOutcome(10, 10, makeInbox({ kind: 'escalation', reason: 'budget', answerKind: 'budget_increase', answerBudget: 18 })),
    ).toEqual({ authorized: true, nextBudget: 18 });

    // 绝对目标低于已被其他通道调高的当前额度，但当前额度已高于已用次数 -> 不降额且放行解封
    expect(
      resolveBudgetOutcome(30, 10, makeInbox({ kind: 'escalation', reason: 'budget', answerKind: 'budget_increase', answerBudget: 15 })),
    ).toEqual({ authorized: true, nextBudget: 30 });

    // 绝对目标不高于当前额度且额度依然耗尽 -> 未授权
    expect(
      resolveBudgetOutcome(10, 10, makeInbox({ kind: 'escalation', reason: 'budget', answerKind: 'budget_increase', answerBudget: 10 })),
    ).toEqual({ authorized: false, currentBudget: 10 });

    // 非正向文本 -> 未授权
    expect(
      resolveBudgetOutcome(10, 10, makeInbox({ kind: 'escalation', reason: 'budget', answerKind: 'text' })),
    ).toEqual({ authorized: false, currentBudget: 10 });
  });

  it('computeInboxReplyTransition keeps online and offline tag/escape approval semantics identical', () => {
    // 离线批准 tags 审批时，若 resumePhase 为 awaiting_user 且带 pendingQuestions，绝不能强退 writing 吞掉问题
    const reqWithQ = makeReq({
      status: 'blocked',
      phase: 'awaiting_user',
      phasePayload: {
        pendingInboxId: 'ap-tag',
        waitingKind: 'approval',
        approvalSource: 'tags',
        resumePhase: 'awaiting_user',
        pendingQuestions: ['Which port?'],
        writerCallId: 'w1',
      },
    });
    const approvedTag = makeInbox({ id: 'ap-tag', kind: 'approval', answer: 'yes', answerKind: 'approve' });
    const offlineApprove = computeInboxReplyTransition(reqWithQ, approvedTag, { online: false });
    expect(offlineApprove.patch.phase).toBe('awaiting_user');
    expect(offlineApprove.patch.phasePayload?.pendingQuestions).toEqual(['Which port?']);
    expect(offlineApprove.patch.status).toBe('pending');

    // 离线拒绝 tags 审批：必须标记 writerCallId reject、需要重置工作区、并补发保留标签升级单保持 blocked
    const refusedTag = makeInbox({
      id: 'ap-tag',
      kind: 'approval',
      text: '检测到需要确认的工作区或标签变更，是否批准保留？\n- git-tag:v1.0',
      answer: 'no',
      answerKind: 'deny',
    });
    const offlineDeny = computeInboxReplyTransition(reqWithQ, refusedTag, { online: false });
    expect(offlineDeny.needsWorktreeReset).toBe(true);
    expect(offlineDeny.rejectCallId).toBe('w1');
    expect(offlineDeny.followUpEscalation?.text).toContain('git-tag:v1.0');
    expect(offlineDeny.patch.status).toBe('blocked');
    expect(offlineDeny.patch.phase).toBe('blocked');
    expect(offlineDeny.patch.writerSessionId).toBeNull();
  });

  it('computeInboxReplyTransition resets consecutiveRejections on non-budget escalation reply while preserving hasSwitchedWriter and failedWriters', () => {
    const req = makeReq({
      status: 'blocked',
      phase: 'blocked',
      approvedCommit: 'sha1',
      phasePayload: {
        consecutiveRejections: 3,
        hasSwitchedWriter: true,
        failedWriters: ['writer-a'],
        resumePhase: 'critic',
      },
    });
    const retryEsc = makeInbox({ kind: 'escalation', reason: 'other', answer: 'retry', answerKind: 'retry' });
    const retryPlan = computeInboxReplyTransition(req, retryEsc, { online: false });
    expect(retryPlan.patch.phase).toBe('critic');
    expect(retryPlan.patch.approvedCommit).toBeUndefined(); // preserved
    expect(retryPlan.patch.phasePayload).toMatchObject({
      consecutiveRejections: 0,
      hasSwitchedWriter: true,
      failedWriters: ['writer-a'],
    });

    const textEsc = makeInbox({ kind: 'escalation', reason: 'other', answer: 'use Map instead', answerKind: 'text' });
    const textPlan = computeInboxReplyTransition(req, textEsc, { online: false });
    expect(textPlan.patch.phase).toBe('writing');
    expect(textPlan.patch.approvedCommit).toBeNull();
    expect(textPlan.patch.phasePayload?.consecutiveRejections).toBe(0);
    expect(textPlan.patch.phasePayload?.failedWriters).toEqual(['writer-a']);
  });

  it('computeRejectionPlan records pendingWriterSwitch and failedWriters atomically on 3rd rejection', () => {
    const req = makeReq({
      phase: 'reviewing',
      phasePayload: { consecutiveRejections: 2, contributors: ['writer-a'] },
    });
    const plan = computeRejectionPlan({
      req,
      currentWriterId: 'writer-a',
      reason: 'bad logic',
      nextWriterId: 'writer-b',
      contributors: new Set(['writer-a']),
    });
    expect(plan.kind).toBe('switch_writer');
    expect(plan.patch.phase).toBe('writing');
    expect(plan.patch.phasePayload?.failedWriters).toEqual(['writer-a']);
    expect(plan.patch.phasePayload?.pendingWriterSwitch).toEqual({
      fromWriter: 'writer-a',
      toWriter: 'writer-b',
      reason: 'bad logic',
    });

    // 未发生换人的 escalate_no_alternative / escalate_exhausted 绝不能把现役写手打入 failedWriters 黑名单
    const noAlt = computeRejectionPlan({
      req: makeReq({ phase: 'reviewing', phasePayload: { consecutiveRejections: 2, contributors: ['writer-a'] } }),
      currentWriterId: 'writer-a',
      reason: 'still bad',
      nextWriterId: null,
      contributors: new Set(['writer-a']),
    });
    expect(noAlt.kind).toBe('escalate_no_alternative');
    expect(noAlt.patch.phasePayload?.failedWriters).toBeUndefined();

    const exhausted = computeRejectionPlan({
      req: makeReq({
        phase: 'reviewing',
        phasePayload: {
          consecutiveRejections: 2,
          hasSwitchedWriter: true,
          contributors: ['writer-b'],
          failedWriters: ['writer-a'],
        },
      }),
      currentWriterId: 'writer-b',
      reason: 'still bad after switch',
      nextWriterId: null,
      contributors: new Set(['writer-b']),
    });
    expect(exhausted.kind).toBe('escalate_exhausted');
    expect(exhausted.patch.phasePayload?.failedWriters).toEqual(['writer-a']);
  });

  it('T2.0b-2.2 P2-1: escalation retry never consumes or bypasses an unrelated pending approval slot', () => {
    const req = makeReq({
      status: 'blocked',
      phase: 'awaiting_user',
      phasePayload: {
        pendingInboxId: 'ap-1',
        waitingKind: 'approval',
        approvalSource: 'pre_gate_escape',
        approvalResumePhase: 'gating',
        resumePhase: 'gating',
      },
    });
    const escRetry = makeInbox({
      id: 'esc-1',
      kind: 'escalation',
      reason: 'other',
      answer: 'retry',
      answerKind: 'retry',
    });
    const plan = computeInboxReplyTransition(req, escRetry, { online: false });
    expect(plan.patch.phase).toBe('awaiting_user');
    expect(plan.patch.phasePayload?.pendingInboxId).toBe('ap-1');
    expect(plan.patch.phasePayload?.approvalSource).toBe('pre_gate_escape');
    expect(plan.patch.phasePayload?.approvalResumePhase).toBe('gating');
  });

  it('T2.0b-3.1: computeBudgetResumeTransition centralizes budget unblock phase transitions purely', () => {
    const blockedAtCritic = makeReq({
      status: 'blocked',
      phase: 'blocked',
      claimedBy: 'pid:1:old',
      claimedAt: 10,
      phasePayload: { resumePhase: 'critic', candidateHeadSha: 'abc' },
    });

    // 1. Remaining pending approval keeps requirement blocked in awaiting_user
    expect(
      computeBudgetResumeTransition(blockedAtCritic, {
        remainingPending: { id: 'ap-9', kind: 'approval' },
        hasUnconsumedSlotAnswer: false,
      }),
    ).toEqual({
      status: 'blocked',
      phase: 'awaiting_user',
      phasePayload: {
        resumePhase: 'critic',
        candidateHeadSha: 'abc',
        pendingInboxId: 'ap-9',
        waitingKind: 'approval',
      },
      claimedBy: null,
      claimedAt: null,
    });

    // 2. Unconsumed answered slot transitions to pending + awaiting_user so #stepAwaitingUser consumes it
    expect(
      computeBudgetResumeTransition(
        makeReq({
          status: 'blocked',
          phase: 'blocked',
          phasePayload: { pendingInboxId: 'q-1', waitingKind: 'question', resumePhase: 'writing' },
        }),
        { remainingPending: undefined, hasUnconsumedSlotAnswer: true },
      ),
    ).toEqual({
      status: 'pending',
      phase: 'awaiting_user',
      claimedBy: null,
      claimedAt: null,
    });

    // 3. Clean budget unblock restores resumePhase ('critic') and strips transient resumePhase
    expect(
      computeBudgetResumeTransition(blockedAtCritic, {
        remainingPending: undefined,
        hasUnconsumedSlotAnswer: false,
      }),
    ).toEqual({
      status: 'pending',
      phase: 'critic',
      phasePayload: { candidateHeadSha: 'abc' },
      claimedBy: null,
      claimedAt: null,
    });
  });

  it('T2.3b: normalizes volatile failure noise and escalates immediately on 2 consecutive identical failure signatures without switching writer', () => {
    const sigRun1 = normalizeFailureSignature(
      'gate',
      '2026-12-01T19:20:01.123Z [pid 48129] /private/var/folders/g4/abc/T/ensem-gate-cache-X91A/run: sandbox-exec: /Users/example/.ssh/id_rsa: Operation not permitted (142ms)',
    );
    const sigRun2 = normalizeFailureSignature(
      'gate',
      '2026-12-01T19:24:59.987Z [pid 99201] /var/folders/g4/abc/T/ensem-gate-cache-Z00B/run: sandbox-exec: /Users/example/.ssh/id_rsa: Operation not permitted (88ms)',
    );
    expect(normalizeFailureSignature('gate', '   ')).toBeUndefined();
    expect(sigRun1).toBeDefined();
    expect(sigRun1).toBe(sigRun2);
    expect(sigRun1).toContain('seatbelt_denied');

    const cmdMissing1 = normalizeFailureSignature('gate', '/bin/sh: cargo: command not found');
    const cmdMissing2 = normalizeFailureSignature('gate', 'zsh:1: command not found: cargo');
    expect(cmdMissing1).toBe('gate:command_not_found:cargo');
    expect(cmdMissing1).toBe(cmdMissing2);

    // 1st hit: retry_same_writer with repeatedFailureCount = 1
    const first = computeRejectionPlan({
      req: makeReq(),
      currentWriterId: 'writer-a',
      reason: 'Gate failed 1',
      nextWriterId: 'writer-b',
      contributors: new Set(['writer-a']),
      failureSignature: sigRun1!,
    });
    expect(first.kind).toBe('retry_same_writer');
    expect(first.patch.phasePayload?.lastFailureSignature).toBe(sigRun1);
    expect(first.patch.phasePayload?.repeatedFailureCount).toBe(1);

    // 2nd consecutive identical hit: escalate immediately, do NOT switch to writer-b, do NOT blacklist writer-a!
    const second = computeRejectionPlan({
      req: makeReq({ phasePayload: first.patch.phasePayload! }),
      currentWriterId: 'writer-a',
      reason: 'Gate failed 2',
      nextWriterId: 'writer-b',
      contributors: new Set(['writer-a']),
      failureSignature: sigRun2!,
    });
    expect(second.kind).toBe('escalate_repeated_failure');
    expect(second.patch.phasePayload?.repeatedFailureCount).toBe(2);
    expect(second.patch.phasePayload?.pendingWriterSwitch).toBeUndefined();
    expect(second.patch.phasePayload?.failedWriters).toBeUndefined();

    // User escalation reply clears repeatedFailureCount & lastFailureSignature
    const afterUserReply = computeInboxReplyTransition(
      makeReq({
        status: 'blocked',
        phase: 'blocked',
        phasePayload: { ...second.patch.phasePayload, resumePhase: 'writing' },
      }),
      makeInbox({ id: 'esc-rep', kind: 'escalation', answer: 'retry', answerKind: 'retry' }),
      { online: false },
    );
    expect(afterUserReply.patch.phasePayload?.repeatedFailureCount).toBeUndefined();
    expect(afterUserReply.patch.phasePayload?.lastFailureSignature).toBeUndefined();
  });

  it('clears attemptedCritics on non-budget critic retry while preserving it across budget resume', () => {
    const blockedAtCritic = makeReq({
      status: 'blocked',
      phase: 'blocked',
      phasePayload: {
        resumePhase: 'critic',
        candidateHeadSha: 'sha-1',
        attemptedCritics: ['deepseek-v4-flash'],
      },
    });

    const manualRetry = computeInboxReplyTransition(
      blockedAtCritic,
      makeInbox({ id: 'esc-c1', kind: 'escalation', reason: 'other', answer: 'retry', answerKind: 'retry' }),
      { online: false },
    );
    expect(manualRetry.patch.phase).toBe('critic');
    expect(manualRetry.patch.phasePayload?.attemptedCritics).toBeUndefined();

    const budgetRetry = computeInboxReplyTransition(
      blockedAtCritic,
      makeInbox({ id: 'esc-c2', kind: 'escalation', reason: 'budget', answer: 'retry', answerKind: 'retry' }),
      { online: false },
    );
    expect(budgetRetry.patch.phase).toBe('critic');
    expect(budgetRetry.patch.phasePayload?.attemptedCritics).toEqual(['deepseek-v4-flash']);

    const withPendingObj = makeReq({
      status: 'blocked',
      phase: 'blocked',
      phasePayload: {
        resumePhase: 'critic',
        candidateHeadSha: 'sha-1',
        attemptedReviewers: ['rev-a'],
        attemptedCritics: ['critic-a'],
        pendingCriticObjections: {
          critic: 'critic-a',
          candidateHeadSha: 'sha-1',
          objections: [{ severity: 'high', text: 'race' }],
        },
      } as never,
    });
    const textGuidance = computeInboxReplyTransition(
      withPendingObj,
      makeInbox({ id: 'esc-c3', kind: 'escalation', reason: 'other', answer: 'Rewrite lock', answerKind: 'text' }),
      { online: false },
    );
    expect(textGuidance.patch.phase).toBe('writing');
    expect(textGuidance.patch.phasePayload?.attemptedReviewers).toBeUndefined();
    expect(textGuidance.patch.phasePayload?.attemptedCritics).toBeUndefined();
    expect(textGuidance.patch.phasePayload).not.toHaveProperty('pendingCriticObjections');
  });

  it('T2.6: validates ReviewVerdict contract deterministically across pass, reject, and uncertain', () => {
    // 1. Only the zero-based numbering shown in the prompt is accepted.
    const validPass = validateReviewVerdictContract(
      {
        verdict: 'pass',
        score: 5,
        acceptanceChecks: [
          { criterionIndex: 0, met: true, evidence: 'src/a.ts#L10' },
          { criterionIndex: 1, met: true, evidence: 'src/a.test.ts#L22' },
        ],
        blockingIssues: [],
        nonBlockingNotes: ['Consider renaming temp var'],
        questionsForUser: [],
      },
      2,
    );
    expect(validPass.ok).toBe(true);

    const oneBasedPass = validateReviewVerdictContract(
      {
        verdict: 'pass',
        score: 4,
        acceptanceChecks: [
          { criterionIndex: 1, met: true, evidence: 'src/a.ts#L10' },
          { criterionIndex: 2, met: true, evidence: 'src/a.test.ts#L22' },
        ],
        blockingIssues: [],
        nonBlockingNotes: [],
        questionsForUser: [],
      },
      2,
    );
    expect(oneBasedPass).toMatchObject({ ok: false });
    expect(validateReviewVerdictContract({
      verdict: 'reject', score: 2, acceptanceChecks: [{ criterionIndex: 1, met: false, evidence: 'fixture' }],
      blockingIssues: [], nonBlockingNotes: [], questionsForUser: [],
    }, 3)).toMatchObject({ ok: false });
    expect(validateReviewVerdictContract({
      verdict: 'pass', score: 4, acceptanceChecks: [], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [],
    }, 0)).toEqual({ ok: true, normalizedChecks: [] });

    // 2. Invalid pass: missing criterion, unmet check, empty evidence, or non-empty blockingIssues / questionsForUser
    expect(
      validateReviewVerdictContract(
        {
          verdict: 'pass',
          score: 5,
          acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'only checked 1 of 2' }],
          blockingIssues: [],
          nonBlockingNotes: [],
          questionsForUser: [],
        },
        2,
      ).ok,
    ).toBe(false);

    expect(
      validateReviewVerdictContract(
        {
          verdict: 'pass',
          score: 4,
          acceptanceChecks: [{ criterionIndex: 0, met: false, evidence: 'broken' }],
          blockingIssues: [],
          nonBlockingNotes: [],
          questionsForUser: [],
        },
        1,
      ).ok,
    ).toBe(false);

    expect(
      validateReviewVerdictContract(
        {
          verdict: 'pass',
          score: 5,
          acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: '   ' }],
          blockingIssues: [],
          nonBlockingNotes: [],
          questionsForUser: [],
        },
        1,
      ).ok,
    ).toBe(false);

    expect(
      validateReviewVerdictContract(
        {
          verdict: 'pass',
          score: 4,
          acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'verified' }],
          blockingIssues: ['Race condition'],
          nonBlockingNotes: [],
          questionsForUser: [],
        },
        1,
      ).ok,
    ).toBe(false);

    // 3. Reject requires at least one blockingIssue or unmet acceptanceCheck (rejecting pure style nitpicks!)
    expect(
      validateReviewVerdictContract(
        {
          verdict: 'reject',
          score: 3,
          acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'works' }],
          blockingIssues: [],
          nonBlockingNotes: ['Prefer const arrow function'],
          questionsForUser: [],
        },
        1,
      ).ok,
    ).toBe(false);

    expect(
      validateReviewVerdictContract(
        {
          verdict: 'reject',
          score: 2,
          acceptanceChecks: [{ criterionIndex: 0, met: false, evidence: 'fails on negative input' }],
          blockingIssues: [],
          nonBlockingNotes: ['Nitpick ignored'],
          questionsForUser: [],
        },
        1,
      ).ok,
    ).toBe(true);

    // 4. Uncertain requires non-empty questionsForUser
    expect(
      validateReviewVerdictContract(
        {
          verdict: 'uncertain',
          score: 3,
          acceptanceChecks: [],
          blockingIssues: [],
          nonBlockingNotes: [],
          questionsForUser: ['   '],
        },
        1,
      ).ok,
    ).toBe(false);

    // Blank/whitespace elements in blockingIssues, nonBlockingNotes, or questionsForUser are rejected uniformly across all verdicts
    expect(
      validateReviewVerdictContract(
        {
          verdict: 'reject',
          score: 2,
          acceptanceChecks: [{ criterionIndex: 0, met: false, evidence: 'broken' }],
          blockingIssues: ['Real bug'],
          nonBlockingNotes: [],
          questionsForUser: [''],
        },
        1,
      ).ok,
    ).toBe(false);
    expect(
      validateReviewVerdictContract(
        {
          verdict: 'pass',
          score: 5,
          acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'verified' }],
          blockingIssues: [],
          nonBlockingNotes: ['   '],
          questionsForUser: [],
        },
        1,
      ).ok,
    ).toBe(false);

    expect(
      validateReviewVerdictContract(
        {
          verdict: 'uncertain',
          score: 3,
          acceptanceChecks: [{ criterionIndex: 0, met: false, evidence: 'Spec ambiguous on 0' }],
          blockingIssues: [],
          nonBlockingNotes: [],
          questionsForUser: ['Should 0 be accepted or rejected?'],
        },
        1,
      ).ok,
    ).toBe(true);

    // 5. createReviewVerdictSchema keeps strict JSON Schema compatibility and enforces contract in parseOutput
    const bounded = createReviewVerdictSchema(2);
    expect(toStrictJsonSchema(bounded).additionalProperties).toBe(false);
    expect(
      parseOutput(bounded, {
        verdict: 'pass',
        score: 5,
        acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'missing second criterion' }],
        blockingIssues: [],
        nonBlockingNotes: [],
        questionsForUser: [],
      }).ok,
    ).toBe(false);
  });

  it('T2.6: routes ReviewVerdict pass/reject/uncertain purely and verifies stage-agnostic dispatch state', () => {
    const baseReq = makeReq({
      acceptance: ['Exports greet()', 'Handles empty name'],
      writerModel: 'writer-a',
      writerSessionId: 'w-sess-1',
      phase: 'reviewing',
      phasePayload: {
        consecutiveRejections: 1,
        contributors: ['writer-a'],
        writerCallId: 'call-w1',
        writerSummary: 'Added greet()',
        candidateHeadSha: 'sha-cand-1',
        candidateBaseSha: 'sha-base-1',
      },
    });

    // 1. Pass with nonBlockingNotes resets rejections, keeps notes separate, and moves to critic
    const passPlan = computeReviewTransition({
      req: baseReq,
      verdict: {
        verdict: 'pass',
        score: 5,
        acceptanceChecks: [
          { criterionIndex: 0, met: true, evidence: 'greet.ts#L1' },
          { criterionIndex: 1, met: true, evidence: 'greet.test.ts#L8' },
        ],
        blockingIssues: [],
        nonBlockingNotes: ['  Could add JSDoc  ', ''],
        questionsForUser: [],
      },
      normalizedChecks: [
        { criterionIndex: 0, met: true, evidence: 'greet.ts#L1' },
        { criterionIndex: 1, met: true, evidence: 'greet.test.ts#L8' },
      ],
      candidateHeadSha: 'sha-cand-1',
      candidateBaseSha: 'sha-base-1',
      reviewerId: 'rev-opus',
      reviewerSessionId: 'r-sess-1',
      currentWriterId: 'writer-a',
      nextWriterId: 'writer-b',
      contributors: new Set(['writer-a']),
    });
    expect(passPlan.kind).toBe('pass');
    expect(passPlan.writerCallVerdict).toBe('pass');
    expect(passPlan.nonBlockingNotes).toEqual(['Could add JSDoc']);
    expect(passPlan.patch.phase).toBe('critic');
    expect(passPlan.patch.approvedCommit).toBe('sha-cand-1');
    expect(passPlan.patch.phasePayload?.consecutiveRejections).toBe(0);

    // 2. Reject injects ONLY blockingIssues + unmet acceptanceChecks into feedbackForWriter (omitting nonBlockingNotes!)
    const rejectPlan = computeReviewTransition({
      req: baseReq,
      verdict: {
        verdict: 'reject',
        score: 2,
        acceptanceChecks: [
          { criterionIndex: 0, met: true, evidence: 'greet.ts#L1' },
          { criterionIndex: 1, met: false, evidence: 'Throws TypeError on empty string' },
        ],
        blockingIssues: ['Empty string crashes greet("")'],
        nonBlockingNotes: ['PURE_STYLE_NIT_DO_NOT_SEND_TO_WRITER'],
        questionsForUser: [],
      },
      normalizedChecks: [
        { criterionIndex: 0, met: true, evidence: 'greet.ts#L1' },
        { criterionIndex: 1, met: false, evidence: 'Throws TypeError on empty string' },
      ],
      candidateHeadSha: 'sha-cand-1',
      candidateBaseSha: 'sha-base-1',
      reviewerId: 'rev-opus',
      reviewerSessionId: 'r-sess-1',
      currentWriterId: 'writer-a',
      nextWriterId: 'writer-b',
      contributors: new Set(['writer-a']),
    });
    expect(rejectPlan.kind).toBe('reject');
    expect(rejectPlan.writerCallVerdict).toBe('reject');
    expect(rejectPlan.patch.phase).toBe('writing');
    expect(rejectPlan.patch.phasePayload?.consecutiveRejections).toBe(2);
    expect(rejectPlan.patch.phasePayload?.feedbackForWriter).toContain('Empty string crashes greet("")');
    expect(rejectPlan.patch.phasePayload?.feedbackForWriter).toContain('Throws TypeError on empty string');
    expect(rejectPlan.patch.phasePayload?.feedbackForWriter).not.toContain(
      'PURE_STYLE_NIT_DO_NOT_SEND_TO_WRITER',
    );

    // 3. Uncertain routes to awaiting_user WITHOUT incrementing rejections or setting writerCallVerdict
    const uncertainPlan = computeReviewTransition({
      req: baseReq,
      verdict: {
        verdict: 'uncertain',
        score: 3,
        acceptanceChecks: [
          { criterionIndex: 0, met: true, evidence: 'greet.ts#L1' },
          { criterionIndex: 1, met: false, evidence: 'Unclear whether whitespace-only counts as empty' },
        ],
        blockingIssues: [],
        nonBlockingNotes: [],
        questionsForUser: ['Should whitespace-only names default to "World"?'],
      },
      normalizedChecks: [
        { criterionIndex: 0, met: true, evidence: 'greet.ts#L1' },
        { criterionIndex: 1, met: false, evidence: 'Unclear whether whitespace-only counts as empty' },
      ],
      candidateHeadSha: 'sha-cand-1',
      candidateBaseSha: 'sha-base-1',
      reviewerId: 'rev-opus',
      reviewerSessionId: 'r-sess-1',
      currentWriterId: 'writer-a',
      nextWriterId: 'writer-b',
      contributors: new Set(['writer-a']),
    });
    expect(uncertainPlan.kind).toBe('uncertain');
    expect(uncertainPlan.writerCallVerdict).toBeUndefined();
    expect(uncertainPlan.recordQualityScore).toBe(false);
    expect(uncertainPlan.patch.phase).toBe('awaiting_user');
    expect(uncertainPlan.patch.phasePayload?.consecutiveRejections).toBe(1);
    expect(uncertainPlan.patch.phasePayload?.pendingQuestions).toEqual([
      'Should whitespace-only names default to "World"?',
    ]);
    expect(uncertainPlan.patch.phasePayload?.questionFrom).toBe('rev-opus');
    expect(uncertainPlan.patch.phasePayload?.reviewerModel).toBe('rev-opus');
    expect(uncertainPlan.patch.phasePayload?.reviewerSessionId).toBe('r-sess-1');
    expect(uncertainPlan.patch.phasePayload?.candidateHeadSha).toBe('sha-cand-1');

    // Answering the question drains pendingQuestions and cleans up questionFrom
    const afterAnswer = computeInboxReplyTransition(
      makeReq({
        ...baseReq,
        status: 'blocked',
        phase: 'awaiting_user',
        phasePayload: {
          ...uncertainPlan.patch.phasePayload,
          pendingQuestions: [],
          pendingInboxId: 'q-rev-1',
          waitingKind: 'question',
          resumePhase: 'writing',
        },
      }),
      makeInbox({ id: 'q-rev-1', kind: 'question', from: 'rev-opus', answer: 'Yes, trim first', answerKind: 'text' }),
      { online: true },
    );
    expect(afterAnswer.patch.phase).toBe('writing');
    expect(afterAnswer.patch.phasePayload?.questionFrom).toBeUndefined();
    expect(afterAnswer.patch.phasePayload?.reviewerSessionId).toBe('r-sess-1');

    // 4. Stage-agnostic dispatch state validation
    const claimedReviewReq = makeReq({
      claimedBy: 'pid:100:owner-1',
      phase: 'reviewing',
      phasePayload: { candidateHeadSha: 'sha-cand-1' },
    });
    expect(
      isDispatchStateCurrent(claimedReviewReq, {
        ownerId: 'pid:100:owner-1',
        phase: 'reviewing',
        candidateHeadSha: 'sha-cand-1',
      }),
    ).toBe(true);
    expect(
      isDispatchStateCurrent(claimedReviewReq, {
        ownerId: 'pid:100:owner-1',
        phase: 'reviewing',
        candidateHeadSha: 'sha-other',
      }),
    ).toBe(false);
    expect(
      isDispatchStateCurrent(
        makeReq({ ...claimedReviewReq, phase: 'critic', approvedCommit: 'sha-cand-1' }),
        {
          ownerId: 'pid:100:owner-1',
          phase: 'reviewing',
          candidateHeadSha: 'sha-cand-1',
        },
      ),
    ).toBe(false);

    // 5. manualDraft + uncertain -> multi-question reply routes back to 'reviewing' WITHOUT setting feedbackForWriter
    const manualReq = makeReq({
      phase: 'reviewing',
      phasePayload: {
        manualDraft: true,
        writerSummary: 'Human draft',
        candidateHeadSha: 'sha-manual-1',
        candidateBaseSha: 'sha-base-m1',
      },
    });
    const manualUncertain = computeReviewTransition({
      req: manualReq,
      verdict: {
        verdict: 'uncertain',
        score: 3,
        acceptanceChecks: [{ criterionIndex: 0, met: false, evidence: 'Need confirmation' }],
        blockingIssues: [],
        nonBlockingNotes: [],
        questionsForUser: ['First question?', 'Second question?'],
      },
      normalizedChecks: [{ criterionIndex: 0, met: false, evidence: 'Need confirmation' }],
      candidateHeadSha: 'sha-manual-1',
      candidateBaseSha: 'sha-base-m1',
      reviewerId: 'rev-opus',
      reviewerSessionId: 'rev-s-manual',
      currentWriterId: 'writer-a',
      nextWriterId: null,
      contributors: new Set(),
    });
    expect(manualUncertain.patch.phase).toBe('awaiting_user');
    expect(manualUncertain.patch.phasePayload?.manualDraft).toBe(true);
    expect(manualUncertain.patch.phasePayload?.resumePhase).toBe('reviewing');

    // Answering Q1 keeps awaiting_user + resumePhase='reviewing'
    const afterQ1 = computeInboxReplyTransition(
      makeReq({
        ...manualReq,
        status: 'blocked',
        phase: 'awaiting_user',
        phasePayload: {
          ...manualUncertain.patch.phasePayload,
          pendingQuestions: ['Second question?'],
          pendingInboxId: 'qm-1',
          waitingKind: 'question',
        },
      }),
      makeInbox({ id: 'qm-1', kind: 'question', from: 'rev-opus', answer: 'Ans 1', answerKind: 'text' }),
      { online: true },
    );
    expect(afterQ1.patch.phase).toBe('awaiting_user');
    expect(afterQ1.patch.phasePayload?.resumePhase).toBe('reviewing');
    expect(afterQ1.patch.phasePayload?.manualDraft).toBe(true);

    // Answering Q2 routes directly back to 'reviewing' with NO feedbackForWriter!
    const afterQ2 = computeInboxReplyTransition(
      makeReq({
        ...manualReq,
        status: 'blocked',
        phase: 'awaiting_user',
        phasePayload: {
          ...afterQ1.patch.phasePayload,
          pendingQuestions: [],
          pendingInboxId: 'qm-2',
          waitingKind: 'question',
        },
      }),
      makeInbox({ id: 'qm-2', kind: 'question', from: 'rev-opus', answer: 'Ans 2', answerKind: 'text' }),
      { online: false },
    );
    expect(afterQ2.patch.phase).toBe('reviewing');
    expect(afterQ2.patch.phasePayload?.manualDraft).toBe(true);
    expect(afterQ2.patch.phasePayload?.feedbackForWriter).toBeUndefined();
    expect(afterQ2.patch.phasePayload?.candidateHeadSha).toBe('sha-manual-1');
    expect(afterQ2.patch.phasePayload?.reviewerSessionId).toBe('rev-s-manual');
  });

  it('heals broken writer and reviewer resumeSessionIds without incrementing failure streaks or dropping latest feedback', () => {
    const writerReq = makeReq({
      writerModel: 'writer-a',
      writerSessionId: 'stale-writer-sess',
      approvedCommit: 'old-head',
      criticApprovedCommit: 'old-critic',
      phasePayload: {
        consecutiveRejections: 1,
        lastFailureSignature: 'gate:some_prior_error',
        repeatedFailureCount: 1,
        contributors: ['writer-a'],
        reviewerModel: 'lead',
        reviewerSessionId: 'rev-s1',
        deliveredInboxIds: ['q-answered-1'],
        interruptNotes: ['Keep API backward compatible'],
        feedbackForWriter: '审阅未通过：请补齐负数边界校验',
      },
    });
    const writerHeal = computeWriterSessionHealPatch({
      req: writerReq,
      writerId: 'writer-a',
      carryOverDiffContext: '当前工作区已有 Diff：+export const v = 1;',
    });
    expect(writerHeal).toMatchObject({
      writerModel: 'writer-a',
      writerSessionId: null,
      approvedCommit: null,
      criticApprovedCommit: null,
      phase: 'writing',
    });
    expect(writerHeal.phasePayload).toEqual({
      consecutiveRejections: 1,
      lastFailureSignature: 'gate:some_prior_error',
      repeatedFailureCount: 1,
      contributors: ['writer-a'],
      reviewerModel: 'lead',
      reviewerSessionId: 'rev-s1',
      interruptNotes: ['Keep API backward compatible'],
      feedbackForWriter: '审阅未通过：请补齐负数边界校验',
      carryOverDiffContext: '当前工作区已有 Diff：+export const v = 1;',
    });

    const reviewerReq = makeReq({
      phase: 'reviewing',
      phasePayload: {
        candidateHeadSha: 'cand-sha-2',
        candidateBaseSha: 'base-sha-1',
        reviewerModel: 'lead',
        reviewerSessionId: 'stale-rev-sess',
        attemptedReviewers: ['timed-out-rev', 'lead'],
      },
    });
    const reviewerHeal = computeReviewerSessionHealPatch({
      req: reviewerReq,
      reviewerId: 'lead',
    });
    expect(reviewerHeal).toEqual({
      phase: 'reviewing',
      phasePayload: {
        candidateHeadSha: 'cand-sha-2',
        candidateBaseSha: 'base-sha-1',
        reviewerModel: 'lead',
        attemptedReviewers: ['timed-out-rev'],
      },
    });
  });
});
