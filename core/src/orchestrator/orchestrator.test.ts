import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ModelProfile } from '@ensem/shared';
import { FakeRunner } from '../agents/fake.ts';
import { Inbox } from '../inbox.ts';
import { Availability } from '../models/availability.ts';
import { openStore } from '../store/repos.ts';
import { GitWorkspaceManager } from '../workspace/git.ts';
import { Orchestrator } from './orchestrator.ts';

const PROFILES: ModelProfile[] = [
  {
    id: 'claude-opus',
    channel: 'agy',
    model: 'claude-opus-4-6-high',
    strengths: ['design', 'review', 'architecture'],
    costTier: 3,
    speedTier: 2,
  },
  {
    id: 'gpt-codex',
    channel: 'codex',
    model: 'gpt-5.3-codex',
    strengths: ['code', 'test'],
    costTier: 2,
    speedTier: 2,
  },
  {
    id: 'gemini-pro',
    channel: 'agy',
    model: 'gemini-2.5-pro-high',
    strengths: ['long-context', 'code', 'review'],
    costTier: 3,
    speedTier: 2,
  },
];

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

async function setupEnv(opts?: { checkCommand?: string; callBudget?: number; allowed?: string[] }) {
  const projectDir = makeTempDir('ensem-orch-proj-');
  const wtRoot = makeTempDir('ensem-orch-wt-');
  writeFileSync(join(projectDir, 'README.md'), '# Demo\n');

  const workspace = new GitWorkspaceManager({ worktreesRoot: wtRoot });
  await workspace.initProject(projectDir, { allowInit: true });

  const store = openStore(':memory:');
  const inbox = new Inbox(store);
  const availability = new Availability();

  store.insertProject({
    id: 'p1',
    name: 'Demo',
    dir: projectDir,
    status: 'active',
    allowedModels: opts?.allowed ?? ['claude-opus', 'gpt-codex', 'gemini-pro'],
    mainModel: opts?.allowed && !opts.allowed.includes('claude-opus') ? opts.allowed[0]! : 'claude-opus',
    config: {
      callBudget: opts?.callBudget ?? 50,
      ...(opts?.checkCommand ? { checkCommand: opts.checkCommand } : {}),
    },
  });

  return { projectDir, wtRoot, workspace, store, inbox, availability };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('serial orchestrator & planner (T1.8 & T1.9)', () => {
  it('planRequirements creates ordered requirements with acceptance criteria and escalates on empty split', async () => {
    const env = await setupEnv();
    try {
      const runner = new FakeRunner({
        'claude-opus': [
          {
            json: {
              requirements: [
                {
                  title: 'Step 1',
                  detail: 'Create math.ts',
                  kind: 'code',
                  acceptance: ['exports add(a,b)'],
                  highRisk: false,
                  targetFiles: ['math.ts'],
                  relatedTests: [],
                  constraints: [],
                },
                {
                  title: 'Step 2',
                  detail: 'Add CLI entry',
                  kind: 'code',
                  acceptance: ['prints sum'],
                  highRisk: true,
                  targetFiles: [],
                  relatedTests: [],
                  constraints: [],
                },
              ],
            },
          },
          {
            json: { requirements: [] },
          },
        ],
      });

      const orch = new Orchestrator({
        store: env.store,
        runner,
        inbox: env.inbox,
        workspace: env.workspace,
        availability: env.availability,
        profiles: PROFILES,
      });

      const created = await orch.planRequirements('p1', 'Build math CLI');
      expect(created).toHaveLength(2);
      expect(created.map((r) => r.ord)).toEqual([1, 2]);
      expect(created[0]?.acceptance).toEqual(['exports add(a,b)']);
      expect(created[1]?.highRisk).toBe(true);

      // 空拆分触发 escalation 进收件箱
      const empty = await orch.planRequirements('p1', 'Empty plan');
      expect(empty).toEqual([]);
      expect(env.inbox.list('p1', 'pending').some((i) => i.kind === 'escalation')).toBe(true);
    } finally {
      env.inbox.close();
      env.store.close();
    }
  });

  it('passing review merges into ensem/work, failing gate counts as rejection without calling reviewer, and pass resets counter', async () => {
    // checkCommand 要求 ok.txt 内容必须为 "pass"
    const env = await setupEnv({ checkCommand: 'grep -q "^pass$" ok.txt' });
    try {
      env.store.insertRequirement({
        id: 'r1',
        projectId: 'p1',
        title: 'Write ok.txt',
        detail: 'Write pass into ok.txt',
        kind: 'code',
        acceptance: ['ok.txt contains pass'],
        highRisk: false,
        status: 'pending',
        ord: 1,
        merged: false,
      });

      const runner = new FakeRunner({
        // gpt-codex 作为首选 code writer：第 1 次写错导致 gate 失败，第 2 次续同会话修好
        'gpt-codex': [
          {
            sessionId: 'w-sess-1',
            onRun: (req) => writeFileSync(join(req.cwd, 'ok.txt'), 'wrong\n'),
            json: { summary: 'first try', filesTouched: ['ok.txt'], questionsForUser: [] },
          },
          {
            sessionId: 'w-sess-1',
            onRun: (req) => writeFileSync(join(req.cwd, 'ok.txt'), 'pass\n'),
            json: { summary: 'fixed gate', filesTouched: ['ok.txt'], questionsForUser: [] },
          },
        ],
        'claude-opus': [
          {
            sessionId: 'rev-1',
            json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'Meets acceptance' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] },
          },
        ],
      });

      const orch = new Orchestrator({
        store: env.store,
        runner,
        inbox: env.inbox,
        workspace: env.workspace,
        availability: env.availability,
        profiles: PROFILES,
      });

      const status = await orch.runRequirement('r1');
      expect(status).toBe('done');
      expect(env.store.getRequirement('r1')?.merged).toBe(true);
      expect(git(env.projectDir, 'show', 'ensem/work:ok.txt')).toBe('pass');

      // 第 1 次闸门失败没有调用 reviewer，所以 reviewer 总共只调用了 1 次；writer 第 2 次复用了 w-sess-1
      const reviewerCalls = runner.calls.filter((c) => c.profile.id === 'claude-opus');
      expect(reviewerCalls).toHaveLength(1);
      const writerCalls = runner.calls.filter((c) => c.profile.id === 'gpt-codex');
      expect(writerCalls).toHaveLength(2);
      expect(writerCalls[1]?.resumeSessionId).toBe('w-sess-1');
    } finally {
      env.inbox.close();
      env.store.close();
    }
  });

  it('three consecutive rejections switch writer (CONTINUE keeps worktree, REDO discards) and escalates after another three rejections', async () => {
    const env = await setupEnv();
    try {
      env.store.insertRequirement({
        id: 'r-switch',
        projectId: 'p1',
        title: 'Hard task',
        detail: 'Tricky',
        kind: 'code',
        acceptance: ['works'],
        highRisk: false,
        status: 'pending',
        ord: 1,
        merged: false,
      });

      let sawPartialInSwitchedWriter = false;
      const runner = new FakeRunner({
        // 第一个 writer (gpt-codex) 连续 3 次被审阅打回
        'gpt-codex': [
          {
            sessionId: 'w1',
            onRun: (req) => writeFileSync(join(req.cwd, 'partial.txt'), 'draft-from-codex'),
            json: { summary: 'try 1', filesTouched: ['partial.txt'], questionsForUser: [] },
          },
          { sessionId: 'w1', json: { summary: 'try 2', filesTouched: [], questionsForUser: [] } },
          { sessionId: 'w1', json: { summary: 'try 3', filesTouched: [], questionsForUser: [] } },
        ],
        // 换人后第二个 writer (gemini-pro) 接手（CONTINUE 保留了 partial.txt），再连续 3 次被打回触发升级
        'gemini-pro': [
          {
            sessionId: 'w2',
            onRun: (req) => {
              sawPartialInSwitchedWriter = existsSync(join(req.cwd, 'partial.txt'));
            },
            json: { summary: 'gemini try 1', filesTouched: [], questionsForUser: [] },
          },
          { sessionId: 'w2', json: { summary: 'gemini try 2', filesTouched: [], questionsForUser: [] } },
          { sessionId: 'w2', json: { summary: 'gemini try 3', filesTouched: [], questionsForUser: [] } },
        ],
        // claude-opus 担任 reviewer（6 次 reject）+ 第 3 次打回后的主控换人决策（选 CONTINUE）
        'claude-opus': [
          { json: { verdict: 'reject', score: 2, acceptanceChecks: [{ criterionIndex: 0, met: false, evidence: 'bad 1' }], blockingIssues: ['bad 1'], nonBlockingNotes: [], questionsForUser: [] } },
          { json: { verdict: 'reject', score: 2, acceptanceChecks: [{ criterionIndex: 0, met: false, evidence: 'bad 2' }], blockingIssues: ['bad 2'], nonBlockingNotes: [], questionsForUser: [] } },
          { json: { verdict: 'reject', score: 2, acceptanceChecks: [{ criterionIndex: 0, met: false, evidence: 'bad 3' }], blockingIssues: ['bad 3'], nonBlockingNotes: [], questionsForUser: [] } },
          { json: { decision: 'CONTINUE', reason: 'Partial file is salvageable' } },
          { json: { verdict: 'reject', score: 2, acceptanceChecks: [{ criterionIndex: 0, met: false, evidence: 'bad 4' }], blockingIssues: ['bad 4'], nonBlockingNotes: [], questionsForUser: [] } },
          { json: { verdict: 'reject', score: 2, acceptanceChecks: [{ criterionIndex: 0, met: false, evidence: 'bad 5' }], blockingIssues: ['bad 5'], nonBlockingNotes: [], questionsForUser: [] } },
          { json: { verdict: 'reject', score: 2, acceptanceChecks: [{ criterionIndex: 0, met: false, evidence: 'bad 6' }], blockingIssues: ['bad 6'], nonBlockingNotes: [], questionsForUser: [] } },
        ],
      });

      const orch = new Orchestrator({
        store: env.store,
        runner,
        inbox: env.inbox,
        workspace: env.workspace,
        availability: env.availability,
        profiles: PROFILES,
      });

      const status = await orch.runRequirement('r-switch');
      expect(status).toBe('blocked');
      expect(sawPartialInSwitchedWriter).toBe(true);
      const pending = env.inbox.list('p1', 'pending');
      expect(pending).toHaveLength(1);
      expect(pending[0]?.kind).toBe('escalation');
      expect(pending[0]?.context).toContain('worktree');

      // 再测 REDO：丢弃之前工作区文件
      env.store.insertRequirement({
        id: 'r-redo',
        projectId: 'p1',
        title: 'Redo task',
        detail: 'Start fresh on switch',
        kind: 'code',
        acceptance: ['clean'],
        highRisk: false,
        status: 'pending',
        ord: 2,
        merged: false,
      });

      let sawDirtyOnRedo = true;
      const runnerRedo = new FakeRunner({
        'gpt-codex': [
          {
            onRun: (req) => writeFileSync(join(req.cwd, 'dirty.txt'), 'discard-me'),
            json: { summary: '1', filesTouched: ['dirty.txt'], questionsForUser: [] },
          },
          { json: { summary: '2', filesTouched: [], questionsForUser: [] } },
          { json: { summary: '3', filesTouched: [], questionsForUser: [] } },
        ],
        'gemini-pro': [
          {
            onRun: (req) => {
              sawDirtyOnRedo = existsSync(join(req.cwd, 'dirty.txt'));
              writeFileSync(join(req.cwd, 'clean.txt'), 'ok');
            },
            json: { summary: 'fresh', filesTouched: ['clean.txt'], questionsForUser: [] },
          },
        ],
        'claude-opus': [
          { json: { verdict: 'reject', score: 1, acceptanceChecks: [{ criterionIndex: 0, met: false, evidence: '1' }], blockingIssues: ['1'], nonBlockingNotes: [], questionsForUser: [] } },
          { json: { verdict: 'reject', score: 1, acceptanceChecks: [{ criterionIndex: 0, met: false, evidence: '2' }], blockingIssues: ['2'], nonBlockingNotes: [], questionsForUser: [] } },
          { json: { verdict: 'reject', score: 1, acceptanceChecks: [{ criterionIndex: 0, met: false, evidence: '3' }], blockingIssues: ['3'], nonBlockingNotes: [], questionsForUser: [] } },
          { json: { decision: 'REDO', reason: 'Start clean' } },
          { json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'Clean pass' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } },
        ],
      });
      const orchRedo = new Orchestrator({
        store: env.store,
        runner: runnerRedo,
        inbox: env.inbox,
        workspace: env.workspace,
        availability: env.availability,
        profiles: PROFILES,
      });
      expect(await orchRedo.runRequirement('r-redo')).toBe('done');
      expect(sawDirtyOnRedo).toBe(false);
    } finally {
      env.inbox.close();
      env.store.close();
    }
  });

  it('handles not_logged_in skip, no-reviewer escalation, escape refusal discard, callBudget escalation, pause/resume, interrupt note, and highRisk critic amend/interrupt', async () => {
    const outsideDir = makeTempDir('ensem-orch-out-');
    writeFileSync(join(outsideDir, 'sec.txt'), 'x');

    // 1. 无合格审阅者时不崩溃而是升级收件箱
    const envSingle = await setupEnv({ allowed: ['gpt-codex'] });
    try {
      envSingle.store.insertRequirement({
        id: 'r-norev',
        projectId: 'p1',
        title: 'Solo',
        detail: 'Solo',
        kind: 'code',
        acceptance: ['ok'],
        highRisk: false,
        status: 'pending',
        ord: 1,
        merged: false,
      });
      const soloRunner = new FakeRunner({
        'gpt-codex': [
          {
            onRun: (req) => writeFileSync(join(req.cwd, 'a.txt'), '1'),
            json: { summary: 'done', filesTouched: ['a.txt'], questionsForUser: [] },
          },
        ],
      });
      const orchSingle = new Orchestrator({
        store: envSingle.store,
        runner: soloRunner,
        inbox: envSingle.inbox,
        workspace: envSingle.workspace,
        availability: envSingle.availability,
        profiles: PROFILES,
      });
      expect(await orchSingle.runRequirement('r-norev')).toBe('blocked');
      expect(envSingle.inbox.list('p1', 'pending')[0]?.kind).toBe('escalation');
    } finally {
      envSingle.inbox.close();
      envSingle.store.close();
    }

    // 2. not_logged_in 自动换人 + 越界拒绝重做 + 高风险需求触发挑刺 amend（不计打回）+ interrupt 备注 + 串行执行与预算升级
    const env = await setupEnv({ callBudget: 20 });
    try {
      env.store.insertRequirement({
        id: 'r1',
        projectId: 'p1',
        title: 'High risk auth',
        detail: 'Auth module',
        kind: 'code',
        acceptance: ['safe'],
        highRisk: true,
        status: 'pending',
        ord: 1,
        merged: false,
      });
      env.store.insertRequirement({
        id: 'r2',
        projectId: 'p1',
        title: 'Second serial task',
        detail: 'Follow up',
        kind: 'code',
        acceptance: ['second ok'],
        highRisk: false,
        status: 'pending',
        ord: 2,
        merged: false,
      });

      // 自动拒绝第一次越界软链接审批
      env.inbox.onChange((item) => {
        if (item.status === 'pending' && item.kind === 'approval') {
          env.inbox.answer(item.id, false);
        }
      });

      const runner = new FakeRunner({
        // gpt-codex 未登录，自动标记不可用并切到 gemini-pro 写
        'gpt-codex': [{ error: 'not_logged_in', text: '401 Unauthorized' }],
        'gemini-pro': [
          // 第 1 次写了一个越界软链接，审批被拒后丢弃工作区重做
          {
            sessionId: 'g-1',
            onRun: (req) => {
              writeFileSync(join(req.cwd, 'auth.ts'), 'export const a = 1;\n');
              symlinkSync(join(outsideDir, 'sec.txt'), join(req.cwd, 'bad-link'));
            },
            json: { summary: 'with symlink', filesTouched: ['auth.ts'], questionsForUser: [] },
          },
          // 第 2 次干净实现，审阅通过后触发 highRisk 挑刺（critic 提异议 -> main 判 amend）
          {
            sessionId: 'g-2',
            onRun: (req) => writeFileSync(join(req.cwd, 'auth.ts'), 'export const a = 2;\n'),
            json: { summary: 'clean', filesTouched: ['auth.ts'], questionsForUser: [] },
          },
          // 第 3 次按 critic amend 重做（并包含用户的 interrupt 备注）
          {
            sessionId: 'g-2',
            onRun: (req) => writeFileSync(join(req.cwd, 'auth.ts'), 'export const a = 3;\n'),
            json: { summary: 'amended', filesTouched: ['auth.ts'], questionsForUser: [] },
          },
          // r2 的写入
          {
            sessionId: 'g-r2',
            onRun: (req) => writeFileSync(join(req.cwd, 'second.ts'), 'export const b = 1;\n'),
            json: { summary: 'r2 done', filesTouched: ['second.ts'], questionsForUser: [] },
          },
        ],
        'claude-opus': [
          // r1 第 1 次因越界软链在进入审阅前即被拦截重置，不消耗审阅调用；
          // r1 第 2 次干净实现 -> 审阅 pass -> 挑刺（claude-opus 作为唯一非作者可用模型当 critic）-> main 判 amend
          { json: { verdict: 'pass', score: 4, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'ok' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } },
          { json: { objections: [{ severity: 'high', text: 'Check token expiry' }], nonBlockingNotes: [] } },
          { json: { decision: 'amend', reason: 'Add expiry check' } },
          // r1 amend 后审阅 pass -> 挑刺无异议 -> 合并
          { json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'solid' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } },
          { json: { objections: [], nonBlockingNotes: [] } },
          // r2 审阅 pass -> 合并（r2 非 highRisk，不额外调 critic）
          { json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'r2 good' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } },
        ],
      });

      const orch = new Orchestrator({
        store: env.store,
        runner,
        inbox: env.inbox,
        workspace: env.workspace,
        availability: env.availability,
        profiles: PROFILES,
        rng: () => 0.1,
      });

      orch.interrupt('r1', 'USER_NOTE_USE_CONSTANT_TIME_COMPARE');
      await orch.runProject('p1');

      expect(env.availability.isUp('gpt-codex')).toBe(false);
      expect(env.store.getRequirement('r1')?.status).toBe('done');
      expect(env.store.getRequirement('r2')?.status).toBe('done');
      expect(git(env.projectDir, 'show', 'ensem/work:auth.ts')).toBe('export const a = 3;');
      expect(git(env.projectDir, 'show', 'ensem/work:second.ts')).toBe('export const b = 1;');

      // 验证 interrupt 备注已进入 writer 提示词，且 critic 调用已记入 CallRecord
      const geminiPrompts = runner.calls
        .filter((c) => c.profile.id === 'gemini-pro')
        .map((c) => c.prompt);
      expect(geminiPrompts.some((p) => p.includes('USER_NOTE_USE_CONSTANT_TIME_COMPARE'))).toBe(
        true,
      );
      const r1Calls = env.store.listCalls('r1');
      expect(r1Calls.some((c) => c.role === 'critic')).toBe(true);

      // 3. 测试 pause / resume 与 callBudget 升级
      env.store.updateProject('p1', { config: { callBudget: r1Calls.length + 2 } });
      env.store.insertRequirement({
        id: 'r3',
        projectId: 'p1',
        title: 'Over budget task',
        detail: 'Exceeds budget',
        kind: 'code',
        acceptance: ['ok'],
        highRisk: false,
        status: 'pending',
        ord: 3,
        merged: false,
      });
      orch.pause('p1');
      await orch.runProject('p1');
      // 暂停状态下未执行 r3
      expect(env.store.getRequirement('r3')?.status).toBe('pending');

      // 恢复运行后触及 callBudget 升级为 blocked
      await orch.resume('p1');
      expect(env.store.getRequirement('r3')?.status).toBe('blocked');
      expect(
        env.inbox.list('p1', 'pending').some((i) => i.text.toLowerCase().includes('budget')),
      ).toBe(true);
    } finally {
      env.inbox.close();
      env.store.close();
    }
  });

  it('M1.1: prevents writer-failover self-review, enforces callBudget before critic, escalates high-severity critic objection on main timeout, prevents dual-executor race, and preserves manual worktree edits across resume', async () => {
    // 1. A 写 -> B 审打回 -> A 限流下线 -> B 接手写 -> 只剩 A/B 时绝不允许 B 自己审自己，必须升级收件箱
    const envSelfRev = await setupEnv({ allowed: ['gpt-codex', 'claude-opus'] });
    try {
      envSelfRev.store.insertRequirement({
        id: 'r-self',
        projectId: 'p1',
        title: 'No self review',
        detail: 'Check failover',
        kind: 'code',
        acceptance: ['ok'],
        highRisk: false,
        status: 'pending',
        ord: 1,
        merged: false,
      });
      const selfRunner = new FakeRunner({
        'gpt-codex': [
          {
            sessionId: 'w-a',
            onRun: (req) => writeFileSync(join(req.cwd, 'x.ts'), 'export const x = 1;\n'),
            json: { summary: 'a1', filesTouched: ['x.ts'], questionsForUser: [] },
          },
          { error: 'rate_limited', text: '429 rate_limit', retryAfterMs: 60_000 },
        ],
        'claude-opus': [
          // 第一次作为审阅者打回 A
          { sessionId: 'rev-b', json: { verdict: 'reject', score: 2, acceptanceChecks: [{ criterionIndex: 0, met: false, evidence: 'fix edge case' }], blockingIssues: ['fix edge case'], nonBlockingNotes: [], questionsForUser: [] } },
          // A 限流后，B 接手作为写手完成修改
          {
            sessionId: 'w-b',
            onRun: (req) => writeFileSync(join(req.cwd, 'x.ts'), 'export const x = 2;\n'),
            json: { summary: 'b wrote', filesTouched: ['x.ts'], questionsForUser: [] },
          },
          // 若错误复用了旧 reviewerSessionId，就会消费这条虚假 pass；正确行为是不调用它并直接升级 blocked！
          { sessionId: 'rev-b', json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'SELF_REVIEW_BUG' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } },
        ],
      });
      const orchSelf = new Orchestrator({
        store: envSelfRev.store,
        runner: selfRunner,
        inbox: envSelfRev.inbox,
        workspace: envSelfRev.workspace,
        availability: envSelfRev.availability,
        profiles: PROFILES,
      });
      expect(await orchSelf.runRequirement('r-self')).toBe('blocked');
      expect(envSelfRev.store.getRequirement('r-self')?.merged).toBe(false);
    } finally {
      envSelfRev.inbox.close();
      envSelfRev.store.close();
    }

    // 2. 严格模式下 callBudget=2：写(1) + 审(2) 后在启动挑刺(3)前必须被预算门卫拦下
    const envBudget = await setupEnv({ callBudget: 2 });
    try {
      envBudget.store.insertRequirement({
        id: 'r-b2',
        projectId: 'p1',
        title: 'Strict budget 2',
        detail: 'Check critic budget gate',
        kind: 'code',
        acceptance: ['ok'],
        highRisk: true,
        status: 'pending',
        ord: 1,
        merged: false,
      });
      const budgetRunner = new FakeRunner({
        'gpt-codex': [
          {
            onRun: (req) => writeFileSync(join(req.cwd, 'b.ts'), 'export const b = 1;\n'),
            json: { summary: 'ok', filesTouched: ['b.ts'], questionsForUser: [] },
          },
        ],
        'claude-opus': [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'ok' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
        'gemini-pro': [{ json: { objections: [], nonBlockingNotes: [] } }],
      });
      const orchBudget = new Orchestrator({
        store: envBudget.store,
        runner: budgetRunner,
        inbox: envBudget.inbox,
        workspace: envBudget.workspace,
        availability: envBudget.availability,
        profiles: PROFILES,
        strictCritic: true,
        rng: () => 0.9,
      });
      expect(await orchBudget.runRequirement('r-b2')).toBe('blocked');
      expect(envBudget.store.countProjectCalls('p1')).toBe(2);

      // 用户在收件箱回复 "+5" 增加预算后 resume，保留已有外置 worktree 中的手动补充文件并顺利合并
      const esc = envBudget.inbox.list('p1', 'pending')[0]!;
      const wsExistingPath = join(envBudget.wtRoot, 'p1', 'r-b2');
      writeFileSync(join(wsExistingPath, 'manual.ts'), 'export const manual = true;\n');
      envBudget.inbox.answer(esc.id, '+5');
      // 因 worktree 新增了未审文件 manual.ts，自动重新过审后带 manual.ts 一起合并进 ensem/work！
      budgetRunner.enqueue('gpt-codex', {
        onRun: req => expect(git(req.cwd, 'status', '--porcelain', '--', 'manual.ts')).toBe('?? manual.ts'),
        json: { summary: 'kept manual.ts', filesTouched: ['manual.ts'], questionsForUser: [] },
      });
      budgetRunner.enqueue('claude-opus', {
        json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'manual.ts reviewed ok' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] },
      });
      await orchBudget.resume('p1');
      expect(envBudget.store.getRequirement('r-b2')?.status).toBe('done');
      expect(git(envBudget.projectDir, 'show', 'ensem/work:manual.ts')).toBe(
        'export const manual = true;',
      );
    } finally {
      envBudget.inbox.close();
      envBudget.store.close();
    }

    // 3. 挑刺报出 high 严重度异议但主控超时失败时，不得默认 ignore 放行合并，必须拦截为 blocked
    const envCrit = await setupEnv();
    try {
      envCrit.store.insertRequirement({
        id: 'r-crit-high',
        projectId: 'p1',
        title: 'Critical security',
        detail: 'Check high objection',
        kind: 'code',
        acceptance: ['secure'],
        highRisk: true,
        status: 'pending',
        ord: 1,
        merged: false,
      });
      const critRunner = new FakeRunner({
        'gpt-codex': [
          {
            onRun: (req) => writeFileSync(join(req.cwd, 'sec.ts'), 'eval(input)\n'),
            json: { summary: 'wrote', filesTouched: ['sec.ts'], questionsForUser: [] },
          },
        ],
        'claude-opus': [
          { json: { verdict: 'pass', score: 4, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'missed eval' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } },
          // 主控裁决超时
          { error: 'timeout', text: 'Main timed out' },
        ],
        'gemini-pro': [
          { json: { objections: [{ severity: 'high', text: 'Remote code execution via eval' }], nonBlockingNotes: [] } },
          // 备用主控也超时
          { error: 'timeout', text: 'Fallback main timed out' },
        ],
      });
      const orchCrit = new Orchestrator({
        store: envCrit.store,
        runner: critRunner,
        inbox: envCrit.inbox,
        workspace: envCrit.workspace,
        availability: envCrit.availability,
        profiles: PROFILES,
        rng: () => 0.99, // 选中 gemini-pro 当 critic
      });
      expect(await orchCrit.runRequirement('r-crit-high')).toBe('blocked');
      expect(envCrit.store.getRequirement('r-crit-high')?.merged).toBe(false);
    } finally {
      envCrit.inbox.close();
      envCrit.store.close();
    }

    // 4. 双 SQLite 连接并发启动两个 Orchestrator 抢同一需求：只有一个执行，不互删 worktree
    const dbDir = makeTempDir('ensem-dual-orch-');
    const dbPath = join(dbDir, 'ensem.db');
    const projDir = makeTempDir('ensem-dual-proj-');
    const wtDir = makeTempDir('ensem-dual-wt-');
    writeFileSync(join(projDir, 'README.md'), '# Dual\n');
    const wsMgr = new GitWorkspaceManager({ worktreesRoot: wtDir });
    await wsMgr.initProject(projDir, { allowInit: true });

    const s1 = openStore(dbPath);
    const s2 = openStore(dbPath);
    const in1 = new Inbox(s1);
    const in2 = new Inbox(s2);
    try {
      s1.insertProject({
        id: 'p-dual',
        name: 'Dual',
        dir: projDir,
        status: 'active',
        allowedModels: ['gpt-codex', 'claude-opus'],
        mainModel: 'claude-opus',
        config: { callBudget: 20 },
      });
      s1.insertRequirement({
        id: 'r-race',
        projectId: 'p-dual',
        title: 'Race task',
        detail: 'Only one writer may run',
        kind: 'code',
        acceptance: ['ok'],
        highRisk: false,
        status: 'pending',
        ord: 1,
        merged: false,
      });

      let writerRuns = 0;
      const rA = new FakeRunner({
        'gpt-codex': [
          {
            onRun: async (req) => {
              writerRuns += 1;
              writeFileSync(join(req.cwd, 'race.txt'), 'winner\n');
              await new Promise((r) => setTimeout(r, 40));
            },
            json: { summary: 'won', filesTouched: ['race.txt'], questionsForUser: [] },
          },
        ],
        'claude-opus': [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'ok' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
      });
      const rB = new FakeRunner({
        'gpt-codex': [
          {
            onRun: async (req) => {
              writerRuns += 1;
              writeFileSync(join(req.cwd, 'race.txt'), 'clobbered\n');
            },
            json: { summary: 'second', filesTouched: ['race.txt'], questionsForUser: [] },
          },
        ],
        'claude-opus': [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'ok' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
      });

      const o1 = new Orchestrator({
        store: s1,
        runner: rA,
        inbox: in1,
        workspace: wsMgr,
        availability: new Availability(),
        profiles: PROFILES,
      });
      const o2 = new Orchestrator({
        store: s2,
        runner: rB,
        inbox: in2,
        workspace: wsMgr,
        availability: new Availability(),
        profiles: PROFILES,
      });

      await Promise.all([o1.runProject('p-dual'), o2.runProject('p-dual')]);
      expect(writerRuns).toBe(1);
      expect(s1.getRequirement('r-race')?.merged).toBe(true);
      expect(git(projDir, 'show', 'ensem/work:race.txt')).toBe('winner');
    } finally {
      in1.close();
      in2.close();
      s1.close();
      s2.close();
    }
  });

  it('M1.2: coordinates answer + immediate resume across two SQLite connections without double-writer, rejects negative budget replies, preserves user git tags on escape refusal, and preserves human draft on detached HEAD', async () => {
    // 1. 答复后立即 resume（双 SQLite 连接）：存活的原执行者继续处理答复，新 resume 绝不抢占产生第二个写手
    const dbDir = makeTempDir('ensem-ans-resume-db-');
    const dbPath = join(dbDir, 'ensem.db');
    const projDir = makeTempDir('ensem-ans-resume-proj-');
    const wtDir = makeTempDir('ensem-ans-resume-wt-');
    writeFileSync(join(projDir, 'README.md'), '# AnswerResume\n');
    const wsMgr = new GitWorkspaceManager({ worktreesRoot: wtDir });
    await wsMgr.initProject(projDir, { allowInit: true });

    const sA = openStore(dbPath);
    const sB = openStore(dbPath);
    const inA = new Inbox(sA, { pollIntervalMs: 80 });
    const inB = new Inbox(sB, { pollIntervalMs: 80 });
    try {
      sA.insertProject({
        id: 'p-ar',
        name: 'AnswerResume',
        dir: projDir,
        status: 'active',
        allowedModels: ['gpt-codex', 'claude-opus'],
        mainModel: 'claude-opus',
        config: { callBudget: 20 },
      });
      sA.insertRequirement({
        id: 'r-ar',
        projectId: 'p-ar',
        title: 'Ask then resume race',
        detail: 'Ensure single writer',
        kind: 'code',
        acceptance: ['ok'],
        highRisk: false,
        status: 'pending',
        ord: 1,
        merged: false,
      });

      let postAnswerWriterRuns = 0;
      const runnerA = new FakeRunner({
        'gpt-codex': [
          {
            sessionId: 'wa-1',
            onRun: (req) => writeFileSync(join(req.cwd, 'step.txt'), 'draft\n'),
            json: {
              summary: 'Need confirmation',
              filesTouched: ['step.txt'],
              questionsForUser: ['Use port 8080?'],
            },
          },
          {
            sessionId: 'wa-1',
            onRun: async (req) => {
              postAnswerWriterRuns += 1;
              await new Promise((r) => setTimeout(r, 50));
              writeFileSync(join(req.cwd, 'step.txt'), 'from-A-8080\n');
            },
            json: { summary: 'done A', filesTouched: ['step.txt'], questionsForUser: [] },
          },
        ],
        'claude-opus': [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'ok' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
      });
      const runnerB = new FakeRunner({
        'gpt-codex': [
          {
            onRun: async (req) => {
              postAnswerWriterRuns += 1;
              writeFileSync(join(req.cwd, 'step.txt'), 'DUPLICATE_WRITER_B\n');
            },
            json: { summary: 'done B', filesTouched: ['step.txt'], questionsForUser: [] },
          },
        ],
        'claude-opus': [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'ok' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
      });

      const oA = new Orchestrator({
        store: sA,
        runner: runnerA,
        inbox: inA,
        workspace: wsMgr,
        availability: new Availability(),
        profiles: PROFILES,
      });
      const oB = new Orchestrator({
        store: sB,
        runner: runnerB,
        inbox: inB,
        workspace: wsMgr,
        availability: new Availability(),
        profiles: PROFILES,
      });

      try {
        const runAPromise = oA.runProject('p-ar');

        // 等待 oA 进入提问阻塞态
        let qId: string | undefined;
        for (let i = 0; i < 40; i++) {
          const items = inB.list('p-ar', 'pending');
          if (items.length > 0) {
            qId = items[0]!.id;
            break;
          }
          await new Promise((r) => setTimeout(r, 10));
        }
        expect(qId).toBeDefined();

        // 另一连接回答后【立即】调用 oB.resume（发生在 inA 80ms 轮询间隔之内！）
        inB.answer(qId!, 'Yes 8080');
        await oB.resume('p-ar');
        await runAPromise;

        expect(postAnswerWriterRuns).toBe(1);
        expect(runnerB.calls).toHaveLength(0);
        expect(sA.getRequirement('r-ar')?.merged).toBe(true);
        expect(git(projDir, 'show', 'ensem/work:step.txt')).toBe('from-A-8080');
      } finally {
        oA.close();
        oB.close();
      }
    } finally {
      inA.close();
      inB.close();
      sA.close();
      sB.close();
    }

    // 2. 用户答复“不要增加预算”时绝不加额，保持原预算 2 与可解释、可继续的阻塞状态；后续明确答复 "+5" 才能继续
    const envDenyBudget = await setupEnv({ callBudget: 2 });
    try {
      envDenyBudget.store.insertRequirement({
        id: 'r-deny-b',
        projectId: 'p1',
        title: 'Strict budget deny test',
        detail: 'Do not add budget on refusal',
        kind: 'code',
        acceptance: ['ok'],
        highRisk: true,
        status: 'pending',
        ord: 1,
        merged: false,
      });
      const denyRunner = new FakeRunner({
        'gpt-codex': [
          {
            onRun: (req) => writeFileSync(join(req.cwd, 'ok.ts'), 'export const v = 1;\n'),
            json: { summary: 'wrote', filesTouched: ['ok.ts'], questionsForUser: [] },
          },
        ],
        'claude-opus': [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'ok' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
        'gemini-pro': [{ json: { objections: [], nonBlockingNotes: [] } }],
      });
      const orchDeny = new Orchestrator({
        store: envDenyBudget.store,
        runner: denyRunner,
        inbox: envDenyBudget.inbox,
        workspace: envDenyBudget.workspace,
        availability: envDenyBudget.availability,
        profiles: PROFILES,
        strictCritic: true,
        rng: () => 0.99,
      });
      try {
        expect(await orchDeny.runRequirement('r-deny-b')).toBe('blocked');
        const esc1 = envDenyBudget.inbox.list('p1', 'pending')[0]!;
        envDenyBudget.inbox.answer(esc1.id, '不要增加预算');
        await orchDeny.resume('p1');

        expect(envDenyBudget.store.getProject('p1')?.config.callBudget).toBe(2);
        expect(envDenyBudget.store.countProjectCalls('p1')).toBe(2);
        expect(envDenyBudget.store.getRequirement('r-deny-b')?.status).toBe('blocked');
        expect(envDenyBudget.store.getRequirement('r-deny-b')?.merged).toBe(false);
        const esc2 = envDenyBudget.inbox.list('p1', 'pending')[0];
        expect(esc2).toBeDefined();

        // 随后用户明确授权 "+5"，任务得以继续完成挑刺并合入
        envDenyBudget.inbox.answer(esc2!.id, '+5');
        await orchDeny.resume('p1');
        expect(envDenyBudget.store.getProject('p1')?.config.callBudget).toBe(7);
        expect(envDenyBudget.store.getRequirement('r-deny-b')?.status).toBe('done');
        expect(envDenyBudget.store.getRequirement('r-deny-b')?.merged).toBe(true);
      } finally {
        orchDeny.close();
      }
    } finally {
      envDenyBudget.inbox.close();
      envDenyBudget.store.close();
    }

    // 3. 拒绝越界提示时绝不删除用户在外部新建的 git tag，而是保留并升级交由用户处置
    const envTag = await setupEnv();
    try {
      envTag.store.insertRequirement({
        id: 'r-tag',
        projectId: 'p1',
        title: 'Tag safety',
        detail: 'Never delete user git tags',
        kind: 'code',
        acceptance: ['ok'],
        highRisk: false,
        status: 'pending',
        ord: 1,
        merged: false,
      });
      envTag.inbox.onChange((item) => {
        if (item.status === 'pending' && item.kind === 'approval') {
          envTag.inbox.answer(item.id, false);
        }
      });
      const tagRunner = new FakeRunner({
        'gpt-codex': [
          {
            onRun: (req) => {
              writeFileSync(join(req.cwd, 'f.ts'), 'export const f = 1;\n');
              // 模拟用户在另一个终端给主仓库打了发布标签
              git(envTag.projectDir, 'tag', 'v1.0.0-user-release');
            },
            json: { summary: 'done', filesTouched: ['f.ts'], questionsForUser: [] },
          },
        ],
        'claude-opus': [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'ok' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
      });
      const orchTag = new Orchestrator({
        store: envTag.store,
        runner: tagRunner,
        inbox: envTag.inbox,
        workspace: envTag.workspace,
        availability: envTag.availability,
        profiles: PROFILES,
      });
      try {
        expect(await orchTag.runRequirement('r-tag')).toBe('blocked');
        expect(git(envTag.projectDir, 'tag', '--list', 'v1.0.0-user-release')).toBe(
          'v1.0.0-user-release',
        );
        const pendingTagEsc = envTag.inbox.list('p1', 'pending');
        expect(pendingTagEsc.some((i) => i.text.includes('v1.0.0-user-release'))).toBe(true);
      } finally {
        orchTag.close();
      }
    } finally {
      envTag.inbox.close();
      envTag.store.close();
    }

    // 4. 工作区处于 detached HEAD 且含人工草稿时，编排器保留现场并升级告警而非强删重建
    const envDetached = await setupEnv();
    try {
      envDetached.store.insertRequirement({
        id: 'r-detach',
        projectId: 'p1',
        title: 'Detached draft',
        detail: 'Preserve human draft',
        kind: 'code',
        acceptance: ['ok'],
        highRisk: false,
        status: 'pending',
        ord: 1,
        merged: false,
      });
      const ws = await envDetached.workspace.createWorkspace(envDetached.projectDir, 'r-detach', {
        projectId: 'p1',
      });
      git(ws.path, 'checkout', '--detach', 'HEAD');
      writeFileSync(join(ws.path, 'human-notes.md'), 'DO_NOT_WIPE_ME\n');

      const orchDetached = new Orchestrator({
        store: envDetached.store,
        runner: new FakeRunner({}),
        inbox: envDetached.inbox,
        workspace: envDetached.workspace,
        availability: envDetached.availability,
        profiles: PROFILES,
      });
      try {
        expect(await orchDetached.runRequirement('r-detach')).toBe('blocked');
        expect(readFileSync(join(ws.path, 'human-notes.md'), 'utf8')).toBe('DO_NOT_WIPE_ME\n');
        expect(envDetached.inbox.list('p1', 'pending')[0]?.context).toContain(ws.path);
      } finally {
        orchDetached.close();
      }
    } finally {
      envDetached.inbox.close();
      envDetached.store.close();
    }
  });

  it('M1.3: enforces cross-connection SQLite budget=1 across concurrent orchestrators, runs critic on empty-diff strict tasks after resume (including amend), isolates per-req empty-diff markers, and honors post-merge crash shortcut', async () => {
    // 1. 双 SQLite 连接直接并发运行两个 Orchestrator（callBudget=1）：SQLite 事务级预算预留保证实际只进入运行器 1 次
    const bDbDir = makeTempDir('ensem-m13-orch-b1-db-');
    const bDbPath = join(bDbDir, 'ensem.db');
    const bProjDir = makeTempDir('ensem-m13-orch-b1-proj-');
    const bWtDir = makeTempDir('ensem-m13-orch-b1-wt-');
    writeFileSync(join(bProjDir, 'README.md'), '# Orch Budget 1\n');
    const bWs = new GitWorkspaceManager({ worktreesRoot: bWtDir });
    await bWs.initProject(bProjDir, { allowInit: true });

    const sb1 = openStore(bDbPath);
    const sb2 = openStore(bDbPath);
    const ib1 = new Inbox(sb1);
    const ib2 = new Inbox(sb2);
    try {
      sb1.insertProject({
        id: 'p-b1',
        name: 'Budget1',
        dir: bProjDir,
        status: 'active',
        allowedModels: ['gpt-codex', 'claude-opus'],
        mainModel: 'claude-opus',
        config: { callBudget: 1 },
      });
      sb1.insertRequirement({
        id: 'r-b1-a',
        projectId: 'p-b1',
        title: 'Task A',
        detail: 'A',
        kind: 'code',
        acceptance: ['ok'],
        highRisk: false,
        status: 'pending',
        ord: 1,
        merged: false,
      });
      sb1.insertRequirement({
        id: 'r-b1-b',
        projectId: 'p-b1',
        title: 'Task B',
        detail: 'B',
        kind: 'code',
        acceptance: ['ok'],
        highRisk: false,
        status: 'pending',
        ord: 2,
        merged: false,
      });

      let enteredA!: () => void;
      let releaseA!: () => void;
      const enteredAPromise = new Promise<void>((r) => {
        enteredA = r;
      });
      const gateA = new Promise<void>((r) => {
        releaseA = r;
      });
      let spawned = 0;

      const r1 = new FakeRunner({
        'gpt-codex': [
          {
            onRun: async () => {
              spawned += 1;
              enteredA();
              await gateA;
            },
            json: { summary: 'A ran', filesTouched: [], questionsForUser: [] },
          },
        ],
      });
      const r2 = new FakeRunner({
        'gpt-codex': [
          {
            onRun: () => {
              spawned += 1;
            },
            json: { summary: 'B MUST NOT RUN', filesTouched: [], questionsForUser: [] },
          },
        ],
      });

      const o1 = new Orchestrator({
        store: sb1,
        runner: r1,
        inbox: ib1,
        workspace: bWs,
        availability: new Availability(),
        profiles: PROFILES,
      });
      const o2 = new Orchestrator({
        store: sb2,
        runner: r2,
        inbox: ib2,
        workspace: bWs,
        availability: new Availability(),
        profiles: PROFILES,
      });
      try {
        const pA = o1.runRequirement('r-b1-a');
        await enteredAPromise;
        const resB = await o2.runRequirement('r-b1-b');
        releaseA();
        const resA = await pA;

        expect(resA).toBe('blocked');
        expect(resB).toBe('blocked');
        expect(spawned).toBe(1);
        expect(r2.calls).toHaveLength(0);
        expect(sb1.countProjectCalls('p-b1')).toBe(1);
      } finally {
        o1.close();
        o2.close();
      }
    } finally {
      ib1.close();
      ib2.close();
      sb1.close();
      sb2.close();
    }

    // 2. 空差异严格模式任务在挑刺前暂停，且已有另一空差异需求 r-e1 合并了同一基底 SHA：
    // 恢复 r-e2 时必须执行挑刺；挑刺提出 amend 后能够进入修改->重审->复挑刺->合入完整闭环；
    // 另验证 r-crash 在已通过挑刺且已写合并凭据但 SQLite 未标 merged 时，恢复可走捷径不重跑。
    const envEmpty = await setupEnv({ callBudget: 2 });
    try {
      envEmpty.store.insertRequirement({
        id: 'r-e1',
        projectId: 'p1',
        title: 'First empty verification',
        detail: 'Already merged no-op',
        kind: 'code',
        acceptance: ['verified'],
        highRisk: false,
        status: 'pending',
        ord: 1,
        merged: false,
      });
      // 先直接让 r-e1 通过合并写下 refs/ensem/approved/r-e1（与基底同 SHA），模拟已有同 SHA 空差异需求
      const ws1 = await envEmpty.workspace.createWorkspace(envEmpty.projectDir, 'r-e1', {
        projectId: 'p1',
      });
      const cand1 = await envEmpty.workspace.prepareCandidate(ws1);
      await envEmpty.workspace.mergeWorkspace(ws1, cand1.headSha);
      await envEmpty.workspace.discardWorkspace(ws1, cand1.headSha);
      envEmpty.store.updateRequirement('r-e1', {
        status: 'done',
        merged: true,
        approvedCommit: cand1.headSha,
        criticApprovedCommit: cand1.headSha,
      });

      envEmpty.store.insertRequirement({
        id: 'r-e2',
        projectId: 'p1',
        title: 'Second empty strict task',
        detail: 'Verify behavior',
        kind: 'code',
        acceptance: ['verified'],
        highRisk: true,
        status: 'pending',
        ord: 2,
        merged: false,
      });

      const emptyRunner = new FakeRunner({
        'gpt-codex': [
          // 第 1 次：空差异
          { json: { summary: 'No change needed', filesTouched: [], questionsForUser: [] } },
          // 挑刺要求 amend 后，补充写入文档文件
          {
            onRun: (req) => writeFileSync(join(req.cwd, 'verified.md'), 'verified after critic amend\n'),
            json: { summary: 'Added verified.md per critic', filesTouched: ['verified.md'], questionsForUser: [] },
          },
        ],
        'claude-opus': [
          // 审阅空差异通过
          { json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'initial check ok' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } },
          // 主控裁决挑刺异议 -> amend
          { json: { decision: 'amend', reason: 'Add verification artifact' } },
          // 审阅修正后的提交通过
          { json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'verified.md looks good' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } },
        ],
        'gemini-pro': [
          // 第一次挑刺发现遗漏并提出异议
          { json: { objections: [{ severity: 'low', text: 'Should record verification note in verified.md' }], nonBlockingNotes: [] } },
          // 第二次挑刺通过
          { json: { objections: [], nonBlockingNotes: [] } },
        ],
      });

      const orchEmpty = new Orchestrator({
        store: envEmpty.store,
        runner: emptyRunner,
        inbox: envEmpty.inbox,
        workspace: envEmpty.workspace,
        availability: envEmpty.availability,
        profiles: PROFILES,
        strictCritic: true,
        rng: () => 0.99,
      });
      try {
        // 写(1)+审(2)后在挑刺前因 callBudget=2 暂停
        expect(await orchEmpty.runRequirement('r-e2')).toBe('blocked');
        const reqPaused = envEmpty.store.getRequirement('r-e2')!;
        expect(reqPaused.approvedCommit).toBe(cand1.headSha);
        expect(reqPaused.criticApprovedCommit).toBeUndefined();
        expect(reqPaused.merged).toBe(false);

        const esc = envEmpty.inbox.list('p1', 'pending')[0]!;
        envEmpty.inbox.answer(esc.id, '+10');
        await orchEmpty.resume('p1');

        const reqDone = envEmpty.store.getRequirement('r-e2')!;
        expect(reqDone.status).toBe('done');
        expect(reqDone.merged).toBe(true);
        expect(reqDone.criticApprovedCommit).toBe(reqDone.approvedCommit);
        const roles = envEmpty.store.listCalls('r-e2').map((c) => c.role);
        expect(roles).toContain('critic');
        expect(git(envEmpty.projectDir, 'show', 'ensem/work:verified.md')).toBe(
          'verified after critic amend',
        );

        // 3. 崩溃恢复捷径：已过挑刺且已写本需求合并凭据，仅 SQLite 未标 merged=true -> 恢复直接标 done 不重跑任何调用
        envEmpty.store.insertRequirement({
          id: 'r-crash-merged',
          projectId: 'p1',
          title: 'Post-merge crash',
          detail: 'Already merged in git',
          kind: 'code',
          acceptance: ['ok'],
          highRisk: true,
          status: 'running',
          ord: 3,
          merged: false,
        });
        const wsCrash = await envEmpty.workspace.createWorkspace(
          envEmpty.projectDir,
          'r-crash-merged',
          { projectId: 'p1' },
        );
        const candCrash = await envEmpty.workspace.prepareCandidate(wsCrash);
        await envEmpty.workspace.mergeWorkspace(wsCrash, candCrash.headSha);
        envEmpty.store.updateRequirement('r-crash-merged', {
          approvedCommit: candCrash.headSha,
          criticApprovedCommit: candCrash.headSha,
          merged: false,
          status: 'running',
        });
        const callsBeforeCrashResume = emptyRunner.calls.length;
        expect(await orchEmpty.runRequirement('r-crash-merged')).toBe('done');
        expect(emptyRunner.calls.length).toBe(callsBeforeCrashResume);
        expect(envEmpty.store.getRequirement('r-crash-merged')?.merged).toBe(true);
      } finally {
        orchEmpty.close();
      }
    } finally {
      envEmpty.inbox.close();
      envEmpty.store.close();
    }
  });

  it('T2.0c-3: folds lockfile diffs and truncates huge diffs for reviewer prompts, and injects inbox answers incrementally on resumed writer sessions', async () => {
    const env = await setupEnv({ callBudget: 20 });
    try {
      env.store.insertRequirement({
        id: 'r-c3-opt',
        projectId: 'p1',
        title: 'Incremental Q&A and folded lockfile diff',
        detail: 'Verify prompt optimization',
        kind: 'code',
        acceptance: ['ok'],
        highRisk: false,
        status: 'pending',
        ord: 1,
        merged: false,
      });

      const runner = new FakeRunner({
        'gpt-codex': [
          // Round 1: ask Q1
          {
            sessionId: 'w-sess-inc',
            json: {
              summary: 'need answer',
              filesTouched: [],
              questionsForUser: ['Use strict mode?'],
            },
          },
          // Round 2 (resumed after Q1): writes huge pnpm-lock.yaml + code file
          {
            sessionId: 'w-sess-inc',
            onRun: (req) => {
              writeFileSync(join(req.cwd, 'feature.ts'), 'export const strict = true;\n');
              writeFileSync(
                join(req.cwd, 'pnpm-lock.yaml'),
                Array.from({ length: 400 }, (_, i) => `pkg-${i}: 1.0.${i}`).join('\n') + '\n',
              );
            },
            json: {
              summary: 'implemented v1',
              filesTouched: ['feature.ts', 'pnpm-lock.yaml'],
              questionsForUser: [],
            },
          },
          // Round 3 (resumed after reviewer reject): fixes feature.ts; should NOT re-receive Q1 answer!
          {
            sessionId: 'w-sess-inc',
            onRun: (req) => {
              writeFileSync(join(req.cwd, 'feature.ts'), 'export const strict = "v2";\n');
            },
            json: {
              summary: 'implemented v2',
              filesTouched: ['feature.ts'],
              questionsForUser: [],
            },
          },
        ],
        'claude-opus': [
          {
            sessionId: 'rev-sess-inc',
            json: { verdict: 'reject', score: 2, acceptanceChecks: [{ criterionIndex: 0, met: false, evidence: 'Make strict v2' }], blockingIssues: ['Make strict v2'], nonBlockingNotes: [], questionsForUser: [] },
          },
          {
            sessionId: 'rev-sess-inc',
            json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'Looks great' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] },
          },
        ],
      });

      const orch = new Orchestrator({
        store: env.store,
        runner,
        inbox: env.inbox,
        workspace: env.workspace,
        availability: env.availability,
        profiles: PROFILES,
      });

      try {
        const runPromise = orch.runRequirement('r-c3-opt');
        // Wait for Q1 to appear in inbox and answer it
        let qItemId: string | undefined;
        for (let i = 0; i < 40; i++) {
          const items = env.inbox.list('p1', 'pending');
          if (items.length > 0) {
            qItemId = items[0]!.id;
            break;
          }
          await new Promise((r) => setTimeout(r, 15));
        }
        expect(qItemId).toBeDefined();
        env.inbox.answer(qItemId!, 'YES_STRICT_UNIQUE_TOKEN_77');
        expect(await runPromise).toBe('done');

        const writerCalls = runner.calls.filter((c) => c.profile.id === 'gpt-codex');
        expect(writerCalls).toHaveLength(3);
        // Round 2 received Q1 answer
        expect(writerCalls[1]!.prompt).toContain('YES_STRICT_UNIQUE_TOKEN_77');
        // Round 3 resumed the SAME writer session and did NOT duplicate Q1 answer!
        expect(writerCalls[2]!.resumeSessionId).toBe('w-sess-inc');
        expect(writerCalls[2]!.prompt).not.toContain('YES_STRICT_UNIQUE_TOKEN_77');

        const reviewerCalls = runner.calls.filter((c) => c.profile.id === 'claude-opus');
        expect(reviewerCalls[0]!.prompt).toContain('feature.ts');
        expect(reviewerCalls[0]!.prompt).toContain('pnpm-lock.yaml');
        expect(reviewerCalls[0]!.prompt).not.toContain('pkg-250: 1.0.250');

        const { formatDiffForPrompt } = await import('./prompts.ts');
        const hugeDiff =
          'diff --git a/src/big.ts b/src/big.ts\n--- a/src/big.ts\n+++ b/src/big.ts\n+BIG_HEAD_LINE\n' +
          '+line-content-padding-0123456789\n'.repeat(2_000) +
          '+BIG_TAIL_LINE\n';
        const formattedHuge = formatDiffForPrompt(hugeDiff);
        expect(formattedHuge.length).toBeLessThanOrEqual(33_000);
        expect(formattedHuge).toContain('BIG_HEAD_LINE');
        expect(formattedHuge).toContain('BIG_TAIL_LINE');
        expect(formattedHuge).toContain('diff truncated');
      } finally {
        orch.close();
      }
    } finally {
      env.inbox.close();
      env.store.close();
    }
  });

  it('T2.0c-4: executes Git publish inside synchronous withActiveClaim fence, tolerates corrupted leftover worktree on merged shortcut, marks aborted planner call interrupted, and prepends diffstat on truncated diffs', async () => {
    const env = await setupEnv();
    try {
      const r1 = env.store.insertRequirement({
        id: 'r-c4-1',
        projectId: 'p1',
        title: 'Atomic publish fence',
        detail: 'Write a.ts',
        kind: 'code',
        acceptance: ['a.ts written'],
        status: 'pending',
        ord: 1,
        merged: false,
      });
      const r2 = env.store.insertRequirement({
        id: 'r-c4-2',
        projectId: 'p1',
        title: 'Follow-up after corrupted leftover',
        detail: 'Write b.ts',
        kind: 'code',
        acceptance: ['b.ts written'],
        status: 'pending',
        ord: 2,
        merged: false,
      });

      // Spy on withActiveClaim to prove refs/heads/ensem/work advances INSIDE the transaction callback
      const origWithActiveClaim = env.store.withActiveClaim.bind(env.store);
      let refMovedInsideActiveClaim = false;
      env.store.withActiveClaim = (id, ownerId, op) => {
        const beforeWork = git(env.projectDir, 'rev-parse', 'ensem/work');
        const res = origWithActiveClaim(id, ownerId, () => {
          const ok = op();
          const insideWork = git(env.projectDir, 'rev-parse', 'ensem/work');
          if (id === r1.id && insideWork !== beforeWork) {
            refMovedInsideActiveClaim = true;
          }
          return ok;
        });
        return res;
      };

      const runner1 = new FakeRunner({
        'gpt-codex': [
          {
            sessionId: 'w-c4-1',
            json: { summary: 'wrote a.ts', filesTouched: ['a.ts'], questionsForUser: [] },
            onRun: (req) => writeFileSync(join(req.cwd, 'a.ts'), 'export const a = 1;\n'),
          },
          {
            sessionId: 'w-c4-2',
            json: { summary: 'wrote b.ts', filesTouched: ['b.ts'], questionsForUser: [] },
            onRun: (req) => writeFileSync(join(req.cwd, 'b.ts'), 'export const b = 2;\n'),
          },
        ],
        'claude-opus': [
          { json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'ok 1' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } },
          { json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'ok 2' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } },
        ],
      });

      const orch1 = new Orchestrator({
        store: env.store,
        runner: runner1,
        inbox: env.inbox,
        workspace: env.workspace,
        availability: env.availability,
        profiles: PROFILES,
      });
      try {
        await orch1.runRequirement(r1.id);
        expect(refMovedInsideActiveClaim).toBe(true);

        // Simulate crash-recovery state on r1 with a corrupted leftover worktree .git directory
        const doneR1 = env.store.getRequirement(r1.id)!;
        const badWs = await env.workspace.createWorkspace(env.projectDir, r1.id, {
          projectId: 'p1',
        });
        rmSync(join(badWs.path, '.git'), { force: true });
        mkdirSync(join(badWs.path, '.git')); // corrupted: directory instead of gitdir pointer file!
        env.store.updateRequirement(r1.id, {
          status: 'running',
          phase: 'publishing',
          merged: false,
        });
        expect(doneR1.criticApprovedCommit).toBeTruthy();

        // runProject must NOT abort on corrupted leftover worktree for already-merged r1; r2 must still merge!
        await orch1.runProject('p1');
        expect(env.store.getRequirement(r1.id)?.merged).toBe(true);
        expect(env.store.getRequirement(r2.id)?.merged).toBe(true);
      } finally {
        orch1.close();
      }

      // P3-3b: Aborted planner invocation with invocations=1 records verdict: 'interrupted'
      const { splitPlanIntoRequirements } = await import('./planner.ts');
      const abortedPlannerRunner = {
        canWrite: () => true,
        run: async () => ({
          ok: false,
          text: 'Invocation aborted',
          durationMs: 12,
          exitCode: null,
          invocations: 1,
          error: 'aborted' as const,
        }),
      };
      const planRes = await splitPlanIntoRequirements({
        projectId: 'p1',
        projectDir: env.projectDir,
        plan: '1. Do X',
        main: PROFILES[0]!,
        runner: abortedPlannerRunner,
        store: env.store,
        availability: env.availability,
      });
      expect(planRes.ok).toBe(false);
      const mainCalls = env.store.listProjectCalls('p1').filter((c) => c.role === 'main');
      expect(mainCalls).toHaveLength(1);
      expect(mainCalls[0]!.verdict).toBe('interrupted');

      // P3-4a: Truncated multi-file diff includes diffstat summary header of all touched files
      const { formatDiffForPrompt } = await import('./prompts.ts');
      const multiDiff =
        'diff --git a/src/alpha.ts b/src/alpha.ts\n--- a/src/alpha.ts\n+++ b/src/alpha.ts\n' +
        '+alpha_line\n'.repeat(1_200) +
        'diff --git a/src/middle-hidden.ts b/src/middle-hidden.ts\n--- a/src/middle-hidden.ts\n+++ b/src/middle-hidden.ts\n+middle_change\n-old_middle\n' +
        'diff --git a/src/omega.ts b/src/omega.ts\n--- a/src/omega.ts\n+++ b/src/omega.ts\n' +
        '+omega_line\n'.repeat(1_200);
      const formattedMulti = formatDiffForPrompt(multiDiff, 4_000);
      expect(formattedMulti).toContain('src/middle-hidden.ts (+1/-1)');
      expect(formattedMulti).toContain('diff truncated');
    } finally {
      env.inbox.close();
      env.store.close();
    }
  });
});
