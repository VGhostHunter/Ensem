import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ModelProfile } from '@ensem/shared';
import { FakeRunner } from '../agents/fake.ts';
import { AppService } from '../app/index.ts';
import { runCli } from '../cli/cli.ts';
import { Inbox } from '../inbox.ts';
import { Availability } from '../models/availability.ts';
import { openStore } from '../store/repos.ts';
import { GitWorkspaceManager, incubationRefName } from '../workspace/git.ts';
import { IncubationEngine } from './incubate.ts';
import { createRouter } from './rpc.ts';
import { Runs } from './runs.ts';

const PROFILES: ModelProfile[] = [
  {
    id: 'claude-main',
    channel: 'claude',
    model: 'claude-sonnet-4-6',
    strengths: ['design', 'architecture', 'review'],
    costTier: 2,
    speedTier: 2,
  },
  {
    id: 'agy-peer',
    channel: 'agy',
    model: 'gemini-2.5-flash',
    strengths: ['review', 'long-context'],
    costTier: 1,
    speedTier: 3,
  },
  {
    id: 'agy-peer-2',
    channel: 'agy',
    model: 'gemini-2.5-flash-lite',
    strengths: ['code', 'test'],
    costTier: 1,
    speedTier: 3,
  },
];

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function createThreadWithMessages(store: ReturnType<typeof openStore>, title = 'Todo App') {
  const thread = store.insertChatThread({
    title,
    participants: ['claude-main', 'agy-peer', 'agy-peer-2'],
    mainModel: 'claude-main',
    callBudget: 40,
  });
  const userMsg = store.insertMessage({
    id: `m-user-${thread.id}`,
    scope: { threadId: thread.id },
    sender: 'user',
    text: 'Build a clean local-first todo CLI with SQLite.',
  });
  store.updateChatThread(thread.id, {
    confirmedDecisions: [
      {
        question: 'Storage engine',
        answer: 'Use built-in node:sqlite',
        userMessageSeq: userMsg.seq,
      },
    ],
  });
  return store.getChatThread(thread.id)!;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('IncubationEngine (T2.5)', () => {
  it('blocks concurrent incubation on the same targetDir', async () => {
    const store = openStore(':memory:');
    const inbox = new Inbox(store, { pollIntervalMs: 0 });
    const wtRoot = makeTempDir('ensem-inc-wt-');
    const targetDir = join(makeTempDir('ensem-inc-parent-'), 'shared-app');
    const skillsDir = makeTempDir('ensem-inc-skills-');
    const workspace = new GitWorkspaceManager({ worktreesRoot: wtRoot });

    const runner = new FakeRunner({
      'claude-main': [
        { json: { designSpec: '# Design v1\nUse node:sqlite', summary: 'v1', questionsForUser: [] } },
      ],
      'agy-peer': [{ json: { verdict: 'approve', objections: [], questionsForUser: [] } }],
      'agy-peer-2': [{ json: { verdict: 'approve', objections: [], questionsForUser: [] } }],
    });

    const engine = new IncubationEngine({
      store,
      runner,
      workspace,
      inbox,
      availability: new Availability(),
      profiles: PROFILES,
      skillsDir,
    });

    try {
      const t1 = createThreadWithMessages(store, 'Thread One');
      const t2 = createThreadWithMessages(store, 'Thread Two');

      const first = await engine.incubateToProject({ threadId: t1.id, targetDir });
      expect(first.status).toBe('awaiting_design_approval');
      if (first.status !== 'awaiting_design_approval') throw new Error('expected awaiting_design_approval');
      expect(first.guidanceSource).toBe('builtin');
      expect(first.installHint).toContain('npx skills add obra/superpowers');

      const second = await engine.incubateToProject({ threadId: t2.id, targetDir });
      expect(second.status).toBe('target_dir_busy');
      if (second.status !== 'target_dir_busy') throw new Error('expected target_dir_busy');
      expect(second.activeIncubationId).toBe(first.incubation.id);
    } finally {
      inbox.close();
      store.close();
    }
  });

  it('design revision increments designVersion so stale approval cannot advance to writing-plans', async () => {
    const store = openStore(':memory:');
    const inbox = new Inbox(store, { pollIntervalMs: 0 });
    const wtRoot = makeTempDir('ensem-inc-rev-wt-');
    const targetDir = join(makeTempDir('ensem-inc-rev-parent-'), 'rev-app');
    const skillsDir = makeTempDir('ensem-inc-rev-skills-');
    const workspace = new GitWorkspaceManager({ worktreesRoot: wtRoot });

    const mainPrompts: string[] = [];
    const runner = new FakeRunner({
      'claude-main': [
        // v1 initial design
        {
          onRun: (req) => { mainPrompts.push(req.prompt); },
          json: { designSpec: '# Design v1\nBasic storage', summary: 'v1', questionsForUser: [] },
        },
        // v2 revised design after user feedback
        {
          onRun: (req) => { mainPrompts.push(req.prompt); },
          json: { designSpec: '# Design v2\nWAL mode + backup', summary: 'v2', questionsForUser: [] },
        },
        // writing-plans after v2 approval
        {
          onRun: (req) => { mainPrompts.push(req.prompt); },
          json: { implementationPlan: '# Plan\n1. Create db.ts', summary: 'plan', questionsForUser: [] },
        },
        // split requirements
        {
          json: {
            requirements: [
              {
                title: 'Create SQLite WAL store',
                detail: 'Implement db.ts with WAL mode',
                kind: 'code',
                acceptance: ['WAL mode enabled'],
                highRisk: false,
                targetFiles: ['src/db.ts'],
                relatedTests: ['src/db.test.ts'],
                constraints: ['Use node:sqlite only'],
              },
            ],
          },
        },
      ],
      'agy-peer': [
        { json: { verdict: 'approve', objections: [], questionsForUser: [] } },
        { json: { verdict: 'approve', objections: [], questionsForUser: [] } },
        { json: { verdict: 'approve', objections: [], questionsForUser: [] } },
      ],
      'agy-peer-2': [
        { json: { verdict: 'approve', objections: [], questionsForUser: [] } },
        { json: { verdict: 'approve', objections: [], questionsForUser: [] } },
        { json: { verdict: 'approve', objections: [], questionsForUser: [] } },
      ],
    });

    const startedProjects: string[] = [];
    const engine = new IncubationEngine({
      store,
      runner,
      workspace,
      inbox,
      availability: new Availability(),
      profiles: PROFILES,
      skillsDir,
      onProjectReadyToRun: (projectId) => {
        startedProjects.push(projectId);
      },
    });

    try {
      const thread = createThreadWithMessages(store, 'Revision App');
      const gate1 = await engine.incubateToProject({ threadId: thread.id, targetDir });
      expect(gate1.status).toBe('awaiting_design_approval');
      if (gate1.status !== 'awaiting_design_approval') throw new Error('expected gate1');
      expect(gate1.incubation.designVersion).toBe(1);
      expect(gate1.inboxItem.designVersion).toBe(1);

      // User asks for revision instead of approving v1
      inbox.answer(gate1.inboxItem.id, 'Please add WAL mode and automatic backup.');
      const gate2 = await engine.incubateToProject({ threadId: thread.id, targetDir });
      expect(gate2.status).toBe('awaiting_design_approval');
      if (gate2.status !== 'awaiting_design_approval') throw new Error('expected gate2');
      expect(gate2.incubation.designVersion).toBe(2);
      expect(gate2.inboxItem.designVersion).toBe(2);
      expect(mainPrompts[1]).toContain('WAL mode and automatic backup');

      // Inject a stale v1 approval item and verify it CANNOT advance v2 to planning
      store.insertInboxItem({
        id: 'stale-v1-approval',
        threadId: thread.id,
        incubationId: gate2.incubation.id,
        designVersion: 1,
        kind: 'question',
        reason: 'design_approval',
        from: 'claude-main',
        text: 'Stale v1 gate',
        status: 'answered',
        answer: true,
      });
      const stillWaiting = await engine.incubateToProject({ threadId: thread.id, targetDir });
      expect(stillWaiting.status).toBe('awaiting_design_approval');
      if (stillWaiting.status !== 'awaiting_design_approval') throw new Error('expected still waiting');
      expect(stillWaiting.incubation.designVersion).toBe(2);
      expect(stillWaiting.inboxItem.id).toBe(gate2.inboxItem.id);

      // Now approve v2 -> proceeds to planning, committing, splitting, and ready-to-run
      inbox.answer(gate2.inboxItem.id, 'approve');
      const done = await engine.incubateToProject({ threadId: thread.id, targetDir });
      expect(done.status).toBe('completed');
      if (done.status !== 'completed') throw new Error('expected completed');
      expect(done.incubation.approvedDesignVersion).toBe(2);
      expect(done.requirements).toHaveLength(1);
      expect(done.requirements[0]?.targetFiles).toEqual(['src/db.ts']);
      expect(done.requirements[0]?.relatedTests).toEqual(['src/db.test.ts']);
      expect(done.requirements[0]?.constraints).toEqual(['Use node:sqlite only']);
      expect(done.requirements[0]?.delegationId).toBe(done.incubation.id);
      expect(startedProjects).toEqual([done.project.id]);
      expect(store.getDelegation(done.project.id)).toBeUndefined();
    } finally {
      inbox.close();
      store.close();
    }
  });

  it('peer agents with no objections reply approve concisely while objections trigger main agent revision via shared convergence primitive', async () => {
    const store = openStore(':memory:');
    const inbox = new Inbox(store, { pollIntervalMs: 0 });
    const wtRoot = makeTempDir('ensem-inc-conv-wt-');
    const targetDir = join(makeTempDir('ensem-inc-conv-parent-'), 'conv-app');
    const skillsDir = makeTempDir('ensem-inc-conv-skills-');
    const workspace = new GitWorkspaceManager({ worktreesRoot: wtRoot });

    const runner = new FakeRunner({
      'claude-main': [
        { json: { designSpec: '# Draft v1\nSingle table', summary: 'draft1', questionsForUser: [] } },
        { json: { designSpec: '# Draft v1 revised\nNormalized tables + indexes', summary: 'draft1-rev', questionsForUser: [] } },
      ],
      'agy-peer': [
        { json: { verdict: 'approve', objections: [], questionsForUser: [] } },
        { json: { verdict: 'approve', objections: [], questionsForUser: [] } },
      ],
      'agy-peer-2': [
        { json: { verdict: 'object', objections: ['Missing index on created_at'], questionsForUser: [] } },
        { json: { verdict: 'approve', objections: [], questionsForUser: [] } },
      ],
    });

    const engine = new IncubationEngine({
      store,
      runner,
      workspace,
      inbox,
      availability: new Availability(),
      profiles: PROFILES,
      skillsDir,
    });

    try {
      const thread = createThreadWithMessages(store, 'Convergence App');
      const res = await engine.incubateToProject({ threadId: thread.id, targetDir });
      expect(res.status).toBe('awaiting_design_approval');
      if (res.status !== 'awaiting_design_approval') throw new Error('expected gate');
      expect(res.incubation.designSpec).toContain('Normalized tables + indexes');
      expect(res.incubation.dissent).toEqual([]);

      const msgs = store.listMessages({ threadId: thread.id });
      expect(msgs.some((m) => m.sender === 'agy-peer' && m.text.includes('赞成'))).toBe(true);
      expect(msgs.some((m) => m.sender === 'agy-peer-2' && m.text.includes('Missing index on created_at'))).toBe(true);
    } finally {
      inbox.close();
      store.close();
    }
  });

  it('commits design.md and plan.md onto ensem/work via CAS and recovers idempotently after post-commit crash before SQLite writeback', async () => {
    const dbDir = makeTempDir('ensem-inc-crash-db-');
    const dbPath = join(dbDir, 'ensem.db');
    const wtRoot = makeTempDir('ensem-inc-crash-wt-');
    const targetDir = makeTempDir('ensem-inc-crash-repo-');
    const skillsDir = makeTempDir('ensem-inc-crash-skills-');
    writeFileSync(join(targetDir, 'README.md'), '# Existing Repo\n');
    git(targetDir, 'init', '-b', 'main');
    git(targetDir, 'config', 'user.email', 'test@ensem.local');
    git(targetDir, 'config', 'user.name', 'ENSEM Test');
    git(targetDir, 'add', 'README.md');
    git(targetDir, 'commit', '-m', 'Initial commit');
    const initialMainSha = git(targetDir, 'rev-parse', 'refs/heads/main');

    // Run 1: crash immediately after git update-ref succeeds (before SQLite writeback of commitSha & splitting)
    const store1 = openStore(dbPath);
    const inbox1 = new Inbox(store1, { pollIntervalMs: 0 });
    const workspace1 = new GitWorkspaceManager({ worktreesRoot: wtRoot });
    const realCommit = workspace1.commitFilesToWorkBranch.bind(workspace1);
    workspace1.commitFilesToWorkBranch = (dir, files, msg, opts) =>
      realCommit(dir, files, msg, {
        ...opts,
        afterUpdateRef: () => {
          throw new Error('SIMULATED_CRASH_AFTER_GIT_COMMIT');
        },
      });

    const seenSandboxes: string[] = [];
    const runner1 = new FakeRunner({
      'claude-main': [
        {
          onRun: (req) => { seenSandboxes.push(req.sandbox); },
          json: { designSpec: '# Existing Repo Design\nVerified README.md', summary: 'design', questionsForUser: [] },
        },
        {
          onRun: (req) => { seenSandboxes.push(req.sandbox); },
          json: { implementationPlan: '# Plan\n1. Add feature.ts', summary: 'plan', questionsForUser: [] },
        },
      ],
      'agy-peer': [
        { json: { verdict: 'approve', objections: [], questionsForUser: [] } },
        { json: { verdict: 'approve', objections: [], questionsForUser: [] } },
      ],
      'agy-peer-2': [
        { json: { verdict: 'approve', objections: [], questionsForUser: [] } },
        { json: { verdict: 'approve', objections: [], questionsForUser: [] } },
      ],
    });

    let threadId = '';
    let incubationId = '';
    try {
      const thread = createThreadWithMessages(store1, 'Crash Repo');
      threadId = thread.id;
      const engine1 = new IncubationEngine({
        store: store1,
        runner: runner1,
        workspace: workspace1,
        inbox: inbox1,
        availability: new Availability(),
        profiles: PROFILES,
        skillsDir,
      });

      const gate = await engine1.incubateToProject({ threadId, targetDir });
      expect(gate.status).toBe('awaiting_design_approval');
      if (gate.status !== 'awaiting_design_approval') throw new Error('expected gate');
      incubationId = gate.incubation.id;
      inbox1.answer(gate.inboxItem.id, true);

      await expect(engine1.incubateToProject({ threadId, targetDir })).rejects.toThrow(
        'SIMULATED_CRASH_AFTER_GIT_COMMIT',
      );
      expect(seenSandboxes).toEqual(['read-only', 'read-only']);
      // Git already wrote refs/ensem/incubations/<id> while SQLite still sits in committing with no commitSha
      expect(git(targetDir, 'rev-parse', '--verify', incubationRefName(incubationId))).toMatch(/^[a-f0-9]{40}$/);
      expect(store1.getIncubation(incubationId)?.stage).toBe('committing');
      expect(store1.getIncubation(incubationId)?.commitSha).toBeUndefined();
    } finally {
      inbox1.close();
      store1.close();
    }

    // Run 2: reopen store, resume incubation -> reuses refs/ensem/incubations/<id> with zero duplicate commit & 1 split
    const store2 = openStore(dbPath);
    const inbox2 = new Inbox(store2, { pollIntervalMs: 0 });
    const workspace2 = new GitWorkspaceManager({ worktreesRoot: wtRoot });
    const runner2 = new FakeRunner({
      'claude-main': [
        {
          json: {
            requirements: [
              {
                title: 'Add feature.ts',
                detail: 'Implement feature module',
                kind: 'code',
                acceptance: ['feature.ts exported'],
                highRisk: false,
                targetFiles: ['src/feature.ts'],
                relatedTests: ['src/feature.test.ts'],
                constraints: ['Zero breaking changes'],
              },
            ],
          },
        },
      ],
    });
    const engine2 = new IncubationEngine({
      store: store2,
      runner: runner2,
      workspace: workspace2,
      inbox: inbox2,
      availability: new Availability(),
      profiles: PROFILES,
      skillsDir,
    });

    try {
      const workShaBeforeResume = git(targetDir, 'rev-parse', 'refs/heads/ensem/work');
      const resumed = await engine2.incubateToProject({ threadId, targetDir });
      expect(resumed.status).toBe('completed');
      if (resumed.status !== 'completed') throw new Error('expected completed');

      // Reused existing commit without advancing ensem/work again; main branch untouched
      expect(resumed.commitSha).toBe(workShaBeforeResume);
      expect(git(targetDir, 'rev-parse', 'refs/heads/ensem/work')).toBe(workShaBeforeResume);
      expect(git(targetDir, 'rev-parse', 'refs/heads/main')).toBe(initialMainSha);
      expect(existsSync(join(targetDir, resumed.designPath))).toBe(false);
      expect(git(targetDir, 'show', `ensem/work:${resumed.designPath}`)).toContain('Existing Repo Design');
      expect(git(targetDir, 'show', `ensem/work:${resumed.designPath}`)).toContain('Use built-in node:sqlite');
      expect(git(targetDir, 'show', `ensem/work:${resumed.planPath}`)).toContain('Add feature.ts');

      // Only 1 split call happened and produced 1 requirement
      expect(runner2.calls).toHaveLength(1);
      expect(store2.listRequirements(resumed.project.id)).toHaveLength(1);
    } finally {
      inbox2.close();
      store2.close();
    }
  });

  it('returns needs_consent for existing non-git directory when allowInit is not set', async () => {
    const store = openStore(':memory:');
    const inbox = new Inbox(store, { pollIntervalMs: 0 });
    const nonGitDir = makeTempDir('ensem-inc-nongit-');
    writeFileSync(join(nonGitDir, 'notes.txt'), 'draft\n');
    const engine = new IncubationEngine({
      store,
      runner: new FakeRunner({}),
      workspace: new GitWorkspaceManager({ worktreesRoot: makeTempDir('ensem-inc-ng-wt-') }),
      inbox,
      availability: new Availability(),
      profiles: PROFILES,
      skillsDir: makeTempDir('ensem-inc-ng-skills-'),
    });
    try {
      const thread = createThreadWithMessages(store, 'NonGit');
      const res = await engine.incubateToProject({ threadId: thread.id, targetDir: nonGitDir });
      expect(res.status).toBe('needs_consent');
      expect(existsSync(join(nonGitDir, '.git'))).toBe(false);
      expect(store.listIncubations(thread.id)).toHaveLength(0);
    } finally {
      inbox.close();
      store.close();
    }
  });

  it('wires chats.incubateToProject and delivery approval gate bound to targetBranch + expectedWorkSha through AppService, RPC, and CLI', async () => {
    const store = openStore(':memory:');
    const wtRoot = makeTempDir('ensem-inc-e2e-wt-');
    const targetDir = join(makeTempDir('ensem-inc-e2e-parent-'), 'e2e-app');
    const skillsDir = makeTempDir('ensem-inc-e2e-skills-');
    const workspace = new GitWorkspaceManager({ worktreesRoot: wtRoot });

    const runner = new FakeRunner({
      'claude-main': [
        // Stage 1 design
        { json: { designSpec: '# E2E Design\nProvide greet.txt', summary: 'design', questionsForUser: [] } },
        // Stage 2 plan
        { json: { implementationPlan: '# E2E Plan\n1. Write greet.txt', summary: 'plan', questionsForUser: [] } },
        // Split requirement
        {
          json: {
            requirements: [
              {
                title: 'Create greet.txt',
                detail: 'Write hello to greet.txt',
                kind: 'code',
                acceptance: ['greet.txt exists'],
                highRisk: false,
                targetFiles: ['greet.txt'],
                relatedTests: [],
                constraints: ['UTF-8 plain text'],
                modelPlan: { writers: ['agy-peer-2'], reviewers: ['claude-main'] },
              },
            ],
          },
        },
        // Reviewer passes the executed requirement
        { json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'greet.txt verified' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } },
      ],
      'agy-peer': [
        { json: { verdict: 'approve', objections: [], questionsForUser: [] } },
        { json: { verdict: 'approve', objections: [], questionsForUser: [] } },
      ],
      'agy-peer-2': [
        { json: { verdict: 'approve', objections: [], questionsForUser: [] } },
        { json: { verdict: 'approve', objections: [], questionsForUser: [] } },
        {
          onRun: (req) => {
            writeFileSync(join(req.cwd, 'greet.txt'), 'hello from incubation\n');
          },
          json: { summary: 'Created greet.txt', filesTouched: ['greet.txt'], questionsForUser: [] },
        },
      ],
    });

    const app = new AppService({
      store,
      runner,
      workspace,
      profiles: PROFILES,
      skillsDir,
    });
    const router = createRouter(app, new Runs(store, () => {}, () => {}), {
      status: () => ({ pid: process.pid, port: 47821, instanceId: 't25-test' }),
      stop: () => {},
      keepAwake: () => ({ enabled: false }),
      refreshEnvironment: undefined,
    });

    try {
      const thread = createThreadWithMessages(store, 'E2E App');

      // 1. CLI incubate stops at design gate with non-blocking builtin hint
      const cliOut: string[] = [];
      const gateExit = await runCli(
        ['chat', 'incubate', thread.id, '--name', 'e2e-app', '--dir', targetDir],
        { app, stdout: (l) => cliOut.push(l), stderr: (l) => cliOut.push(l) },
      );
      expect(gateExit).toBe(2);
      expect(cliOut.join('\n')).toContain('npx skills add obra/superpowers');
      const gateItem = store.listInboxItems({ threadId: thread.id }, 'pending')[0]!;
      expect(gateItem.reason).toBe('design_approval');

      // 2. Approve design via RPC inbox.answer, then finish incubation via RPC chats.incubateToProject
      const ansRes = await router('inbox.answer', {
        itemId: gateItem.id,
        threadId: thread.id,
        answer: 'approve',
      });
      expect(ansRes).toMatchObject({ ok: true });

      const incDone = (await router('chats.incubateToProject', {
        threadId: thread.id,
        targetDir,
      })) as Awaited<ReturnType<AppService['chats']['incubateToProject']>>;
      expect(incDone.status).toBe('completed');
      if (incDone.status !== 'completed') throw new Error('expected completed');

      // Wait for auto-dispatched Orchestrator execution of the split requirement to complete
      await app.waitForIdle();
      const reqs = store.listRequirements(incDone.project.id);
      expect(reqs).toHaveLength(1);
      expect(reqs[0]?.status).toBe('done');
      expect(reqs[0]?.merged).toBe(true);
      expect(git(targetDir, 'show', 'ensem/work:greet.txt')).toBe('hello from incubation');

      // 3. Main branch delivery requires an approved inbox item bound to exact targetBranch + expectedWorkSha
      const prep = await app.prepareDelivery({ projectId: incDone.project.id });
      expect(prep.status).toBe('ready');
      if (prep.status !== 'ready') throw new Error('expected ready');

      const blockedNoApproval = (await router('project.deliver', {
        projectId: incDone.project.id,
        targetBranch: prep.targetBranch,
        expectedWorkSha: prep.workSha,
        requireApproval: true,
      })) as Awaited<ReturnType<AppService['deliver']>>;
      expect(blockedNoApproval.status).toBe('approval_required');

      const reqApproval = (await router('project.requestDeliveryApproval', {
        projectId: incDone.project.id,
        targetBranch: prep.targetBranch,
      })) as Awaited<ReturnType<AppService['requestDeliveryApproval']>>;
      expect(reqApproval.status).toBe('approval_requested');
      if (reqApproval.status !== 'approval_requested') throw new Error('expected approval_requested');

      // Pending (unanswered) approval item must still be rejected
      const blockedPending = await app.deliver({
        projectId: incDone.project.id,
        targetBranch: prep.targetBranch,
        expectedWorkSha: prep.workSha,
        approvalItemId: reqApproval.inboxItem.id,
        requireApproval: true,
      });
      expect(blockedPending.status).toBe('approval_required');

      // Approve delivery item -> mismatched SHA is rejected; exact SHA succeeds & consumes item
      await router('inbox.answer', { itemId: reqApproval.inboxItem.id, answer: true });
      const wrongSha = await app.deliver({
        projectId: incDone.project.id,
        targetBranch: prep.targetBranch,
        expectedWorkSha: '0'.repeat(40),
        approvalItemId: reqApproval.inboxItem.id,
        requireApproval: true,
      });
      expect(wrongSha.status).toBe('approval_required');

      const delivered = (await router('project.deliver', {
        projectId: incDone.project.id,
        targetBranch: prep.targetBranch,
        expectedWorkSha: prep.workSha,
        approvalItemId: reqApproval.inboxItem.id,
        requireApproval: true,
      })) as Awaited<ReturnType<AppService['deliver']>>;
      expect(delivered.status).toBe('delivered');
      expect(existsSync(join(targetDir, 'greet.txt'))).toBe(true);
      expect(existsSync(join(targetDir, incDone.designPath))).toBe(true);
      expect(existsSync(join(targetDir, incDone.planPath))).toBe(true);

      // Replaying an already-integrated delivery is a no-op: it neither needs a fresh
      // approval nor creates a new inbox item.
      const replay = await app.deliver({
        projectId: incDone.project.id,
        targetBranch: prep.targetBranch,
        expectedWorkSha: prep.workSha,
        approvalItemId: reqApproval.inboxItem.id,
        requireApproval: true,
      });
      expect(replay.status).toBe('already_integrated');
      const pendingAfterReplay = app.listInbox({ projectId: incDone.project.id, status: 'pending' });
      const pendingItems = 'items' in pendingAfterReplay ? pendingAfterReplay.items : [];
      expect(pendingItems.filter((item) => item.reason === 'delivery_approval')).toHaveLength(0);
    } finally {
      app.close();
      await app.waitForIdle();
      store.close();
    }
  });
});
