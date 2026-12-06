import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InboxItem, ModelProfile } from '@ensem/shared';
import { FakeRunner } from '../agents/fake.ts';
import { Inbox } from '../inbox.ts';
import { Availability } from '../models/availability.ts';
import { openStore } from '../store/repos.ts';
import { GitWorkspaceManager } from '../workspace/git.ts';
import { AppService } from './index.ts';
import { parseRpcResult } from '@ensem/shared';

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
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('AppService application layer (T2.0b-3)', () => {
  it('reports a rejected tracked task and still drains its activity', async () => {
    const store = openStore(':memory:');
    const dir = makeTempDir('ensem-task-rejection-');
    const failure = new Error('injected project persistence failure');
    vi.spyOn(store, 'insertProject').mockImplementationOnce(() => { throw failure; });
    const onBackgroundError = vi.fn();
    const app = new AppService({ store, runner: new FakeRunner({}), workspace: new GitWorkspaceManager(),
      profiles: PROFILES, onBackgroundError });
    try {
      await expect(app.addProject({ dir, allowInit: true })).rejects.toBe(failure);
      await app.waitForIdle();
      expect(app.hasLiveWork()).toBe(false);
      expect(onBackgroundError).toHaveBeenCalledExactlyOnceWith('backgroundTaskFailed', failure);
    } finally {
      app.close();
      await app.waitForIdle();
      store.close();
    }
  });

  it('exposes channel isolation through models.status and scoped chat budget through chats.get', async () => {
    const store = openStore(':memory:');
    const runner = new FakeRunner({});
    const app = new AppService({ store, runner, workspace: new GitWorkspaceManager({ worktreesRoot: makeTempDir('ensem-chat-wt-') }), profiles: PROFILES });
    try {
      const models = parseRpcResult('models.status', await app.listModels());
      expect(models[0]?.chatIsolation).toEqual(runner.chatIsolation('agy'));
      const created = await app.chats.create({ participants: ['claude-opus'], mainModel: 'claude-opus' });
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      store.insertMessage({ id: 'message', scope: { threadId: created.thread.id }, sender: 'user', text: 'hello' });
      store.insertCall({ id: 'call', projectId: null, threadId: created.thread.id, requirementId: null, modelId: 'claude-opus', role: 'main', round: 1, durationMs: 0 });
      const detail = parseRpcResult('chats.get', app.chats.get(created.thread.id, { afterSeq: Number.MAX_SAFE_INTEGER }));
      expect(detail?.budgetUsed).toBe(1);
      expect(detail?.messages).toEqual([]);
      expect(parseRpcResult('models.status', [{ profile: PROFILES[0], status: { up: true } }])[0]?.chatIsolation).toBeUndefined();
    } finally {
      store.close();
    }
  });
  it('manages project lifecycle (needs_consent, idempotent reuse, conflict report, use vs select, pause, config)', async () => {
    const dirA = makeTempDir('ensem-app-projA-');
    const dirB = makeTempDir('ensem-app-projB-');
    const wtRoot = makeTempDir('ensem-app-wt-');
    writeFileSync(join(dirA, 'README.md'), '# A\n');
    writeFileSync(join(dirB, 'README.md'), '# B\n');

    const store = openStore(':memory:');
    const workspace = new GitWorkspaceManager({ worktreesRoot: wtRoot });
    const app = new AppService({
      store,
      runner: new FakeRunner({}),
      workspace,
      profiles: PROFILES,
    });

    try {
      // 1. Invalid inputs return structured errors without throwing or mutating store
      const badDir = await app.addProject({ dir: join(dirA, 'missing-dir') });
      expect(badDir.status).toBe('invalid_directory');

      const badModels = await app.addProject({
        dir: dirA,
        allowedModels: ['unknown-model'],
        allowInit: true,
      });
      expect(badModels.status).toBe('invalid_models');

      const badBudget = await app.addProject({
        dir: dirA,
        callBudget: Number.NaN,
        allowInit: true,
      });
      expect(badBudget.status).toBe('invalid_budget');
      expect(app.listProjects()).toHaveLength(0);

      // 2. Non-git folder without allowInit returns needs_consent with zero store/fs side effects
      const consent = await app.addProject({ dir: dirA, name: 'alpha' });
      expect(consent.status).toBe('needs_consent');
      expect(app.listProjects()).toHaveLength(0);
      expect(existsSync(join(dirA, '.git'))).toBe(false);

      // 3. Retry with allowInit creates and activates alpha
      const createdA = await app.addProject({
        dir: dirA,
        name: 'alpha',
        checkCommand: 'test -f README.md',
        callBudget: 25,
        allowInit: true,
      });
      expect(createdA.status).toBe('created');
      if (createdA.status !== 'created') throw new Error('expected created');
      expect(createdA.project.status).toBe('active');
      expect(createdA.project.selected).toBe(true);
      expect(createdA.project.config.callBudget).toBe(25);

      // 4. Adding beta pauses alpha and selects beta; selectProject views alpha without pausing beta
      const createdB = await app.addProject({ dir: dirB, name: 'beta', allowInit: true });
      expect(createdB.status).toBe('created');
      if (createdB.status !== 'created') throw new Error('expected created');
      expect(app.getProject(createdA.project.id)?.status).toBe('paused');
      expect(createdB.project.status).toBe('active');

      const viewedA = app.selectProject(createdA.project.id);
      expect(viewedA).toEqual({
        ok: true,
        project: expect.objectContaining({
          id: createdA.project.id,
          selected: true,
          status: 'paused',
        }),
      });
      expect(app.selectProject('missing-proj')).toEqual({
        ok: false,
        reason: 'not_found',
        projectId: 'missing-proj',
      });
      expect(app.getProject(createdB.project.id)?.status).toBe('active');

      // 5. useProject switches active execution back to alpha and pauses beta
      const usedA = app.useProject('alpha');
      expect(usedA).toEqual({ ok: true, project: expect.objectContaining({ id: createdA.project.id, status: 'active' }) });
      expect(app.getProject(createdB.project.id)?.status).toBe('paused');
      expect(app.useProject('nonexistent')).toEqual({ ok: false, reason: 'not_found', target: 'nonexistent' });

      // 6. Re-adding same directory idempotently reuses existing project ID and updates config;
      // when ensem/work and dirty tree modify same file differently, snapshotConflict is reported without touching local edits!
      const reusedA = await app.addProject({ dir: dirA, callBudget: 40, allowInit: true });
      expect(reusedA.status).toBe('reused');
      if (reusedA.status !== 'reused') throw new Error('expected reused');
      expect(reusedA.project.id).toBe(createdA.project.id);
      expect(reusedA.project.config.callBudget).toBe(40);
      expect(app.listProjects()).toHaveLength(2);

      const wsConflict = await workspace.createWorkspace(dirA, 'r-conf', { projectId: createdA.project.id });
      writeFileSync(join(wsConflict.path, 'README.md'), '# From ensem/work\n');
      const cand = await workspace.prepareCandidate(wsConflict);
      await workspace.mergeWorkspace(wsConflict, cand.headSha);
      await workspace.discardWorkspace(wsConflict, cand.headSha);
      writeFileSync(join(dirA, 'README.md'), '# Dirty local edit\n');

      const conflictAdd = await app.addProject({ dir: dirA, allowInit: true });
      expect(conflictAdd.status).toBe('reused');
      if (conflictAdd.status !== 'reused') throw new Error('expected reused');
      expect(conflictAdd.init.snapshotConflict).toBe(true);
      expect(readFileSync(join(dirA, 'README.md'), 'utf8')).toBe('# Dirty local edit\n');

      // 7. updateProjectConfig validation & pauseProject
      expect(app.updateProjectConfig(createdA.project.id, { callBudget: 0 })).toMatchObject({
        ok: false,
        reason: 'invalid_budget',
      });
      expect(app.updateProjectConfig(createdA.project.id, { callBudget: Number.NaN })).toMatchObject({
        ok: false,
        reason: 'invalid_budget',
      });
      const updatedCfg = app.updateProjectConfig(createdA.project.id, { setupCommand: 'echo setup' });
      expect(updatedCfg).toEqual({
        ok: true,
        project: expect.objectContaining({
          config: expect.objectContaining({ setupCommand: 'echo setup', callBudget: 40 }),
        }),
      });
      expect(app.pauseProject(createdA.project.id)).toBe(true);
      expect(app.getProject(createdA.project.id)?.status).toBe('paused');
    } finally {
      app.close();
      store.close();
    }
  });

  it('routes answerInbox through shared Inbox.answer for instant in-memory wakeup and secret redaction', async () => {
    const projectDir = makeTempDir('ensem-app-inbox-');
    const wtRoot = makeTempDir('ensem-app-inbox-wt-');
    writeFileSync(join(projectDir, 'README.md'), '# Daemon Inbox Test\n');

    const store = openStore(':memory:');
    // Set polling to 60s so waitFor CANNOT wake via SQLite polling — must wake in-memory via Inbox.answer!
    const sharedInbox = new Inbox(store, { pollIntervalMs: 60_000 });
    const workspace = new GitWorkspaceManager({ worktreesRoot: wtRoot });
    const twoModels = PROFILES.slice(0, 2);

    const promptsAfterAnswer: string[] = [];
    const runner = new FakeRunner({
      'gpt-codex': [
        {
          sessionId: 'p-codex',
          json: { proposal: 'Ask user for API header', risks: [], questionsForUser: ['What token header?'] },
        },
        {
          sessionId: 'p-codex',
          onRun: (req) => {
            promptsAfterAnswer.push(req.prompt);
          },
          json: { verdict: 'approve', objections: [], questionsForUser: [] },
        },
        {
          sessionId: 'w-codex',
          onRun: (req) => {
            promptsAfterAnswer.push(req.prompt);
            writeFileSync(join(req.cwd, 'auth.js'), 'export const auth = true;\n');
          },
          json: { summary: 'wrote auth.js', filesTouched: ['auth.js'], questionsForUser: [] },
        },
      ],
      'claude-opus': [
        {
          sessionId: 'm-1',
          json: { draftPlan: 'Draft auth', mergedQuestions: ['What token header?'] },
        },
        {
          sessionId: 'm-1',
          onRun: (req) => {
            promptsAfterAnswer.push(req.prompt);
          },
          json: { plan: 'Final auth plan', dissent: [], questionsForUser: [] },
        },
        {
          onRun: (req) => {
            promptsAfterAnswer.push(req.prompt);
          },
          json: {
            requirements: [
              {
                title: 'Create auth.js',
                detail: 'Write auth module',
                kind: 'code',
                acceptance: ['auth.js exists'],
                highRisk: false,
                targetFiles: [],
                relatedTests: [],
                constraints: [],
              },
            ],
          },
        },
        {
          json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'ok' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] },
        },
      ],
    });

    const app = new AppService({
      store,
      runner,
      workspace,
      inbox: sharedInbox,
      profiles: twoModels,
    });

    const observedEvents: InboxItem[] = [];
    const unsub = app.onInboxChange((item) => {
      observedEvents.push(item);
    });

    try {
      await app.addProject({
        dir: projectDir,
        name: 'daemon-inbox',
        allowedModels: ['claude-opus', 'gpt-codex'],
        mainModel: 'claude-opus',
        allowInit: true,
      });

      let pendingQuestion: InboxItem | undefined;
      const questionReady = new Promise<InboxItem>((resolveQuestion) => {
        const off = app.onInboxChange((item) => {
          if (item.status === 'pending' && item.kind === 'question') {
            pendingQuestion = item;
            off();
            resolveQuestion(item);
          }
        });
      });

      const startedAt = Date.now();
      const submitPromise = app.submitRequest({ text: 'Build auth module' });
      const qItem = await questionReady;
      expect(qItem.id).toBeDefined();

      // Answer with a raw secret via app.answerInbox on the SAME AppService instance
      const ansRes = app.answerInbox({
        itemId: qItem.id,
        answer: 'Header Bearer sk-live-secret-token-9999999999',
      });
      expect(ansRes.ok).toBe(true);
      if (!ansRes.ok) throw new Error('expected ok');
      expect(String(ansRes.item.answer)).not.toContain('sk-live-secret-token');
      expect(String(ansRes.item.answer)).toContain('[REDACTED]');

      // Duplicate answer returns structured already_answered
      const dupRes = app.answerInbox({ itemId: qItem.id, answer: 'again' });
      expect(dupRes).toMatchObject({ ok: false, reason: 'already_answered', itemId: qItem.id });
      expect(app.answerInbox({ itemId: 'missing-id', answer: 'x' })).toEqual({
        ok: false,
        reason: 'not_found',
        itemId: 'missing-id',
      });

      const outcome = await submitPromise;
      const elapsedMs = Date.now() - startedAt;
      // Proves wakeup happened immediately in memory (< 5s), NOT via 60s SQLite poll!
      expect(elapsedMs).toBeLessThan(5_000);
      expect(outcome.status).toBe('completed');
      expect(pendingQuestion).toBeDefined();

      // onInboxChange saw both pending creation and redacted answer
      const answeredEvt = observedEvents.find((e) => e.id === qItem.id && e.status === 'answered');
      expect(answeredEvt).toBeDefined();
      expect(String(answeredEvt?.answer)).not.toContain('sk-live-secret-token');

      // Every downstream prompt received the redacted text, never the raw secret!
      expect(promptsAfterAnswer.length).toBeGreaterThanOrEqual(3);
      for (const prompt of promptsAfterAnswer) {
        expect(prompt).not.toContain('sk-live-secret-token');
      }
    } finally {
      unsub();
      app.close();
      sharedInbox.close();
      store.close();
    }
  });

  it('models activation, strictCritic lifecycle, waiting_inbox sub-reasons, and completed cleanup structurally', async () => {
    const projectDir = makeTempDir('ensem-app-strict-');
    const wtRoot = makeTempDir('ensem-app-strict-wt-');
    writeFileSync(join(projectDir, 'README.md'), '# Strict Lifecycle\n');

    const store = openStore(':memory:');
    const workspace = new GitWorkspaceManager({ worktreesRoot: wtRoot });
    const runner = new FakeRunner({
      'gpt-codex': [
        {
          onRun: (req) => writeFileSync(join(req.cwd, 'item.js'), 'export const item = 1;\n'),
          json: { summary: 'wrote item.js', filesTouched: ['item.js'], questionsForUser: [] },
        },
      ],
      'claude-opus': [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'ok' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
      'gemini-pro': [{ json: { objections: [], nonBlockingNotes: [] } }],
    });

    const app = new AppService({ store, runner, workspace, profiles: PROFILES });
    try {
      const added = await app.addProject({
        dir: projectDir,
        name: 'strict-lifecycle',
        callBudget: 2,
        allowInit: true,
      });
      if (added.status !== 'created') throw new Error('expected created');
      const projectId = added.project.id;

      // Pause project first; submitRequest must auto-activate it
      app.pauseProject(projectId);
      expect(app.getProject(projectId)?.status).toBe('paused');

      const pausedRun = await app.submitRequest({
        projectId,
        text: 'Add item.js',
        fast: true,
        strictCritic: true,
      });
      expect(app.getProject(projectId)?.status).toBe('active');
      expect(pausedRun.status).toBe('waiting_inbox');
      if (pausedRun.status !== 'waiting_inbox') throw new Error('expected waiting_inbox');
      expect(pausedRun.reason).toBe('blocked');
      expect(pausedRun.pendingInbox).toHaveLength(1);
      expect(pausedRun.pendingInbox[0]?.reason).toBe('budget');
      // Per-request strictCritic is persisted on the requirement itself, never polluting projects.config_json!
      expect(app.getProject(projectId)?.config.strictCritic).toBeUndefined();
      expect(pausedRun.createdRequirements[0]?.strictCritic).toBe(true);

      // Answer +5 and resume without passing strictCritic: critic still runs, and persistent user config is never erased!
      app.updateProjectConfig(projectId, { strictCritic: true });
      app.answerInbox({ itemId: pausedRun.pendingInbox[0]!.id, answer: '+5' });
      const resumed = await app.resumeProject({ projectId });
      expect(resumed.status).toBe('completed');
      if (resumed.status !== 'completed') throw new Error('expected completed');
      expect(resumed.mode).toBe('resume');
      expect(resumed.requirements).toHaveLength(1);
      expect(resumed.requirements[0]?.merged).toBe(true);
      expect(store.listCalls(resumed.requirements[0]!.id).map((c) => c.role)).toEqual([
        'writer',
        'reviewer',
        'critic',
      ]);
      // User's static project preference strictCritic=true survives completion!
      expect(app.getProject(projectId)?.config.strictCritic).toBe(true);
    } finally {
      app.close();
      store.close();
    }
  });

  it('returns structured waiting_inbox (delegation_inbox / split_failed), pending_delegation_exists, and discussion requestId idempotency', async () => {
    const projectDir = makeTempDir('ensem-app-delstates-');
    const wtRoot = makeTempDir('ensem-app-delstates-wt-');
    writeFileSync(join(projectDir, 'README.md'), '# Delegation States\n');

    const store = openStore(':memory:');
    const workspace = new GitWorkspaceManager({ worktreesRoot: wtRoot });
    const twoModels = PROFILES.slice(0, 2);

    const runner = new FakeRunner({
      'gpt-codex': [
        { sessionId: 'c1', json: { proposal: 'Plan', risks: [], questionsForUser: [] } },
        { sessionId: 'c1', json: { verdict: 'approve', objections: [], questionsForUser: [] } },
        {
          onRun: (req) => writeFileSync(join(req.cwd, 'ok.js'), 'export const ok = 1;\n'),
          json: { summary: 'wrote ok.js', filesTouched: ['ok.js'], questionsForUser: [] },
        },
      ],
      'claude-opus': [
        { sessionId: 'm1', json: { draftPlan: 'Draft', mergedQuestions: [] } },
        { sessionId: 'm1', json: { plan: 'Final plan', dissent: [], questionsForUser: [] } },
        // First split attempt returns empty array -> triggers split_failed!
        { json: { requirements: [] } },
        // Second split attempt on resume succeeds
        {
          json: {
            requirements: [
              {
                title: 'Write ok.js',
                detail: 'Export ok',
                kind: 'code',
                acceptance: ['ok.js exists'],
                highRisk: false,
                targetFiles: [],
                relatedTests: [],
                constraints: [],
              },
            ],
          },
        },
        { json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'good' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } },
      ],
    });

    const app = new AppService({ store, runner, workspace, profiles: twoModels });
    try {
      const added = await app.addProject({
        dir: projectDir,
        name: 'del-states',
        allowedModels: ['claude-opus', 'gpt-codex'],
        mainModel: 'claude-opus',
        allowInit: true,
      });
      if (added.status !== 'created') throw new Error('expected created');
      const projectId = added.project.id;

      // 1. Discussion succeeds, empty split pauses with reason='split_failed' and keeps saved plan
      const splitPaused = await app.submitRequest({
        projectId,
        text: 'Create ok.js',
        requestId: 'disc-req-1',
      });
      expect(splitPaused.status).toBe('waiting_inbox');
      if (splitPaused.status !== 'waiting_inbox') throw new Error('expected waiting_inbox');
      expect(splitPaused.reason).toBe('split_failed');
      expect(splitPaused.pendingDelegation?.plan).toBe('Final plan');

      // 2. While pending delegation exists:
      // - retrying same requestId + same text returns pending_delegation_exists with sameRequest=true
      // - reusing same requestId with different text returns request_id_conflict
      // - submitting a new fast or discussion request returns pending_delegation_exists
      const sameRetry = await app.submitRequest({
        projectId,
        text: 'Create ok.js',
        requestId: 'disc-req-1',
      });
      expect(sameRetry).toMatchObject({
        status: 'pending_delegation_exists',
        mode: 'discussion',
        sameRequest: true,
      });

      const conflictRetry = await app.submitRequest({
        projectId,
        text: 'Different topic',
        requestId: 'disc-req-1',
      });
      expect(conflictRetry).toMatchObject({
        status: 'request_id_conflict',
        requestId: 'disc-req-1',
      });

      const blockedFast = await app.submitRequest({
        projectId,
        text: 'Fast while delegation pending',
        fast: true,
      });
      expect(blockedFast).toMatchObject({
        status: 'pending_delegation_exists',
        mode: 'fast',
      });

      // 3. Resume WITHOUT answering the split_failed inbox item returns reason='delegation_inbox'
      const prematureResume = await app.resumeProject({ projectId });
      expect(prematureResume.status).toBe('waiting_inbox');
      if (prematureResume.status !== 'waiting_inbox') throw new Error('expected waiting_inbox');
      expect(prematureResume.reason).toBe('delegation_inbox');
      expect(prematureResume.blockingItem?.id).toBe(splitPaused.pendingInbox[0]?.id);

      // 4. Answer 'retry' and resume -> splits from saved plan without re-running discussion and merges!
      app.answerInbox({ itemId: splitPaused.pendingInbox[0]!.id, answer: 'retry' });
      const resumed = await app.resumeProject({ projectId });
      expect(resumed.status).toBe('completed');

      // 5. Retrying submitRequest with 'disc-req-1' AFTER split already happened is idempotent (already_split)!
      const postSplitRetry = await app.submitRequest({
        projectId,
        text: 'Create ok.js',
        requestId: 'disc-req-1',
      });
      expect(postSplitRetry.status).toBe('completed');
      expect(store.listRequirements(projectId)).toHaveLength(1);

      // 6. P1-2: Tampering with text AFTER split (even though delegations row was deleted) MUST still return request_id_conflict!
      const postSplitTampered = await app.submitRequest({
        projectId,
        text: 'Malicious tampered topic after split',
        requestId: 'disc-req-1',
      });
      expect(postSplitTampered).toMatchObject({
        status: 'request_id_conflict',
        requestId: 'disc-req-1',
      });

      // 7. P1-2: Mixing fast=true with a discussion requestId MUST return request_id_conflict!
      const crossModeConflict = await app.submitRequest({
        projectId,
        text: 'Create ok.js',
        fast: true,
        requestId: 'disc-req-1',
      });
      expect(crossModeConflict).toMatchObject({
        status: 'request_id_conflict',
        requestId: 'disc-req-1',
      });

      // 8. P1-2: Empty/whitespace requestId is rejected cleanly with invalid_request_id
      const emptyReqId = await app.submitRequest({
        projectId,
        text: 'Valid text',
        requestId: '   ',
      });
      expect(emptyReqId).toEqual({ status: 'invalid_request_id' });

      // 9. P1-2: Replaying an already-completed requestId MUST NOT run a newly inserted pending requirement!
      const unrelatedReq = store.insertRequirement({
        id: 'unrelated-pending-req',
        projectId,
        title: 'Unrelated pending task',
        detail: 'Should stay pending on replay',
        kind: 'code',
        acceptance: ['stay pending'],
        highRisk: false,
        status: 'pending',
        ord: 2,
        merged: false,
      });
      const callsBeforeReplay = runner.calls.length;
      const replayCompleted = await app.submitRequest({
        projectId,
        text: 'Create ok.js',
        requestId: 'disc-req-1',
      });
      expect(replayCompleted.status).toBe('completed');
      expect(runner.calls.length).toBe(callsBeforeReplay);
      expect(store.getRequirement(unrelatedReq.id)?.status).toBe('pending');
    } finally {
      app.close();
      store.close();
    }
  });

  it('T2.0b-3.1 P1-1 & P1-4: cancels waiting runs on pauseProject/useProject/close without mutating paused worktree, and guards pre-activation & probe races', async () => {
    const dirA = makeTempDir('ensem-app-pauseA-');
    const dirB = makeTempDir('ensem-app-pauseB-');
    const outsideDir = makeTempDir('ensem-app-outside-');
    const wtRoot = makeTempDir('ensem-app-pause-wt-');
    writeFileSync(join(dirA, 'README.md'), '# Alpha\n');
    writeFileSync(join(dirB, 'README.md'), '# Beta\n');
    writeFileSync(join(outsideDir, 'secret.txt'), 'secret\n');

    const store = openStore(':memory:');
    const workspace = new GitWorkspaceManager({ worktreesRoot: wtRoot });
    const twoModels = PROFILES.slice(0, 2);

    let alphaWorktreePath = '';
    let probeHook: (() => void) | undefined;

    const runner = new FakeRunner({
      'gpt-codex': [
        // Round 1 on Alpha: writer creates an escaping symlink + draft file -> triggers pre_gate_escape approval wait!
        {
          onRun: (req) => {
            alphaWorktreePath = req.cwd;
            writeFileSync(join(req.cwd, 'draft.txt'), 'preserve-while-paused\n');
            symlinkSync(join(outsideDir, 'secret.txt'), join(req.cwd, 'escape-link'));
          },
          json: { summary: 'wrote draft + symlink', filesTouched: ['draft.txt', 'escape-link'], questionsForUser: [] },
        },
        // Round 2 on Alpha (after switching back and resuming post-refusal reset): clean write!
        {
          onRun: (req) => {
            writeFileSync(join(req.cwd, 'clean.js'), 'export const clean = true;\n');
          },
          json: { summary: 'wrote clean.js', filesTouched: ['clean.js'], questionsForUser: [] },
        },
      ],
      'claude-opus': [
        { json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'clean' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } },
      ],
    });

    const app = new AppService({
      store,
      runner,
      workspace,
      profiles: twoModels,
      execProbe: async () => {
        probeHook?.();
        return { ok: true, out: 'ok' };
      },
    });

    try {
      const addA = await app.addProject({
        dir: dirA,
        name: 'alpha',
        allowedModels: ['claude-opus', 'gpt-codex'],
        mainModel: 'claude-opus',
        allowInit: true,
      });
      const addB = await app.addProject({
        dir: dirB,
        name: 'beta',
        allowedModels: ['claude-opus', 'gpt-codex'],
        mainModel: 'claude-opus',
        allowInit: true,
      });
      if (addA.status !== 'created' || addB.status !== 'created') throw new Error('setup failed');
      const alphaId = addA.project.id;
      const betaId = addB.project.id;

      // Activate Alpha first
      app.useProject(alphaId);

      // 1. P1-4: Submitting invalid empty text or conflicting requestId to paused Beta MUST NOT pause active Alpha!
      const badSubmitOnB = await app.submitRequest({ projectId: betaId, text: '   ' });
      expect(badSubmitOnB.status).toBe('empty_request');
      expect(app.getProject(alphaId)?.status).toBe('active');
      expect(app.getProject(betaId)?.status).toBe('paused');

      // 2. P1-1: Run Alpha until it suspends on pre_gate_escape approval
      const approvalReady = new Promise<InboxItem>((res) => {
        const off = app.onInboxChange((it) => {
          if (it.projectId === alphaId && it.kind === 'approval' && it.status === 'pending') {
            off();
            res(it);
          }
        });
      });

      const alphaRunPromise = app.submitRequest({
        projectId: alphaId,
        text: 'Create feature',
        fast: true,
        requestId: 'alpha-req-1',
      });

      const ap = await approvalReady;
      expect(ap.id).toBeDefined();
      expect(app.inbox.waitingCount).toBe(1);

      // Switch active project to Beta! Alpha's waiting run MUST abort immediately with status='paused' and release its claim!
      expect(app.useProject(betaId)).toMatchObject({ ok: true });
      const alphaPausedRes = await alphaRunPromise;
      expect(alphaPausedRes.status).toBe('paused');
      expect(app.inbox.waitingCount).toBe(0);
      const alphaReqPaused = app.listRequirements(alphaId)[0]!;
      expect(alphaReqPaused.claimedBy).toBeUndefined();
      expect(alphaReqPaused.phase).toBe('awaiting_user');

      // Cross-project reuse of Alpha's requestId on Beta MUST be rejected without pausing Beta!
      const crossProjConflict = await app.submitRequest({
        projectId: betaId,
        text: 'Create feature',
        fast: true,
        requestId: 'alpha-req-1',
      });
      expect(crossProjConflict).toMatchObject({ status: 'request_id_conflict', requestId: 'alpha-req-1' });
      expect(app.getProject(betaId)?.status).toBe('active');

      // Answering Alpha's approval with 'no' WHILE Alpha is paused & Beta is active MUST NOT reset Alpha's worktree!
      const denyWhilePaused = app.answerInbox({ itemId: ap.id, answer: 'no' });
      expect(denyWhilePaused.ok).toBe(true);
      expect(existsSync(join(alphaWorktreePath, 'draft.txt'))).toBe(true);

      // 3. P1-4: If probe window sees concurrent pauseProject, resumeProject returns paused instead of executing!
      probeHook = () => {
        app.pauseProject(alphaId);
      };
      const pausedDuringProbe = await app.resumeProject({ projectId: alphaId, probeChannels: true });
      probeHook = undefined;
      expect(pausedDuringProbe.status).toBe('paused');
      // Still untouched because it paused before consuming refusal!
      expect(existsSync(join(alphaWorktreePath, 'draft.txt'))).toBe(true);

      // 4. Switch back to Alpha and resume cleanly (zero sticky #pausedProjects!) -> resets worktree, runs clean writer & merges!
      const resumedAlpha = await app.resumeProject({ projectId: alphaId });
      expect(resumedAlpha.status).toBe('completed');
      expect(git(dirA, 'show', 'ensem/work:clean.js')).toContain('clean = true');

      // 5. Empty project Beta resume returns status='idle' (not waiting_inbox), and target_branch_not_found is structured!
      const idleBeta = await app.resumeProject({ projectId: betaId });
      expect(idleBeta.status).toBe('idle');

      const missingBranch = await app.deliver({
        projectId: alphaId,
        targetBranch: 'nonexistent-release-branch',
      });
      expect(missingBranch.status).toBe('target_branch_not_found');

      // 6. Cross-project getReports isolation & probe recovery
      const betaReports = app.getReports({ projectId: betaId, requirementId: alphaReqPaused.id });
      expect(betaReports).toMatchObject({ ok: true, entries: [] });
    } finally {
      app.close();
      store.close();
    }
  });

  it('guards concurrent fast/discussion submissions, supports requestId idempotency, and handles CAS delivery + reports + probe', async () => {
    const projectDir = makeTempDir('ensem-app-idem-');
    const wtRoot = makeTempDir('ensem-app-idem-wt-');
    writeFileSync(join(projectDir, 'README.md'), '# Idempotency & Delivery\n');

    const store = openStore(':memory:');
    const workspace = new GitWorkspaceManager({ worktreesRoot: wtRoot });

    let enterWriter!: () => void;
    const writerEntered = new Promise<void>((r) => {
      enterWriter = r;
    });
    let releaseWriter!: () => void;
    const writerGate = new Promise<void>((r) => {
      releaseWriter = r;
    });

    const runner = new FakeRunner({
      'gpt-codex': [
        {
          onRun: async (req) => {
            enterWriter();
            await writerGate;
            writeFileSync(join(req.cwd, 'idem.js'), 'export const idem = true;\n');
          },
          costUsd: 0.05,
          json: { summary: 'wrote idem.js', filesTouched: ['idem.js'], questionsForUser: [] },
        },
      ],
      'claude-opus': [{ costUsd: 0.02, json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'clean' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
    });

    const availability = new Availability();
    const probeOverrides = { claudeOk: false };
    const app = new AppService({
      store,
      runner,
      workspace,
      availability,
      profiles: [
        ...PROFILES,
        {
          id: 'claude-native',
          channel: 'claude',
          model: 'claude-opus-4-6',
          strengths: ['design'],
          costTier: 3,
          speedTier: 2,
        },
        {
          id: 'deepseek-chat',
          channel: 'dsh',
          model: 'deepseek-v3',
          strengths: ['chore'],
          costTier: 1,
          speedTier: 1,
        },
      ],
      execProbe: async (spec) => {
        if (spec.cmd === 'claude') {
          return probeOverrides.claudeOk
            ? { ok: true, out: '{"loggedIn": true}' }
            : { ok: true, out: '{"loggedIn": false}' };
        }
        if (spec.cmd === 'dsh') return { ok: false, out: 'ENOENT' };
        return { ok: true, out: 'ok' };
      },
    });

    try {
      const added = await app.addProject({
        dir: projectDir,
        name: 'idem-proj',
        allowedModels: ['claude-opus', 'gpt-codex', 'gemini-pro'],
        mainModel: 'claude-opus',
        allowInit: true,
      });
      if (added.status !== 'created') throw new Error('expected created');
      const projectId = added.project.id;

      // 1. Start fast request with requestId='req-1'; while writer is active, competing fast & normal requests return busy!
      const run1Promise = app.submitRequest({
        projectId,
        text: 'Create idem.js',
        fast: true,
        requestId: 'req-1',
      });
      await writerEntered;

      const competingFast = await app.submitRequest({
        projectId,
        text: 'Competing fast task',
        fast: true,
      });
      expect(competingFast).toMatchObject({ status: 'busy', reason: 'active_requirement' });

      const duplicateInFlightFast = await app.submitRequest({
        projectId,
        text: 'Create idem.js',
        fast: true,
        requestId: 'req-1',
      });
      expect(duplicateInFlightFast).toMatchObject({
        status: 'busy',
        reason: 'active_requirement',
        sameRequest: true,
      });

      const competingDisc = await app.submitRequest({
        projectId,
        text: 'Competing discussion task',
      });
      expect(competingDisc).toMatchObject({ status: 'busy', reason: 'active_requirement' });

      releaseWriter();
      const res1 = await run1Promise;
      expect(res1.status).toBe('completed');
      expect(store.listRequirements(projectId)).toHaveLength(1);

      // 2. Retrying same requestId + same text is idempotent (creates 0 new requirements and 0 new calls);
      // reusing same requestId with different text returns request_id_conflict!
      const retrySame = await app.submitRequest({
        projectId,
        text: 'Create idem.js',
        fast: true,
        requestId: 'req-1',
      });
      expect(retrySame.status).toBe('completed');
      expect(store.listRequirements(projectId)).toHaveLength(1);

      const retryConflict = await app.submitRequest({
        projectId,
        text: 'Different payload on same key',
        fast: true,
        requestId: 'req-1',
      });
      expect(retryConflict).toEqual({
        status: 'request_id_conflict',
        project: expect.objectContaining({ id: projectId }),
        requestId: 'req-1',
      });

      // 3. Reports & injectable channel probing
      const reports = app.getReports({ projectId });
      expect(reports.ok).toBe(true);
      if (!reports.ok) throw new Error('expected reports ok');
      expect(reports.entries).toHaveLength(1);
      expect(reports.entries[0]?.report.totalCalls).toBe(2);
      expect(reports.entries[0]?.report.costUsd).toBeCloseTo(0.07, 5);

      const models = await app.listModels({ probe: true });
      expect(models.find((m) => m.profile.id === 'claude-native')?.status).toEqual({
        up: false,
        reason: 'not_logged_in',
      });
      expect(models.find((m) => m.profile.id === 'deepseek-chat')?.status).toEqual({
        up: false,
        reason: 'not_installed',
      });
      expect(models.find((m) => m.profile.id === 'gpt-codex')?.status).toEqual({ up: true });

      // P2-2: When claude logs in, subsequent probe clears not_logged_in while preserving rate_limited cooldowns!
      availability.markDown('gpt-codex', 'rate_limited', Date.now() + 60_000);
      probeOverrides.claudeOk = true;
      const modelsRecovered = await app.listModels({ probe: true });
      expect(modelsRecovered.find((m) => m.profile.id === 'claude-native')?.status).toEqual({
        up: true,
      });
      expect(modelsRecovered.find((m) => m.profile.id === 'gpt-codex')?.status).toMatchObject({
        up: false,
        reason: 'rate_limited',
      });

      // 4. Two-phase CAS delivery: stale expectedWorkSha is rejected; fresh workSha delivers cleanly
      const approval = await app.requestDeliveryApproval({ projectId });
      expect(approval.status).toBe('approval_requested');
      if (approval.status !== 'approval_requested') throw new Error('expected approval');
      app.answerInbox({ itemId: approval.inboxItem.id, answer: true });
      git(projectDir, 'commit', '--allow-empty', '-m', 'move target');
      const movedApproval = await app.deliver({
        projectId,
        approvalItemId: approval.inboxItem.id,
        requireApproval: true,
      });
      expect(movedApproval.status).toBe('approval_required');

      const prep = await app.prepareDelivery({ projectId });
      expect(prep.status).toBe('ready');
      if (prep.status !== 'ready') throw new Error('expected ready');
      expect(prep.targetBranch).toBe('main');

      const staleDeliver = await app.deliver({
        projectId,
        targetBranch: 'main',
        expectedWorkSha: '0000000000000000000000000000000000000000',
      });
      expect(staleDeliver.status).toBe('conflict_or_moved');
      expect(existsSync(join(projectDir, 'idem.js'))).toBe(false);

      const okDeliver = await app.deliver({
        projectId,
        targetBranch: prep.targetBranch,
        expectedWorkSha: prep.workSha,
      });
      expect(okDeliver.status).toBe('delivered');
      expect(readFileSync(join(projectDir, 'idem.js'), 'utf8')).toContain('idem = true');
      expect(() =>
        git(projectDir, 'merge-base', '--is-ancestor', prep.workSha, 'main'),
      ).not.toThrow();
      expect(store.listEvents(projectId).find(event => event.type === 'delivery.delivered')?.payload)
        .toMatchObject({ targetBranch: 'main', workSha: prep.workSha });

      // 已全部合入时不再生成审批单，也不会重复写入审计事件
      const pendingBefore = store.listInboxItems(projectId, 'pending').length;
      const deliveredAgain = await app.requestDeliveryApproval({ projectId });
      expect(deliveredAgain.status).toBe('already_integrated');
      expect(store.listInboxItems(projectId, 'pending')).toHaveLength(pendingBefore);
      expect(store.listEvents(projectId).filter(event => event.type === 'delivery.delivered')).toHaveLength(1);
    } finally {
      app.close();
      store.close();
    }
  });

  it('marks merged requirements delivered only after a successful delivery', () => {
    const store = openStore(':memory:');
    store.insertProject({ id: 'p', name: 'P', dir: '/tmp/ensem-delivered', status: 'active',
      mainModel: PROFILES[0]!.id, allowedModels: [PROFILES[0]!.id], config: { callBudget: 3 } });
    store.insertRequirement({
      id: 'r-delivered', projectId: 'p', title: 'Delivered later', detail: 'd', kind: 'code',
      acceptance: ['a'], status: 'done', phase: 'done', ord: 1, merged: true,
    });
    const app = new AppService({ store, workspace: new GitWorkspaceManager(), runner: new FakeRunner({}), profiles: PROFILES });
    try {
      expect(app.listRequirements('p')[0]?.delivered).toBeUndefined();
      store.insertEvent({ id: 'evt-delivered', projectId: 'p', type: 'delivery.delivered',
        payload: { targetBranch: 'main', requirementIds: ['r-delivered'] }, createdAt: 2 });
      expect(app.listRequirements('p')[0]?.delivered).toBe(true);
    } finally {
      app.close();
      store.close();
    }
  });

  it('enforces strict 5-layer DAG import whitelists across answer, transitions, store, app, and cli', () => {
    const extractImports = (filePath: string): string[] => {
      const src = readFileSync(filePath, 'utf8');
      const specs: string[] = [];
      for (const m of src.matchAll(/(?:import|export)\s+(?:type\s+)?(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g)) {
        if (m[1]) specs.push(m[1]);
      }
      return specs;
    };

    const srcRoot = resolve(import.meta.dirname, '..');

    // Layer 1: answer.ts -> only @ensem/shared
    expect(extractImports(join(srcRoot, 'answer.ts')).every((s) => s === '@ensem/shared')).toBe(true);

    // Layer 2: transitions.ts -> zero node:* I/O, only @ensem/shared, ../answer.ts, and type-only ../store/repos.ts
    const transitionsImports = extractImports(join(srcRoot, 'orchestrator/transitions.ts'));
    expect(
      transitionsImports.every(
        (s) => s === '@ensem/shared' || s === '../answer.ts' || s === '../store/repos.ts',
      ),
    ).toBe(true);

    // Layer 3: store/*.ts -> only node:*, @ensem/shared, ./db.ts, ./repos.ts, ../answer.ts
    for (const f of readdirSync(join(srcRoot, 'store')).filter((n) => n.endsWith('.ts') && !n.endsWith('.test.ts'))) {
      const imps = extractImports(join(srcRoot, 'store', f));
      for (const imp of imps) {
        expect(
          imp.startsWith('node:') ||
            imp === '@ensem/shared' ||
            imp.startsWith('./') ||
            imp === '../answer.ts',
          `Unexpected import "${imp}" in store/${f}`,
        ).toBe(true);
      }
    }

    // Layer 4: app/*.ts -> never imports ../cli/* or runGitRaw
    for (const f of readdirSync(join(srcRoot, 'app')).filter((n) => n.endsWith('.ts') && !n.endsWith('.test.ts'))) {
      const full = join(srcRoot, 'app', f);
      const imps = extractImports(full);
      for (const imp of imps) {
        expect(imp.startsWith('../cli/'), `Forbidden CLI import "${imp}" in app/${f}`).toBe(false);
      }
      expect(readFileSync(full, 'utf8')).not.toContain('runGitRaw');
    }

    // Layer 5: cli/cli.ts & cli/chat-cmd.ts -> ONLY import ../app/index.ts (or ./chat-cmd.ts)!
    for (const cliFile of ['cli/cli.ts', 'cli/chat-cmd.ts']) {
      const cliImports = extractImports(join(srcRoot, cliFile));
      expect(
        cliImports.every((s) => s === '../app/index.ts' || s === './chat-cmd.ts'),
        `Forbidden import in ${cliFile}: ${cliImports.join(', ')}`,
      ).toBe(true);
    }

    // T2.0c-2: Zero circular imports across all core/src/**/*.ts production files + max 1,200 lines per file!
    const collectProdFiles = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          out.push(...collectProdFiles(full));
        } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
          out.push(full);
        }
      }
      return out;
    };
    const prodFiles = collectProdFiles(srcRoot);
    const graph = new Map<string, string[]>();
    for (const file of prodFiles) {
      const lines = readFileSync(file, 'utf8').split('\n').length;
      expect(lines, `File too large (${lines} lines): ${file}`).toBeLessThanOrEqual(1_200);
      const deps: string[] = [];
      for (const spec of extractImports(file)) {
        if (spec.startsWith('.')) {
          deps.push(resolve(file, '..', spec));
        }
      }
      graph.set(file, deps);
    }
    const state = new Map<string, 'visiting' | 'done'>();
    const visit = (node: string, stack: string[]) => {
      const st = state.get(node);
      if (st === 'done') return;
      if (st === 'visiting') {
        throw new Error(`Circular dependency detected: ${[...stack, node].join(' -> ')}`);
      }
      state.set(node, 'visiting');
      for (const next of graph.get(node) ?? []) {
        if (graph.has(next)) visit(next, [...stack, node]);
      }
      state.set(node, 'done');
    };
    for (const file of prodFiles) {
      visit(file, []);
    }

    // T3.1: @ensem/app anti-monolith & package boundary guard
    const appRoot = resolve(srcRoot, '../../app');
    const appSrcRoot = join(appRoot, 'src');
    const appElectronRoot = join(appRoot, 'electron');
    for (const requiredSubdir of ['design', 'rpc', 'shell', 'chat', 'board', 'projects']) {
      expect(
        existsSync(join(appSrcRoot, requiredSubdir)),
        `Missing modular app/src/${requiredSubdir} directory`,
      ).toBe(true);
    }
    const collectAppFiles = (dir: string, includeTests: boolean): string[] => {
      if (!existsSync(dir)) return [];
      const out: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          out.push(...collectAppFiles(full, includeTests));
        } else if (/\.(?:ts|tsx|css)$/.test(entry.name)) {
          const isTest = /\.test\.(?:ts|tsx)$/.test(entry.name);
          if (includeTests || !isTest) out.push(full);
        }
      }
      return out;
    };
    for (const file of [
      ...collectAppFiles(appSrcRoot, true),
      ...collectAppFiles(appElectronRoot, true),
    ]) {
      const imps = extractImports(file);
      for (const imp of imps) {
        expect(
          imp === '@ensem/core' || imp.startsWith('@ensem/core/') || imp.includes('/core/src/'),
          `Forbidden @ensem/core import "${imp}" in ${file}`,
        ).toBe(false);
        expect(
          imp === 'node:sqlite',
          `Forbidden SQLite access in thin Electron/UI file ${file}`,
        ).toBe(false);
      }
    }
    for (const file of [
      ...collectAppFiles(appSrcRoot, false),
      ...collectAppFiles(appElectronRoot, false),
    ]) {
      const lines = readFileSync(file, 'utf8').split('\n').length;
      expect(lines, `App file exceeds 600-line budget (${lines}): ${file}`).toBeLessThanOrEqual(
        600,
      );
      if (file.startsWith(appSrcRoot) && /\.(?:ts|tsx)$/.test(file)) {
        for (const imp of extractImports(file)) {
          expect(
            imp.startsWith('node:') || imp === 'electron',
            `Renderer production file ${file} must not import "${imp}"`,
          ).toBe(false);
        }
      }
    }
  });

  it('T2.0b-3.2: prevents writer-pause deadlock, handles same-tick pause->resume & probe-window project switches, pushes phase transitions, isolates throwing input.onProgress, and covers close() while waiting', async () => {
    const dirA = makeTempDir('ensem-app-32A-');
    const dirB = makeTempDir('ensem-app-32B-');
    const dirC = makeTempDir('ensem-app-32C-');
    const wtRoot = makeTempDir('ensem-app-32-wt-');
    writeFileSync(join(dirA, 'README.md'), '# Alpha 3.2\n');
    writeFileSync(join(dirB, 'README.md'), '# Beta 3.2\n');
    writeFileSync(join(dirC, 'README.md'), '# Gamma 3.2\n');

    const store = openStore(':memory:');
    const workspace = new GitWorkspaceManager({ worktreesRoot: wtRoot });
    const threeModels = PROFILES.slice(0, 3);

    let notifyWriter1Started!: () => void;
    const writer1Started = new Promise<void>((r) => {
      notifyWriter1Started = r;
    });
    let releaseWriter1!: () => void;
    const writer1Gate = new Promise<void>((r) => {
      releaseWriter1 = r;
    });

    let notifyProbeBStarted!: () => void;
    const probeBStarted = new Promise<void>((r) => {
      notifyProbeBStarted = r;
    });
    let releaseProbeB!: () => void;
    const probeBGate = new Promise<void>((r) => {
      releaseProbeB = r;
    });
    let holdNextProbe = false;

    const criticCalls: string[] = [];

    const runner = new FakeRunner({
      'claude-opus': [
        // 1. Discussion draft step on Alpha -> merges & asks a question!
        {
          sessionId: 'm1',
          json: {
            draftPlan: 'Draft plan needing answer',
            mergedQuestions: ['Which filename for Alpha?'],
          },
        },
        // 2. Discussion finalize step after same-tick pause -> answer -> resumeProject(strictCritic: true)
        {
          sessionId: 'm1',
          json: {
            plan: 'Create alpha.js',
            dissent: [],
            questionsForUser: [],
          },
        },
        // 3. Split into 1 requirement
        {
          json: {
            requirements: [
              {
                title: 'Write alpha.js',
                detail: 'Write export const alpha = 42',
                kind: 'code',
                acceptance: ['alpha.js exists'],
                highRisk: false,
                targetFiles: [],
                relatedTests: [],
                constraints: [],
              },
            ],
          },
        },
        // 4. Reviewer passes on Alpha after resume!
        {
          json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'good' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] },
        },
      ],
      'gpt-codex': [
        // Discussion participant propose & review steps
        { sessionId: 'c1', json: { proposal: 'Ask user first', risks: [], questionsForUser: [] } },
        { sessionId: 'c1', json: { verdict: 'approve', objections: [], questionsForUser: [] } },
        // Writer run 1 on Alpha: paused WHILE writer is mid-flight (0 tag/escape changes!)
        {
          onRun: async (req) => {
            notifyWriter1Started();
            await writer1Gate;
            writeFileSync(join(req.cwd, 'alpha.js'), 'export const alpha = 42;\n');
          },
          json: { summary: 'wrote alpha.js', filesTouched: ['alpha.js'], questionsForUser: [] },
        },
        // Writer run 2 on Alpha: handles interruptNote appended while writer 1 was running
        {
          json: { summary: 'applied minimal note', filesTouched: ['alpha.js'], questionsForUser: [] },
        },
      ],
      'gemini-pro': [
        // Discussion participant propose & review steps
        { sessionId: 'g1', json: { proposal: 'Agree', risks: [], questionsForUser: [] } },
        { sessionId: 'g1', json: { verdict: 'approve', objections: [], questionsForUser: [] } },
        // Critic on Alpha (MUST run because strictCritic: true persisted across second pause!)
        {
          onRun: () => {
            criticCalls.push('gemini-pro');
          },
          json: { objections: [], nonBlockingNotes: [] },
        },
      ],
    });

    const app = new AppService({
      store,
      runner,
      workspace,
      profiles: threeModels,
      execProbe: async () => {
        if (holdNextProbe) {
          holdNextProbe = false;
          notifyProbeBStarted();
          await probeBGate;
        }
        return { ok: true, out: 'ok' };
      },
    });

    const reqEvents: Array<{ id: string; status: string; phase: string }> = [];
    app.onRequirementChange((r) => {
      reqEvents.push({ id: r.id, status: r.status, phase: r.phase });
    });
    const globalProgress: string[] = [];
    app.onProgress((ev) => {
      globalProgress.push(`${ev.projectId}:${ev.message}`);
    });

    try {
      const addA = await app.addProject({
        dir: dirA,
        name: 'alpha-32',
        allowedModels: ['claude-opus', 'gpt-codex', 'gemini-pro'],
        mainModel: 'claude-opus',
        allowInit: true,
      });
      const addB = await app.addProject({
        dir: dirB,
        name: 'beta-32',
        allowedModels: ['claude-opus', 'gpt-codex', 'gemini-pro'],
        mainModel: 'claude-opus',
        allowInit: true,
      });
      const addC = await app.addProject({
        dir: dirC,
        name: 'gamma-32',
        allowedModels: ['claude-opus', 'gpt-codex', 'gemini-pro'],
        mainModel: 'claude-opus',
        allowInit: true,
      });
      if (addA.status !== 'created' || addB.status !== 'created' || addC.status !== 'created') {
        throw new Error('setup failed');
      }
      const alphaId = addA.project.id;
      const betaId = addB.project.id;
      const gammaId = addC.project.id;
      app.useProject(alphaId);

      // 1. Start normal discussion on Alpha with a THROWING input.onProgress callback; wait until askWithItem parks!
      const questionReady = new Promise<InboxItem>((res) => {
        const off = app.onInboxChange((it) => {
          if (it.projectId === alphaId && it.kind === 'question' && it.status === 'pending') {
            off();
            res(it);
          }
        });
      });

      const discPromise = app.submitRequest({
        projectId: alphaId,
        text: 'Build alpha module',
        requestId: 'alpha-disc-32',
        onProgress: () => {
          throw new Error('simulated disconnected RPC client progress callback');
        },
      });

      const qItem = await questionReady;
      expect(app.getDelegation(alphaId)?.id).toBe('alpha-disc-32');
      expect(app.inbox.waitingCount).toBe(1);

      // 2. Same-tick pipelined RPC: pauseProject(alpha) -> answerInbox -> resumeProject(alpha, { strictCritic: true })!
      // Then pause a SECOND time while writer1 is mid-execution (reproducing New P1-1 writer-pause deadlock)!
      expect(app.pauseProject(alphaId)).toBe(true);
      expect(app.inbox.waitingCount).toBe(0);
      expect(app.answerInbox({ itemId: qItem.id, answer: 'alpha.js' }).ok).toBe(true);
      const resume1Promise = app.resumeProject({
        projectId: alphaId,
        strictCritic: true,
        onProgress: () => {
          throw new Error('throwing resume progress callback');
        },
      });

      expect((await discPromise).status).toBe('paused');

      // Wait until writer1 is actively running in its worktree, then pause Alpha BEFORE writer1 returns!
      await writer1Started;
      const alphaReqDuringWrite = app.listRequirements(alphaId)[0]!;
      expect(app.getRequirement(alphaReqDuringWrite.id)?.strictCritic).toBe(true);
      expect(app.interruptRequirement(alphaReqDuringWrite.id, '   ')).toBe(false);
      expect(app.interruptRequirement(alphaReqDuringWrite.id, 'Keep code minimal')).toBe(true);

      // Pause Alpha while writer1 is running (0 tags / 0 escapes)!
      expect(app.pauseProject(alphaId)).toBe(true);
      releaseWriter1();

      const resume1Res = await resume1Promise;
      expect(resume1Res.status).toBe('paused');

      // Crucial P1-1 assertion: requirement MUST be released as 'pending' (NOT deadlocked 'blocked' with empty inbox)!
      const pausedAfterWrite = app.getRequirement(alphaReqDuringWrite.id)!;
      expect(pausedAfterWrite.status).toBe('pending');
      expect(pausedAfterWrite.phase).toBe('escape_check');
      expect(pausedAfterWrite.claimedBy).toBeUndefined();
      expect(pausedAfterWrite.strictCritic).toBe(true);
      expect(app.listInbox({ projectId: alphaId, status: 'pending' })).toMatchObject({
        ok: true,
        items: [],
      });

      // 3. Resume Alpha a second time WITHOUT passing strictCritic:
      //    - MUST NOT deadlock!
      //    - MUST preserve strictCritic: true on the requirement and invoke gemini-pro critic!
      //    - MUST emit intermediate phase transitions via onRequirementChange!
      const resume2Res = await app.resumeProject({ projectId: alphaId });
      expect(resume2Res.status).toBe('completed');
      expect(criticCalls).toEqual(['gemini-pro']);
      expect(git(dirA, 'show', 'ensem/work:alpha.js')).toContain('alpha = 42');
      expect(globalProgress.length).toBeGreaterThan(0);

      const alphaPhases = reqEvents
        .filter((e) => e.id === alphaReqDuringWrite.id)
        .map((e) => `${e.status}:${e.phase}`);
      expect(alphaPhases).toContain('running:gating');
      expect(alphaPhases).toContain('running:reviewing');
      expect(alphaPhases).toContain('running:critic');
      expect(alphaPhases).toContain('done:done');

      const callsRes = app.listRequirementCalls(alphaReqDuringWrite.id);
      expect(callsRes.ok).toBe(true);
      if (callsRes.ok) {
        expect(callsRes.calls.map((c) => c.role)).toEqual(['writer', 'writer', 'reviewer', 'critic']);
      }
      expect(app.listRequirementCalls('missing-req')).toEqual({
        ok: false,
        reason: 'not_found',
        requirementId: 'missing-req',
      });
      // Interrupting an already merged/done requirement returns false
      expect(app.interruptRequirement(alphaReqDuringWrite.id, 'Too late')).toBe(false);

      // 4. New P2-2: Beta enters async probeChannels window while paused; user switches to Gamma via useProject(gammaId).
      //    Beta MUST be aborted and return status='paused' without stealing active status from Gamma!
      holdNextProbe = true;
      const betaProbePromise = app.submitRequest({
        projectId: betaId,
        text: 'Beta probe race',
        fast: true,
        probeChannels: true,
      });
      await probeBStarted;
      expect(app.getProject(betaId)?.status).toBe('paused');

      expect(app.useProject(gammaId)).toMatchObject({ ok: true });
      expect(app.getProject(gammaId)?.status).toBe('active');
      releaseProbeB();

      const betaProbeRes = await betaProbePromise;
      expect(betaProbeRes.status).toBe('paused');
      expect(app.getProject(gammaId)?.status).toBe('active');
      expect(app.getProject(betaId)?.status).toBe('paused');
      expect(app.listRequirements(betaId)).toHaveLength(0);

      // 5. Calling app.close() while parked waiting on inbox settles pending submitRequest immediately as status='paused'!
      const closeRunner = new FakeRunner({
        'claude-opus': [
          {
            json: {
              draftPlan: 'Draft',
              mergedQuestions: ['Question before daemon shutdown?'],
            },
          },
        ],
        'gpt-codex': [{ json: { proposal: 'ok', risks: [], questionsForUser: [] } }],
        'gemini-pro': [{ json: { proposal: 'ok', risks: [], questionsForUser: [] } }],
      });
      const app2 = new AppService({
        store,
        runner: closeRunner,
        workspace,
        profiles: threeModels,
      });
      const closeQuestionReady = new Promise<InboxItem>((res) => {
        const off = app2.onInboxChange((it) => {
          if (it.projectId === gammaId && it.kind === 'question' && it.status === 'pending') {
            off();
            res(it);
          }
        });
      });
      const gammaWaitingRun = app2.submitRequest({
        projectId: gammaId,
        text: 'Shutdown test',
      });
      await closeQuestionReady;
      app2.close();
      const gammaShutdownRes = await gammaWaitingRun;
      expect(gammaShutdownRes.status).toBe('paused');
      expect(app2.getDelegation(gammaId)?.ownerId).toBeUndefined();
    } finally {
      app.close();
      store.close();
    }
  });

  it('T2.0c-1: supports non-blocking dispatchRequest/dispatchResume + autoResume, binary-only probe safety + TTL cache, merged worktree cleanup, switch main failover, and incomplete requestId mutex', async () => {
    const dirA = makeTempDir('ensem-c1-A-');
    const dirB = makeTempDir('ensem-c1-B-');
    const wtRoot = makeTempDir('ensem-c1-wt-');
    writeFileSync(join(dirA, 'README.md'), '# C1 Alpha\n');
    writeFileSync(join(dirB, 'README.md'), '# C1 Beta\n');

    const store = openStore(':memory:');
    const workspace = new GitWorkspaceManager({ worktreesRoot: wtRoot });
    const availability = new Availability();
    const profiles: ModelProfile[] = [
      {
        id: 'claude-opus',
        channel: 'agy',
        model: 'claude-opus-4-6-high',
        strengths: ['design', 'review'],
        costTier: 3,
        speedTier: 2,
      },
      {
        id: 'gpt-codex',
        channel: 'codex',
        model: 'gpt-5.3-codex',
        strengths: ['code'],
        costTier: 2,
        speedTier: 2,
      },
      {
        id: 'deepseek-flash',
        channel: 'dsh',
        model: 'gateway/deepseek/deepseek-flash',
        strengths: ['chore', 'code'],
        costTier: 1,
        speedTier: 3,
      },
    ];

    let probeCalls = 0;
    let dshInstalled = false;
    let unblockWriter!: () => void;
    const writerGate = new Promise<void>((r) => {
      unblockWriter = r;
    });

    const runner = new FakeRunner({
      // Main switch decision fails with rate_limited on claude-opus -> fails over to gpt-codex REDO!
      'claude-opus': [
        { error: 'rate_limited', retryAfterMs: 45_000 },
        { json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'clean' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } },
      ],
      'deepseek-flash': [
        // 3 rejections on r-switch to trigger writer switch -> main failover
        {
          onRun: async (req) => {
            await writerGate;
            writeFileSync(join(req.cwd, 'bad.js'), 'broken1\n');
          },
          json: { summary: 'try 1', filesTouched: ['bad.js'], questionsForUser: [] },
        },
        { json: { summary: 'try 2', filesTouched: ['bad.js'], questionsForUser: [] } },
        { json: { summary: 'try 3', filesTouched: ['bad.js'], questionsForUser: [] } },
      ],
      'gpt-codex': [
        // Backup main model decides REDO when claude-opus is rate-limited!
        { json: { decision: 'REDO', reason: 'Start clean after 3 gate failures' } },
        // Then gpt-codex writes clean implementation
        {
          onRun: (req) => {
            writeFileSync(join(req.cwd, 'good.js'), 'export const good = true;\n');
          },
          json: { summary: 'wrote good.js', filesTouched: ['good.js'], questionsForUser: [] },
        },
      ],
    });

    const app = new AppService({
      store,
      runner,
      workspace,
      availability,
      profiles,
      probeChannels: true,
      probeCacheTtlMs: 60_000,
      execProbe: async (spec) => {
        probeCalls += 1;
        if (spec.cmd === 'dsh') {
          return dshInstalled ? { ok: true, out: '0.1.0' } : { ok: false, out: 'ENOENT' };
        }
        return { ok: true, out: 'ok' };
      },
    });

    try {
      const addA = await app.addProject({
        dir: dirA,
        name: 'c1-a',
        allowedModels: ['claude-opus', 'gpt-codex', 'deepseek-flash'],
        mainModel: 'claude-opus',
        checkCommand: 'test -f good.js',
        callBudget: 5,
        allowInit: true,
      });
      const addB = await app.addProject({
        dir: dirB,
        name: 'c1-b',
        allowedModels: ['claude-opus', 'gpt-codex', 'deepseek-flash'],
        mainModel: 'claude-opus',
        allowInit: true,
      });
      if (addA.status !== 'created' || addB.status !== 'created') throw new Error('setup failed');
      const pidA = addA.project.id;
      const pidB = addB.project.id;

      // 1. Binary-only probe (dsh) clears not_installed without clearing runtime not_logged_in; auth_verified probe (agy /usage) clears not_logged_in on success!
      await app.listModels({ probe: true });
      expect(availability.statusOf('deepseek-flash')).toEqual({ up: false, reason: 'not_installed' });
      dshInstalled = true;
      availability.markDown('deepseek-flash', 'not_logged_in'); // runtime discovered auth missing on binary_only dsh
      availability.markDown('claude-opus', 'not_logged_in'); // runtime discovered auth missing on auth_verified agy
      await app.listModels({ probe: true });
      expect(availability.statusOf('deepseek-flash')).toEqual({ up: false, reason: 'not_logged_in' });
      expect(availability.statusOf('claude-opus')).toEqual({ up: true });
      availability.clear('deepseek-flash');

      // 2. Non-blocking dispatchRequest returns accepted immediately while writerGate is still held!
      const probeCallsBeforeDispatch = probeCalls;
      const dispatched = await app.dispatchRequest({
        projectId: pidA,
        text: 'Implement good.js',
        fast: true,
        requestId: 'c1-fast-1',
      });
      expect(dispatched.accepted).toBe(true);
      if (!dispatched.accepted) throw new Error('expected accepted');
      // Cached probe from listModels within 60s TTL avoided spawning 3 new probe subprocesses!
      expect(probeCalls).toBe(probeCallsBeforeDispatch);
      expect(dispatched.createdRequirements).toHaveLength(1);

      // 3. P3-1: While pidA has incomplete req 'c1-fast-1', if pidA is paused and has a pending delegation,
      //    replaying 'c1-fast-1' MUST NOT bypass delegation mutex or steal active status from pidB!
      unblockWriter();
      // Wait for budget=4 exhaustion right before writer-switch / codex finish
      const firstOutcome = await dispatched.completion;
      expect(firstOutcome.status).toBe('waiting_inbox');
      // Main claude-opus failed with 429 during writer switch -> marked rate_limited AND failed over to gpt-codex REDO!
      expect(availability.statusOf('claude-opus')).toMatchObject({
        up: false,
        reason: 'rate_limited',
      });
      availability.clear('claude-opus');

      // Answer budget escalation with autoResume: true -> automatically resumes in background to completion!
      const pendingBudget = app.inbox.list(pidA, 'pending')[0]!;
      const ansRes = await app.answerInbox({
        itemId: pendingBudget.id,
        answer: '+5',
        autoResume: true,
      });
      expect(ansRes.ok).toBe(true);
      if (!ansRes.ok || !ansRes.resumed?.accepted) throw new Error('expected autoResume dispatch');
      const finalOutcome = await ansRes.resumed.completion;
      expect(finalOutcome.status).toBe('completed');
      expect(git(dirA, 'show', 'ensem/work:good.js')).toContain('good = true');

      // 4. Merged crash-recovery shortcut in Orchestrator cleans up leftover external worktree!
      const doneReq = app.listRequirements(pidA)[0]!;
      const leftoverWs = await workspace.createWorkspace(dirA, doneReq.id, { projectId: pidA });
      git(leftoverWs.path, 'reset', '-q', '--hard', doneReq.criticApprovedCommit!);
      expect(existsSync(leftoverWs.path)).toBe(true);
      // Simulate pre-DB-commit crash state where Git ref is already merged in ensem/work but DB still says running
      store.updateRequirement(doneReq.id, {
        status: 'running',
        phase: 'publishing',
        merged: false,
      });
      const recoverRes = await app.resumeProject({ projectId: pidA });
      expect(recoverRes.status).toBe('completed');
      expect(existsSync(leftoverWs.path)).toBe(false);

      // 5. Incomplete requestId replay mutex check (P3-1):
      store.enqueueFastRequirement(pidB, {
        id: 'b-req-1',
        requestId: 'b-fast-key',
        title: 'Incomplete fast task',
        detail: 'Incomplete fast task',
        activateIfPaused: true,
      });
      store.putDelegation(pidB, {
        id: 'b-del-other',
        topic: 'New pending delegation',
        strictCritic: false,
      });
      app.useProject(pidA); // pidA is active, pidB is paused
      const replayBlocked = await app.submitRequest({
        projectId: pidB,
        text: 'Incomplete fast task',
        fast: true,
        requestId: 'b-fast-key',
      });
      expect(replayBlocked.status).toBe('pending_delegation_exists');
      // pidA MUST still be active (pidB did not prematurely steal active status)!
      expect(app.getProject(pidA)?.status).toBe('active');
    } finally {
      app.close();
      store.close();
    }
  });

  it('T2.0c-4: updates all channel profiles on probe, supports explicit auth reset on binary_only channels, enforces single-flight dispatchResume/autoResume, and handles close() during probe cleanly', async () => {
    const dirA = makeTempDir('ensem-c4-app-a-');
    const dirB = makeTempDir('ensem-c4-app-b-');
    const wtRoot = makeTempDir('ensem-c4-app-wt-');
    writeFileSync(join(dirA, 'a.txt'), 'a\n');
    writeFileSync(join(dirB, 'b.txt'), 'b\n');

    const store = openStore(':memory:');
    const inbox = new Inbox(store, { pollIntervalMs: 0 });
    const workspace = new GitWorkspaceManager({ worktreesRoot: wtRoot });
    const availability = new Availability();
    const runner = new FakeRunner({
      'gpt-codex': [
        {
          sessionId: 'w-c4',
          json: { summary: 'done', filesTouched: ['a.txt'], questionsForUser: [] },
          onRun: (req) => writeFileSync(join(req.cwd, 'a.txt'), 'a2\n'),
        },
      ],
      'claude-opus': [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'ok' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
    });

    let agyInstalled = false;
    let slowProbeGate: (() => void) | undefined;
    let probeCount = 0;
    const app = new AppService({
      store,
      profiles: [
        { id: 'claude-opus', channel: 'agy', model: 'claude-opus-4-6-high', strengths: ['design', 'review'], costTier: 3, speedTier: 2 },
        { id: 'gpt-codex', channel: 'codex', model: 'gpt-5.3-codex', strengths: ['code', 'test'], costTier: 2, speedTier: 2 },
        { id: 'gemini-pro', channel: 'agy', model: 'gemini-2.5-pro', strengths: ['long-context', 'review'], costTier: 1, speedTier: 2 },
        { id: 'deepseek-flash', channel: 'dsh', model: 'default', strengths: ['chore', 'fast'], costTier: 1, speedTier: 3 },
      ],
      runner,
      workspace,
      inbox,
      availability,
      probeChannels: true,
      probeCacheTtlMs: 60_000,
      execProbe: async (spec) => {
        probeCount += 1;
        if (slowProbeGate) {
          await new Promise<void>((r) => {
            const prev = slowProbeGate;
            slowProbeGate = () => {
              prev?.();
              r();
            };
          });
        }
        if (spec.cmd === 'agy') {
          return agyInstalled ? { ok: true, out: 'agy 2.0' } : { ok: false, out: 'ENOENT' };
        }
        return { ok: true, out: 'ok' };
      },
    });

    try {
      const addA = await app.addProject({
        dir: dirA,
        name: 'proj-a',
        allowedModels: ['claude-opus'],
        mainModel: 'claude-opus',
        allowInit: true,
      });
      const addB = await app.addProject({
        dir: dirB,
        name: 'proj-b',
        allowedModels: ['gemini-pro'],
        mainModel: 'gemini-pro',
        allowInit: true,
      });
      if (addA.status !== 'created' || addB.status !== 'created') throw new Error('setup failed');
      const pidA = addA.project.id;
      const pidB = addB.project.id;

      // 1. P2-1: Project A probes 'agy' (only claude-opus allowed on A) -> gemini-pro on Project B MUST also reflect not_installed!
      const reqA = await app.submitRequest({ projectId: pidA, text: 'test a', fast: true });
      expect(reqA.status).toBe('waiting_inbox');
      expect(availability.statusOf('claude-opus')).toEqual({ up: false, reason: 'not_installed' });
      expect(availability.statusOf('gemini-pro')).toEqual({ up: false, reason: 'not_installed' });
      const reqB = await app.submitRequest({ projectId: pidB, text: 'test b', fast: true });
      expect(reqB.status).toBe('waiting_inbox');

      // 2. P2-2: binary_only auth error recovery via listModels({ probe: true, resetAuthErrors: true }) on dsh, while agy /usage verifies auth directly and transient network errors do not poison availability
      agyInstalled = true;
      availability.markDown('deepseek-flash', 'not_logged_in');
      availability.markDown('gpt-codex', 'rate_limited', Date.now() + 30_000);
      await app.listModels({ probe: true });
      expect(availability.statusOf('claude-opus')).toEqual({ up: true });
      expect(availability.statusOf('deepseek-flash')).toEqual({ up: false, reason: 'not_logged_in' });
      await app.listModels({ probe: true, resetAuthErrors: true });
      expect(availability.statusOf('deepseek-flash')).toEqual({ up: true });
      expect(availability.statusOf('gpt-codex')).toMatchObject({ up: false, reason: 'rate_limited' });
      availability.clear('gpt-codex');

      // Verify agy /usage probe distinguishes transient network failure vs JSON status=ERROR vs Authentication required, and caches transient_error with short backoff
      const { ChannelProbeCoordinator, probeChannelAvailability } = await import('./probe.ts');
      const agyProfile = {
        id: 'claude-opus',
        channel: 'agy' as const,
        model: 'claude-opus-4-6-high',
        strengths: [],
        costTier: 3 as const,
        speedTier: 2 as const,
      };
      await probeChannelAvailability([agyProfile], availability, async () => ({
        ok: false,
        out: 'Error: ETIMEDOUT fetching usage',
      }));
      expect(availability.statusOf('claude-opus')).toEqual({ up: true });

      // Exit code 0 with JSON {"status":"ERROR"} (single-line or pretty-printed) must NOT mark up (cannot clear existing not_logged_in!)
      availability.markDown('claude-opus', 'not_logged_in');
      await probeChannelAvailability([agyProfile], availability, async () => ({
        ok: true,
        out: JSON.stringify({ status: 'ERROR', error: 'upstream backend unavailable' }),
      }));
      expect(availability.statusOf('claude-opus')).toEqual({ up: false, reason: 'not_logged_in' });

      await probeChannelAvailability([agyProfile], availability, async () => ({
        ok: true,
        out: JSON.stringify({ status: 'ERROR', error: 'upstream backend unavailable' }, null, 2),
      }));
      expect(availability.statusOf('claude-opus')).toEqual({ up: false, reason: 'not_logged_in' });
      availability.clear('claude-opus');

      // Exit code 0 with JSON {"status":"ERROR","error":"Authentication required"} marks not_logged_in
      await probeChannelAvailability([agyProfile], availability, async () => ({
        ok: true,
        out: JSON.stringify({ status: 'ERROR', error: 'Authentication required' }),
      }));
      expect(availability.statusOf('claude-opus')).toEqual({ up: false, reason: 'not_logged_in' });
      availability.clear('claude-opus');

      // Short backoff cache on transient_error prevents back-to-back 15s offline stalls
      let transientExecCount = 0;
      const coord = new ChannelProbeCoordinator({
        profiles: [agyProfile],
        availability,
        ttlMs: 60_000,
        execProbe: async () => {
          transientExecCount += 1;
          return { ok: false, out: 'Error: ETIMEDOUT' };
        },
      });
      await coord.probeForProfiles([agyProfile]);
      await coord.probeForProfiles([agyProfile]);
      expect(transientExecCount).toBe(1);

      // 3. P2-3a: Two rapid answerInbox({ autoResume: true }) + duplicate dispatchResume enforce single-flight
      app.useProject(pidA);
      const item1 = inbox.emitEscalation({
        projectId: pidA,
        requirementId: null,
        from: 'claude-opus',
        reason: 'other',
        text: 'Esc 1',
      });
      const item2 = inbox.emitEscalation({
        projectId: pidA,
        requirementId: null,
        from: 'claude-opus',
        reason: 'other',
        text: 'Esc 2',
      });
      let releaseProbe!: () => void;
      const probeBarrier = new Promise<void>((r) => {
        releaseProbe = r;
      });
      slowProbeGate = () => {};
      const customApp = new AppService({
        store,
        runner,
        workspace,
        inbox,
        availability,
        probeChannels: true,
        probeCacheTtlMs: 0,
        execProbe: async () => {
          probeCount += 1;
          await probeBarrier;
          return { ok: true, out: 'ok' };
        },
      });
      probeCount = 0;
      const ans1 = customApp.answerInbox({ itemId: item1.id, answer: 'go 1', autoResume: true });
      const ans2 = customApp.answerInbox({ itemId: item2.id, answer: 'go 2', autoResume: true });
      const dupResume = await customApp.dispatchResume({ projectId: pidA });
      expect(ans1.ok && ans1.resumed?.accepted).toBe(true);
      expect(ans2.ok && ans2.resumed).toBeUndefined();
      expect(dupResume.accepted).toBe(false);
      if (!dupResume.accepted) {
        expect(dupResume.result.status).toBe('busy');
      }

      // 4. P2-3b: Graceful close() + store.close() while resume probe is in-flight resolves cleanly without throwing "database is not open"
      customApp.close();
      app.close();
      inbox.close();
      store.close();
      releaseProbe();
      if (!ans1.ok || !ans1.resumed?.accepted) throw new Error('expected ans1 resumed');
      const closedOutcome = await ans1.resumed.completion;
      expect(closedOutcome.status).toBe('paused');
      return;
    } finally {
      app.close();
      inbox.close();
      try {
        store.close();
      } catch {}
    }
  });
});

