import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
import { buildIncubationWorkFiles, commitIncubationDocsToWorkBranch, slugifyName } from './incubate-helpers.ts';
import { recoverInterrupted } from './recovery.ts';

const PROFILES: ModelProfile[] = [
  {
    id: 'claude-main',
    channel: 'claude',
    model: 'claude-sonnet-4-6',
    reasoningEffort: 'medium',
    strengths: ['design', 'architecture', 'review'],
    costTier: 2,
    speedTier: 2,
  },
  {
    id: 'agy-peer',
    channel: 'agy',
    model: 'gemini-2.5-flash',
    reasoningEffort: 'low',
    strengths: ['review', 'long-context'],
    costTier: 1,
    speedTier: 3,
  },
  {
    id: 'agy-peer-2',
    channel: 'agy',
    model: 'gemini-2.5-flash-lite',
    reasoningEffort: 'high',
    strengths: ['code', 'test'],
    costTier: 1,
    speedTier: 3,
  },
  {
    id: 'codex-writer',
    channel: 'codex',
    model: 'gpt-5.3-codex',
    strengths: ['code', 'test'],
    costTier: 2,
    speedTier: 2,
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

function initGitRepo(dir: string): void {
  writeFileSync(join(dir, 'README.md'), '# Repo\n');
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@ensem.local');
  git(dir, 'config', 'user.name', 'ENSEM Test');
  git(dir, 'add', 'README.md');
  git(dir, 'commit', '-m', 'Initial');
}

function seedThread(store: ReturnType<typeof openStore>, title = 'Review Thread', callBudget = 40) {
  const t = store.insertChatThread({
    title,
    participants: ['claude-main', 'agy-peer', 'agy-peer-2'],
    mainModel: 'claude-main',
    callBudget,
  });
  store.insertMessage({
    id: `u-${t.id}`,
    scope: { threadId: t.id },
    sender: 'user',
    text: 'Let us design and build this cleanly.',
  });
  return store.getChatThread(t.id)!;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('T2.5 code review regressions (P0 / P1 / P2)', () => {
  it('preserves two same-day incubations of one repository with identical slugs', async () => {
    const targetDir = makeTempDir('ensem-incubation-paths-');
    const workspace = new GitWorkspaceManager();
    await workspace.initProject(targetDir, { allowInit: true });
    const store = openStore(':memory:');
    const paths: string[] = [];
    try {
      for (const [index, title] of ['方案甲', '方案乙'].entries()) {
        const thread = store.insertChatThread({ id: 'thread-' + index, title, participants: ['main'], mainModel: 'main' });
        const id = '7e07a5a1-2f54-462e-aef5-59c74023c2f' + index;
        const ts = 1_700_000_000_000;
        const docs = buildIncubationWorkFiles({
          inc: { id, targetDir, threadId: thread.id, slug: slugifyName(title), stage: 'committing',
            designVersion: 1, dissent: [], createdAt: ts, updatedAt: ts },
          thread, projectName: title,
        });
        const expectedWorkSha = await workspace.readWorkHead(targetDir);
        if (!expectedWorkSha) throw new Error('fixture requires a work branch');
        expect(await workspace.commitFilesToWorkBranch(targetDir, docs.files, 'fixture', { expectedWorkSha, incubationId: id }))
          .toMatchObject({ committed: true });
        paths.push(docs.designPath, docs.planPath);
      }
      expect(new Set(paths).size).toBe(4);
      expect(git(targetDir, 'show', 'ensem/work:' + paths[0])).toContain('方案甲');
      expect(git(targetDir, 'show', 'ensem/work:' + paths[2])).toContain('方案乙');
    } finally {
      store.close();
    }
  });

  it('renames an uncommitted legacy checkpoint when its paths are already on ensem/work', async () => {
    const targetDir = makeTempDir('ensem-incubation-legacy-paths-');
    const workspace = new GitWorkspaceManager();
    const designPath = 'docs/plans/2023-11-14-project-design.md';
    const planPath = 'docs/plans/2023-11-14-project-plan.md';
    await workspace.initProject(targetDir, { allowInit: true });
    const base = (await workspace.readWorkHead(targetDir))!;
    await workspace.commitFilesToWorkBranch(targetDir, [designPath, planPath].map(path => ({ path, content: 'earlier draft' })),
      'first incubation', { expectedWorkSha: base, incubationId: 'first-incubation' });
    const store = openStore(':memory:');
    try {
      const thread = store.insertChatThread({ id: 'thread', title: '后续方案', participants: ['main'], mainModel: 'main' });
      const ownerId = store.createOwnerId();
      const inc = store.insertIncubation({
        id: 'old-checkpoint', threadId: thread.id, targetDir, slug: 'project', stage: 'committing',
        designVersion: 1, designPath, planPath, designSpec: 'new design', implementationPlan: 'new plan', ownerId,
      });
      const result = await commitIncubationDocsToWorkBranch({
        store, workspace, inc, thread, projectName: thread.title, targetDir, expectedOwnerId: ownerId,
        signal: new AbortController().signal, assertOwned() {},
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.designPath).not.toBe(designPath);
      expect(git(targetDir, 'show', 'ensem/work:' + designPath)).toBe('earlier draft');
      expect(git(targetDir, 'show', 'ensem/work:' + result.designPath)).toContain('new design');
    } finally {
      store.close();
    }
  });
  it('P0-1: registers live ownerId and uses createBudgetScope so parallel peer reviews never create ghost interrupted-* calls or double-bill', async () => {
    const store = openStore(':memory:');
    const inbox = new Inbox(store, { pollIntervalMs: 0 });
    const workspace = new GitWorkspaceManager({ worktreesRoot: makeTempDir('ensem-p01-wt-') });
    const targetDir = join(makeTempDir('ensem-p01-parent-'), 'parallel-app');

    const peer1Started = Promise.withResolvers<void>();
    const releasePeer1 = Promise.withResolvers<void>();
    const activities: Array<string | undefined> = [];
    let engine: IncubationEngine;
    const runner = new FakeRunner({
      'claude-main': [
        { json: { designSpec: '# Design\nParallel check', summary: 'v1', questionsForUser: [] } },
      ],
      'agy-peer': [
        {
          onRun: async () => {
            const record = engine.listIncubations()[0]!;
            expect(record.activity).toBe('peer_review');
            expect(store.getIncubation(record.id)?.activity).toBeUndefined();
            peer1Started.resolve();
            await releasePeer1.promise;
          },
          json: { verdict: 'approve', objections: [], questionsForUser: [] },
        },
      ],
      'agy-peer-2': [
        {
          onRun: async () => {
            await peer1Started.promise;
            releasePeer1.resolve();
          },
          json: { verdict: 'approve', objections: [], questionsForUser: [] },
        },
      ],
    });

    engine = new IncubationEngine({
      store,
      runner,
      workspace,
      inbox,
      availability: new Availability(),
      profiles: PROFILES,
      skillsDir: makeTempDir('ensem-p01-skills-'),
      onChatUpdated: () => activities.push(engine.listIncubations()[0]?.activity),
    });

    try {
      const thread = seedThread(store, 'Parallel', 3);
      const res = await engine.incubateToProject({ threadId: thread.id, targetDir });
      expect(res.status).toBe('awaiting_design_approval');
      expect(activities).toContain('peer_review');
      expect(engine.listIncubations()[0]?.activity).toBeUndefined();

      const calls = store.listThreadCalls(thread.id);
      // Exactly 3 calls (1 main + 2 parallel peers), zero ghost interrupted-* rows
      expect(calls).toHaveLength(3);
      expect(calls.every((c) => !c.id.startsWith('interrupted-'))).toBe(true);
      expect(store.countBudgetUsage({ threadId: thread.id })).toBe(3);
      // Telemetry from InvocationLease (endedAt + reasoningEffort) is preserved
      const peer1Call = calls.find((c) => c.modelId === 'agy-peer')!;
      expect(peer1Call.attempts?.[0]?.reasoningEffort).toBe('low');
      expect(peer1Call.attempts?.[0]?.endedAt).toBeTypeOf('number');
      expect(peer1Call.attempts?.[0]?.outcome).toBe('succeeded');
    } finally {
      inbox.close();
      store.close();
    }
  });

  it('P0-2: consumes answered thread and project budget escalations on retry and emits project escalation on split budget exhaustion', async () => {
    const store = openStore(':memory:');
    const inbox = new Inbox(store, { pollIntervalMs: 0 });
    const workspace = new GitWorkspaceManager({ worktreesRoot: makeTempDir('ensem-p02-wt-') });
    const targetDir = join(makeTempDir('ensem-p02-parent-'), 'budget-app');

    const runner = new FakeRunner({
      'claude-main': [
        // 1st attempt: consumes budget 1/1 -> peer review hits budget_exhausted
        { json: { designSpec: '# Design draft 1', summary: 'v1', questionsForUser: [] } },
        // 2nd attempt after +10 top-up: succeeds through stage 1
        { json: { designSpec: '# Design draft 2', summary: 'v1', questionsForUser: [] } },
        // Stage 2 plan
        { json: { implementationPlan: '# Plan\n1. Step A', summary: 'plan', questionsForUser: [] } },
        // Split succeeds after project budget +5 top-up
        {
          json: {
            requirements: [
              {
                title: 'Step A',
                detail: 'Do A',
                kind: 'code',
                acceptance: ['A done'],
                highRisk: false,
                targetFiles: ['a.ts'],
                relatedTests: [],
                constraints: [],
              },
            ],
          },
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

    const engine = new IncubationEngine({
      store,
      runner,
      workspace,
      inbox,
      availability: new Availability(),
      profiles: PROFILES,
      skillsDir: makeTempDir('ensem-p02-skills-'),
    });

    try {
      const thread = seedThread(store, 'Budget Thread', 1);
      const first = await engine.incubateToProject({
        threadId: thread.id,
        targetDir,
        callBudget: 1,
        autoRun: false,
      });
      expect(first.status).toBe('budget_exhausted');
      const threadEsc = store.listInboxItems({ threadId: thread.id }, 'pending')[0]!;
      expect(threadEsc.reason).toBe('budget');

      // Answer +10 and retry -> thread budget increases and stage 1 succeeds!
      inbox.answer(threadEsc.id, '+10');
      const gate = await engine.incubateToProject({ threadId: thread.id });
      expect(gate.status).toBe('awaiting_design_approval');
      expect(store.getChatThread(thread.id)?.callBudget).toBe(11);
      if (gate.status !== 'awaiting_design_approval') throw new Error('expected gate');

      // Pre-consume project budget before splitting by seeding an existing project with callBudget=1 and 1 used call
      inbox.answer(gate.inboxItem.id, 'approve');
      // Make project already exist with budget 1 and 1 used call so split hits project budget_exhausted
      const proj = store.insertProject({
        id: 'proj-tight',
        name: 'Tight',
        dir: targetDir,
        status: 'active',
        allowedModels: ['claude-main', 'agy-peer', 'agy-peer-2'],
        mainModel: 'claude-main',
        config: { callBudget: 1 },
      });
      store.insertCall({
        id: 'prior-call',
        projectId: proj.id,
        requirementId: null,
        modelId: 'claude-main',
        role: 'main',
        round: 1,
        durationMs: 5,
      });

      const splitBlocked = await engine.incubateToProject({ threadId: thread.id });
      expect(splitBlocked.status).toBe('budget_exhausted');
      const projEsc = store.listInboxItems(proj.id, 'pending').find((it) => it.reason === 'budget');
      expect(projEsc).toBeDefined();
      expect(projEsc?.incubationId).toBe(gate.incubation.id);

      // Answer project escalation +5 and retry -> consumes answer and finishes split!
      inbox.answer(projEsc!.id, '+5');
      const done = await engine.incubateToProject({ threadId: thread.id });
      expect(done.status).toBe('completed');
      expect(store.getProject(proj.id)?.config.callBudget).toBe(6);
    } finally {
      inbox.close();
      store.close();
    }
  });

  it('P0-3: refreshes work_moved commit once, transitions fatal commit failure to failed, and supports cancelIncubation releasing targetDir and archive', async () => {
    const store = openStore(':memory:');
    const inbox = new Inbox(store, { pollIntervalMs: 0 });
    const workspace = new GitWorkspaceManager({ worktreesRoot: makeTempDir('ensem-p03-wt-') });
    const targetDir = makeTempDir('ensem-p03-repo-');
    initGitRepo(targetDir);

    const runner = new FakeRunner({
      'claude-main': [
        { json: { designSpec: '# D1', summary: 'd1', questionsForUser: [] } },
        { json: { implementationPlan: '# P1', summary: 'p1', questionsForUser: [] } },
        {
          json: {
            requirements: [
              {
                title: 'R1',
                detail: 'd',
                kind: 'code',
                acceptance: ['ok'],
                highRisk: false,
                targetFiles: [],
                relatedTests: [],
                constraints: [],
              },
            ],
          },
        },
        // Second thread for cancel test
        { json: { designSpec: '# D2', summary: 'd2', questionsForUser: [] } },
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

    const chatEvents: Array<{ threadId: string; status: string }> = [];
    const engine = new IncubationEngine({
      store,
      runner,
      workspace,
      inbox,
      availability: new Availability(),
      profiles: PROFILES,
      skillsDir: makeTempDir('ensem-p03-skills-'),
      onChatUpdated: (ev) => chatEvents.push({ threadId: ev.threadId, status: ev.thread.status }),
    });

    try {
      // 1. Test work_moved self-healing on committing
      const t1 = seedThread(store, 'WorkMoved');
      const g1 = await engine.incubateToProject({ threadId: t1.id, targetDir, autoRun: false });
      if (g1.status !== 'awaiting_design_approval') throw new Error('expected gate');

      // Seed a stale commitBase in inc.options -> work_moved triggers automatic refresh & retry
      store.updateIncubation(g1.incubation.id, {
        options: {
          ...(g1.incubation.options ?? {}),
          commitBase: {
            expectedWorkSha: '0'.repeat(40),
            designPath: 'docs/plans/2026-12-02-workmoved-design.md',
            planPath: 'docs/plans/2026-12-02-workmoved-plan.md',
            commitMessage: 'docs(plans): incubate WorkMoved design and plan',
          },
        },
      });
      inbox.answer(g1.inboxItem.id, 'approve');
      const done1 = await engine.incubateToProject({ threadId: t1.id });
      expect(done1.status).toBe('completed');

      // 2. Test cancelIncubation clears pending inbox items, releases thread (can archive) and targetDir
      const dir2 = join(makeTempDir('ensem-p03-parent2-'), 'cancel-app');
      const t2 = seedThread(store, 'Cancelable');
      const g2 = await engine.incubateToProject({ threadId: t2.id, targetDir: dir2, autoRun: false });
      expect(g2.status).toBe('awaiting_design_approval');
      expect(store.listInboxItems({ threadId: t2.id }, 'pending')).toHaveLength(1);
      expect(() => store.archiveChatThread(t2.id)).toThrow();

      const cancelled = engine.cancelIncubation(t2.id);
      expect(cancelled.ok).toBe(true);
      if (!cancelled.ok) throw new Error('expected ok');
      expect(cancelled.incubation.stage).toBe('failed');
      expect(cancelled.thread.status).toBe('chatting');
      expect(store.listInboxItems({ threadId: t2.id }, 'pending')).toHaveLength(0);
      expect(chatEvents.some((e) => e.threadId === t2.id && e.status === 'chatting')).toBe(true);

      // Now thread can be archived cleanly
      expect(store.archiveChatThread(t2.id).status).toBe('archived');
    } finally {
      inbox.close();
      store.close();
    }
  });

  it('P1-1 & P1-4: persists CLI options across design gate, never re-runs initProject or switches new-empty sandbox, and replays completed requestId idempotently', async () => {
    const store = openStore(':memory:');
    const inbox = new Inbox(store, { pollIntervalMs: 0 });
    const workspace = new GitWorkspaceManager({ worktreesRoot: makeTempDir('ensem-p11-wt-') });
    const targetDir = join(makeTempDir('ensem-p11-parent-'), 'fresh-new-app');
    const threadDirRoot = makeTempDir('ensem-p11-chats-');

    let initProjectCalls = 0;
    const origInit = workspace.initProject.bind(workspace);
    workspace.initProject = async (dir, opts) => {
      initProjectCalls += 1;
      return origInit(dir, opts);
    };

    const seenSandboxes: string[] = [];
    const orderedRunner = new FakeRunner({
      'claude-main': [
        {
          onRun: (req) => { seenSandboxes.push(req.sandbox); },
          json: { designSpec: '# Fresh Design', summary: 'd', questionsForUser: ['Q1: Use ESM?'] },
        },
        {
          onRun: (req) => { seenSandboxes.push(req.sandbox); },
          json: { designSpec: '# Fresh Design rev', summary: 'd-rev', questionsForUser: [] },
        },
        {
          onRun: (req) => { seenSandboxes.push(req.sandbox); },
          json: { implementationPlan: '# Fresh Plan', summary: 'p', questionsForUser: ['Q3: Publish pkg?'] },
        },
        {
          onRun: (req) => { seenSandboxes.push(req.sandbox); },
          json: { implementationPlan: '# Fresh Plan rev', summary: 'p-rev', questionsForUser: [] },
        },
        {
          json: {
            requirements: [
              {
                title: 'Init app',
                detail: 'Scaffold app',
                kind: 'code',
                acceptance: ['runs'],
                highRisk: false,
                targetFiles: ['index.ts'],
                relatedTests: ['index.test.ts'],
                constraints: ['ESM only'],
              },
            ],
          },
        },
      ],
      'agy-peer': [
        { json: { verdict: 'approve', objections: [], questionsForUser: ['Q2: Support Node 26?'] } },
        { json: { verdict: 'approve', objections: [], questionsForUser: [] } },
        { json: { verdict: 'object', objections: ['Plan needs error handling'], questionsForUser: [] } },
        { json: { verdict: 'object', objections: ['Plan still missing retry test'], questionsForUser: [] } },
      ],
      'agy-peer-2': [
        { json: { verdict: 'object', objections: ['Design lacks CLI spec'], questionsForUser: [] } },
        { json: { verdict: 'object', objections: ['Design still lacks exit codes'], questionsForUser: [] } },
        { json: { verdict: 'approve', objections: [], questionsForUser: [] } },
        { json: { verdict: 'approve', objections: [], questionsForUser: [] } },
      ],
    });

    const started: string[] = [];
    const engine = new IncubationEngine({
      store,
      runner: orderedRunner,
      workspace,
      inbox,
      availability: new Availability(),
      profiles: PROFILES,
      skillsDir: makeTempDir('ensem-p11-skills-'),
      resolveThreadDir: (tid) => join(threadDirRoot, tid),
      onProjectReadyToRun: (pid) => started.push(pid),
    });

    try {
      const thread = seedThread(store, 'Original Thread Title');
      const gate = await engine.incubateToProject({
        threadId: thread.id,
        projectName: 'CustomCliName',
        targetDir,
        setupCommand: 'echo setup',
        checkCommand: 'echo check',
        callBudget: 12,
        autoRun: false,
        requestId: 'inc-idem-1',
      });
      expect(gate.status).toBe('awaiting_design_approval');
      if (gate.status !== 'awaiting_design_approval') throw new Error('expected gate');

      // P2-1: Design gate inbox context surfaces deduplicated questionsForUser from main & peer
      expect(gate.inboxItem.context).toContain('## Open Questions for You');
      expect(gate.inboxItem.context).toContain('Q1: Use ESM?');
      expect(gate.inboxItem.context).toContain('Q2: Support Node 26?');

      // Resume passing ONLY { threadId } (simulating CLI second call)
      inbox.answer(gate.inboxItem.id, 'approve');
      const done = await engine.incubateToProject({ threadId: thread.id });
      expect(done.status).toBe('completed');
      if (done.status !== 'completed') throw new Error('expected completed');

      const messages = store.listMessages({ threadId: thread.id });
      expect(messages.find((message) => message.text.includes('Design lacks CLI spec'))?.roleTag).toBe('critic');
      expect(messages.find((message) => message.text.includes('Plan needs error handling'))?.roleTag).toBe('critic');
      expect(messages.find((message) => message.sender === 'agy-peer' && !message.text.includes('Plan needs'))?.roleTag).toBeUndefined();

      // P1-1: initProject ran ONLY once; sandbox stayed 'none' in both stages; options preserved
      expect(initProjectCalls).toBe(1);
      expect(seenSandboxes).toEqual(['none', 'none', 'none', 'none']);
      expect(done.project.name).toBe('CustomCliName');
      expect(done.project.config.setupCommand).toBe('echo setup');
      expect(done.project.config.checkCommand).toBe('echo check');
      expect(done.project.config.callBudget).toBe(12);
      expect(started).toEqual([]);

      // P2-1: design.md only has design dissent, plan.md only has plan dissent & open questions
      const designMd = git(targetDir, 'show', `ensem/work:${done.designPath}`);
      const planMd = git(targetDir, 'show', `ensem/work:${done.planPath}`);
      expect(designMd).toContain('Design still lacks exit codes');
      expect(designMd).not.toContain('Plan still missing retry test');
      expect(planMd).toContain('## Plan Review Dissent');
      expect(planMd).toContain('Plan still missing retry test');
      expect(planMd).not.toContain('Design still lacks exit codes');
      expect(planMd).toContain('Q3: Publish pkg?');

      // P1-4: Replaying completed requestId returns completed idempotently
      const replay = await engine.incubateToProject({
        threadId: thread.id,
        requestId: 'inc-idem-1',
      });
      expect(replay.status).toBe('completed');
      if (replay.status !== 'completed') throw new Error('expected replay completed');
      expect(replay.project.id).toBe(done.project.id);
      expect(replay.requirements).toHaveLength(1);

      // Converted thread without matching requestId MUST return already_converted (not re-run incubation!)
      const secondRunWithoutReqId = await engine.incubateToProject({ threadId: thread.id });
      expect(secondRunWithoutReqId.status).toBe('already_converted');
      expect(store.listIncubations(thread.id)).toHaveLength(1);
    } finally {
      inbox.close();
      store.close();
    }
  });

  it('P1-2 & P1-3 & P2-2: supports project-linked chat incubation preserving project config, enforces reverse chats.send mutex, tracks KeepAwake/close, recovers committing in recoverInterrupted, autoResumes inbox, and validates CLI flags', async () => {
    const store = openStore(':memory:');
    const wtRoot = makeTempDir('ensem-p12-wt-');
    const repoDir = makeTempDir('ensem-p12-repo-');
    initGitRepo(repoDir);
    const workspace = new GitWorkspaceManager({ worktreesRoot: wtRoot });

    const blockDesign = Promise.withResolvers<void>();
    const designEntered = Promise.withResolvers<void>();
    const runner = new FakeRunner({
      'claude-main': [
        {
          onRun: async () => {
            designEntered.resolve();
            await blockDesign.promise;
          },
          json: { designSpec: '# Project Thread Design', summary: 'd', questionsForUser: [] },
        },
        { json: { implementationPlan: '# Project Thread Plan', summary: 'p', questionsForUser: [] } },
        {
          json: {
            requirements: [
              {
                title: 'Add helper',
                detail: 'Write helper.ts',
                kind: 'code',
                acceptance: ['helper exported'],
                highRisk: false,
                targetFiles: ['helper.ts'],
                relatedTests: [],
                constraints: [],
              },
            ],
          },
        },
      ],
      'agy-peer': [
        { json: { verdict: 'approve', objections: [], questionsForUser: [] } },
        { json: { verdict: 'approve', objections: [], questionsForUser: [] } },
      ],
    });

    const app = new AppService({
      store,
      runner,
      workspace,
      profiles: PROFILES,
      skillsDir: makeTempDir('ensem-p12-skills-'),
    });

    try {
      // 1. Register project with codex-writer + modelScopes + custom name
      const added = await app.addProject({
        dir: repoDir,
        name: 'ExistingProdRepo',
        allowedModels: ['claude-main', 'agy-peer', 'codex-writer'],
        mainModel: 'claude-main',
      });
      if (added.status !== 'created') throw new Error('expected created');
      app.updateProjectConfig(added.project.id, {
        modelScopes: [
          { channel: 'claude', model: 'claude-sonnet-4-6' },
          { channel: 'agy', model: 'gemini-2.5-flash' },
          { channel: 'codex', model: 'gpt-5.3-codex' },
        ],
      });

      // Open project chat (status='converted', strictNoToolsOnly excludes codex-writer from chat participants)
      const opened = app.chats.openProjectChat(added.project.id);
      if (!opened.ok) throw new Error(opened.message);
      expect(opened.thread.status).toBe('converted');
      expect(opened.thread.participants).toEqual(['claude-main', 'agy-peer']);

      // Trying to incubate this project chat to a DIFFERENT directory must fail with already_converted
      const wrongDirRes = await app.chats.incubateToProject({
        threadId: opened.thread.id,
        targetDir: join(makeTempDir('ensem-other-'), 'wrong'),
      });
      expect(wrongDirRes.status).toBe('already_converted');

      // Start incubation on the project's own directory -> verify KeepAwake isBusy & reverse chats.send mutex!
      const incPromise = app.chats.incubateToProject({
        threadId: opened.thread.id,
        autoRun: false,
      });
      await designEntered.promise;
      expect(app.isBusy).toBe(true);

      const blockedChatSend = app.chats.dispatchReceipt({
        threadId: opened.thread.id,
        requestId: 'chat-during-inc',
        text: 'interrupt chat',
      });
      expect(blockedChatSend.status).toBe('busy');
      if (blockedChatSend.status === 'busy') {
        expect(blockedChatSend.activeTurnId).toMatch(/^incubation:/);
      }

      blockDesign.resolve();
      const gate = await incPromise;
      expect(gate.status).toBe('awaiting_design_approval');
      if (gate.status !== 'awaiting_design_approval') throw new Error('expected gate');

      // Answer with autoResume: true -> automatically drives planning -> committing -> splitting -> completed!
      const ans = app.answerInbox({
        itemId: gate.inboxItem.id,
        threadId: opened.thread.id,
        answer: 'approve',
        autoResume: true,
      });
      expect(ans.ok).toBe(true);
      await app.waitForIdle();

      const finalInc = store.getIncubation(gate.incubation.id)!;
      expect(finalInc.stage).toBe('completed');
      // Existing project name, allowedModels (including codex-writer), and modelScopes were preserved!
      const refreshedProj = store.getProject(added.project.id)!;
      expect(refreshedProj.name).toBe('ExistingProdRepo');
      expect(refreshedProj.allowedModels).toEqual(['claude-main', 'agy-peer', 'codex-writer']);
      expect(refreshedProj.config.modelScopes).toHaveLength(3);

      // P2-2: CLI validation for --approval missing value & usage text
      const errLines: string[] = [];
      const helpLines: string[] = [];
      expect(await runCli(['deliver', '--approval'], { app, stderr: (l) => errLines.push(l) })).toBe(1);
      expect(errLines.join('\n')).toContain('Missing <itemId> for --approval');
      expect(await runCli(['deliver', '--approval', '--yes'], { app, stderr: (l) => errLines.push(l) })).toBe(1);
      expect(await runCli(['--help'], { app, stdout: (l) => helpLines.push(l) })).toBe(0);
      expect(helpLines.join('\n')).toContain('incubate');
      expect(helpLines.join('\n')).toContain('--approval <itemId>');
    } finally {
      app.close();
      await app.waitForIdle();
      store.close();
    }

    // P1-3 startup recovery: recoverInterrupted reconciles a committing incubation whose refs/ensem/incubations/<id>
    // already exists — including when plan has pendingQuestions AND thread title differs from linkedProject.name!
    const recStore = openStore(':memory:');
    const recRepo = makeTempDir('ensem-rec-inc-repo-');
    initGitRepo(recRepo);
    const recWs = new GitWorkspaceManager({ worktreesRoot: makeTempDir('ensem-rec-inc-wt-') });
    try {
      await recWs.initProject(recRepo, { allowInit: true });
      // Give ensem/work its own commit so the fixture exercises a real (not already-integrated) delivery.
      git(recRepo, 'checkout', '-q', 'ensem/work');
      writeFileSync(join(recRepo, 'incubation.md'), '# Incubation\n');
      git(recRepo, 'add', 'incubation.md');
      git(recRepo, 'commit', '-m', 'feat: incubation work');
      git(recRepo, 'checkout', '-q', 'main');
      const prep = await recWs.prepareDelivery(recRepo);
      if (prep.status !== 'ready') throw new Error('expected ready');
      const recProj = recStore.insertProject({
        id: 'rec-proj-1',
        name: 'CanonicalProdName',
        dir: recRepo,
        status: 'active',
        allowedModels: ['claude-main', 'agy-peer'],
        mainModel: 'claude-main',
        config: { callBudget: 20 },
      });
      const t = seedThread(recStore, 'CanonicalProdName Chat');
      recStore.convertChatThreadToProject(t.id, recProj.id);
      const commitMsg = 'docs(plans): incubate CanonicalProdName design and plan';
      const inc = recStore.insertIncubation({
        id: 'inc-recover-1',
        threadId: t.id,
        projectId: recProj.id,
        targetDir: recRepo,
        slug: 'canonicalprodname',
        stage: 'committing',
        designVersion: 1,
        approvedDesignVersion: 1,
        designPath: 'docs/plans/2026-12-02-canonicalprodname-design.md',
        planPath: 'docs/plans/2026-12-02-canonicalprodname-plan.md',
        designSpec: '# Rec Design',
        implementationPlan: '# Rec Plan',
        options: {
          designDissent: [],
          planDissent: ['[agy-peer] Add rollback check'],
          pendingQuestions: ['Keep legacy route?'],
          commitBase: {
            expectedWorkSha: prep.workSha,
            designPath: 'docs/plans/2026-12-02-canonicalprodname-design.md',
            planPath: 'docs/plans/2026-12-02-canonicalprodname-plan.md',
            commitMessage: commitMsg,
          },
        },
        ownerId: 'pid:99999:orch-dead',
        claimedAt: Date.now() - 60_000,
      });
      const committed = await recWs.commitFilesToWorkBranch(
        recRepo,
        [
          {
            path: inc.designPath!,
            content: '# CanonicalProdName — Design Spec (v1)\n\n# Rec Design\n',
          },
          {
            path: inc.planPath!,
            content:
              '# CanonicalProdName — Implementation Plan\n\n# Rec Plan\n\n## Open Questions\n1. Keep legacy route?\n\n## Plan Review Dissent\n- [agy-peer] Add rollback check\n',
          },
        ],
        commitMsg,
        { expectedWorkSha: prep.workSha, incubationId: inc.id },
      );
      expect(committed.committed).toBe(true);
      if (!committed.committed) throw new Error('expected committed');

      await recoverInterrupted(recStore, recWs);
      const after = recStore.getIncubation(inc.id)!;
      expect(after.stage).toBe('splitting');
      expect(after.commitSha).toBe(committed.commitSha);
      expect(after.ownerId).toBeUndefined();
      expect(git(recRepo, 'rev-parse', '--verify', incubationRefName(inc.id))).toBe(committed.commitSha);
    } finally {
      recStore.close();
    }

    // In-flight cancel race during committing / runner microtask boundary must NEVER overwrite 'failed' back to active!
    const raceStore = openStore(':memory:');
    const raceInbox = new Inbox(raceStore, { pollIntervalMs: 0 });
    const raceWt = makeTempDir('ensem-race-wt-');
    const raceTarget = join(makeTempDir('ensem-race-parent-'), 'race-app');
    const raceWs = new GitWorkspaceManager({ worktreesRoot: raceWt });
    let raceEngine!: IncubationEngine;
    const raceRunner = new FakeRunner({
      'claude-main': [
        {
          onRun: () => {
            // Cancel right as the model call finishes (before engine writes stage='awaiting_design_approval')
            raceEngine.cancelIncubation(raceThreadId);
          },
          json: { designSpec: '# Race Design', summary: 'race', questionsForUser: [] },
        },
      ],
      'agy-peer': [{ json: { verdict: 'approve', objections: [], questionsForUser: [] } }],
      'agy-peer-2': [{ json: { verdict: 'approve', objections: [], questionsForUser: [] } }],
    });
    raceEngine = new IncubationEngine({
      store: raceStore,
      runner: raceRunner,
      workspace: raceWs,
      inbox: raceInbox,
      availability: new Availability(),
      profiles: PROFILES,
      skillsDir: makeTempDir('ensem-race-skills-'),
    });
    const raceThread = seedThread(raceStore, 'Race Thread');
    const raceThreadId = raceThread.id;
    try {
      const raceRes = await raceEngine.incubateToProject({
        threadId: raceThreadId,
        targetDir: raceTarget,
      });
      expect(raceRes.status).toBe('failed');
      const finalRaceInc = raceStore.listIncubations(raceThreadId)[0]!;
      expect(finalRaceInc.stage).toBe('failed');
      expect(raceStore.getChatThread(raceThreadId)?.status).toBe('chatting');
      expect(raceStore.listInboxItems({ threadId: raceThreadId }, 'pending')).toHaveLength(0);
    } finally {
      raceInbox.close();
      raceStore.close();
    }

    // P1-3 graceful shutdown: closing AppService while incubation is in-flight aborts cleanly and waits before store.close()
    const shutStore = openStore(':memory:');
    const shutWt = makeTempDir('ensem-shut-wt-');
    const shutTarget = join(makeTempDir('ensem-shut-parent-'), 'shut-app');
    const entered = Promise.withResolvers<void>();
    const shutRunner = new FakeRunner({
      'claude-main': [
        {
          onRun: (req) =>
            new Promise<void>((resolve) => {
              entered.resolve();
              if (req.signal?.aborted) {
                resolve();
                return;
              }
              req.signal?.addEventListener('abort', () => resolve(), { once: true });
            }),
          error: 'aborted',
          text: 'aborted on close',
        },
      ],
    });
    const shutApp = new AppService({
      store: shutStore,
      runner: shutRunner,
      workspace: new GitWorkspaceManager({ worktreesRoot: shutWt }),
      profiles: PROFILES,
      skillsDir: makeTempDir('ensem-shut-skills-'),
    });
    try {
      const t = seedThread(shutStore, 'Shutdown Thread');
      const running = shutApp.chats.incubateToProject({ threadId: t.id, targetDir: shutTarget });
      await entered.promise;
      expect(shutApp.isBusy).toBe(true);
      shutApp.close();
      await shutApp.waitForIdle();
      const outcome = await running;
      expect(outcome.status).toBe('failed');
      // Closing SQLite immediately after waitForIdle() must not trigger late DB writes
      shutStore.close();
    } finally {
      shutApp.close();
      try {
        shutStore.close();
      } catch {}
    }
  });
});
