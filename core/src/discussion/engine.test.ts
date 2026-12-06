import { describe, expect, it } from 'vitest';
import type { ModelProfile } from '@ensem/shared';
import { FakeRunner } from '../agents/fake.ts';
import { runDiscussion } from './engine.ts';

const MAIN: ModelProfile = {
  id: 'claude-opus',
  channel: 'agy',
  model: 'claude-opus-4-6-high',
  strengths: ['architecture', 'design'],
  costTier: 3,
  speedTier: 2,
};

const PEER_A: ModelProfile = {
  id: 'gpt-codex',
  channel: 'codex',
  model: 'gpt-5.3-codex',
  strengths: ['code', 'test'],
  costTier: 2,
  speedTier: 2,
};

const PEER_B: ModelProfile = {
  id: 'gemini-pro',
  channel: 'agy',
  model: 'gemini-2.5-pro-high',
  strengths: ['long-context', 'review'],
  costTier: 1,
  speedTier: 2,
};

describe('two-stage read-only discussion engine (T1.6)', () => {
  it('runs in projectDir with read-only sandbox, drafts proposals independently, and finishes on unanimous approve', async () => {
    const runner = new FakeRunner({
      'gpt-codex': [
        {
          sessionId: 'sess-codex-1',
          json: {
            proposal: 'CODEX_SECRET_PROPOSAL: use node:sqlite',
            risks: ['WAL lock'],
            questionsForUser: [],
          },
        },
        {
          sessionId: 'sess-codex-1',
          json: {
            verdict: 'approve',
            objections: [],
            questionsForUser: [],
          },
        },
      ],
      'gemini-pro': [
        {
          sessionId: 'sess-gemini-1',
          json: {
            proposal: 'GEMINI_SECRET_PROPOSAL: add migration version table',
            risks: [],
            questionsForUser: [],
          },
        },
        {
          sessionId: 'sess-gemini-1',
          json: {
            verdict: 'approve',
            objections: [],
            questionsForUser: [],
          },
        },
      ],
      'claude-opus': [
        {
          sessionId: 'sess-main-1',
          json: {
            draftPlan: 'Candidate v1: node:sqlite + schema_meta table',
            mergedQuestions: [],
          },
        },
        {
          sessionId: 'sess-main-1',
          json: {
            plan: 'Final Plan: node:sqlite + schema_meta table',
            dissent: [],
            questionsForUser: [],
          },
        },
      ],
    });

    const res = await runDiscussion({
      topic: 'Design local storage',
      projectDir: '/repo/my-project',
      main: MAIN,
      participants: [PEER_A, PEER_B],
      runner,
      ask: async () => 'unused',
    });

    expect(res).toEqual({
      plan: 'Final Plan: node:sqlite + schema_meta table',
      rounds: 1,
      consensus: true,
      dissent: [],
      effectiveMainId: 'claude-opus',
    });

    // 所有调用均在真实项目目录以 read-only 沙箱运行
    for (const call of runner.calls) {
      expect(call.cwd).toBe('/repo/my-project');
      expect(call.sandbox).toBe('read-only');
    }

    // 第 1 步各参与者独立起草，互不可见
    const firstCodexPrompt = runner.calls[0]!.prompt;
    const firstGeminiPrompt = runner.calls[1]!.prompt;
    expect(firstCodexPrompt).not.toContain('GEMINI_SECRET_PROPOSAL');
    expect(firstGeminiPrompt).not.toContain('CODEX_SECRET_PROPOSAL');
    expect(runner.calls[0]!.resumeSessionId).toBeUndefined();
    expect(runner.calls[1]!.resumeSessionId).toBeUndefined();

    // 挑刺确认轮次续用各自的 sessionId，且只传候选方案增量（不重复塞首轮各自提案）
    const critiqueCalls = runner.calls.filter(
      (c) => c.profile.id !== 'claude-opus' && c.resumeSessionId !== undefined,
    );
    expect(critiqueCalls).toHaveLength(2);
    expect(critiqueCalls[0]!.resumeSessionId).toBe('sess-codex-1');
    expect(critiqueCalls[1]!.resumeSessionId).toBe('sess-gemini-1');
    expect(critiqueCalls[0]!.prompt).toContain('Candidate v1');
    expect(critiqueCalls[0]!.prompt).not.toContain('GEMINI_SECRET_PROPOSAL');
  });

  it('main agent deduplicates questions into one batch and passes user answers into critique round', async () => {
    const asked: Array<{ q: string; from: string }> = [];
    const runner = new FakeRunner({
      'gpt-codex': [
        {
          sessionId: 's-a',
          json: {
            proposal: 'Build CLI',
            risks: [],
            questionsForUser: ['Need JSON output flag?', 'Target Node version?'],
          },
        },
        {
          sessionId: 's-a',
          json: { verdict: 'approve', objections: [], questionsForUser: [] },
        },
      ],
      'gemini-pro': [
        {
          sessionId: 's-b',
          json: {
            proposal: 'Build CLI with subcommands',
            risks: [],
            questionsForUser: ['Which Node version should we target?'],
          },
        },
        {
          sessionId: 's-b',
          json: { verdict: 'approve', objections: [], questionsForUser: [] },
        },
      ],
      'claude-opus': [
        {
          sessionId: 's-main',
          json: {
            draftPlan: 'CLI v1 draft',
            // 主 agent 将重复的 Node 版本提问合并为 1 条，共 2 条精炼问题
            mergedQuestions: ['Target Node 26 only?', 'Include --json flag in v1?'],
          },
        },
        {
          sessionId: 's-main',
          json: {
            plan: 'CLI v1 targeting Node 26 with --json',
            dissent: [],
            questionsForUser: [],
          },
        },
      ],
    });

    const res = await runDiscussion({
      topic: 'CLI design',
      projectDir: '/repo/cli',
      main: MAIN,
      participants: [PEER_A, PEER_B],
      runner,
      ask: async (q, from) => {
        asked.push({ q, from });
        return q.includes('Node 26') ? 'Yes, Node 26 only' : 'Yes, include --json';
      },
    });

    expect(asked).toEqual([
      { q: 'Target Node 26 only?', from: 'claude-opus' },
      { q: 'Include --json flag in v1?', from: 'claude-opus' },
    ]);
    expect(res.consensus).toBe(true);

    // 用户的回答作为增量上下文进入后续挑刺轮提示词
    const codexCritique = runner.calls.find(
      (c) => c.profile.id === 'gpt-codex' && c.resumeSessionId === 's-a',
    );
    expect(codexCritique?.prompt).toContain('Yes, Node 26 only');
    expect(codexCritique?.prompt).toContain('Yes, include --json');
  });

  it('stops at maxCritiqueRounds with consensus false and records dissent when objections persist', async () => {
    const runner = new FakeRunner({
      'gpt-codex': [
        {
          sessionId: 's-a',
          json: { proposal: 'Plan A', risks: [], questionsForUser: [] },
        },
        {
          sessionId: 's-a',
          json: { verdict: 'approve', objections: [], questionsForUser: [] },
        },
        {
          sessionId: 's-a',
          json: { verdict: 'approve', objections: [], questionsForUser: [] },
        },
      ],
      'gemini-pro': [
        {
          sessionId: 's-b',
          json: { proposal: 'Plan B', risks: [], questionsForUser: [] },
        },
        {
          sessionId: 's-b',
          json: {
            verdict: 'object',
            objections: ['Missing crash recovery check'],
            questionsForUser: [],
          },
        },
        {
          sessionId: 's-b',
          json: {
            verdict: 'object',
            objections: ['Still prefer two-phase WAL table'],
            questionsForUser: [],
          },
        },
      ],
      'claude-opus': [
        {
          sessionId: 's-main',
          json: { draftPlan: 'Draft v1', mergedQuestions: [] },
        },
        {
          sessionId: 's-main',
          json: { draftPlan: 'Draft v2 with git ancestor check', mergedQuestions: [] },
        },
        {
          sessionId: 's-main',
          json: {
            plan: 'Final Plan v2 with git ancestor check',
            dissent: ['gemini-pro preferred two-phase WAL table'],
            questionsForUser: [],
          },
        },
      ],
    });

    const res = await runDiscussion({
      topic: 'Crash recovery',
      projectDir: '/repo/app',
      main: MAIN,
      participants: [PEER_A, PEER_B],
      runner,
      ask: async () => '',
      maxCritiqueRounds: 2,
    });

    expect(res.consensus).toBe(false);
    expect(res.rounds).toBe(2);
    expect(res.plan).toBe('Final Plan v2 with git ancestor check');
    expect(res.dissent).toContain('gemini-pro preferred two-phase WAL table');
  });

  it('automatically fails over to an available participant as acting main when primary main hits rate_limited', async () => {
    const { Availability } = await import('../models/availability.ts');
    const avail = new Availability();
    const runner = new FakeRunner({
      'gpt-codex': [
        { sessionId: 's-codex', json: { proposal: 'Use ESM', risks: [], questionsForUser: [] } },
        { sessionId: 's-codex', json: { verdict: 'approve', objections: [], questionsForUser: [] } },
      ],
      'gemini-pro': [
        { sessionId: 's-gem', json: { proposal: 'Use node:test', risks: [], questionsForUser: [] } },
        // claude-opus 限流后，gemini-pro 或 gpt-codex 接任 acting main：allCandidates 顺序为 [MAIN, PEER_A(gpt-codex), PEER_B(gemini-pro)]
      ],
      'claude-opus': [
        { error: 'rate_limited', text: 'Third-party quota reached. Resets in 134h4m7s.', retryAfterMs: 482647000 },
      ],
    });
    // gpt-codex 接任 acting main：综合初稿 + 最终定稿；挑刺轮由剩余参会者 gemini-pro 执行
    runner.enqueue(
      'gpt-codex',
    );
    // 重新构造顺序清晰的队列：
    const failoverRunner = new FakeRunner({
      'gpt-codex': [
        { sessionId: 's-codex', json: { proposal: 'Use ESM', risks: [], questionsForUser: [] } },
        { sessionId: 'm-codex', json: { draftPlan: 'Fallback Draft: ESM + node:test', mergedQuestions: [] } },
        { sessionId: 'm-codex', json: { plan: 'Fallback Final: ESM + node:test', dissent: [], questionsForUser: [] } },
      ],
      'gemini-pro': [
        { sessionId: 's-gem', json: { proposal: 'Use node:test', risks: [], questionsForUser: [] } },
        { sessionId: 's-gem', json: { verdict: 'approve', objections: [], questionsForUser: [] } },
      ],
      'claude-opus': [
        { error: 'rate_limited', text: 'Third-party quota reached', retryAfterMs: 3600_000 },
      ],
    });

    const res = await runDiscussion({
      topic: 'Hello script',
      projectDir: '/repo/demo',
      main: MAIN,
      participants: [PEER_A, PEER_B],
      runner: failoverRunner,
      availability: avail,
      ask: async () => '',
    });

    expect(avail.isUp('claude-opus')).toBe(false);
    expect(res.effectiveMainId).toBe('gpt-codex');
    expect(res.consensus).toBe(true);
    expect(res.plan).toBe('Fallback Final: ESM + node:test');
  });

  it('incorporates final-round user answers into returned plan and marks consensus=false if all reviewers time out', async () => {
    // 1. 定稿阶段若产生最后提问，用户的回答必须进入最终返回的 plan
    const runnerWithFinalQ = new FakeRunner({
      'gpt-codex': [
        { sessionId: 'c1', json: { proposal: 'Draft CLI', risks: [], questionsForUser: [] } },
        { sessionId: 'c1', json: { verdict: 'approve', objections: [], questionsForUser: [] } },
      ],
      'claude-opus': [
        { sessionId: 'm1', json: { draftPlan: 'Use binary name foo', mergedQuestions: [] } },
        {
          sessionId: 'm1',
          json: {
            plan: 'Use binary name foo',
            dissent: [],
            questionsForUser: ['Final check: keep binary name foo or rename?'],
          },
        },
        {
          sessionId: 'm1',
          json: {
            plan: 'Use binary name bar-cli per user final answer',
            dissent: [],
            questionsForUser: [],
          },
        },
      ],
    });

    const finalQRes = await runDiscussion({
      topic: 'CLI naming',
      projectDir: '/repo/cli',
      main: MAIN,
      participants: [PEER_A],
      runner: runnerWithFinalQ,
      ask: async () => 'Rename it to bar-cli',
    });
    expect(finalQRes.plan).toContain('bar-cli');

    // 2. 挑刺复审轮所有参会者均超时失败（0 张有效 approve 票），不得伪报 consensus=true
    const timeoutRunner = new FakeRunner({
      'gpt-codex': [
        { sessionId: 'c2', json: { proposal: 'Idea', risks: [], questionsForUser: [] } },
        { error: 'timeout', text: 'Timed out during critique' },
      ],
      'claude-opus': [
        { sessionId: 'm2', json: { draftPlan: 'Candidate', mergedQuestions: [] } },
        { sessionId: 'm2', json: { plan: 'Fallback plan without peer signoff', dissent: [], questionsForUser: [] } },
      ],
    });

    const timeoutRes = await runDiscussion({
      topic: 'Timeout check',
      projectDir: '/repo/app',
      main: MAIN,
      participants: [PEER_A],
      runner: timeoutRunner,
      ask: async () => '',
      maxCritiqueRounds: 1,
    });
    expect(timeoutRes.consensus).toBe(false);
  });

  it('M1.2: marks consensus=false when 1 peer approves and 1 peer times out, and includes original topic and draft when finalizing without a reusable main sessionId', async () => {
    // 1. 两名受邀参会者：1 票 approve、1 票 timeout -> consensus 必须为 false，且主控定稿提示词不得宣称“全体参会成员已确认通过”
    const partialTimeoutRunner = new FakeRunner({
      'gpt-codex': [
        { sessionId: 'c-ok', json: { proposal: 'Approach A', risks: [], questionsForUser: [] } },
        { sessionId: 'c-ok', json: { verdict: 'approve', objections: [], questionsForUser: [] } },
      ],
      'gemini-pro': [
        { sessionId: 'g-to', json: { proposal: 'Approach B', risks: [], questionsForUser: [] } },
        { error: 'timeout', text: 'Timed out during critique vote' },
      ],
      'claude-opus': [
        { sessionId: 'm-pt', json: { draftPlan: 'Candidate Plan', mergedQuestions: [] } },
        {
          sessionId: 'm-pt',
          json: { plan: 'Lead finalized plan without full quorum', dissent: [], questionsForUser: [] },
        },
      ],
    });

    const ptRes = await runDiscussion({
      topic: 'Partial quorum check',
      projectDir: '/repo/app',
      main: MAIN,
      participants: [PEER_A, PEER_B],
      runner: partialTimeoutRunner,
      ask: async () => '',
      maxCritiqueRounds: 1,
    });
    expect(ptRes.consensus).toBe(false);
    const mainSynthesisCall = partialTimeoutRunner.calls.at(-1)!;
    expect(mainSynthesisCall.prompt).not.toContain('全体参会成员已确认通过');

    // 2. 定稿阶段主控无 sessionId（无可复用会话）时，带着最后答复重新定稿的提示词必须包含原始议题与原定稿草案
    const statelessMainRunner = new FakeRunner({
      'gpt-codex': [
        { sessionId: 'c-s', json: { proposal: 'Stateless peer', risks: [], questionsForUser: [] } },
        { sessionId: 'c-s', json: { verdict: 'approve', objections: [], questionsForUser: [] } },
      ],
      'claude-opus': [
        // 故意不返回 sessionId，模拟无状态渠道或跨模型接替后的新开主控调用
        { json: { draftPlan: 'Draft plan v1 scope', mergedQuestions: [] } },
        {
          json: {
            plan: 'Initial synthesis scope before final answer',
            dissent: [],
            questionsForUser: ['Should output format default to table or json?'],
          },
        },
        {
          json: {
            plan: 'Updated synthesis scope with table default',
            dissent: [],
            questionsForUser: [],
          },
        },
      ],
    });

    const statelessRes = await runDiscussion({
      topic: 'Stateless finalizer topic',
      projectDir: '/repo/cli',
      main: MAIN,
      participants: [PEER_A],
      runner: statelessMainRunner,
      ask: async () => 'Default to table',
    });
    expect(statelessRes.plan).toBe('Updated synthesis scope with table default');
    const finalRevisePrompt = statelessMainRunner.calls.at(-1)!.prompt;
    expect(finalRevisePrompt).toContain('Stateless finalizer topic');
    expect(finalRevisePrompt).toContain('Initial synthesis scope before final answer');
    expect(finalRevisePrompt).toContain('Default to table');
  });

  it('M1.3: injects initialQa into all discussion prompts on resume and reuses prior answers without re-asking identical questions', async () => {
    const askedQuestions: string[] = [];
    const runner = new FakeRunner({
      'gpt-codex': [
        {
          sessionId: 'r-codex',
          json: {
            proposal: 'Implement tagging with confirmed label',
            risks: [],
            questionsForUser: ['Which release label?'],
          },
        },
        {
          sessionId: 'r-codex',
          json: {
            verdict: 'approve',
            objections: [],
            questionsForUser: ['  which release label?  '],
          },
        },
      ],
      'claude-opus': [
        {
          sessionId: 'r-main',
          json: {
            draftPlan: 'Draft using LABEL_907',
            mergedQuestions: ['Which release label?', 'Need changelog entry?'],
          },
        },
        {
          sessionId: 'r-main',
          json: {
            plan: 'Final plan with LABEL_907 and changelog',
            dissent: [],
            questionsForUser: ['WHICH RELEASE LABEL?'],
          },
        },
      ],
    });

    const res = await runDiscussion({
      topic: 'Release tagging',
      projectDir: '/repo/release',
      main: MAIN,
      participants: [PEER_A],
      runner,
      initialQa: [{ question: 'Which release label?', answer: 'LABEL_907' }],
      ask: async (q) => {
        askedQuestions.push(q);
        return 'Yes, add changelog';
      },
    });

    expect(res.plan).toContain('LABEL_907');
    // 已有答复的 "Which release label?" 绝不重复询问，只问真正的新问题
    expect(askedQuestions).toEqual(['Need changelog entry?']);
    // 全部 4 轮调用（首轮提案、初稿汇总、挑刺确认、最终定稿）提示词均包含 LABEL_907
    expect(runner.calls).toHaveLength(4);
    for (const call of runner.calls) {
      expect(call.prompt).toContain('LABEL_907');
    }
  });

  it('T2.0c-3: executes Step 1 proposals and Step 3 critique votes in parallel and isolates per-call budget reservations on partial exhaustion', async () => {
    // 1. Verify Step 1 and Step 3 dispatch peer calls concurrently rather than sequentially
    let activeCount = 0;
    let maxStep1Concurrent = 0;
    let maxStep3Concurrent = 0;

    const parallelRunner = new FakeRunner({
      'gpt-codex': [
        {
          sessionId: 'p-codex',
          onRun: async () => {
            activeCount += 1;
            maxStep1Concurrent = Math.max(maxStep1Concurrent, activeCount);
            await new Promise((r) => setTimeout(r, 40));
            activeCount -= 1;
          },
          json: { proposal: 'Codex parallel', risks: [], questionsForUser: [] },
        },
        {
          sessionId: 'p-codex',
          onRun: async () => {
            activeCount += 1;
            maxStep3Concurrent = Math.max(maxStep3Concurrent, activeCount);
            await new Promise((r) => setTimeout(r, 40));
            activeCount -= 1;
          },
          json: { verdict: 'approve', objections: [], questionsForUser: [] },
        },
      ],
      'gemini-pro': [
        {
          sessionId: 'p-gemini',
          onRun: async () => {
            activeCount += 1;
            maxStep1Concurrent = Math.max(maxStep1Concurrent, activeCount);
            await new Promise((r) => setTimeout(r, 40));
            activeCount -= 1;
          },
          json: { proposal: 'Gemini parallel', risks: [], questionsForUser: [] },
        },
        {
          sessionId: 'p-gemini',
          onRun: async () => {
            activeCount += 1;
            maxStep3Concurrent = Math.max(maxStep3Concurrent, activeCount);
            await new Promise((r) => setTimeout(r, 40));
            activeCount -= 1;
          },
          json: { verdict: 'approve', objections: [], questionsForUser: [] },
        },
      ],
      'claude-opus': [
        { sessionId: 'p-main', json: { draftPlan: 'Draft v1', mergedQuestions: [] } },
        { sessionId: 'p-main', json: { plan: 'Final v1', dissent: [], questionsForUser: [] } },
      ],
    });

    const res = await runDiscussion({
      topic: 'Parallel check',
      projectDir: '/repo/parallel',
      main: MAIN,
      participants: [PEER_A, PEER_B],
      runner: parallelRunner,
      ask: async () => '',
    });
    expect(res.consensus).toBe(true);
    expect(maxStep1Concurrent).toBe(2);
    expect(maxStep3Concurrent).toBe(2);

    // 2. Verify partial budget exhaustion (budget=1 with 2 parallel peers) lets funded Peer A finish and persist its own reservation handle + checkpoint before throwing BudgetExhaustedError
    let remainingSlots = 1;
    const savedCalls: Array<{ modelId: string; reservationIds?: string[]; hasCheckpoint: boolean }> = [];
    const budgetRunner = new FakeRunner({
      'gpt-codex': [
        {
          sessionId: 'b-codex',
          onRun: async () => {
            await new Promise((r) => setTimeout(r, 35));
          },
          json: { proposal: 'Funded proposal', risks: [], questionsForUser: [] },
        },
      ],
      'gemini-pro': [
        {
          sessionId: 'b-gemini',
          json: { proposal: 'Unfunded proposal', risks: [], questionsForUser: [] },
        },
      ],
    });

    await expect(
      runDiscussion({
        topic: 'Partial budget',
        projectDir: '/repo/budget',
        main: MAIN,
        participants: [PEER_A, PEER_B],
        runner: budgetRunner,
        ask: async () => '',
        createCallBudget: (meta) => {
          let ids: string[] = [];
          return {
            reserve: () => {
              if (remainingSlots <= 0) return false;
              remainingSlots -= 1;
              ids.push(`res-${meta.modelId}`);
              return true;
            },
            takeReservedIds: () => {
              const out = ids;
              ids = [];
              return out;
            },
            release: () => {
              ids = [];
            },
          };
        },
        onCall: (ev) => {
          savedCalls.push({
            modelId: ev.modelId,
            ...(ev.reservationIds !== undefined ? { reservationIds: ev.reservationIds } : {}),
            hasCheckpoint: Boolean(ev.checkpoint),
          });
        },
      }),
    ).rejects.toThrow(/budget/i);

    expect(savedCalls).toEqual([
      { modelId: 'gpt-codex', reservationIds: ['res-gpt-codex'], hasCheckpoint: true },
    ]);
  });
});