it('T2.1 pins an implicit resume target while another client browses a different project', async () => {
  const store = openStore(':memory:');
  const probeStarted = Promise.withResolvers<void>();
  const releaseProbe = Promise.withResolvers<void>();
  const app = new AppService({
    store, workspace: new GitWorkspaceManager(), runner: new FakeRunner({}), profiles: PROFILES,
    execProbe: async () => {
      probeStarted.resolve();
      await releaseProbe.promise;
      return { ok: true, out: 'ready' };
    },
  });
  try {
    for (const id of ['a', 'b']) {
      store.insertProject({ id, name: id, dir: makeTempDir('ensem-resume-'), status: id === 'a' ? 'active' : 'paused',
        mainModel: PROFILES[0]!.id, allowedModels: [PROFILES[0]!.id], config: { callBudget: 5 } });
    }
    const resume = app.dispatchResume({ probeChannels: true });
    await probeStarted.promise;
    app.selectProject('b');
    releaseProbe.resolve();
    const receipt = await resume;
    if (!receipt.accepted) throw new Error('resume should be accepted');
    const result = await receipt.completion;
    expect(receipt.project.id).toBe('a');
    expect(result).toMatchObject({ status: 'idle', project: { id: 'a' } });
    expect(app.getProject('b')?.status).toBe('paused');
  } finally {
    releaseProbe.resolve();
    app.close(); await app.waitForIdle(); store.close();
  }
});

