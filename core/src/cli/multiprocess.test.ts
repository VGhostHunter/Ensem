import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { TestDaemonProcesses } from '../../test/fixtures/daemon-processes.ts';
import { openStore } from '../store/repos.ts';

function createCliFixtures() {
  const processes = new TestDaemonProcesses();
  const tempDirs: string[] = [];

  onTestFinished(async () => {
    await processes.close();
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  });

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function spawnNodeScript(
    cwd: string,
    args: string[],
  ): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((done, reject) => {
      const child = processes.track(spawn(process.execPath, args, {
        cwd, env: processes.env(), stdio: ['ignore', 'pipe', 'pipe'],
      }));
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (b: Buffer) => (stdout += b.toString('utf8')));
      child.stderr.on('data', (b: Buffer) => (stderr += b.toString('utf8')));
      child.once('error', reject);
      child.once('close', (code) => done({ code, stdout, stderr }));
    });
  }
  return { makeTempDir, spawnNodeScript };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

describe('multi-process CLI inbox wakeup & crash-resume integration (M1.1)', () => {
  it('completes a full run --fast across two real OS processes when writer asks a question and a second CLI process answers via ensem inbox', async () => {
    const { makeTempDir, spawnNodeScript } = createCliFixtures();
    const dataDir = makeTempDir('ensem-mp-data-');
    const projectDir = makeTempDir('ensem-mp-proj-');
    writeFileSync(join(projectDir, 'README.md'), '# MultiProc\n');

    const repoRoot = resolve(import.meta.dirname, '..', '..', '..');
    const mainCliPath = join(repoRoot, 'core', 'src', 'cli', 'main.ts');

    // 进程 0：通过真实 ensem CLI 添加项目
    const addRes = await spawnNodeScript(repoRoot, [
      mainCliPath,
      '--data-dir',
      dataDir,
      'project',
      'add',
      projectDir,
      '--name',
      'mp-demo',
      '--allow-init',
    ]);
    expect(addRes.code).toBe(0);

    // 进程 1：独立 Node 进程启动 runCli(['run', '--fast', ...])，写手首轮提出问题挂起等待，收到另一进程回答后落盘并合并
    const workerScript = `
      import { writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      import { FakeRunner } from './core/src/agents/fake.ts';
      import { openStore } from './core/src/store/repos.ts';
      import { GitWorkspaceManager } from './core/src/workspace/git.ts';
      import { runCli } from './core/src/cli/cli.ts';

      const dataDir = ${JSON.stringify(dataDir)};
      const store = openStore(join(dataDir, 'ensem.db'));
      const workspace = new GitWorkspaceManager({ worktreesRoot: join(dataDir, 'worktrees') });
      const profiles = [
        { id: 'claude-opus', channel: 'agy', model: 'claude-opus-4-6-high', strengths: ['review'], costTier: 3, speedTier: 2 },
        { id: 'gpt-codex', channel: 'codex', model: 'gpt-5.3-codex', strengths: ['code'], costTier: 2, speedTier: 2 },
      ];
      const runner = new FakeRunner({
        'gpt-codex': [
          {
            sessionId: 'mp-w1',
            onRun: (req) => writeFileSync(join(req.cwd, 'draft.txt'), 'draft-kept\\n'),
            json: {
              summary: 'Need port choice',
              filesTouched: ['draft.txt'],
              questionsForUser: ['Which port should we bind?'],
            },
          },
          {
            sessionId: 'mp-w1',
            onRun: (req) => writeFileSync(join(req.cwd, 'port.txt'), req.prompt),
            json: {
              summary: 'Wrote port config',
              filesTouched: ['port.txt'],
              questionsForUser: [],
            },
          },
        ],
        'claude-opus': [
          { json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'Port matches user answer' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } },
        ],
      });

      try {
        const code = await runCli(['run', '--fast', 'Configure server port'], {
          store,
          runner,
          workspace,
          profiles,
        });
        process.exitCode = code;
      } finally {
        store.close();
      }
    `;

    const workerPromise = spawnNodeScript(repoRoot, ['--input-type=module', '-e', workerScript]);

    // 轮询等待进程 1 将 pending 问题写入 SQLite
    let pendingId: string | undefined;
    for (let i = 0; i < 60; i++) {
      const reader = openStore(join(dataDir, 'ensem.db'));
      try {
        const proj = reader.getSelectedProject();
        if (proj) {
          const items = reader.listInboxItems(proj.id, 'pending');
          if (items.length > 0) {
            pendingId = items[0]!.id;
            break;
          }
        }
      } finally {
        reader.close();
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(pendingId).toBeDefined();

    // 进程 2：调用真实 main.ts 的 `ensem inbox --answer` 从外部终端回答
    const ansRes = await spawnNodeScript(repoRoot, [
      mainCliPath,
      '--data-dir',
      dataDir,
      'inbox',
      '--answer',
      pendingId!,
      'PORT_9090_CONFIRMED',
    ]);
    expect(ansRes.code).toBe(0);

    // 进程 1 被自动唤醒完成后续写审合并并正常退出 0
    const workerDone = await workerPromise;
    expect(workerDone.stderr).toBe('');
    expect(workerDone.code).toBe(0);
    expect(git(projectDir, 'show', 'ensem/work:draft.txt')).toBe('draft-kept');
    expect(git(projectDir, 'show', 'ensem/work:port.txt')).toContain('PORT_9090_CONFIRMED');
  });

  it('M1.2: prevents double-writer on answer + immediate resume across OS processes, recovers from writer process crash, preserves --strict-critic and rejects negative budget across processes, and caps SubprocessRunner at 1 spawn when callBudget=1', { timeout: process.env.CI ? 60_000 : 20_000 }, async () => {
    const { makeTempDir, spawnNodeScript } = createCliFixtures();
    const repoRoot = resolve(import.meta.dirname, '..', '..', '..');
    const mainCliPath = join(repoRoot, 'core', 'src', 'cli', 'main.ts');

    // =========================================================================
    // 场景 A：进程 1 等待答复期间，外部回答后【立即】启动进程 2 执行 resume -> 绝不产生双写手，进程 2 返回 2，进程 1 独立完成合并返回 0
    // =========================================================================
    const dataDirA = makeTempDir('ensem-mp2-ans-data-');
    const projDirA = makeTempDir('ensem-mp2-ans-proj-');
    writeFileSync(join(projDirA, 'README.md'), '# MP Answer+Resume\n');
    expect(
      (
        await spawnNodeScript(repoRoot, [
          mainCliPath,
          '--data-dir',
          dataDirA,
          'project',
          'add',
          projDirA,
          '--name',
          'mp-ar',
          '--allow-init',
        ])
      ).code,
    ).toBe(0);

    const proc1Script = `
      import { appendFileSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      import { FakeRunner } from './core/src/agents/fake.ts';
      import { openStore } from './core/src/store/repos.ts';
      import { GitWorkspaceManager } from './core/src/workspace/git.ts';
      import { runCli } from './core/src/cli/cli.ts';

      const dataDir = ${JSON.stringify(dataDirA)};
      const logFile = join(dataDir, 'writers.log');
      const store = openStore(join(dataDir, 'ensem.db'));
      const workspace = new GitWorkspaceManager({ worktreesRoot: join(dataDir, 'worktrees') });
      const profiles = [
        { id: 'claude-opus', channel: 'agy', model: 'claude-opus-4-6-high', strengths: ['review'], costTier: 3, speedTier: 2 },
        { id: 'gpt-codex', channel: 'codex', model: 'gpt-5.3-codex', strengths: ['code'], costTier: 2, speedTier: 2 },
      ];
      const runner = new FakeRunner({
        'gpt-codex': [
          {
            sessionId: 'p1-s1',
            onRun: (req) => writeFileSync(join(req.cwd, 'cfg.txt'), 'draft\\n'),
            json: { summary: 'ask', filesTouched: ['cfg.txt'], questionsForUser: ['Confirm host?'] },
          },
          {
            sessionId: 'p1-s1',
            onRun: async (req) => {
              appendFileSync(logFile, 'proc1-writer2\\n');
              await new Promise((r) => setTimeout(r, 80));
              writeFileSync(join(req.cwd, 'cfg.txt'), 'HOST_FROM_PROC1\\n');
            },
            json: { summary: 'done proc1', filesTouched: ['cfg.txt'], questionsForUser: [] },
          },
        ],
        'claude-opus': [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'ok' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
      });

      try {
        process.exitCode = await runCli(['run', '--fast', 'Setup host'], { store, runner, workspace, profiles });
      } finally {
        store.close();
      }
    `;

    const proc1Promise = spawnNodeScript(repoRoot, ['--input-type=module', '-e', proc1Script]);

    let qItemId: string | undefined;
    for (let i = 0; i < 60; i++) {
      const s = openStore(join(dataDirA, 'ensem.db'));
      try {
        const p = s.getSelectedProject();
        if (p) {
          const pending = s.listInboxItems(p.id, 'pending');
          if (pending.length > 0) {
            qItemId = pending[0]!.id;
            break;
          }
        }
      } finally {
        s.close();
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(qItemId).toBeDefined();

    // 回答后紧接着在同一刻启动第二个 OS 进程执行 `resume`
    const ansA = await spawnNodeScript(repoRoot, [
      mainCliPath,
      '--data-dir',
      dataDirA,
      'inbox',
      '--answer',
      qItemId!,
      '127.0.0.1',
    ]);
    expect(ansA.code).toBe(0);

    const proc2ResumeScript = `
      import { appendFileSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      import { FakeRunner } from './core/src/agents/fake.ts';
      import { openStore } from './core/src/store/repos.ts';
      import { GitWorkspaceManager } from './core/src/workspace/git.ts';
      import { runCli } from './core/src/cli/cli.ts';

      const dataDir = ${JSON.stringify(dataDirA)};
      const logFile = join(dataDir, 'writers.log');
      const store = openStore(join(dataDir, 'ensem.db'));
      const workspace = new GitWorkspaceManager({ worktreesRoot: join(dataDir, 'worktrees') });
      const profiles = [
        { id: 'claude-opus', channel: 'agy', model: 'claude-opus-4-6-high', strengths: ['review'], costTier: 3, speedTier: 2 },
        { id: 'gpt-codex', channel: 'codex', model: 'gpt-5.3-codex', strengths: ['code'], costTier: 2, speedTier: 2 },
      ];
      const runner = new FakeRunner({
        'gpt-codex': [
          {
            onRun: (req) => {
              appendFileSync(logFile, 'PROC2_ILLEGAL_SECOND_WRITER\\n');
              writeFileSync(join(req.cwd, 'cfg.txt'), 'CLOBBERED_BY_PROC2\\n');
            },
            json: { summary: 'bad', filesTouched: ['cfg.txt'], questionsForUser: [] },
          },
        ],
        'claude-opus': [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'ok' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
      });

      try {
        process.exitCode = await runCli(['resume'], { store, runner, workspace, profiles });
      } finally {
        store.close();
      }
    `;

    const [proc2Done, proc1Done] = await Promise.all([
      spawnNodeScript(repoRoot, ['--input-type=module', '-e', proc2ResumeScript]),
      proc1Promise,
    ]);
    expect(proc2Done.code).toBe(2);
    expect(proc1Done.code).toBe(0);
    expect(git(projDirA, 'show', 'ensem/work:cfg.txt')).toBe('HOST_FROM_PROC1');

    // =========================================================================
    // 场景 B：写手子进程在运行中途直接退出（process.exit(1)），新进程 `resume` 识别死锁 PID 并完成恢复合并
    // =========================================================================
    const dataDirB = makeTempDir('ensem-mp2-crash-data-');
    const projDirB = makeTempDir('ensem-mp2-crash-proj-');
    writeFileSync(join(projDirB, 'README.md'), '# MP Crash\n');
    expect(
      (
        await spawnNodeScript(repoRoot, [
          mainCliPath,
          '--data-dir',
          dataDirB,
          'project',
          'add',
          projDirB,
          '--name',
          'mp-crash',
          '--allow-init',
        ])
      ).code,
    ).toBe(0);

    const crashWorkerScript = `
      import { writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      import { FakeRunner } from './core/src/agents/fake.ts';
      import { openStore } from './core/src/store/repos.ts';
      import { GitWorkspaceManager } from './core/src/workspace/git.ts';
      import { runCli } from './core/src/cli/cli.ts';

      const dataDir = ${JSON.stringify(dataDirB)};
      const store = openStore(join(dataDir, 'ensem.db'));
      const workspace = new GitWorkspaceManager({ worktreesRoot: join(dataDir, 'worktrees') });
      const profiles = [
        { id: 'claude-opus', channel: 'agy', model: 'claude-opus-4-6-high', strengths: ['review'], costTier: 3, speedTier: 2 },
        { id: 'gpt-codex', channel: 'codex', model: 'gpt-5.3-codex', strengths: ['code'], costTier: 2, speedTier: 2 },
      ];
      const runner = new FakeRunner({
        'gpt-codex': [
          {
            onRun: (req) => {
              writeFileSync(join(req.cwd, 'partial-before-crash.txt'), 'kept-across-crash\\n');
              process.exit(1);
            },
            json: { summary: 'unreachable', filesTouched: [], questionsForUser: [] },
          },
        ],
      });
      await runCli(['run', '--fast', 'Crash task'], { store, runner, workspace, profiles });
    `;

    const crashedRes = await spawnNodeScript(repoRoot, [
      '--input-type=module',
      '-e',
      crashWorkerScript,
    ]);
    expect(crashedRes.code).toBe(1);

    // 确认崩溃后 SQLite 中确实残留 status='running' 且 merged=false
    {
      const checkStore = openStore(join(dataDirB, 'ensem.db'));
      try {
        const p = checkStore.getSelectedProject()!;
        const r = checkStore.listRequirements(p.id)[0]!;
        expect(r.status).toBe('running');
        expect(r.merged).toBe(false);
        expect(r.claimedBy).toMatch(/^pid:\d+:/);
      } finally {
        checkStore.close();
      }
    }

    const recoverScript = `
      import { writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      import { FakeRunner } from './core/src/agents/fake.ts';
      import { openStore } from './core/src/store/repos.ts';
      import { GitWorkspaceManager } from './core/src/workspace/git.ts';
      import { runCli } from './core/src/cli/cli.ts';

      const dataDir = ${JSON.stringify(dataDirB)};
      const store = openStore(join(dataDir, 'ensem.db'));
      const workspace = new GitWorkspaceManager({ worktreesRoot: join(dataDir, 'worktrees') });
      const profiles = [
        { id: 'claude-opus', channel: 'agy', model: 'claude-opus-4-6-high', strengths: ['review'], costTier: 3, speedTier: 2 },
        { id: 'gpt-codex', channel: 'codex', model: 'gpt-5.3-codex', strengths: ['code'], costTier: 2, speedTier: 2 },
      ];
      const runner = new FakeRunner({
        'gpt-codex': [
          {
            onRun: (req) => writeFileSync(join(req.cwd, 'recovered.txt'), 'recovered-ok\\n'),
            json: { summary: 'recovered', filesTouched: ['recovered.txt'], questionsForUser: [] },
          },
        ],
        'claude-opus': [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'recovered cleanly' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
      });
      try {
        process.exitCode = await runCli(['resume'], { store, runner, workspace, profiles });
      } finally {
        store.close();
      }
    `;

    const recoveredRes = await spawnNodeScript(repoRoot, [
      '--input-type=module',
      '-e',
      recoverScript,
    ]);
    expect(recoveredRes.code).toBe(0);
    expect(git(projDirB, 'show', 'ensem/work:partial-before-crash.txt')).toBe('kept-across-crash');
    expect(git(projDirB, 'show', 'ensem/work:recovered.txt')).toBe('recovered-ok');

    // =========================================================================
    // 场景 C：独立 CLI 进程间 `--strict-critic` 持久化 + “不要增加预算”拒绝加额 + "+5" 正向授权 + SubprocessRunner callBudget=1 仅启动 1 次
    // =========================================================================
    const dataDirC = makeTempDir('ensem-mp2-strict-data-');
    const projDirC = makeTempDir('ensem-mp2-strict-proj-');
    writeFileSync(join(projDirC, 'README.md'), '# MP Strict\n');
    expect(
      (
        await spawnNodeScript(repoRoot, [
          mainCliPath,
          '--data-dir',
          dataDirC,
          'project',
          'add',
          projDirC,
          '--name',
          'mp-strict',
          '--budget',
          '2',
          '--allow-init',
        ])
      ).code,
    ).toBe(0);

    const strictRun1 = await spawnNodeScript(repoRoot, [
      '--input-type=module',
      '-e',
      `
        import { writeFileSync } from 'node:fs';
        import { join } from 'node:path';
        import { FakeRunner } from './core/src/agents/fake.ts';
        import { openStore } from './core/src/store/repos.ts';
        import { GitWorkspaceManager } from './core/src/workspace/git.ts';
        import { runCli } from './core/src/cli/cli.ts';

        const dataDir = ${JSON.stringify(dataDirC)};
        const store = openStore(join(dataDir, 'ensem.db'));
        const workspace = new GitWorkspaceManager({ worktreesRoot: join(dataDir, 'worktrees') });
        const profiles = [
          { id: 'claude-opus', channel: 'agy', model: 'claude-opus-4-6-high', strengths: ['review'], costTier: 3, speedTier: 2 },
          { id: 'gpt-codex', channel: 'codex', model: 'gpt-5.3-codex', strengths: ['code'], costTier: 2, speedTier: 2 },
          { id: 'gemini-pro', channel: 'agy', model: 'gemini-2.5-pro-high', strengths: ['long-context'], costTier: 3, speedTier: 2 },
        ];
        const runner = new FakeRunner({
          'gpt-codex': [{ onRun: (req) => writeFileSync(join(req.cwd, 's.js'), '1\\n'), json: { summary: 'ok', filesTouched: ['s.js'], questionsForUser: [] } }],
          'claude-opus': [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'ok' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
        });
        try {
          process.exitCode = await runCli(['run', '--fast', '--strict-critic', 'Low risk strict task'], { store, runner, workspace, profiles });
        } finally {
          store.close();
        }
      `,
    ]);
    expect(strictRun1.code).toBe(2);

    // 答复“不要增加预算”后跨进程执行 `ensem resume`：预算仍为 2，退出码 2
    let escId1 = '';
    {
      const s = openStore(join(dataDirC, 'ensem.db'));
      try {
        escId1 = s.listInboxItems(s.getSelectedProject()!.id, 'pending')[0]!.id;
      } finally {
        s.close();
      }
    }
    await spawnNodeScript(repoRoot, [
      mainCliPath,
      '--data-dir',
      dataDirC,
      'inbox',
      '--answer',
      escId1,
      '不要增加预算',
    ]);
    const denyResumeRes = await spawnNodeScript(repoRoot, [
      '--input-type=module',
      '-e',
      `
        import { join } from 'node:path';
        import { FakeRunner } from './core/src/agents/fake.ts';
        import { openStore } from './core/src/store/repos.ts';
        import { GitWorkspaceManager } from './core/src/workspace/git.ts';
        import { runCli } from './core/src/cli/cli.ts';

        const dataDir = ${JSON.stringify(dataDirC)};
        const store = openStore(join(dataDir, 'ensem.db'));
        const workspace = new GitWorkspaceManager({ worktreesRoot: join(dataDir, 'worktrees') });
        const profiles = [
          { id: 'claude-opus', channel: 'agy', model: 'claude-opus-4-6-high', strengths: ['review'], costTier: 3, speedTier: 2 },
          { id: 'gpt-codex', channel: 'codex', model: 'gpt-5.3-codex', strengths: ['code'], costTier: 2, speedTier: 2 },
          { id: 'gemini-pro', channel: 'agy', model: 'gemini-2.5-pro-high', strengths: ['long-context'], costTier: 3, speedTier: 2 },
        ];
        try {
          process.exitCode = await runCli(['resume'], { store, runner: new FakeRunner({}), workspace, profiles });
        } finally {
          store.close();
        }
      `,
    ]);
    expect(denyResumeRes.code).toBe(2);

    let escId2 = '';
    {
      const s = openStore(join(dataDirC, 'ensem.db'));
      try {
        const p = s.getSelectedProject()!;
        expect(p.config.callBudget).toBe(2);
        escId2 = s.listInboxItems(p.id, 'pending')[0]!.id;
      } finally {
        s.close();
      }
    }

    // 明确答复 "+5" 后，在新进程中调用不带标志的 `resume`：预算升为 7，且低风险需求依然执行了挑刺调用（role='critic'）
    await spawnNodeScript(repoRoot, [
      mainCliPath,
      '--data-dir',
      dataDirC,
      'inbox',
      '--answer',
      escId2,
      '+5',
    ]);
    const strictResume2 = await spawnNodeScript(repoRoot, [
      '--input-type=module',
      '-e',
      `
        import { join } from 'node:path';
        import { FakeRunner } from './core/src/agents/fake.ts';
        import { openStore } from './core/src/store/repos.ts';
        import { GitWorkspaceManager } from './core/src/workspace/git.ts';
        import { runCli } from './core/src/cli/cli.ts';

        const dataDir = ${JSON.stringify(dataDirC)};
        const store = openStore(join(dataDir, 'ensem.db'));
        const workspace = new GitWorkspaceManager({ worktreesRoot: join(dataDir, 'worktrees') });
        const profiles = [
          { id: 'claude-opus', channel: 'agy', model: 'claude-opus-4-6-high', strengths: ['review'], costTier: 3, speedTier: 2 },
          { id: 'gpt-codex', channel: 'codex', model: 'gpt-5.3-codex', strengths: ['code'], costTier: 2, speedTier: 2 },
          { id: 'gemini-pro', channel: 'agy', model: 'gemini-2.5-pro-high', strengths: ['long-context'], costTier: 3, speedTier: 2 },
        ];
        const runner = new FakeRunner({
          'gemini-pro': [{ json: { objections: [], nonBlockingNotes: [] } }],
        });
        try {
          process.exitCode = await runCli(['resume'], { store, runner, workspace, profiles });
        } finally {
          store.close();
        }
      `,
    ]);
    expect(strictResume2.code).toBe(0);
    {
      const s = openStore(join(dataDirC, 'ensem.db'));
      try {
        const p = s.getSelectedProject()!;
        expect(p.config.callBudget).toBe(7);
        const req = s.listRequirements(p.id)[0]!;
        expect(req.highRisk).toBe(false);
        expect(req.merged).toBe(true);
        const calls = s.listCalls(req.id);
        expect(calls.some((c) => c.role === 'critic')).toBe(true);
      } finally {
        s.close();
      }
    }

    // SubprocessRunner 端到端预算=1 测试：替换本地纯文本子进程适配器，严格只启动 1 次子进程、记账 1 次
    const dataDirD = makeTempDir('ensem-mp2-subproc-b1-');
    const projDirD = makeTempDir('ensem-mp2-subproc-proj-');
    writeFileSync(join(projDirD, 'README.md'), '# SubprocB1\n');
    expect(
      (
        await spawnNodeScript(repoRoot, [
          mainCliPath,
          '--data-dir',
          dataDirD,
          'project',
          'add',
          projDirD,
          '--name',
          'mp-b1',
          '--budget',
          '1',
          '--allow-init',
        ])
      ).code,
    ).toBe(0);

    const b1Run = await spawnNodeScript(repoRoot, [
      '--input-type=module',
      '-e',
      `
        import { appendFileSync } from 'node:fs';
        import { join } from 'node:path';
        import { SubprocessRunner } from './core/src/agents/runner.ts';
        import { openStore } from './core/src/store/repos.ts';
        import { GitWorkspaceManager } from './core/src/workspace/git.ts';
        import { runCli } from './core/src/cli/cli.ts';

        const dataDir = ${JSON.stringify(dataDirD)};
        const countFile = join(dataDir, 'spawns.txt');
        const store = openStore(join(dataDir, 'ensem.db'));
        const workspace = new GitWorkspaceManager({ worktreesRoot: join(dataDir, 'worktrees') });
        const profiles = [
          { id: 'gpt-codex', channel: 'codex', model: 'gpt-5.3-codex', strengths: ['code'], costTier: 2, speedTier: 2 },
          { id: 'claude-opus', channel: 'agy', model: 'claude-opus-4-6-high', strengths: ['review'], costTier: 3, speedTier: 2 },
        ];
        const plainAdapter = {
          capabilities: {
            write: true,
            resume: true,
            structuredOutput: 'native',
            usage: 'none',
            interrupt: 'process_group',
            chat: { sandbox: 'read-only-tools', readScope: 'unverified' },
          },
          build: () => {
            appendFileSync(countFile, 'x');
            return { cmd: process.execPath, args: ['-e', 'process.stdout.write("only plain text")'] };
          },
          parse: (stdout) => ({ text: stdout }),
        };
        const runner = new SubprocessRunner({ codex: plainAdapter, agy: plainAdapter });
        try {
          process.exitCode = await runCli(['run', '--fast', 'Budget 1 plain text test'], { store, runner, workspace, profiles });
        } finally {
          store.close();
        }
      `,
    ]);
    expect(b1Run.code).toBe(2);
    {
      const countFile = join(dataDirD, 'spawns.txt');
      const s = openStore(join(dataDirD, 'ensem.db'));
      try {
        const p = s.getSelectedProject()!;
        const pending = s.listInboxItems(p.id, 'pending');
        expect(pending).toHaveLength(1);
        expect(readFileSync(countFile, 'utf8')).toBe('x');
        expect(s.countProjectCalls(p.id)).toBe(1);
      } finally {
        s.close();
      }
    }
  });

  it('M1.3: enforces callBudget=1 and atomic delegation lock across two concurrent OS CLI processes, and runs strict critic on empty-diff task across OS resume', async () => {
    const { makeTempDir, spawnNodeScript } = createCliFixtures();
    const repoRoot = resolve(import.meta.dirname, '..', '..', '..');
    const mainCliPath = join(repoRoot, 'core', 'src', 'cli', 'main.ts');

    // =========================================================================
    // 场景 A：两个真实 OS 进程在 callBudget=1 下并行提交普通 `ensem run`（A 的第一次讨论调用尚未返回时启动 B）
    // 验证：总实际运行器调用数 = 1，预算账本 = 1，B 返回 2 且不覆盖 A 的委托、不产生 B 的升级单，补额后恢复完成 A
    // =========================================================================
    const dataDirA = makeTempDir('ensem-mp3-conc-data-');
    const projDirA = makeTempDir('ensem-mp3-conc-proj-');
    writeFileSync(join(projDirA, 'README.md'), '# MP3 Conc\n');
    expect(
      (
        await spawnNodeScript(repoRoot, [
          mainCliPath,
          '--data-dir',
          dataDirA,
          'project',
          'add',
          projDirA,
          '--name',
          'mp3-conc',
          '--budget',
          '1',
          '--allow-init',
        ])
      ).code,
    ).toBe(0);

    const enteredFlag = join(dataDirA, 'a-entered.flag');
    const releaseFlag = join(dataDirA, 'a-release.flag');
    const callsLog = join(dataDirA, 'runner-calls.log');

    const procAScript = `
      import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      import { FakeRunner } from './core/src/agents/fake.ts';
      import { openStore } from './core/src/store/repos.ts';
      import { GitWorkspaceManager } from './core/src/workspace/git.ts';
      import { runCli } from './core/src/cli/cli.ts';

      const dataDir = ${JSON.stringify(dataDirA)};
      const store = openStore(join(dataDir, 'ensem.db'));
      const workspace = new GitWorkspaceManager({ worktreesRoot: join(dataDir, 'worktrees') });
      const profiles = [
        { id: 'claude-opus', channel: 'agy', model: 'claude-opus-4-6-high', strengths: ['review'], costTier: 3, speedTier: 2 },
        { id: 'gpt-codex', channel: 'codex', model: 'gpt-5.3-codex', strengths: ['code'], costTier: 2, speedTier: 2 },
      ];
      const runner = new FakeRunner({
        'gpt-codex': [
          {
            onRun: async () => {
              appendFileSync(${JSON.stringify(callsLog)}, 'A\\n');
              writeFileSync(${JSON.stringify(enteredFlag)}, '1');
              for (let i = 0; i < 200; i++) {
                if (existsSync(${JSON.stringify(releaseFlag)})) break;
                await new Promise((r) => setTimeout(r, 15));
              }
            },
            json: { proposal: 'Plan A', risks: [], questionsForUser: [] },
          },
        ],
      });
      try {
        process.exitCode = await runCli(['run', 'MultiProc Task A'], { store, runner, workspace, profiles });
      } finally {
        store.close();
      }
    `;

    const procBScript = `
      import { appendFileSync } from 'node:fs';
      import { join } from 'node:path';
      import { FakeRunner } from './core/src/agents/fake.ts';
      import { openStore } from './core/src/store/repos.ts';
      import { GitWorkspaceManager } from './core/src/workspace/git.ts';
      import { runCli } from './core/src/cli/cli.ts';

      const dataDir = ${JSON.stringify(dataDirA)};
      const store = openStore(join(dataDir, 'ensem.db'));
      const workspace = new GitWorkspaceManager({ worktreesRoot: join(dataDir, 'worktrees') });
      const profiles = [
        { id: 'claude-opus', channel: 'agy', model: 'claude-opus-4-6-high', strengths: ['review'], costTier: 3, speedTier: 2 },
        { id: 'gpt-codex', channel: 'codex', model: 'gpt-5.3-codex', strengths: ['code'], costTier: 2, speedTier: 2 },
      ];
      const runner = new FakeRunner({
        'gpt-codex': [
          {
            onRun: () => {
              appendFileSync(${JSON.stringify(callsLog)}, 'B_ILLEGAL\\n');
            },
            json: { proposal: 'Plan B', risks: [], questionsForUser: [] },
          },
        ],
      });
      try {
        process.exitCode = await runCli(['run', 'MultiProc Task B'], { store, runner, workspace, profiles });
      } finally {
        store.close();
      }
    `;

    const { existsSync, readFileSync } = await import('node:fs');
    const procAPromise = spawnNodeScript(repoRoot, ['--input-type=module', '-e', procAScript]);
    for (let i = 0; i < 100; i++) {
      if (existsSync(enteredFlag)) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(existsSync(enteredFlag)).toBe(true);

    const procBDone = await spawnNodeScript(repoRoot, ['--input-type=module', '-e', procBScript]);
    writeFileSync(releaseFlag, 'go');
    const procADone = await procAPromise;

    expect(procBDone.code).toBe(2);
    expect(procADone.code).toBe(2);
    expect(readFileSync(callsLog, 'utf8').trim()).toBe('A');

    {
      const s = openStore(join(dataDirA, 'ensem.db'));
      try {
        const p = s.getSelectedProject()!;
        expect(s.countProjectCalls(p.id)).toBe(1);
        expect(s.getDelegation(p.id)?.topic).toBe('MultiProc Task A');
        const pending = s.listInboxItems(p.id, 'pending');
        expect(pending).toHaveLength(1);
        expect(pending[0]?.text).toContain('MultiProc Task A');
        expect(pending[0]?.text).not.toContain('MultiProc Task B');
      } finally {
        s.close();
      }
    }

    // =========================================================================
    // 场景 B：空差异严格模式任务跨 OS 进程暂停（预算=2）后补额恢复，必须执行挑刺再完成
    // =========================================================================
    const dataDirB = makeTempDir('ensem-mp3-empty-data-');
    const projDirB = makeTempDir('ensem-mp3-empty-proj-');
    writeFileSync(join(projDirB, 'README.md'), '# MP3 Empty Strict\n');
    expect(
      (
        await spawnNodeScript(repoRoot, [
          mainCliPath,
          '--data-dir',
          dataDirB,
          'project',
          'add',
          projDirB,
          '--name',
          'mp3-empty',
          '--budget',
          '2',
          '--allow-init',
        ])
      ).code,
    ).toBe(0);

    const emptyRun1 = await spawnNodeScript(repoRoot, [
      '--input-type=module',
      '-e',
      `
        import { join } from 'node:path';
        import { FakeRunner } from './core/src/agents/fake.ts';
        import { openStore } from './core/src/store/repos.ts';
        import { GitWorkspaceManager } from './core/src/workspace/git.ts';
        import { runCli } from './core/src/cli/cli.ts';

        const dataDir = ${JSON.stringify(dataDirB)};
        const store = openStore(join(dataDir, 'ensem.db'));
        const workspace = new GitWorkspaceManager({ worktreesRoot: join(dataDir, 'worktrees') });
        const profiles = [
          { id: 'claude-opus', channel: 'agy', model: 'claude-opus-4-6-high', strengths: ['review'], costTier: 3, speedTier: 2 },
          { id: 'gpt-codex', channel: 'codex', model: 'gpt-5.3-codex', strengths: ['code'], costTier: 2, speedTier: 2 },
          { id: 'gemini-pro', channel: 'agy', model: 'gemini-2.5-pro-high', strengths: ['long-context'], costTier: 3, speedTier: 2 },
        ];
        const runner = new FakeRunner({
          'gpt-codex': [{ json: { summary: 'No file edits required', filesTouched: [], questionsForUser: [] } }],
          'claude-opus': [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'verified existing code' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
        });
        try {
          process.exitCode = await runCli(['run', '--fast', '--strict-critic', 'Verify existing behavior'], { store, runner, workspace, profiles });
        } finally {
          store.close();
        }
      `,
    ]);
    expect(emptyRun1.code).toBe(2);

    let emptyEscId = '';
    {
      const s = openStore(join(dataDirB, 'ensem.db'));
      try {
        emptyEscId = s.listInboxItems(s.getSelectedProject()!.id, 'pending')[0]!.id;
      } finally {
        s.close();
      }
    }
    expect(
      (
        await spawnNodeScript(repoRoot, [
          mainCliPath,
          '--data-dir',
          dataDirB,
          'inbox',
          '--answer',
          emptyEscId,
          '+5',
        ])
      ).code,
    ).toBe(0);

    const emptyResume = await spawnNodeScript(repoRoot, [
      '--input-type=module',
      '-e',
      `
        import { join } from 'node:path';
        import { FakeRunner } from './core/src/agents/fake.ts';
        import { openStore } from './core/src/store/repos.ts';
        import { GitWorkspaceManager } from './core/src/workspace/git.ts';
        import { runCli } from './core/src/cli/cli.ts';

        const dataDir = ${JSON.stringify(dataDirB)};
        const store = openStore(join(dataDir, 'ensem.db'));
        const workspace = new GitWorkspaceManager({ worktreesRoot: join(dataDir, 'worktrees') });
        const profiles = [
          { id: 'claude-opus', channel: 'agy', model: 'claude-opus-4-6-high', strengths: ['review'], costTier: 3, speedTier: 2 },
          { id: 'gpt-codex', channel: 'codex', model: 'gpt-5.3-codex', strengths: ['code'], costTier: 2, speedTier: 2 },
          { id: 'gemini-pro', channel: 'agy', model: 'gemini-2.5-pro-high', strengths: ['long-context'], costTier: 3, speedTier: 2 },
        ];
        const runner = new FakeRunner({
          'gemini-pro': [{ json: { objections: [], nonBlockingNotes: [] } }],
        });
        try {
          process.exitCode = await runCli(['resume'], { store, runner, workspace, profiles });
        } finally {
          store.close();
        }
      `,
    ]);
    expect(emptyResume.code).toBe(0);

    {
      const s = openStore(join(dataDirB, 'ensem.db'));
      try {
        const p = s.getSelectedProject()!;
        const r = s.listRequirements(p.id)[0]!;
        expect(r.status).toBe('done');
        expect(r.merged).toBe(true);
        expect(s.listCalls(r.id).map((c) => c.role)).toEqual(['writer', 'reviewer', 'critic']);
      } finally {
        s.close();
      }
    }
  });

  it('M1.4: survives process crashes during in-flight budgeted call, split persistence, and discussion answer consumption without budget leak, duplicate splits, or lost answers', { timeout: process.env.CI ? 60_000 : 20_000 }, async () => {
    const { makeTempDir, spawnNodeScript } = createCliFixtures();
    const repoRoot = resolve(import.meta.dirname, '..', '..', '..');
    const mainCliPath = join(repoRoot, 'core', 'src', 'cli', 'main.ts');
    const { readFileSync } = await import('node:fs');

    // =========================================================================
    // 故障注入 1：callBudget=1，讨论已进入运行器后父进程退出；无补额 resume 不得再次进入运行器，应记 interrupted 并停在收件箱
    // =========================================================================
    const dataDir1 = makeTempDir('ensem-mp4-budget-crash-data-');
    const projDir1 = makeTempDir('ensem-mp4-budget-crash-proj-');
    writeFileSync(join(projDir1, 'README.md'), '# MP4 Budget Crash\n');
    expect(
      (
        await spawnNodeScript(repoRoot, [
          mainCliPath,
          '--data-dir',
          dataDir1,
          'project',
          'add',
          projDir1,
          '--name',
          'mp4-b1',
          '--budget',
          '1',
          '--allow-init',
        ])
      ).code,
    ).toBe(0);

    const b1Log = join(dataDir1, 'runner-entries.log');
    const crashInRunnerRes = await spawnNodeScript(repoRoot, [
      '--input-type=module',
      '-e',
      `
        import { appendFileSync } from 'node:fs';
        import { join } from 'node:path';
        import { FakeRunner } from './core/src/agents/fake.ts';
        import { openStore } from './core/src/store/repos.ts';
        import { GitWorkspaceManager } from './core/src/workspace/git.ts';
        import { runCli } from './core/src/cli/cli.ts';

        const dataDir = ${JSON.stringify(dataDir1)};
        const store = openStore(join(dataDir, 'ensem.db'));
        const workspace = new GitWorkspaceManager({ worktreesRoot: join(dataDir, 'worktrees') });
        const profiles = [
          { id: 'claude-opus', channel: 'agy', model: 'claude-opus-4-6-high', strengths: ['review'], costTier: 3, speedTier: 2 },
          { id: 'gpt-codex', channel: 'codex', model: 'gpt-5.3-codex', strengths: ['code'], costTier: 2, speedTier: 2 },
        ];
        const runner = new FakeRunner({
          'gpt-codex': [
            {
              onRun: () => {
                appendFileSync(${JSON.stringify(b1Log)}, 'enter-1\\n');
                process.exit(1);
              },
              json: { proposal: 'unreachable', risks: [], questionsForUser: [] },
            },
          ],
        });
        await runCli(['run', 'Crash mid-call with budget 1'], { store, runner, workspace, profiles });
      `,
    ]);
    expect(crashInRunnerRes.code).toBe(1);

    // 未补额直接 resume：必须停在收件箱（退出码 2），绝不能再次进入运行器！
    const resumeNoTopup = await spawnNodeScript(repoRoot, [
      '--input-type=module',
      '-e',
      `
        import { appendFileSync } from 'node:fs';
        import { join } from 'node:path';
        import { FakeRunner } from './core/src/agents/fake.ts';
        import { openStore } from './core/src/store/repos.ts';
        import { GitWorkspaceManager } from './core/src/workspace/git.ts';
        import { runCli } from './core/src/cli/cli.ts';

        const dataDir = ${JSON.stringify(dataDir1)};
        const store = openStore(join(dataDir, 'ensem.db'));
        const workspace = new GitWorkspaceManager({ worktreesRoot: join(dataDir, 'worktrees') });
        const profiles = [
          { id: 'claude-opus', channel: 'agy', model: 'claude-opus-4-6-high', strengths: ['review'], costTier: 3, speedTier: 2 },
          { id: 'gpt-codex', channel: 'codex', model: 'gpt-5.3-codex', strengths: ['code'], costTier: 2, speedTier: 2 },
        ];
        const runner = new FakeRunner({
          'gpt-codex': [
            {
              onRun: () => {
                appendFileSync(${JSON.stringify(b1Log)}, 'ILLEGAL_SECOND_ENTRY\\n');
              },
              json: { proposal: 'should not run', risks: [], questionsForUser: [] },
            },
          ],
        });
        try {
          process.exitCode = await runCli(['resume'], { store, runner, workspace, profiles });
        } finally {
          store.close();
        }
      `,
    ]);
    expect(resumeNoTopup.code).toBe(2);
    expect(readFileSync(b1Log, 'utf8').trim().split('\n')).toEqual(['enter-1']);
    {
      const s = openStore(join(dataDir1, 'ensem.db'));
      try {
        const p = s.getSelectedProject()!;
        expect(s.countProjectCalls(p.id)).toBe(1);
        const calls = s.listProjectCalls(p.id);
        expect(calls).toHaveLength(1);
        expect(calls[0]?.verdict).toBe('interrupted');
        const pending = s.listInboxItems(p.id, 'pending');
        expect(pending).toHaveLength(1);
        expect(pending[0]?.kind).toBe('escalation');
        expect(pending[0]?.text.toLowerCase()).toContain('budget');
      } finally {
        s.close();
      }
    }

    // =========================================================================
    // 故障注入 2：拆分返回 one、two，在写入首项（若未走单事务）及整批提交后中断，恢复后库中都必须严格只有两项 one、two
    // =========================================================================
    const dataDir2 = makeTempDir('ensem-mp4-split-crash-data-');
    const projDir2 = makeTempDir('ensem-mp4-split-crash-proj-');
    writeFileSync(join(projDir2, 'README.md'), '# MP4 Split Crash\n');
    expect(
      (
        await spawnNodeScript(repoRoot, [
          mainCliPath,
          '--data-dir',
          dataDir2,
          'project',
          'add',
          projDir2,
          '--name',
          'mp4-split',
          '--budget',
          '20',
          '--allow-init',
        ])
      ).code,
    ).toBe(0);

    // 预置一个已定稿待拆分的委托
    {
      const s = openStore(join(dataDir2, 'ensem.db'));
      try {
        const p = s.getSelectedProject()!;
        s.putDelegation(p.id, {
            id: 'del-split-crash',
            topic: 'Split into one and two',
            strictCritic: false,
            plan: 'Final plan with one and two',
            effectiveMainId: 'claude-opus',
            qaHistory: [],
          });
      } finally {
        s.close();
      }
    }

    // 进程 1：拦截单独的 insertRequirement（旧非事务路径在写入 one 后立即退出），同时在首个 writer 调用入口退出（模拟整批提交后立即退出）
    const splitCrash1 = await spawnNodeScript(repoRoot, [
      '--input-type=module',
      '-e',
      `
        import { join } from 'node:path';
        import { FakeRunner } from './core/src/agents/fake.ts';
        import { openStore } from './core/src/store/repos.ts';
        import { GitWorkspaceManager } from './core/src/workspace/git.ts';
        import { runCli } from './core/src/cli/cli.ts';

        const dataDir = ${JSON.stringify(dataDir2)};
        const rawStore = openStore(join(dataDir, 'ensem.db'));
        let reqInserts = 0;
        const wrappedStore = new Proxy(rawStore, {
          get(target, prop, receiver) {
            const val = Reflect.get(target, prop, receiver);
            if (prop === 'insertRequirement' && typeof val === 'function') {
              return (...args) => {
                const res = val.apply(target, args);
                reqInserts += 1;
                if (reqInserts === 1) {
                  process.exit(1);
                }
                return res;
              };
            }
            return typeof val === 'function' ? val.bind(target) : val;
          },
        });
        const workspace = new GitWorkspaceManager({ worktreesRoot: join(dataDir, 'worktrees') });
        const profiles = [
          { id: 'claude-opus', channel: 'agy', model: 'claude-opus-4-6-high', strengths: ['review'], costTier: 3, speedTier: 2 },
          { id: 'gpt-codex', channel: 'codex', model: 'gpt-5.3-codex', strengths: ['code'], costTier: 2, speedTier: 2 },
        ];
        const runner = new FakeRunner({
          'claude-opus': [
            {
              json: {
                requirements: [
                  { title: 'one', detail: 'First task', kind: 'code', acceptance: ['one ok'], highRisk: false, targetFiles: [], relatedTests: [], constraints: [] },
                  { title: 'two', detail: 'Second task', kind: 'code', acceptance: ['two ok'], highRisk: false, targetFiles: [], relatedTests: [], constraints: [] },
                ],
              },
            },
          ],
          'gpt-codex': [
            {
              onRun: () => {
                process.exit(1);
              },
              json: { summary: 'unreachable', filesTouched: [], questionsForUser: [] },
            },
          ],
        });
        await runCli(['resume'], { store: wrappedStore, runner, workspace, profiles });
      `,
    ]);
    expect(splitCrash1.code).toBe(1);

    // 进程 2：恢复执行；不应再次拆分，最终库中应严格只有 one、two 两项且全部完成合并
    const splitResume2 = await spawnNodeScript(repoRoot, [
      '--input-type=module',
      '-e',
      `
        import { writeFileSync } from 'node:fs';
        import { join } from 'node:path';
        import { FakeRunner } from './core/src/agents/fake.ts';
        import { openStore } from './core/src/store/repos.ts';
        import { GitWorkspaceManager } from './core/src/workspace/git.ts';
        import { runCli } from './core/src/cli/cli.ts';

        const dataDir = ${JSON.stringify(dataDir2)};
        const store = openStore(join(dataDir, 'ensem.db'));
        const workspace = new GitWorkspaceManager({ worktreesRoot: join(dataDir, 'worktrees') });
        const profiles = [
          { id: 'claude-opus', channel: 'agy', model: 'claude-opus-4-6-high', strengths: ['review'], costTier: 3, speedTier: 2 },
          { id: 'gpt-codex', channel: 'codex', model: 'gpt-5.3-codex', strengths: ['code'], costTier: 2, speedTier: 2 },
        ];
        const runner = new FakeRunner({
          'gpt-codex': [
            {
              onRun: (req) => writeFileSync(join(req.cwd, 'one.txt'), '1\\n'),
              json: { summary: 'one done', filesTouched: ['one.txt'], questionsForUser: [] },
            },
            {
              onRun: (req) => writeFileSync(join(req.cwd, 'two.txt'), '2\\n'),
              json: { summary: 'two done', filesTouched: ['two.txt'], questionsForUser: [] },
            },
          ],
          'claude-opus': [
            { json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'one ok' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } },
            { json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'two ok' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } },
          ],
        });
        try {
          process.exitCode = await runCli(['resume'], { store, runner, workspace, profiles });
        } finally {
          store.close();
        }
      `,
    ]);
    expect(splitResume2.code).toBe(0);
    {
      const s = openStore(join(dataDir2, 'ensem.db'));
      try {
        const p = s.getSelectedProject()!;
        const reqs = s.listRequirements(p.id);
        expect(reqs.map((r) => r.title)).toEqual(['one', 'two']);
        expect(reqs.every((r) => r.status === 'done' && r.merged)).toBe(true);
      } finally {
        s.close();
      }
    }

    // =========================================================================
    // 故障注入 3：已答项目级问题，在标记消费后退出；恢复后答案必须恰好一次进入 qaHistory、讨论与拆分提示词
    // =========================================================================
    const dataDir3 = makeTempDir('ensem-mp4-qa-crash-data-');
    const projDir3 = makeTempDir('ensem-mp4-qa-crash-proj-');
    writeFileSync(join(projDir3, 'README.md'), '# MP4 QA Crash\n');
    expect(
      (
        await spawnNodeScript(repoRoot, [
          mainCliPath,
          '--data-dir',
          dataDir3,
          'project',
          'add',
          projDir3,
          '--name',
          'mp4-qa',
          '--budget',
          '20',
          '--allow-init',
        ])
      ).code,
    ).toBe(0);

    {
      const s = openStore(join(dataDir3, 'ensem.db'));
      try {
        const p = s.getSelectedProject()!;
        s.putDelegation(p.id, {
            id: 'del-qa-crash',
            topic: 'Apply decision token',
            strictCritic: false,
            qaHistory: [],
          });
        s.insertInboxItem({
          id: 'q-crash-777',
          projectId: p.id,
          requirementId: null,
          kind: 'question',
          from: 'claude-opus',
          text: 'Which decision token?',
          status: 'pending',
        });
        s.answerInboxItem('q-crash-777', 'DECISION_777');
      } finally {
        s.close();
      }
    }

    // 进程 1：拦截旧的 consumeAnsweredInboxItems（消费后立即退出）以及讨论首轮入口（原子消费提交后退出）
    const qaCrash1 = await spawnNodeScript(repoRoot, [
      '--input-type=module',
      '-e',
      `
        import { join } from 'node:path';
        import { FakeRunner } from './core/src/agents/fake.ts';
        import { openStore } from './core/src/store/repos.ts';
        import { GitWorkspaceManager } from './core/src/workspace/git.ts';
        import { runCli } from './core/src/cli/cli.ts';

        const dataDir = ${JSON.stringify(dataDir3)};
        const rawStore = openStore(join(dataDir, 'ensem.db'));
        const wrappedStore = new Proxy(rawStore, {
          get(target, prop, receiver) {
            const val = Reflect.get(target, prop, receiver);
            if (prop === 'consumeAnsweredInboxItems' && typeof val === 'function') {
              return (...args) => {
                const res = val.apply(target, args);
                if (res.length > 0) {
                  process.exit(1);
                }
                return res;
              };
            }
            return typeof val === 'function' ? val.bind(target) : val;
          },
        });
        const workspace = new GitWorkspaceManager({ worktreesRoot: join(dataDir, 'worktrees') });
        const profiles = [
          { id: 'claude-opus', channel: 'agy', model: 'claude-opus-4-6-high', strengths: ['review'], costTier: 3, speedTier: 2 },
          { id: 'gpt-codex', channel: 'codex', model: 'gpt-5.3-codex', strengths: ['code'], costTier: 2, speedTier: 2 },
        ];
        const runner = new FakeRunner({
          'gpt-codex': [
            {
              onRun: () => {
                process.exit(1);
              },
              json: { proposal: 'crash before return', risks: [], questionsForUser: [] },
            },
          ],
        });
        await runCli(['resume'], { store: wrappedStore, runner, workspace, profiles });
      `,
    ]);
    expect(qaCrash1.code).toBe(1);

    const promptsLog = join(dataDir3, 'prompts.json');
    const qaResume2 = await spawnNodeScript(repoRoot, [
      '--input-type=module',
      '-e',
      `
        import { writeFileSync } from 'node:fs';
        import { join } from 'node:path';
        import { FakeRunner } from './core/src/agents/fake.ts';
        import { openStore } from './core/src/store/repos.ts';
        import { GitWorkspaceManager } from './core/src/workspace/git.ts';
        import { runCli } from './core/src/cli/cli.ts';

        const dataDir = ${JSON.stringify(dataDir3)};
        const store = openStore(join(dataDir, 'ensem.db'));
        const workspace = new GitWorkspaceManager({ worktreesRoot: join(dataDir, 'worktrees') });
        const profiles = [
          { id: 'claude-opus', channel: 'agy', model: 'claude-opus-4-6-high', strengths: ['review'], costTier: 3, speedTier: 2 },
          { id: 'gpt-codex', channel: 'codex', model: 'gpt-5.3-codex', strengths: ['code'], costTier: 2, speedTier: 2 },
        ];
        const runner = new FakeRunner({
          'gpt-codex': [
            { sessionId: 'c1', json: { proposal: 'Apply DECISION_777', risks: [], questionsForUser: [] } },
            { sessionId: 'c1', json: { verdict: 'approve', objections: [], questionsForUser: [] } },
            {
              onRun: (req) => writeFileSync(join(req.cwd, 'dec.txt'), 'DECISION_777\\n'),
              json: { summary: 'done', filesTouched: ['dec.txt'], questionsForUser: [] },
            },
          ],
          'claude-opus': [
            { sessionId: 'm1', json: { draftPlan: 'Draft with DECISION_777', mergedQuestions: ['Which decision token?'] } },
            { sessionId: 'm1', json: { plan: 'Final with DECISION_777', dissent: [], questionsForUser: [] } },
            {
              json: {
                requirements: [
                  { title: 'Write dec', detail: 'Write DECISION_777', kind: 'code', acceptance: ['dec.txt ok'], highRisk: false, targetFiles: [], relatedTests: [], constraints: [] },
                ],
              },
            },
            { json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'ok' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } },
          ],
        });
        try {
          process.exitCode = await runCli(['resume'], { store, runner, workspace, profiles });
          writeFileSync(${JSON.stringify(promptsLog)}, JSON.stringify(runner.calls.map((c) => c.prompt)));
        } finally {
          store.close();
        }
      `,
    ]);
    expect(qaResume2.code).toBe(0);
    const seenPrompts = JSON.parse(readFileSync(promptsLog, 'utf8')) as string[];
    // 前 5 次调用覆盖讨论全轮次 + 拆需求，均应携带 DECISION_777 且决策列表不重复出现该问答
    expect(seenPrompts.length).toBeGreaterThanOrEqual(5);
    for (const prompt of seenPrompts.slice(0, 5)) {
      expect(prompt).toContain('DECISION_777');
      const qaAnswerLines = prompt.match(/答：DECISION_777/g) ?? [];
      expect(qaAnswerLines.length).toBe(1);
    }

    // =========================================================================
    // 故障注入 3b（在线回答路径）：进程 1 在讨论中在线收到外部回答 ONLINE_888 后，在紧接着的下一调用崩溃退出；
    // 进程 2 resume 后 ONLINE_888 必须恰好一次进入讨论与拆分提示词且不再重复提问。
    // =========================================================================
    const dataDir4 = makeTempDir('ensem-mp4-onlineqa-data-');
    const projDir4 = makeTempDir('ensem-mp4-onlineqa-proj-');
    writeFileSync(join(projDir4, 'README.md'), '# MP4 Online QA\n');
    expect(
      (
        await spawnNodeScript(repoRoot, [
          mainCliPath,
          '--data-dir',
          dataDir4,
          'project',
          'add',
          projDir4,
          '--name',
          'mp4-oqa',
          '--models',
          'claude-opus,gpt-codex',
          '--main',
          'claude-opus',
          '--budget',
          '20',
          '--allow-init',
        ])
      ).code,
    ).toBe(0);

    const onlineCrash1Promise = spawnNodeScript(repoRoot, [
      '--input-type=module',
      '-e',
      `
        import { join } from 'node:path';
        import { FakeRunner } from './core/src/agents/fake.ts';
        import { openStore } from './core/src/store/repos.ts';
        import { GitWorkspaceManager } from './core/src/workspace/git.ts';
        import { runCli } from './core/src/cli/cli.ts';

        const dataDir = ${JSON.stringify(dataDir4)};
        const store = openStore(join(dataDir, 'ensem.db'));
        const workspace = new GitWorkspaceManager({ worktreesRoot: join(dataDir, 'worktrees') });
        const profiles = [
          { id: 'claude-opus', channel: 'agy', model: 'claude-opus-4-6-high', strengths: ['review'], costTier: 3, speedTier: 2 },
          { id: 'gpt-codex', channel: 'codex', model: 'gpt-5.3-codex', strengths: ['code'], costTier: 2, speedTier: 2 },
        ];
        const runner = new FakeRunner({
          'gpt-codex': [
            { sessionId: 'oc1', json: { proposal: 'Need tag', risks: [], questionsForUser: ['Online tag?'] } },
            {
              sessionId: 'oc1',
              onRun: () => {
                // 在线拿到回答并原子落库后，在进入挑刺轮时进程意外退出
                process.exit(1);
              },
              json: { verdict: 'approve', objections: [], questionsForUser: [] },
            },
          ],
          'claude-opus': [
            { sessionId: 'om1', json: { draftPlan: 'Draft waiting online tag', mergedQuestions: ['Online tag?'] } },
          ],
        });
        await runCli(['run', 'Online QA crash test'], { store, runner, workspace, profiles });
      `,
    ]);

    let onlineQId: string | undefined;
    for (let i = 0; i < 80; i++) {
      const s = openStore(join(dataDir4, 'ensem.db'));
      try {
        const p = s.getSelectedProject();
        if (p) {
          const q = s.listInboxItems(p.id, 'pending').find((it) => it.kind === 'question');
          if (q) {
            onlineQId = q.id;
            break;
          }
        }
      } finally {
        s.close();
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(onlineQId).toBeDefined();

    expect(
      (
        await spawnNodeScript(repoRoot, [
          mainCliPath,
          '--data-dir',
          dataDir4,
          'inbox',
          '--answer',
          onlineQId!,
          'ONLINE_888',
        ])
      ).code,
    ).toBe(0);

    expect((await onlineCrash1Promise).code).toBe(1);

    const onlinePromptsLog = join(dataDir4, 'online-prompts.json');
    const onlineResume2 = await spawnNodeScript(repoRoot, [
      '--input-type=module',
      '-e',
      `
        import { writeFileSync } from 'node:fs';
        import { join } from 'node:path';
        import { FakeRunner } from './core/src/agents/fake.ts';
        import { openStore } from './core/src/store/repos.ts';
        import { GitWorkspaceManager } from './core/src/workspace/git.ts';
        import { runCli } from './core/src/cli/cli.ts';

        const dataDir = ${JSON.stringify(dataDir4)};
        const store = openStore(join(dataDir, 'ensem.db'));
        const workspace = new GitWorkspaceManager({ worktreesRoot: join(dataDir, 'worktrees') });
        const profiles = [
          { id: 'claude-opus', channel: 'agy', model: 'claude-opus-4-6-high', strengths: ['review'], costTier: 3, speedTier: 2 },
          { id: 'gpt-codex', channel: 'codex', model: 'gpt-5.3-codex', strengths: ['code'], costTier: 2, speedTier: 2 },
        ];
        const runner = new FakeRunner({
          'gpt-codex': [
            { sessionId: 'oc2', json: { verdict: 'approve', objections: [], questionsForUser: [] } },
            {
              onRun: (req) => writeFileSync(join(req.cwd, 'online.txt'), 'ONLINE_888\\n'),
              json: { summary: 'done', filesTouched: ['online.txt'], questionsForUser: [] },
            },
          ],
          'claude-opus': [
            { sessionId: 'om2', json: { plan: 'Final online', dissent: [], questionsForUser: [] } },
            {
              json: {
                requirements: [
                  { title: 'Write online', detail: 'Write ONLINE_888', kind: 'code', acceptance: ['ok'], highRisk: false, targetFiles: [], relatedTests: [], constraints: [] },
                ],
              },
            },
            { json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'ok' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } },
          ],
        });
        try {
          process.exitCode = await runCli(['resume'], { store, runner, workspace, profiles });
          writeFileSync(${JSON.stringify(onlinePromptsLog)}, JSON.stringify(runner.calls.map((c) => c.prompt)));
        } finally {
          store.close();
        }
      `,
    ]);
    expect(onlineResume2.code).toBe(0);
    const onlinePrompts = JSON.parse(readFileSync(onlinePromptsLog, 'utf8')) as string[];
    expect(onlinePrompts).toHaveLength(5); // peer vote, synthesis, split, writer, reviewer
    for (const prompt of onlinePrompts.slice(0, 3)) {
      expect(prompt).toContain('ONLINE_888');
      expect((prompt.match(/答：ONLINE_888/g) ?? []).length).toBe(1);
    }
    {
      const s = openStore(join(dataDir4, 'ensem.db'));
      try {
        const p = s.getSelectedProject()!;
        expect(s.listInboxItems(p.id).filter((it) => it.kind === 'question')).toHaveLength(1);
      } finally {
        s.close();
      }
    }
  });
});
