import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ModelProfile } from '@ensem/shared';
import { FakeRunner } from '../agents/fake.ts';
import { AppService } from '../app/index.ts';
import { Availability } from '../models/availability.ts';
import { openStore } from '../store/repos.ts';
import { GitWorkspaceManager } from '../workspace/git.ts';
import { buildProbeCommand, runCli } from './cli.ts';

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
    strengths: ['long-context', 'review'],
    costTier: 1,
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

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('ensem CLI command parsing & end-to-end orchestration with FakeRunner (T1.11)', () => {
  it('supports project add/use, full run (discussion -> split -> write -> gate -> review -> merge), --fast run, report, deliver, and models', async () => {
    const projectDir = makeTempDir('ensem-cli-proj-');
    const wtRoot = makeTempDir('ensem-cli-wt-');
    writeFileSync(join(projectDir, 'README.md'), '# CLI Test\n');

    const store = openStore(':memory:');
    const workspace = new GitWorkspaceManager({ worktreesRoot: wtRoot });
    const availability = new Availability();

    const runner = new FakeRunner({
      // 讨论：gpt-codex 与 gemini-pro 各自提想法 -> claude-opus 出候选初稿 -> 两方 approve -> claude-opus 定稿 -> claude-opus 拆需求
      'gpt-codex': [
        {
          sessionId: 'd-codex',
          json: { proposal: 'Create hello.js + test', risks: [], questionsForUser: [] },
        },
        {
          sessionId: 'd-codex',
          json: { verdict: 'approve', objections: [], questionsForUser: [] },
        },
        // 子需求写作者
        {
          sessionId: 'w-codex',
          onRun: (req) => {
            writeFileSync(join(req.cwd, 'hello.js'), 'export const greet = () => "hello";\n');
          },
          costUsd: 0.02,
          json: { summary: 'Wrote hello.js', filesTouched: ['hello.js'], questionsForUser: [] },
        },
        // --fast 模式直接写 fast.js
        {
          sessionId: 'w-fast',
          onRun: (req) => {
            writeFileSync(join(req.cwd, 'fast.js'), 'export const fast = true;\n');
          },
          json: { summary: 'Wrote fast.js', filesTouched: ['fast.js'], questionsForUser: [] },
        },
      ],
      'gemini-pro': [
        {
          sessionId: 'd-gemini',
          json: { proposal: 'Keep zero dependencies', risks: [], questionsForUser: [] },
        },
        {
          sessionId: 'd-gemini',
          json: { verdict: 'approve', objections: [], questionsForUser: [] },
        },
      ],
      'claude-opus': [
        // 讨论候选初稿
        {
          sessionId: 'd-main',
          json: { draftPlan: 'Draft: write hello.js', mergedQuestions: [] },
        },
        // 讨论定稿
        {
          sessionId: 'd-main',
          json: { plan: 'Final: write hello.js', dissent: [], questionsForUser: [] },
        },
        // 拆需求
        {
          json: {
            requirements: [
              {
                title: 'Implement hello.js',
                detail: 'Export greet()',
                kind: 'code',
                acceptance: ['hello.js exists'],
                highRisk: false,
                targetFiles: [],
                relatedTests: [],
                constraints: [],
              },
            ],
          },
        },
        // 异构审阅（claude-opus 排在 gemini-pro 前或同级审阅）
        {
          costUsd: 0.01,
          json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'Clean greet export' }], blockingIssues: [], nonBlockingNotes: ['Add JSDoc in follow-up'], questionsForUser: [] },
        },
        // --fast 模式的异构审阅
        {
          json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'Fast change looks good' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] },
        },
      ],
    });

    const runCmd = async (argv: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli(argv, {
        store,
        runner,
        workspace,
        availability,
        profiles: PROFILES,
        stdout: (s) => out.push(s),
        stderr: (s) => err.push(s),
      });
      return { code, stdout: out.join('\n'), stderr: err.join('\n') };
    };

    try {
      // 1. 非 git 文件夹未加 --allow-init 时返回非 0 并提示需要确认
      const denied = await runCmd(['project', 'add', projectDir, '--name', 'demo']);
      expect(denied.code).not.toBe(0);

      // 2. 带 --allow-init 添加项目并配置 checkCommand
      const added = await runCmd([
        'project',
        'add',
        projectDir,
        '--name',
        'demo',
        '--models',
        'claude-opus,gpt-codex,gemini-pro',
        '--main',
        'claude-opus',
        '--check',
        'test -f hello.js',
        '--allow-init',
      ]);
      expect(added.code).toBe(0);
      expect(added.stdout).toContain('demo');

      // 3. 标准模式 ensem run：讨论 -> 拆解 -> 写 -> Gate -> 异构审 -> 合并 ensem/work（不动 main）
      const ran = await runCmd(['run', 'Write a hello module']);
      expect(ran.code).toBe(0);
      expect(existsSync(join(projectDir, 'hello.js'))).toBe(false);
      expect(git(projectDir, 'show', 'ensem/work:hello.js')).toContain('greet');

      // 4. --fast 直通模式（先放宽 checkCommand）
      store.updateProject(store.listProjects()[0]!.id, {
        config: { callBudget: 50, checkCommand: 'test -f fast.js' },
      });
      const fastRan = await runCmd(['run', '--fast', 'Add fast.js']);
      expect(fastRan.code).toBe(0);
      expect(git(projectDir, 'show', 'ensem/work:fast.js')).toContain('fast = true');

      // 5. ensem report 与 ensem models
      const reportOut = await runCmd(['report']);
      expect(reportOut.code).toBe(0);
      expect(reportOut.stdout).toContain('gpt-codex');
      expect(reportOut.stdout).toContain('Implement hello.js');
      expect(reportOut.stdout).toContain('review [pass score=5/5 by claude-opus]: checks=1/1 met');
      expect(reportOut.stdout).toContain('notes (reviewer=claude-opus): Add JSDoc in follow-up');

      const modelsOut = await runCmd(['models']);
      expect(modelsOut.code).toBe(0);
      expect(modelsOut.stdout).toContain('claude-opus');
      expect(modelsOut.stdout).toContain('gpt-codex');

      // 6. ensem deliver --yes 将 ensem/work 交付到 main 分支
      const delivered = await runCmd(['deliver', 'main', '--yes']);
      expect(delivered.code).toBe(0);
      expect(readFileSync(join(projectDir, 'hello.js'), 'utf8')).toContain('greet');
      expect(readFileSync(join(projectDir, 'fast.js'), 'utf8')).toContain('fast = true');
    } finally {
      store.close();
    }
  });

  it('supports inbox listing and --answer for pending items', async () => {
    const projectDir = makeTempDir('ensem-cli-inbox-');
    const wtRoot = makeTempDir('ensem-cli-wt2-');
    writeFileSync(join(projectDir, 'README.md'), '# Inbox Test\n');

    const store = openStore(':memory:');
    const workspace = new GitWorkspaceManager({ worktreesRoot: wtRoot });
    const availability = new Availability();
    const runner = new FakeRunner({});

    const runCmd = async (argv: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli(argv, {
        store,
        runner,
        workspace,
        availability,
        profiles: PROFILES,
        stdout: (s) => out.push(s),
        stderr: (s) => err.push(s),
      });
      return { code, stdout: out.join('\n'), stderr: err.join('\n') };
    };

    try {
      await runCmd(['project', 'add', projectDir, '--name', 'p-in', '--allow-init']);
      const proj = store.listProjects()[0]!;
      store.insertInboxItem({
        id: 'item-1',
        projectId: proj.id,
        kind: 'question',
        from: 'claude-opus',
        text: 'Which port should dev server bind?',
        context: 'worktree: /tmp/ws\nnative_cli: cd "/tmp/ws" && claude --resume s1',
        status: 'pending',
      });

      const listed = await runCmd(['inbox']);
      expect(listed.code).toBe(0);
      expect(listed.stdout).toContain('item-1');
      expect(listed.stdout).toContain('Which port should dev server bind?');
      expect(listed.stdout).toContain('claude --resume s1');

      const answered = await runCmd(['inbox', '--answer', 'item-1', '47821']);
      expect(answered.code).toBe(0);
      expect(store.getInboxItem('item-1')?.status).toBe('answered');
      expect(store.getInboxItem('item-1')?.answer).toBe('47821');

      // 暂停项目后，inbox 与 report 仍能定位当前选中项目而不会报 "No active project"；重复 project add 同目录幂等复用原项目 ID
      const origId = proj.id;
      store.updateProject(origId, { status: 'paused' });
      const inboxWhilePaused = await runCmd(['inbox']);
      expect(inboxWhilePaused.code).toBe(0);

      const reAdded = await runCmd(['project', 'add', projectDir, '--name', 'p-in-updated', '--allow-init']);
      expect(reAdded.code).toBe(0);
      expect(store.listProjects()).toHaveLength(1);
      expect(store.listProjects()[0]?.id).toBe(origId);
    } finally {
      store.close();
    }
  });

  it('M1.2: reports dirty re-init conflict with non-zero exit, persists --strict-critic across fresh resume on low-risk fast task, and persists discussion delegation on callBudget=1 exhaustion', async () => {
    // 1. 同一文件在 ensem/work 与用户脏工作树双边冲突时，project add --allow-init 必须返回非 0 并提示冲突，且保留本地改动
    const conflictDir = makeTempDir('ensem-cli-conflict-');
    const conflictWt = makeTempDir('ensem-cli-conflict-wt-');
    writeFileSync(join(conflictDir, 'shared.txt'), 'base\n');
    const cStore = openStore(':memory:');
    const cWs = new GitWorkspaceManager({ worktreesRoot: conflictWt });
    try {
      const add1 = await runCli(
        ['project', 'add', conflictDir, '--name', 'c-proj', '--allow-init'],
        { store: cStore, runner: new FakeRunner({}), workspace: cWs, profiles: PROFILES },
      );
      expect(add1).toBe(0);

      // 模拟 ensem/work 已推进修改 shared.txt，同时用户本地工作树把同一行改成不同内容
      const reqWs = await cWs.createWorkspace(conflictDir, 'r-conf', { projectId: 'p-conf' });
      writeFileSync(join(reqWs.path, 'shared.txt'), 'from-ensem-work\n');
      const cand = await cWs.prepareCandidate(reqWs);
      await cWs.mergeWorkspace(reqWs, cand.headSha);
      await cWs.discardWorkspace(reqWs, cand.headSha);

      writeFileSync(join(conflictDir, 'shared.txt'), 'from-user-dirty-tree\n');
      const errLines: string[] = [];
      const add2 = await runCli(
        ['project', 'add', conflictDir, '--allow-init'],
        {
          store: cStore,
          runner: new FakeRunner({}),
          workspace: cWs,
          profiles: PROFILES,
          stderr: (s) => errLines.push(s),
        },
      );
      expect(add2).not.toBe(0);
      expect(errLines.join('\n')).toMatch(/conflict/i);
      expect(readFileSync(join(conflictDir, 'shared.txt'), 'utf8')).toBe('from-user-dirty-tree\n');
      expect(git(conflictDir, 'show', 'ensem/work:shared.txt')).toBe('from-ensem-work');
    } finally {
      cStore.close();
    }

    // 2. run --fast --strict-critic 在低风险需求（highRisk=false）上因预算 2 暂停后，用户回复 "+5" 并执行不带参数的 `ensem resume`，仍必须触发挑刺调用
    const strictDir = makeTempDir('ensem-cli-strict-');
    const strictWt = makeTempDir('ensem-cli-strict-wt-');
    writeFileSync(join(strictDir, 'README.md'), '# Strict\n');
    const sStore = openStore(':memory:');
    const sWs = new GitWorkspaceManager({ worktreesRoot: strictWt });
    const sRunner = new FakeRunner({
      'gpt-codex': [
        {
          onRun: (req) => writeFileSync(join(req.cwd, 'lowrisk.js'), 'export const x = 1;\n'),
          json: { summary: 'wrote lowrisk.js', filesTouched: ['lowrisk.js'], questionsForUser: [] },
        },
      ],
      'claude-opus': [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'looks good' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
      'gemini-pro': [{ json: { objections: [], nonBlockingNotes: [] } }],
    });
    try {
      await runCli(
        ['project', 'add', strictDir, '--name', 'strict-demo', '--budget', '2', '--allow-init'],
        { store: sStore, runner: sRunner, workspace: sWs, profiles: PROFILES },
      );

      // 第一次 CLI 调用：带 --strict-critic 启动低风险快速需求，写(1)+审(2)后在挑刺前因预算=2暂停
      const code1 = await runCli(['run', '--fast', '--strict-critic', 'Add lowrisk.js'], {
        store: sStore,
        runner: sRunner,
        workspace: sWs,
        profiles: PROFILES,
      });
      expect(code1).toBe(2);
      const proj = sStore.listProjects()[0]!;
      const createdReq = sStore.listRequirements(proj.id)[0]!;
      expect(createdReq.highRisk).toBe(false);
      expect(sStore.countProjectCalls(proj.id)).toBe(2);

      // 第二次 CLI 调用：回答 "+5"
      const pendingEsc = sStore.listInboxItems(proj.id, 'pending')[0]!;
      const ansCode = await runCli(['inbox', '--answer', pendingEsc.id, '+5'], {
        store: sStore,
        runner: sRunner,
        workspace: sWs,
        profiles: PROFILES,
      });
      expect(ansCode).toBe(0);

      // 第三次独立 CLI 调用：普通 `ensem resume`（不传 --strict-critic），仍须继承该次委托的严格挑刺要求
      const resumeCode = await runCli(['resume'], {
        store: sStore,
        runner: sRunner,
        workspace: sWs,
        profiles: PROFILES,
      });
      expect(resumeCode).toBe(0);
      expect(sStore.getProject(proj.id)?.config.callBudget).toBe(7);
      const reqCalls = sStore.listCalls(createdReq.id);
      expect(reqCalls.some((c) => c.role === 'critic')).toBe(true);
      expect(sStore.getRequirement(createdReq.id)?.merged).toBe(true);
    } finally {
      sStore.close();
    }

    // 3. 讨论阶段在预算 1 次耗尽时，不抛未捕获异常，而是持久化委托并写入预算升级单；回复 "+10" 后 `ensem resume` 继续完成讨论、拆分与合入
    const discDir = makeTempDir('ensem-cli-disc-budget-');
    const discWt = makeTempDir('ensem-cli-disc-wt-');
    writeFileSync(join(discDir, 'README.md'), '# DiscBudget\n');
    const dStore = openStore(':memory:');
    const dWs = new GitWorkspaceManager({ worktreesRoot: discWt });
    const dRunner = new FakeRunner({
      'gpt-codex': [
        // 预算=1 时第 1 次讨论调用耗尽额度
        { sessionId: 'dc-2', json: { proposal: 'First run proposal', risks: [], questionsForUser: [] } },
        // 从已保存的提案续投。
        { sessionId: 'dc-2', json: { verdict: 'approve', objections: [], questionsForUser: [] } },
        {
          onRun: (req) => writeFileSync(join(req.cwd, 'feat.js'), 'export const feat = 42;\n'),
          json: { summary: 'done feat', filesTouched: ['feat.js'], questionsForUser: [] },
        },
      ],
      'gemini-pro': [
        {
          sessionId: 'dg-2',
          json: { proposal: 'Peer B proposal', risks: [], questionsForUser: [] },
        },
        { sessionId: 'dg-2', json: { verdict: 'approve', objections: [], questionsForUser: [] } },
      ],
      'claude-opus': [
        { sessionId: 'dm-2', json: { draftPlan: 'Draft feat.js', mergedQuestions: [] } },
        {
          sessionId: 'dm-2',
          json: { plan: 'Final feat.js', dissent: [], questionsForUser: [] },
        },
        {
          json: {
            requirements: [
              {
                title: 'Build feat.js',
                detail: 'Write feat.js',
                kind: 'code',
                acceptance: ['feat.js exists'],
                highRisk: false,
                targetFiles: [],
                relatedTests: [],
                constraints: [],
              },
            ],
          },
        },
        { json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'feat.js ok' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } },
      ],
    });
    try {
      await runCli(
        ['project', 'add', discDir, '--name', 'disc-b', '--budget', '1', '--allow-init'],
        { store: dStore, runner: dRunner, workspace: dWs, profiles: PROFILES },
      );
      const discRunCode = await runCli(['run', 'Implement feat.js'], {
        store: dStore,
        runner: dRunner,
        workspace: dWs,
        profiles: PROFILES,
      });
      expect(discRunCode).toBe(2);
      const dProj = dStore.listProjects()[0]!;
      expect(dStore.listRequirements(dProj.id)).toHaveLength(0);
      const dPending = dStore.listInboxItems(dProj.id, 'pending');
      expect(dPending).toHaveLength(1);
      expect(dPending[0]?.text.toLowerCase()).toContain('budget');
      expect(dPending[0]?.delegationId).toBe(dStore.getDelegation(dProj.id)?.id);

      await runCli(['inbox', '--answer', dPending[0]!.id, '+10'], {
        store: dStore,
        runner: dRunner,
        workspace: dWs,
        profiles: PROFILES,
      });
      const discResumeCode = await runCli(['resume'], {
        store: dStore,
        runner: dRunner,
        workspace: dWs,
        profiles: PROFILES,
      });
      expect(discResumeCode).toBe(0);
      expect(git(discDir, 'show', 'ensem/work:feat.js')).toContain('feat = 42');
    } finally {
      dStore.close();
    }
  });

  it('M1.3: enforces cross-connection callBudget=1 & atomic delegation lock, preserves discussion user answers across budget resume, and runs strict critic on empty-diff tasks after resume', async () => {
    // 1 & 2. 双 SQLite 连接模拟双终端，同项目预算为 1，A 的第一次讨论调用尚未返回时提交 B：
    // 实际进入运行器的总调用数严格为 1，账本为 1；B 返回忙碌退出码 2 且不覆盖 A 的委托、不产生 B 的升级单；补额后 resume 完成 A。
    const concDbDir = makeTempDir('ensem-m13-conc-db-');
    const concDbPath = join(concDbDir, 'ensem.db');
    const concProjDir = makeTempDir('ensem-m13-conc-proj-');
    const concWtRoot = makeTempDir('ensem-m13-conc-wt-');
    writeFileSync(join(concProjDir, 'README.md'), '# Concurrent Budget 1\n');
    const concWs = new GitWorkspaceManager({ worktreesRoot: concWtRoot });
    const sA = openStore(concDbPath);
    const sB = openStore(concDbPath);
    try {
      expect(
        await runCli(
          ['project', 'add', concProjDir, '--name', 'conc-b1', '--budget', '1', '--allow-init'],
          { store: sA, runner: new FakeRunner({}), workspace: concWs, profiles: PROFILES },
        ),
      ).toBe(0);

      let releaseFirstCall!: () => void;
      let markEnteredA!: () => void;
      const enteredAPromise = new Promise<void>((r) => {
        markEnteredA = r;
      });
      const gateA = new Promise<void>((r) => {
        releaseFirstCall = r;
      });

      let totalRunnerInvocations = 0;
      const runnerA = new FakeRunner({
        'gpt-codex': [
          {
            onRun: async () => {
              totalRunnerInvocations += 1;
              markEnteredA();
              await gateA;
            },
            sessionId: 'a-c',
            json: { proposal: 'Proposal A', risks: [], questionsForUser: [] },
          },
          // resume 补额后完成 A
          { sessionId: 'a-c', json: { verdict: 'approve', objections: [], questionsForUser: [] } },
          {
            onRun: (req) => writeFileSync(join(req.cwd, 'task-a.txt'), 'done-A\n'),
            json: { summary: 'wrote task-a', filesTouched: ['task-a.txt'], questionsForUser: [] },
          },
        ],
        'gemini-pro': [
          { sessionId: 'a-g', json: { proposal: 'Peer A', risks: [], questionsForUser: [] } },
          { sessionId: 'a-g', json: { verdict: 'approve', objections: [], questionsForUser: [] } },
        ],
        'claude-opus': [
          { sessionId: 'a-m', json: { draftPlan: 'Draft A', mergedQuestions: [] } },
          { sessionId: 'a-m', json: { plan: 'Final A', dissent: [], questionsForUser: [] } },
          {
            json: {
              requirements: [
                {
                  title: 'Implement Task A',
                  detail: 'Create task-a.txt',
                  kind: 'code',
                  acceptance: ['task-a.txt exists'],
                  highRisk: false,
                  targetFiles: [],
                  relatedTests: [],
                  constraints: [],
                },
              ],
            },
          },
          { json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'ok' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } },
        ],
      });

      const runnerB = new FakeRunner({
        'gpt-codex': [
          {
            onRun: () => {
              totalRunnerInvocations += 1;
            },
            json: { proposal: 'ILLEGAL_CONCURRENT_B', risks: [], questionsForUser: [] },
          },
        ],
        'gemini-pro': [{ json: { proposal: 'B2', risks: [], questionsForUser: [] } }],
        'claude-opus': [{ json: { draftPlan: 'Draft B', mergedQuestions: [] } }],
      });

      const runAPromise = runCli(['run', 'Task A feature'], {
        store: sA,
        runner: runnerA,
        workspace: concWs,
        profiles: PROFILES,
      });

      await enteredAPromise;

      const outB: string[] = [];
      const codeB = await runCli(['run', 'Task B competing'], {
        store: sB,
        runner: runnerB,
        workspace: concWs,
        profiles: PROFILES,
        stdout: (s) => outB.push(s),
      });

      releaseFirstCall();
      const codeA = await runAPromise;

      expect(codeB).toBe(2);
      expect(codeA).toBe(2);
      expect(totalRunnerInvocations).toBe(1);
      expect(runnerB.calls).toHaveLength(0);

      const concProj = sA.getSelectedProject()!;
      expect(sA.countProjectCalls(concProj.id)).toBe(1);
      expect(sA.getDelegation(concProj.id)?.topic).toBe('Task A feature');

      const pendingEscalations = sA.listInboxItems(concProj.id, 'pending');
      expect(pendingEscalations).toHaveLength(1);
      expect(pendingEscalations[0]?.text).toContain('Task A feature');
      expect(pendingEscalations[0]?.text).not.toContain('Task B competing');

      // 补额后恢复，能够干净继续并完成 A
      expect(
        await runCli(['inbox', '--answer', pendingEscalations[0]!.id, '+10'], {
          store: sA,
          runner: runnerA,
          workspace: concWs,
          profiles: PROFILES,
        }),
      ).toBe(0);
      expect(
        await runCli(['resume'], {
          store: sA,
          runner: runnerA,
          workspace: concWs,
          profiles: PROFILES,
        }),
      ).toBe(0);
      expect(git(concProjDir, 'show', 'ensem/work:task-a.txt')).toBe('done-A');
    } finally {
      sA.close();
      sB.close();
    }

    // 3. 预算为 2，讨论中用户答复 LABEL_907 后额度耗尽；补额恢复后，从讨论续跑到拆分入口提示词均包含 LABEL_907，且同问题不重复询问
    const qaDir = makeTempDir('ensem-m13-qa-');
    const qaWt = makeTempDir('ensem-m13-qa-wt-');
    writeFileSync(join(qaDir, 'README.md'), '# QA Resume\n');
    const qaStore = openStore(':memory:');
    const qaWs = new GitWorkspaceManager({ worktreesRoot: qaWt });
    const twoModels = PROFILES.slice(0, 2); // claude-opus (main) + gpt-codex (peer)
    let splitPromptSeen = '';
    let writerPromptSeen = '';
    const qaRunner = new FakeRunner({
      'gpt-codex': [
        // 第一次 run（预算 2）：调用 1 peer 提案
        { sessionId: 'q-c1', json: { proposal: 'Need tag label', risks: [], questionsForUser: ['Which release label?'] } },
        // 恢复后直接对持久化的初稿投票。
        { sessionId: 'q-c2', json: { verdict: 'approve', objections: [], questionsForUser: [] } },
        {
          onRun: (req) => {
            writerPromptSeen = req.prompt;
            writeFileSync(join(req.cwd, 'label.txt'), `${req.prompt.includes('LABEL_907') ? 'LABEL_907' : 'MISSING'}\n`);
          },
          json: { summary: 'wrote label.txt', filesTouched: ['label.txt'], questionsForUser: [] },
        },
      ],
      'claude-opus': [
        // 第一次 run（预算 2）：调用 2 main 初稿并向用户发问（随后用户回答 LABEL_907，接着进挑刺前预算耗尽）
        {
          sessionId: 'q-m1',
          json: { draftPlan: 'Draft pending label', mergedQuestions: ['Which release label?'] },
        },
        // 恢复后主控定稿、拆单，再转入需求审阅。
        {
          sessionId: 'q-m2',
          json: { plan: 'Final plan ready for split', dissent: [], questionsForUser: [] },
        },
        {
          onRun: (req) => {
            splitPromptSeen = req.prompt;
          },
          json: {
            requirements: [
              {
                title: 'Apply confirmed label',
                detail: 'Write confirmed label LABEL_907 into label.txt',
                kind: 'code',
                acceptance: ['label.txt contains LABEL_907'],
                highRisk: false,
                targetFiles: [],
                relatedTests: [],
                constraints: [],
              },
            ],
          },
        },
        { json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'LABEL_907 applied' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } },
      ],
    });
    try {
      expect(
        await runCli(
          [
            'project',
            'add',
            qaDir,
            '--name',
            'qa-resume',
            '--models',
            'claude-opus,gpt-codex',
            '--main',
            'claude-opus',
            '--budget',
            '2',
            '--allow-init',
          ],
          { store: qaStore, runner: qaRunner, workspace: qaWs, profiles: twoModels },
        ),
      ).toBe(0);

      // 异步监控收件箱，自动回复唯一的一次提问 LABEL_907
      const qaRunPromise = runCli(['run', 'Add release label file'], {
        store: qaStore,
        runner: qaRunner,
        workspace: qaWs,
        profiles: twoModels,
      });

      const qaProj = qaStore.getSelectedProject()!;
      let qItemId: string | undefined;
      for (let i = 0; i < 60; i++) {
        const pendingQ = qaStore.listInboxItems(qaProj.id, 'pending').find((it) => it.kind === 'question');
        if (pendingQ) {
          qItemId = pendingQ.id;
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(qItemId).toBeDefined();
      expect(
        await runCli(['inbox', '--answer', qItemId!, 'LABEL_907'], {
          store: qaStore,
          runner: qaRunner,
          workspace: qaWs,
          profiles: twoModels,
        }),
      ).toBe(0);

      expect(await qaRunPromise).toBe(2);
      const callsBeforeResume = qaRunner.calls.length;
      expect(callsBeforeResume).toBe(2);

      // 预算升级单回复 +10 并 resume（恢复期间不应再次创建新的 question 收件箱项！）
      const budgetEsc = qaStore.listInboxItems(qaProj.id, 'pending').find((it) => it.kind === 'escalation');
      expect(budgetEsc).toBeDefined();
      expect(
        await runCli(['inbox', '--answer', budgetEsc!.id, '+10'], {
          store: qaStore,
          runner: qaRunner,
          workspace: qaWs,
          profiles: twoModels,
        }),
      ).toBe(0);

      const qaResumeCode = await runCli(['resume'], {
        store: qaStore,
        runner: qaRunner,
        workspace: qaWs,
        profiles: twoModels,
      });
      expect(qaResumeCode).toBe(0);

      // 确认从恢复讨论到拆分入口的每次调用提示词均包含 LABEL_907，且同问题未重复弹窗
      const questionsCreated = qaStore.listInboxItems(qaProj.id).filter((it) => it.kind === 'question');
      expect(questionsCreated).toHaveLength(1);
      const resumedDiscussionAndSplitCalls = qaRunner.calls.slice(callsBeforeResume, callsBeforeResume + 3);
      expect(resumedDiscussionAndSplitCalls.map(call => call.profile.id)).toEqual(['gpt-codex', 'claude-opus', 'claude-opus']);
      for (const call of resumedDiscussionAndSplitCalls) {
        expect(call.prompt).toContain('LABEL_907');
      }
      expect(splitPromptSeen).toContain('LABEL_907');
      expect(writerPromptSeen).toContain('LABEL_907');
      expect(git(qaDir, 'show', 'ensem/work:label.txt')).toBe('LABEL_907');
    } finally {
      qaStore.close();
    }

    // 4. 空差异（无需改文件）严格模式任务：预算为 2，写+审后暂停，回复 "+5" 再 resume，绝不能跳过挑刺直接标 done
    const emptyDir = makeTempDir('ensem-m13-empty-');
    const emptyWt = makeTempDir('ensem-m13-empty-wt-');
    writeFileSync(join(emptyDir, 'README.md'), '# Already compliant\n');
    const emptyStore = openStore(':memory:');
    const emptyWs = new GitWorkspaceManager({ worktreesRoot: emptyWt });
    const emptyRunner = new FakeRunner({
      'gpt-codex': [
        {
          // 刻意不改动任何文件：核实现有行为已满足要求
          json: {
            summary: 'Verified existing README already satisfies requirement; no file changes needed.',
            filesTouched: [],
            questionsForUser: [],
          },
        },
      ],
      'claude-opus': [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'Verified no-op compliance' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
      'gemini-pro': [{ json: { objections: [], nonBlockingNotes: [] } }],
    });
    try {
      expect(
        await runCli(
          ['project', 'add', emptyDir, '--name', 'empty-strict', '--budget', '2', '--allow-init'],
          { store: emptyStore, runner: emptyRunner, workspace: emptyWs, profiles: PROFILES },
        ),
      ).toBe(0);

      const emptyCode1 = await runCli(
        ['run', '--fast', '--strict-critic', 'Verify existing README behavior without changing files'],
        { store: emptyStore, runner: emptyRunner, workspace: emptyWs, profiles: PROFILES },
      );
      expect(emptyCode1).toBe(2);

      const emptyProj = emptyStore.getSelectedProject()!;
      const emptyReq = emptyStore.listRequirements(emptyProj.id)[0]!;
      expect(emptyReq.merged).toBe(false);
      expect(emptyStore.countProjectCalls(emptyProj.id)).toBe(2);

      const emptyEsc = emptyStore.listInboxItems(emptyProj.id, 'pending')[0]!;
      expect(
        await runCli(['inbox', '--answer', emptyEsc.id, '+5'], {
          store: emptyStore,
          runner: emptyRunner,
          workspace: emptyWs,
          profiles: PROFILES,
        }),
      ).toBe(0);

      const emptyResumeCode = await runCli(['resume'], {
        store: emptyStore,
        runner: emptyRunner,
        workspace: emptyWs,
        profiles: PROFILES,
      });
      expect(emptyResumeCode).toBe(0);

      const finalEmptyReq = emptyStore.getRequirement(emptyReq.id)!;
      expect(finalEmptyReq.status).toBe('done');
      expect(finalEmptyReq.merged).toBe(true);
      const emptyCalls = emptyStore.listCalls(emptyReq.id);
      expect(emptyCalls.map((c) => c.role)).toEqual(['writer', 'reviewer', 'critic']);
    } finally {
      emptyStore.close();
    }

    // 5. 讨论等待用户答复期间旧进程崩溃退出，用户离线回答该讨论问题后再执行 resume：
    // processResumeInbox 必须把项目级已答 question 回收进 pendingDelegation.qaHistory，并在恢复重开讨论与拆分时带入。
    const crashQaDir = makeTempDir('ensem-m13-crashqa-');
    const crashQaWt = makeTempDir('ensem-m13-crashqa-wt-');
    writeFileSync(join(crashQaDir, 'README.md'), '# Crash QA\n');
    const crashQaStore = openStore(':memory:');
    const crashQaWs = new GitWorkspaceManager({ worktreesRoot: crashQaWt });
    let crashSplitPrompt = '';
    const crashQaRunner = new FakeRunner({
      'gpt-codex': [
        { sessionId: 'cq-c', json: { proposal: 'Use recovered answer', risks: [], questionsForUser: [] } },
        { sessionId: 'cq-c', json: { verdict: 'approve', objections: [], questionsForUser: [] } },
        {
          onRun: (req) => writeFileSync(join(req.cwd, 'mode.txt'), `${req.prompt.includes('MODE_OFFLINE_42') ? 'MODE_OFFLINE_42' : 'MISS'}\n`),
          json: { summary: 'wrote mode.txt', filesTouched: ['mode.txt'], questionsForUser: [] },
        },
      ],
      'claude-opus': [
        { sessionId: 'cq-m', json: { draftPlan: 'Draft with MODE_OFFLINE_42', mergedQuestions: ['Which mode?'] } },
        { sessionId: 'cq-m', json: { plan: 'Final plan', dissent: [], questionsForUser: [] } },
        {
          onRun: (req) => {
            crashSplitPrompt = req.prompt;
          },
          json: {
            requirements: [
              {
                title: 'Write mode',
                detail: 'Write MODE_OFFLINE_42 into mode.txt',
                kind: 'code',
                acceptance: ['mode.txt contains MODE_OFFLINE_42'],
                highRisk: false,
                targetFiles: [],
                relatedTests: [],
                constraints: [],
              },
            ],
          },
        },
        { json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'ok' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } },
      ],
    });
    try {
      expect(
        await runCli(
          [
            'project',
            'add',
            crashQaDir,
            '--name',
            'crash-qa',
            '--models',
            'claude-opus,gpt-codex',
            '--main',
            'claude-opus',
            '--budget',
            '10',
            '--allow-init',
          ],
          { store: crashQaStore, runner: crashQaRunner, workspace: crashQaWs, profiles: twoModels },
        ),
      ).toBe(0);
      const cqProj = crashQaStore.getSelectedProject()!;
      // 模拟死进程（PID 99999999）遗留 pendingDelegation 与待回答的讨论 question
      crashQaStore.putDelegation(cqProj.id, {
          id: 'dead-del-1',
          topic: 'Configure runtime mode',
          strictCritic: false,
          ownerId: 'pid:99999999:orch-crashed',
        });
      crashQaStore.insertInboxItem({
        id: 'q-offline-1',
        projectId: cqProj.id,
        requirementId: null,
        kind: 'question',
        from: 'claude-opus',
        text: 'Which mode?',
        status: 'pending',
      });
      expect(
        await runCli(['inbox', '--answer', 'q-offline-1', 'MODE_OFFLINE_42'], {
          store: crashQaStore,
          runner: crashQaRunner,
          workspace: crashQaWs,
          profiles: twoModels,
        }),
      ).toBe(0);

      expect(
        await runCli(['resume'], {
          store: crashQaStore,
          runner: crashQaRunner,
          workspace: crashQaWs,
          profiles: twoModels,
        }),
      ).toBe(0);

      expect(crashSplitPrompt).toContain('MODE_OFFLINE_42');
      expect(
        crashQaStore.listInboxItems(cqProj.id).filter((it) => it.kind === 'question'),
      ).toHaveLength(1);
      expect(git(crashQaDir, 'show', 'ensem/work:mode.txt')).toBe('MODE_OFFLINE_42');
    } finally {
      crashQaStore.close();
    }

    // 6. CLI 启动探测对 agy (/usage JSON) 与 claude 注入无头静音/禁更新环境变量
    const agyProbe = buildProbeCommand('agy');
    expect(agyProbe.cmd).toBe('agy');
    expect(agyProbe.args).toEqual(['-p', '/usage', '--output-format', 'json']);
    expect(agyProbe.env).toMatchObject({ AGY_CLI_DISABLE_AUTO_UPDATE: 'true' });

    const claudeProbe = buildProbeCommand('claude');
    expect(claudeProbe.cmd).toBe('claude');
    expect(claudeProbe.args).toEqual(['auth', 'status']);
    expect(claudeProbe.env).toMatchObject({ CLAUDE_CODE_SESSION_ATTENDED: '0' });
  });

  it('T2.4b CLI supports ensem models discover, enable, and disable round-trip with models.json persistence', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'ensem-cli-discover-'));
    const cfgPath = join(tmpDir, 'models.json');
    const store = openStore(':memory:');
    const ws = new GitWorkspaceManager();
    const profiles: ModelProfile[] = [
      {
        id: 'claude-opus',
        channel: 'agy',
        model: 'claude-opus-4-6-high',
        strengths: ['design', 'review'],
        costTier: 3,
        speedTier: 2,
      },
    ];
    const execDiscover = async (spec: { cmd: string }) => {
      if (spec.cmd === 'agy') {
        return {
          ok: true,
          stdout: JSON.stringify({
            status: 'SUCCESS',
            command: {
              name: 'models',
              data: {
                models: [
                  { id: 'claude-opus-4-6-high', label: 'Claude Opus 5.5 (High)' },
                  { id: 'gemini-2.5-flash-xhigh', label: 'Gemini 2.5 Flash (XHigh)' },
                ],
              },
            },
          }),
          stderr: '',
        };
      }
      if (spec.cmd === 'codex') {
        return {
          ok: true,
          stdout: JSON.stringify({
            models: [
              {
                slug: 'gpt-5.3-codex',
                display_name: 'GPT-5.3-Codex',
                visibility: 'list',
                supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'high' }],
              },
            ],
          }),
          stderr: '',
        };
      }
      return { ok: false, stdout: '', stderr: '', enoent: true };
    };
    const app = new AppService({
      store,
      runner: new FakeRunner({}),
      workspace: ws,
      profiles,
      modelsConfigPath: cfgPath,
      execDiscover,
    });

    const run = async (argv: string[]) => {
      const outLines: string[] = [];
      const errLines: string[] = [];
      const code = await runCli(argv, {
        app,
        stdout: (s) => outLines.push(s),
        stderr: (s) => errLines.push(s),
      });
      return { code, stdout: outLines.join('\n'), stderr: errLines.join('\n') };
    };

    try {
      const disc = await run(['models', 'discover', '--channel', 'agy,codex']);
      expect(disc.code).toBe(0);
      expect(disc.stdout).toContain('[agy] ok (2 models)');
      expect(disc.stdout).toContain('[enabled:claude-opus]');
      expect(disc.stdout).toContain('gpt-5.3-codex');

      const discJson = await run(['models', '--discover', '--channel', 'codex', '--json']);
      expect(discJson.code).toBe(0);
      expect(JSON.parse(discJson.stdout).models[0].model).toBe('gpt-5.3-codex');

      const enabled = await run([
        'models',
        'enable',
        'codex:gpt-5.3-codex',
        '--id',
        'sol-hi',
        '--effort',
        'high',
        '--strengths',
        'code,test',
        '--cost',
        '2',
        '--speed',
        '3',
      ]);
      expect(enabled.code).toBe(0);
      expect(enabled.stdout).toContain('Enabled model profile "sol-hi"');

      const listed = await run(['models']);
      expect(listed.code).toBe(0);
      expect(listed.stdout).toContain('sol-hi');
      expect(listed.stdout).toContain('effort=high');

      // Enabling a dsh profile with --provider displays provider= in both enable receipt and ensem models list,
      // and enabling a second provider for the same model without --id derives a distinct ID instead of overwriting.
      const enabledDsh1 = await run([
        'models',
        'enable',
        'dsh:gateway/deepseek/deepseek-flash',
        '--provider',
        'gateway',
      ]);
      expect(enabledDsh1.code).toBe(0);
      expect(enabledDsh1.stdout).toContain('provider=gateway');

      const enabledDsh2 = await run([
        'models',
        'enable',
        'dsh:gateway/deepseek/deepseek-flash',
        '--provider',
        'gateway-responses',
      ]);
      expect(enabledDsh2.code).toBe(0);
      expect(enabledDsh2.stdout).toContain('deepseek-flash-gateway-responses');
      expect(enabledDsh2.stdout).toContain('provider=gateway-responses');

      const listedWithProviders = await run(['models']);
      expect(listedWithProviders.code).toBe(0);
      expect(listedWithProviders.stdout).toContain('provider=gateway');
      expect(listedWithProviders.stdout).toContain('provider=gateway-responses');

      const disabled = await run(['models', 'disable', 'sol-hi']);
      expect(disabled.code).toBe(0);
      expect((await app.listModels()).map((e) => e.profile.id)).toEqual([
        'claude-opus',
        'deepseek-flash',
        'deepseek-flash-gateway-responses',
      ]);
    } finally {
      app.close();
      store.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports non-blocking ensem inbox --list/--json (project & thread) and ensem run --fast --title with graceful truncation and requestId conflict check', async () => {
    const projectDir = makeTempDir('ensem-cli-inbox-list-');
    const wtRoot = makeTempDir('ensem-cli-inbox-list-wt-');
    writeFileSync(join(projectDir, 'README.md'), '# demo\n');
    const store = openStore(':memory:');
    const workspace = new GitWorkspaceManager({ worktreesRoot: wtRoot });
    const availability = new Availability();
    const runner = new FakeRunner({
      'gpt-codex': [
        {
          onRun: (r) => writeFileSync(join(r.cwd, 'a.txt'), 'ok'),
          json: { summary: 'done', filesTouched: ['a.txt'], questionsForUser: [] },
        },
        {
          onRun: (r) => writeFileSync(join(r.cwd, 'b.txt'), 'ok'),
          json: { summary: 'done2', filesTouched: ['b.txt'], questionsForUser: [] },
        },
      ],
      'claude-opus': [
        { json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'ok' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } },
        { json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'ok' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } },
      ],
    });
    const app = new AppService({ store, runner, workspace, availability, profiles: PROFILES });
    const promptSpy = async () => {
      throw new Error('promptLine must NOT be called in --list / --json read-only mode');
    };
    const run = async (argv: string[], withPrompt = false) => {
      const outLines: string[] = [];
      const errLines: string[] = [];
      const code = await runCli(argv, {
        app,
        stdout: (s) => outLines.push(s),
        stderr: (s) => errLines.push(s),
        ...(withPrompt ? { promptLine: promptSpy } : {}),
      });
      return { code, stdout: outLines.join('\n'), stderr: errLines.join('\n') };
    };

    try {
      expect((await run(['project', 'add', projectDir, '--name', 'cli-polish', '--allow-init'])).code).toBe(0);
      const proj = store.listProjects()[0]!;
      store.insertInboxItem({
        id: 'proj-item-1',
        projectId: proj.id,
        kind: 'escalation',
        from: 'gemini-pro',
        text: 'Check critic diagnostic',
        status: 'pending',
      });
      const createdChat = app.chats.create({
        title: 'Design room',
        participants: ['claude-opus', 'gemini-pro'],
        mainModel: 'claude-opus',
      });
      expect(createdChat.ok).toBe(true);
      if (!createdChat.ok) throw new Error('expected chat');
      store.insertInboxItem({
        id: 'thread-item-1',
        projectId: null,
        threadId: createdChat.thread.id,
        kind: 'escalation',
        from: 'claude-opus',
        text: 'Thread failure diagnostic',
        status: 'pending',
      });

      // --list and --json never invoke promptLine for either project or thread inbox
      const projList = await run(['inbox', '--list'], true);
      expect(projList.code).toBe(0);
      expect(projList.stdout).toContain('id=proj-item-1');

      const projJson = await run(['inbox', '--json'], true);
      expect(projJson.code).toBe(0);
      expect(JSON.parse(projJson.stdout)).toMatchObject([{ id: 'proj-item-1', from: 'gemini-pro' }]);

      const threadList = await run(['inbox', '--thread', createdChat.thread.id, '--list'], true);
      expect(threadList.code).toBe(0);
      expect(threadList.stdout).toContain('id=thread-item-1');

      const threadJson = await run(['inbox', '--thread', createdChat.thread.id, '--json'], true);
      expect(threadJson.code).toBe(0);
      expect(JSON.parse(threadJson.stdout)).toMatchObject([{ id: 'thread-item-1', from: 'claude-opus' }]);

      // Supports --thread <id> --answer <itemId> <val>, while rejecting cross-scope itemId mismatch
      const wrongScopeAns = await run([
        'inbox',
        '--thread',
        createdChat.thread.id,
        '--answer',
        'proj-item-1',
        'retry',
      ]);
      expect(wrongScopeAns.code).toBe(1);
      expect(wrongScopeAns.stderr).toContain('Inbox item not found');

      const threadAns = await run([
        'inbox',
        '--thread',
        createdChat.thread.id,
        '--answer',
        'thread-item-1',
        'retry',
      ]);
      expect(threadAns.code).toBe(0);
      expect(store.getInboxItem('thread-item-1')?.status).toBe('answered');

      // Trims whitespace around --provider and rejects blank --provider in models enable
      const blankProv = await run([
        'models',
        'enable',
        'dsh:gateway/deepseek/deepseek-flash',
        '--provider',
        '   ',
      ]);
      expect(blankProv.code).toBe(1);

      // Rejects conflicting flags & unknown args instead of falling into interactive prompt
      expect((await run(['inbox', '--list', '--auto-resume'], true)).code).toBe(1);
      expect((await run(['inbox', '--bogus-flag'], true)).code).toBe(1);

      // Clear pending project inbox item before running --fast requirements
      store.answerInboxItem('proj-item-1', 'retry');

      // Explicit --title + requestId conflict when title changes
      const explicitRun = await run([
        'run',
        '--fast',
        '--title',
        '棋盘障碍核心规则',
        '--request-id',
        'req-title-1',
        '详细需求说明第一行\n第二行实现细节',
      ]);
      expect(explicitRun.code).toBe(0);
      expect(store.listRequirements(proj.id)[0]?.title).toBe('棋盘障碍核心规则');

      const conflictTitle = await run([
        'run',
        '--fast',
        '--title',
        '修改后的标题',
        '--request-id',
        'req-title-1',
        '详细需求说明第一行\n第二行实现细节',
      ]);
      expect(conflictTitle.code).toBe(1);
      expect(conflictTitle.stderr).toContain('Request ID conflict');

      // Omitted --title gracefully truncates before unclosed parenthesis
      const autoTitleRun = await run([
        'run',
        '--fast',
        '为 Sample-Game 新增【棋盘障碍模式（Obstacle Layouts）】的核心规则与控制器实现（仅修改 game.js、controller.js，新增 test/obstacles.test.cjs）：\n1. 三种布局',
      ]);
      expect(autoTitleRun.code).toBe(0);
      expect(store.listRequirements(proj.id)[1]?.title).toBe(
        '为 Sample-Game 新增【棋盘障碍模式（Obstacle Layouts）】的核心规则与控制器实现',
      );
    } finally {
      app.close();
      store.close();
    }
  });
});