it('T2.1 drains a project registration before closing the store and reopens it consistently', async () => {
  const root = makeTempDir('ensem-registration-');
  const db = join(makeTempDir('ensem-db-'), 'test.db');
  const store = openStore(db);
  const workspace = new GitWorkspaceManager({ worktreesRoot: makeTempDir('ensem-wt-') });
  const initialize = workspace.initProject.bind(workspace);
  const entered = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  workspace.initProject = async (dir, opts) => {
    entered.resolve();
    await proceed.promise;
    return initialize(dir, opts);
  };
  const app = new AppService({ store, workspace, runner: new FakeRunner({}), profiles: PROFILES });
  const adding = app.addProject({ dir: root, allowInit: true });
  try {
    await entered.promise;
    app.close();
    let drained = false;
    const draining = app.waitForIdle().then(() => { drained = true; });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(drained).toBe(false);
    proceed.resolve();
    await draining;
    expect((await adding).status).toBe('created');
  } finally {
    proceed.resolve();
    await adding;
    app.close(); await app.waitForIdle(); store.close();
  }
  const reopened = openStore(db);
  try {
    expect(reopened.listProjects()).toHaveLength(1);
    expect(git(root, 'rev-parse', '--verify', 'ensem/work')).toBeTruthy();
  } finally { reopened.close(); }
});

it('T2.1 serializes overlapping confirmed deliveries to the same project', async () => {
  const store = openStore(':memory:');
  const projectDir = makeTempDir('ensem-delivery-');
  store.insertProject({ id: 'a', name: 'A', dir: projectDir, status: 'active',
    mainModel: PROFILES[0]!.id, allowedModels: [PROFILES[0]!.id], config: { callBudget: 5 } });
  const workspace = new GitWorkspaceManager();
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let active = 0;
  let maxActive = 0;
  workspace.prepareDelivery = async () => ({ status: 'ready', targetBranch: 'main', workSha: 'fixture', targetSha: 'target', treeSha: 'tree' });
  workspace.deliver = async () => {
    maxActive = Math.max(maxActive, ++active);
    entered.resolve();
    await finish.promise;
    active--;
    return { merged: true, conflict: false };
  };
  const app = new AppService({ store, workspace, runner: new FakeRunner({}), profiles: PROFILES });
  const calls = [app.deliver({ projectId: 'a' }), app.deliver({ projectId: 'a' })];
  try {
    await entered.promise;
    await new Promise<void>(done => setImmediate(done));
    expect(maxActive).toBe(1);
  } finally {
    finish.resolve();
    await Promise.all(calls);
    app.close(); store.close();
  }
});

it('aborts active and queued deliveries when the service closes', async () => {
  const dir = makeTempDir('ensem-delivery-shutdown-');
  const root = makeTempDir('ensem-delivery-shutdown-worktrees-');
  const markerDir = makeTempDir('ensem-delivery-shutdown-marker-');
  const marker = join(markerDir, 'started');
  const workspace = new GitWorkspaceManager({ worktreesRoot: root });
  await workspace.initProject(dir, { allowInit: true });
  const initial = git(dir, 'rev-parse', 'main');
  git(dir, 'switch', '-q', 'ensem/work');
  writeFileSync(join(dir, 'feature'), 'verified');
  git(dir, 'add', 'feature');
  git(dir, 'commit', '-qm', 'feature');
  git(dir, 'switch', '-q', 'main');
  const store = openStore(':memory:');
  store.insertProject({ id: 'p', name: 'P', dir, status: 'active',
    mainModel: PROFILES[0]!.id, allowedModels: [PROFILES[0]!.id],
    config: { callBudget: 1, gateWritableDirs: [markerDir], checkCommand: `echo started >> "${marker}"; sleep 10` },
  });
  const app = new AppService({ store, workspace, runner: new FakeRunner({}), profiles: PROFILES });
  const approval = await app.requestDeliveryApproval({ projectId: 'p' });
  if (approval.status !== 'approval_requested') throw new Error('expected approval');
  app.answerInbox({ itemId: approval.inboxItem.id, answer: true });
  const params = { projectId: 'p', approvalItemId: approval.inboxItem.id, requireApproval: true };
  const calls = Promise.allSettled([app.deliver(params), app.deliver(params)]);
  try {
    const deadline = Date.now() + 5000;
    while (!existsSync(marker) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    expect(existsSync(marker)).toBe(true);
    app.close();
    await app.waitForIdle();
    expect(await calls).toEqual(Array.from({ length: 2 }, () => ({
      status: 'rejected', reason: expect.objectContaining({ message: 'Delivery canceled before publication.' }),
    })));
    expect(store.listEvents('p').some(event => event.type === 'delivery.gate_failed')).toBe(false);
    expect(store.listInboxItems('p', 'pending')).toEqual([]);
    expect(store.getInboxItem(approval.inboxItem.id)?.consumedAt).toBeUndefined();
    expect(readFileSync(marker, 'utf8')).toBe('started\n');
    expect(git(dir, 'rev-parse', 'main')).toBe(initial);
    expect(readdirSync(root)).toEqual([]);
  } finally {
    app.close(); await calls; store.close();
  }
});

it('rejects old and previously published approvals and redacts delivery gate failures', async () => {
  const store = openStore(':memory:');
  const projectDir = makeTempDir('ensem-delivery-binding-');
  store.insertProject({ id: 'a', name: 'A', dir: projectDir, status: 'active',
    mainModel: PROFILES[0]!.id, allowedModels: [PROFILES[0]!.id], config: { callBudget: 5, checkCommand: 'check' } });
  const workspace = new GitWorkspaceManager();
  let targetSha = 'target';
  let deliverCalls = 0;
  workspace.prepareDelivery = async () => ({ status: 'ready', targetBranch: 'main', workSha: 'work', targetSha, treeSha: 'tree' });
  workspace.deliver = async (_dir, _target, _work, options) => {
    deliverCalls++;
    expect(options).toMatchObject({ expectedTargetSha: targetSha, expectedTreeSha: 'tree', config: { checkCommand: 'check' } });
    return { merged: false, conflict: false, gateFailure: 'token=sk-abcdefghijklmnopqrstuvwxyz123456' };
  };
  const app = new AppService({ store, workspace, runner: new FakeRunner({}), profiles: PROFILES });
  try {
    const old = app.inbox.createApproval({ projectId: 'a', reason: 'delivery_approval', from: PROFILES[0]!.id,
      text: 'old', context: JSON.stringify({ targetBranch: 'main', expectedWorkSha: 'work' }) });
    app.answerInbox({ itemId: old.id, answer: true });
    expect((await app.deliver({ projectId: 'a', approvalItemId: old.id })).status).toBe('approval_required');
    const approval = await app.requestDeliveryApproval({ projectId: 'a' });
    if (approval.status !== 'approval_requested') throw new Error('expected approval');
    app.answerInbox({ itemId: approval.inboxItem.id, answer: true });
    targetSha = 'published';
    expect((await app.deliver({ projectId: 'a', approvalItemId: approval.inboxItem.id })).status).toBe('approval_required');
    expect(deliverCalls).toBe(0);
    expect((await app.requestDeliveryApproval({ projectId: 'a' })).status).toBe('approval_requested');
    const result = await app.deliver({ projectId: 'a' });
    expect(result).toMatchObject({ status: 'gate_failed' });
    if (result.status !== 'gate_failed') throw new Error('expected gate failure');
    expect(result.message).not.toContain('sk-abcdefghijklmnopqrstuvwxyz123456');
    const failures = () => store.listEvents('a').filter(event => event.type === 'delivery.gate_failed');
    expect(failures().map(e => e.payload)).toEqual([{
      targetBranch: 'main', workSha: 'work', targetSha, treeSha: 'tree', message: result.message,
    }]);
    const fresh = await app.requestDeliveryApproval({ projectId: 'a' });
    if (fresh.status !== 'approval_requested') throw new Error('expected approval');
    app.answerInbox({ itemId: fresh.inboxItem.id, answer: true });
    await app.deliver({ projectId: 'a', approvalItemId: fresh.inboxItem.id });
    expect(store.getInboxItem(fresh.inboxItem.id)?.consumedAt).toBeUndefined();
    expect(store.listInboxItems('a', 'pending')).toContainEqual(expect.objectContaining({
      kind: 'escalation', reason: 'delivery_blocked', text: expect.stringContaining(result.message),
    }));
    expect(failures()).toHaveLength(2);
  } finally {
    app.close();
    store.close();
  }
});

it('rejects approval retries after publication succeeds but consumption fails', async () => {
  const store = openStore(':memory:');
  const projectDir = makeTempDir('ensem-delivery-retry-');
  store.insertProject({ id: 'a', name: 'A', dir: projectDir, status: 'active',
    mainModel: PROFILES[0]!.id, allowedModels: [PROFILES[0]!.id], config: { callBudget: 5 } });
  const workspace = new GitWorkspaceManager();
  let targetSha = 'before';
  let publications = 0;
  workspace.prepareDelivery = async () => ({ status: 'ready', targetBranch: 'main', workSha: 'work', targetSha, treeSha: 'tree' });
  workspace.deliver = async () => {
    publications++;
    targetSha = 'published';
    return { merged: true, conflict: false };
  };
  const app = new AppService({ store, workspace, runner: new FakeRunner({}), profiles: PROFILES });
  try {
    const approval = await app.requestDeliveryApproval({ projectId: 'a' });
    if (approval.status !== 'approval_requested') throw new Error('expected approval');
    app.answerInbox({ itemId: approval.inboxItem.id, answer: true });
    const update = store.updateInboxItem.bind(store);
    store.updateInboxItem = () => { throw new Error('database write failed'); };
    await expect(app.deliver({ projectId: 'a', approvalItemId: approval.inboxItem.id })).rejects.toThrow('database write failed');
    store.updateInboxItem = update;
    expect((await app.deliver({ projectId: 'a', approvalItemId: approval.inboxItem.id })).status).toBe('approval_required');
    expect(publications).toBe(1);
    expect((await app.requestDeliveryApproval({ projectId: 'a' })).status).toBe('approval_requested');
  } finally {
    app.close();
    store.close();
  }
});

it('T2.4b discovers host models, hot-reloads saved models.json into AppService, and validates models.discover/models.saveProfiles RPC contracts', async () => {
  const { createRouter } = await import('../daemon/rpc.ts');
  const { Runs } = await import('../daemon/runs.ts');
  const { defaultProfiles } = await import('../models/registry.ts');
  const root = makeTempDir('ensem-discover-app-');
  const cfgPath = join(root, 'models.json');
  const store = openStore(':memory:');
  const availability = new Availability();
  availability.markDown('claude-opus', 'not_logged_in');
  const app = new AppService({
    store,
    workspace: new GitWorkspaceManager(),
    runner: new FakeRunner({}),
    availability,
    modelsConfigPath: cfgPath,
    profiles: [PROFILES[0]!, PROFILES[1]!],
    execDiscover: async (spec) => {
      if (spec.cmd === 'agy') {
        return {
          ok: true,
          stdout: JSON.stringify({
            status: 'SUCCESS',
            command: {
              name: 'models',
              data: {
                models: [
                  { id: 'gemini-2.5-flash-low', label: 'Gemini 2.5 Flash (Low)' },
                  { id: 'gemini-2.5-flash-xhigh', label: 'Gemini 2.5 Flash (XHigh)' },
                ],
              },
            },
          }),
          stderr: '',
        };
      }
      if (spec.cmd === 'claude') {
        return {
          ok: true,
          stdout: JSON.stringify({
            type: 'control_response',
            response: {
              subtype: 'success',
              response: {
                models: [
                  {
                    value: 'sonnet',
                    resolvedModel: 'claude-sonnet-4-6',
                    displayName: 'Sonnet',
                    supportsEffort: true,
                    supportedEffortLevels: ['low', 'medium', 'high'],
                  },
                ],
              },
            },
          }),
          stderr: '',
        };
      }
      return { ok: false, stdout: '', stderr: '', enoent: true };
    },
  });
  const router = createRouter(app, new Runs(store, () => {}, () => {}), {
    status: () => ({ pid: process.pid, port: 47821, instanceId: 'test' }),
    stop: () => {},
    keepAwake: () => ({ enabled: false }),
    refreshEnvironment: undefined,
  });

  try {
    const snap = (await router('models.discover', { channels: ['agy', 'claude', 'codex'] })) as Awaited<
      ReturnType<AppService['discoverModels']>
    >;
    expect(snap.channels.map((c) => [c.channel, c.status])).toEqual([
      ['agy', 'ok'],
      ['claude', 'ok'],
      ['codex', 'not_installed'],
    ]);
    expect(snap.models.map((m) => `${m.channel}:${m.model}`)).toEqual([
      'agy:gemini-2.5-flash',
      'claude:claude-sonnet-4-6',
    ]);

    // Invalid save (dsh + reasoningEffort) returns structured invalid_profiles error
    const badSave = (await router('models.saveProfiles', {
      profiles: [
        {
          id: 'bad-dsh',
          channel: 'dsh',
          model: 'deepseek/deepseek-flash',
          reasoningEffort: 'low',
          strengths: ['chore'],
          costTier: 1,
          speedTier: 3,
        },
      ],
    })) as ReturnType<AppService['saveProfiles']>;
    expect(badSave).toMatchObject({ ok: false, reason: 'invalid_profiles' });

    // Valid save persists models.json, hot-reloads AppService & clears stale availability on changed channel
    const goodSave = (await router('models.saveProfiles', {
      profiles: [
        {
          id: 'claude-opus',
          channel: 'claude',
          model: 'claude-sonnet-4-6',
          reasoningEffort: 'high',
          strengths: ['code', 'review'],
          costTier: 2,
          speedTier: 3,
        },
        {
          id: 'gemini-flash',
          channel: 'agy',
          model: 'gemini-2.5-flash',
          reasoningEffort: 'xhigh',
          strengths: ['architecture', 'review'],
          costTier: 2,
          speedTier: 2,
        },
      ],
    })) as ReturnType<AppService['saveProfiles']>;
    expect(goodSave).toMatchObject({ ok: true, configPath: cfgPath });
    expect(defaultProfiles(cfgPath).map((p) => p.id)).toEqual(['claude-opus', 'gemini-flash']);
    expect((await app.listModels()).map((e) => e.profile.id)).toEqual(['claude-opus', 'gemini-flash']);
    // Stale not_logged_in on old agy claude-opus was cleared when re-targeted to native claude channel
    expect(availability.statusOf('claude-opus')).toEqual({ up: true });

    // Newly enabled profile is immediately usable by addProject without restarting AppService
    const repoDir = makeTempDir('ensem-hotreload-proj-');
    const added = await app.addProject({
      dir: repoDir,
      allowInit: true,
      allowedModels: ['claude-opus', 'gemini-flash'],
      mainModel: 'gemini-flash',
    });
    expect(added.status).toBe('created');
    if (added.status !== 'created') throw new Error('expected created');

    // RPC project.submitRequest rejects title outside fast mode
    await expect(
      router('project.submitRequest', {
        projectId: added.project.id,
        requestId: 'rpc-nonfast-title',
        text: 'Discuss something',
        fast: false,
        title: 'Should fail',
      }),
    ).rejects.toThrow(/fast mode/i);
  } finally {
    app.close();
    store.close();
  }
  });

  it('files a pending escalation when delivery preparation cannot merge', async () => {
    const projectDir = makeTempDir('ensem-app-delivery-conflict-');
    writeFileSync(join(projectDir, 'README.md'), '# Delivery conflict\n');
    const store = openStore(':memory:');
    const app = new AppService({
      store,
      runner: new FakeRunner({}),
      workspace: new GitWorkspaceManager({ worktreesRoot: makeTempDir('ensem-app-delivery-wt-') }),
      profiles: PROFILES,
    });
    try {
      const added = await app.addProject({
        dir: projectDir,
        name: 'conflict-proj',
        allowedModels: ['claude-opus', 'gpt-codex', 'gemini-pro'],
        mainModel: 'claude-opus',
        allowInit: true,
      });
      if (added.status !== 'created') throw new Error('expected created');
      const projectId = added.project.id;

      // ensem/work 与 main 各自改写同一个文件，准备交付时必然合并冲突。
      git(projectDir, 'checkout', '-q', 'ensem/work');
      writeFileSync(join(projectDir, 'README.md'), '# work side\n');
      git(projectDir, 'add', 'README.md');
      git(projectDir, 'commit', '-qm', 'work side');
      git(projectDir, 'checkout', '-q', 'main');
      writeFileSync(join(projectDir, 'README.md'), '# main side\n');
      git(projectDir, 'add', 'README.md');
      git(projectDir, 'commit', '-qm', 'main side');

      const blocked = await app.requestDeliveryApproval({ projectId });
      expect(blocked.status).toBe('conflict_or_moved');

      const pending = store.listInboxItems(projectId, 'pending');
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({ kind: 'escalation', reason: 'delivery_blocked' });
      expect(pending[0]!.text).toContain('无法自动合并');
      expect(store.listEvents(projectId).some(event => event.type === 'delivery.blocked')).toBe(true);

      // 重复点击只保留同一张升级单，不刷屏。
      await app.requestDeliveryApproval({ projectId });
      expect(store.listInboxItems(projectId, 'pending')).toHaveLength(1);
    } finally {
      app.close();
      store.close();
    }
  });

  it('validates and persists the project baseline branch', async () => {
    const projectDir = makeTempDir('ensem-app-base-branch-');
    writeFileSync(join(projectDir, 'a.txt'), 'one\n');
    const store = openStore(':memory:');
    const app = new AppService({
      store,
      runner: new FakeRunner({}),
      workspace: new GitWorkspaceManager({ worktreesRoot: makeTempDir('ensem-app-base-wt-') }),
      profiles: PROFILES,
    });
    try {
      const added = await app.addProject({
        dir: projectDir, name: 'base', mainModel: 'claude-opus',
        allowedModels: ['claude-opus'], allowInit: true,
      });
      if (added.status !== 'created') throw new Error('expected created');
      const projectId = added.project.id;

      const remote = app.updateProjectConfig(projectId, { baseBranch: 'origin/main' });
      expect(remote).toMatchObject({ ok: false, reason: 'invalid_config' });
      const bad = app.updateProjectConfig(projectId, { baseBranch: 'feat..x' });
      expect(bad).toMatchObject({ ok: false, reason: 'invalid_config' });

      const saved = app.updateProjectConfig(projectId, { baseBranch: 'release' });
      expect(saved).toMatchObject({ ok: true });
      expect(store.getProject(projectId)?.config.baseBranch).toBe('release');
    } finally {
      app.close();
      store.close();
    }
  });

  it('probe and runner distinguish a model that the provider does not register', async () => {
    const store = openStore(':memory:');
    const app = new AppService({ store, workspace: new GitWorkspaceManager(),
      runner: new FakeRunner({}), profiles: PROFILES });
    try {
      const availability = new (await import('../models/availability.ts')).Availability();
      expect(availability.recordError('m', 'model_unavailable')).toBe(true);
      expect(availability.statusOf('m')).toEqual({ up: false, reason: 'model_unavailable' });
    } finally {
      app.close();
      store.close();
    }
  });

  it('assigns an explicitly chosen writer even when the role policy names another one', async () => {
    const projectDir = makeTempDir('ensem-app-assign-writer-');
    writeFileSync(join(projectDir, 'a.txt'), 'one\n');
    const store = openStore(':memory:');
    const app = new AppService({
      store,
      runner: new FakeRunner({}),
      workspace: new GitWorkspaceManager({ worktreesRoot: makeTempDir('ensem-app-assign-wt-') }),
      profiles: PROFILES,
    });
    try {
      const added = await app.addProject({
        dir: projectDir, name: 'writers', mainModel: 'claude-opus',
        allowedModels: ['claude-opus', 'gpt-codex', 'gemini-pro'], allowInit: true,
      });
      if (added.status !== 'created') throw new Error('expected created');
      const projectId = added.project.id;
      // 角色策略只把 gpt-codex 列为写手，且没有备份。
      store.patchProjectConfig(projectId, cfg => ({
        ...cfg, roleModels: { writer: { primary: ['gpt-codex'], backups: [] } },
      }));
      store.insertRequirement({
        id: 'r-assign', projectId, title: 'Assign me', detail: 'd', kind: 'code',
        acceptance: ['a'], status: 'blocked', phase: 'blocked', ord: 1, merged: false,
        modelPlan: { writers: ['gpt-codex'], reviewers: [] },
      });
      const item = new Inbox(store, { pollIntervalMs: 10 }).emitEscalation({
        projectId, requirementId: 'r-assign', from: 'gpt-codex',
        text: '没有可用的写手模型', reason: 'writer_blocked',
      });

      const rejected = app.recoverInbox({ projectId, itemId: item.id, action: { kind: 'assign_writer', modelId: 'not-permitted' } });
      expect(rejected).toMatchObject({ ok: false, reason: 'invalid_writer' });

      const recovered = app.recoverInbox({ projectId, itemId: item.id, action: { kind: 'assign_writer', modelId: 'claude-opus' } });
      expect(recovered.ok).toBe(true);
      const req = store.getRequirement('r-assign')!;
      expect(req).toMatchObject({ status: 'pending', phase: 'writing' });
      expect(req.writerModel ?? null).toBeNull();
      expect(req.modelPlan?.writers?.[0]).toBe('claude-opus');
    } finally {
      app.close();
      store.close();
    }
  });
