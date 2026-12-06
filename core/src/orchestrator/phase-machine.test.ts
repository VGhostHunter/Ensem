import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModelProfile } from '@ensem/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeRunner } from '../agents/fake.ts';
import { AppService } from '../app/index.ts';
import { recoverInterrupted } from '../daemon/recovery.ts';
import type { AgentRunner } from '../agents/runner.ts';
import { Inbox } from '../inbox.ts';
import { Availability } from '../models/availability.ts';
import { openStore } from '../store/repos.ts';
import { GitWorkspaceManager, WorkspaceStateError } from '../workspace/git.ts';
import { findEscapes } from '../workspace/guard.ts';
import { renderGateSeatbeltProfile } from '../workspace/seatbelt.ts';
import { buildRequirementReport } from '../stats/calls.ts';
import { createBudgetScope, DispatchTracker } from './invocation.ts';
import { Orchestrator } from './orchestrator.ts';

const PROFILES: ModelProfile[] = [
  { id: 'lead', channel: 'claude', model: 'claude-lead', strengths: ['review'], costTier: 3, speedTier: 2 },
  { id: 'writer-a', channel: 'codex', model: 'codex-a', strengths: ['code'], costTier: 1, speedTier: 2 },
  { id: 'writer-b', channel: 'dsh', model: 'dsh-b', strengths: ['code'], costTier: 2, speedTier: 1 },
];

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

async function setupProject(opts?: { callBudget?: number; checkCommand?: string; models?: string[]; mainModel?: string }) {
  const dir = mkdtempSync(join(tmpdir(), 'ensem-phase-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  const workspace = new GitWorkspaceManager({ worktreesRoot: join(dir, 'wt') });
  await workspace.initProject(repo, { allowInit: true });
  const dbPath = join(dir, 'ensem.db');
  const store = openStore(dbPath);
  cleanups.push(() => store.close());
  const allowedModels = opts?.models ?? ['lead', 'writer-a', 'writer-b'];
  const mainModel =
    opts?.mainModel ?? (allowedModels.includes('lead') ? 'lead' : allowedModels[0]!);
  store.insertProject({
    id: 'p1',
    name: 'demo',
    dir: repo,
    status: 'active',
    allowedModels,
    mainModel,
    config: {
      callBudget: opts?.callBudget ?? 30,
      ...(opts?.checkCommand ? { checkCommand: opts.checkCommand } : {}),
    },
  });
  return { dir, repo, dbPath, store, workspace };
}

describe('explicit requirement phase state machine & P3 fixes (T2.0b-2)', () => {
  it('blocks a requirement when the configured baseline branch does not exist', async () => {
    const env = await setupProject();
    env.store.patchProjectConfig('p1', cfg => ({ ...cfg, baseBranch: 'no-such-base' }));
    env.store.insertRequirement({
      id: 'r-missing-base', projectId: 'p1', title: 'Needs a baseline', detail: 'do it',
      kind: 'code', acceptance: ['a'], status: 'pending', ord: 1, merged: false,
    });
    const inbox = new Inbox(env.store, { pollIntervalMs: 10 });
    const orch = new Orchestrator({
      store: env.store, inbox, runner: new FakeRunner({}), workspace: env.workspace,
      availability: new Availability(), profiles: PROFILES, rng: () => 1,
    });
    try {
      expect(await orch.runRequirement('r-missing-base')).toBe('blocked');
    } finally {
      orch.close();
    }
    expect(env.store.getRequirement('r-missing-base')?.status).toBe('blocked');
    const pending = env.store.listInboxItems('p1', 'pending');
    expect(pending).toHaveLength(1);
    expect(pending[0]!.text).toContain('基线分支 "no-such-base" 不存在');
    expect(pending[0]!.text).toContain('main');
    // 没有从错误的基线起步：需求从未创建工作区。
    expect(env.store.listRequirements('p1').find(r => r.id === 'r-missing-base')?.writerModel).toBeUndefined();
  });

  it.each([
    { state: 'reserved', draft: false, budget: 0 },
    { state: 'unconfirmed', draft: false, budget: 1 },
    { state: 'unconfirmed', draft: true, budget: 1 },
    { state: 'started', draft: false, budget: 1 },
  ])('recovers the writer launch boundary ($state, draft $draft)', async ({ state, draft, budget }) => {
    const env = await setupProject();
    const id = 'writer-launch-recovery';
    const owner = 'pid:99999999:dead-writer';
    env.store.insertRequirement({ id, projectId: 'p1', title: 'Recover writer', detail: 'change a file',
      kind: 'code', status: 'running', ord: 1, merged: false });
    env.store.updateRequirement(id, { phase: 'writing', claimedBy: owner, claimedAt: 1 });
    const worktree = await env.workspace.createWorkspace(env.repo, id, { projectId: 'p1' });
    if (draft) writeFileSync(join(worktree.path, 'draft.md'), 'keep this draft');
    const scope = createBudgetScope(env.store, { projectId: 'p1' }, owner,
      { requirementId: id, role: 'writer', modelId: 'writer-a' });
    const lease = scope.reserve();
    if (!lease) throw new Error('Unexpected exhausted budget');
    if (state !== 'reserved') lease.beginLaunch?.();
    if (state === 'started') lease.confirmLaunch?.();
    env.store.reconcileProjectInvocations('p1'); // Accounting may have committed before the recovery card.
    const reopened = openStore(env.dbPath);
    const inbox = new Inbox(reopened);
    const runner = new FakeRunner({});
    const orch = new Orchestrator({ store: reopened, inbox, runner, workspace: env.workspace,
      profiles: PROFILES, availability: new Availability() });
    try {
      if (state === 'unconfirmed') {
        // The process may exit after the liveness check but before the claim transaction.
        const observeOldProcess = vi.spyOn(reopened, 'isRequirementActivelyClaimed').mockReturnValue(true);
        try {
          expect(await orch.runRequirement(id)).toBe('blocked');
          expect(runner.calls).toEqual([]);
        } finally { observeOldProcess.mockRestore(); }
      }
      await recoverInterrupted(reopened, env.workspace);
      await recoverInterrupted(reopened, env.workspace);
      expect(reopened.countProjectBudgetUsage('p1')).toBe(budget);
      const calls = reopened.listCalls(id);
      expect(calls).toHaveLength(budget);
      const pending = reopened.listInboxItems('p1', 'pending');
      if (state === 'unconfirmed') {
        expect(calls[0]?.attempts?.[0]).toMatchObject({ outcome: 'unknown', launchUnconfirmed: true });
        expect(pending).toHaveLength(1);
        expect(pending[0]).toMatchObject({ requirementId: id, kind: 'escalation',
          text: expect.stringContaining(draft ? 'has a draft' : 'no draft'),
          context: expect.stringContaining(worktree.path) });
        expect(reopened.getRequirement(id)).toMatchObject({ status: 'blocked', phase: 'blocked' });
        expect(await orch.runRequirement(id)).toBe('blocked');
        expect(runner.calls).toEqual([]);
        reopened.updateRequirement(id, { status: 'pending', phase: 'writing' });
        expect(await orch.runRequirement(id)).toBe('blocked');
        expect(runner.calls).toEqual([]);
        const app = new AppService({ store: reopened, inbox, runner, workspace: env.workspace, profiles: PROFILES });
        try {
          expect(app.answerInbox({ itemId: pending[0]!.id, answer: false })).toMatchObject({ ok: false, reason: 'invalid_answer' });
          expect(reopened.getInboxItem(pending[0]!.id)?.status).toBe('pending');
          expect(app.answerInbox({ itemId: pending[0]!.id, answer: 'retry' })).toMatchObject({ ok: true });
        } finally { app.close(); }
        await orch.processResumeInbox('p1');
        await recoverInterrupted(reopened, env.workspace);
        expect(reopened.getRequirement(id)).toMatchObject({ status: 'pending', phase: 'writing' });
        expect(reopened.listInboxItems('p1', 'pending')).toEqual([]);
        expect(reopened.countProjectBudgetUsage('p1')).toBe(budget);
      } else {
        expect(reopened.getRequirement(id)).toMatchObject({ status: 'pending', phase: 'writing' });
        expect(pending).toEqual([]);
        if (state === 'started') expect(calls[0]?.attempts?.[0]?.outcome).toBe('interrupted');
      }
    } finally { orch.close(); inbox.close(); reopened.close(); }
  });

  it('shows elapsed review time, distinguishes raw output and stops pulses after settlement', async () => {
    const env = await setupProject();
    const inbox = new Inbox(env.store);
    const progress: string[] = [];
    const orch = new Orchestrator({ store: env.store, inbox, runner: new FakeRunner({}), workspace: env.workspace,
      profiles: PROFILES, availability: new Availability(), onProgress: message => progress.push(message) });
    const budget = orch.createBudgetScope('p1', { role: 'reviewer', modelId: 'writer-b', actualModel: 'dsh-b' });
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    try {
      const lease = budget.reserve();
      if (!lease) throw new Error('Review budget unavailable');
      lease.beginLaunch?.();
      lease.confirmLaunch?.();
      const start = Date.now();
      lease.progress({ extensions: 0, deadlineAt: start + 240_000, firstOutputAt: null });
      vi.advanceTimersByTime(120_000);
      expect(progress.at(-1)).toBe('dsh-b 审阅中 · 已用 2:00 / 4:00 · 尚无可识别进展（尚未收到 CLI 输出）');
      lease.progress({ extensions: 0, deadlineAt: start + 240_000, firstOutputAt: Date.now() });
      expect(progress.at(-1)).toBe('dsh-b 审阅中 · 已用 2:00 / 4:00 · 已收到 CLI 输出，尚无可识别进展');
      const signalAt = Date.now();
      lease.progress({ extensions: 0, deadlineAt: start + 240_000, firstOutputAt: signalAt,
        firstProgressAt: signalAt, lastProgressAt: signalAt });
      vi.advanceTimersByTime(15_000);
      expect(progress.at(-1)).toBe('dsh-b 审阅中 · 已用 2:15 / 4:00 · 最近进展 0:15 前');
      lease.finish('timeout');
      const count = progress.length;
      vi.advanceTimersByTime(30_000);
      expect(progress).toHaveLength(count);
    } finally { budget.release(); vi.useRealTimers(); orch.close(); inbox.close(); }
  });

  it.each([
    { ordered: false, expected: 'writer-b', initial: 240 },
    { ordered: true, expected: 'lead', initial: 360 },
    { ordered: true, override: 240, expected: 'lead', initial: 240 },
  ])('routes routine reviews and budgets the selected reviewer ($ordered, $initial seconds)', async ({ ordered, override, expected, initial }) => {
    const env = await setupProject();
    const id = 'r-review-routing';
    const profiles = PROFILES.map(p => {
      if (p.id === 'lead') return { ...p, channel: 'agy' as const, model: 'gemini-2.5-pro-medium' };
      if (p.id === 'writer-b') return { ...p, strengths: ['code', 'architecture'] };
      return p;
    });
    env.store.patchProjectConfig('p1', current => ({ ...current, callBudget: 8,
      ...(override !== undefined ? { renewalPolicy: { initialSeconds: override, extensionSeconds: 60, maxSeconds: 600 } } : {}),
    }));
    env.store.insertRequirement({ id, projectId: 'p1', title: 'Keyboard interaction', detail: 'change a control',
      kind: 'code', status: 'pending', ord: 1, merged: false, acceptance: ['The control responds to the keyboard'],
      modelPlan: { writers: ['writer-a'], ...(ordered ? { reviewers: ['lead', 'writer-b'] } : {}) } });
    const runner = new FakeRunner({
      'writer-a': [{ onRun: r => writeFileSync(join(r.cwd, 'change'), 'ready'),
        json: { summary: 'ready', filesTouched: ['change'], questionsForUser: [] } }],
      [expected]: [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'verified' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
    });
    const inbox = new Inbox(env.store);
    const progress: string[] = [];
    const orch = new Orchestrator({ store: env.store, inbox, runner, workspace: env.workspace, profiles,
      availability: new Availability(), onProgress: message => progress.push(message) });
    try {
      expect(await orch.runRequirement(id)).toBe('done');
      expect(runner.calls.map(c => c.profile.id)).toEqual(['writer-a', expected]);
      const attempt = env.store.listCalls(id).find(call => call.role === 'reviewer')?.attempts?.[0];
      expect(attempt!.deadlineAt! - attempt!.startedAt).toBeGreaterThanOrEqual(initial * 1000);
      expect(attempt!.deadlineAt! - attempt!.startedAt).toBeLessThan(initial * 1000 + 500);
      expect(progress).toContain(`${profiles.find(p => p.id === expected)?.model} 审阅中 · 已用 0:00 / ${initial / 60}:00 · 尚无可识别进展`);
    } finally { orch.close(); inbox.close(); }
  });

  it('uses the permitted backup writer when a reviewer rejects and the first writer was revoked', async () => {
    const env = await setupProject();
    const id = 'r-revoked-writer';
    env.store.insertRequirement({ id, projectId: 'p1', title: 'Implement and revise', kind: 'code', detail: 'edit',
      modelPlan: { writers: ['writer-a', 'writer-b'], reviewers: ['lead'] }, status: 'pending', ord: 1, merged: false,
      acceptance: ['Contains the revised change'] });
    const write = (content: string) => ({ onRun: (r: { cwd: string }) => writeFileSync(join(r.cwd, 'change'), content),
      json: { summary: content, filesTouched: ['change'], questionsForUser: [] } });
    const runner = new FakeRunner({
      'writer-a': [write('first')], 'writer-b': [write('revised')],
      lead: [{ onRun: () => env.store.updateProject('p1', { allowedModels: ['writer-b', 'lead'] }),
        json: { verdict: 'reject', score: 3, acceptanceChecks: [{ criterionIndex: 0, met: false, evidence: 'revise' }], blockingIssues: ['revise'], nonBlockingNotes: [], questionsForUser: [] } }, { json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'verified' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
    });
    const inbox = new Inbox(env.store);
    const orch = new Orchestrator({ store: env.store, runner, inbox, workspace: env.workspace,
      availability: new Availability(), profiles: PROFILES, rng: () => 1 });
    try {
      expect(await orch.runRequirement(id)).toBe('done');
      expect(runner.calls.map(c => c.profile.id)).toEqual(['writer-a', 'lead', 'writer-b', 'lead']);
      expect(runner.calls[2]?.resumeSessionId).toBeUndefined();
    } finally { orch.close(); inbox.close(); }
  });
  it('shows timeout in the inbox when no backup is eligible and accepts an explicit retry', async () => {
    const env = await setupProject({ models: ['writer-a', 'lead'] });
    const id = 'r-single-reviewer';
    env.store.insertRequirement({ id, projectId: 'p1', title: 'One authorised reviewer',
      detail: 'implement', kind: 'code', status: 'pending', ord: 1, merged: false, acceptance: ['Candidate file exists'] });
    const runner = new FakeRunner({
      'writer-a': [{ onRun: r => writeFileSync(join(r.cwd, 'candidate'), 'once'),
        json: { summary: 'done', filesTouched: ['candidate'], questionsForUser: [] } }],
      lead: [{ error: 'timeout' }, { json: { verdict: 'pass', score: 4, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'verified' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
    });
    const inbox = new Inbox(env.store);
    const orch = new Orchestrator({ store: env.store, runner, inbox, workspace: env.workspace,
      availability: new Availability(), profiles: PROFILES, rng: () => 1 });
    try {
      expect(await orch.runRequirement(id)).toBe('blocked');
      const escalation = env.store.listInboxItems('p1', 'pending')[0]!;
      expect(escalation.text).toContain('timeout');
      expect(runner.calls.map(c => c.profile.id)).toEqual(['writer-a', 'lead']);
      env.store.answerInboxItem(escalation.id, 'retry');
      await orch.resume('p1');
      expect(runner.calls.map(c => c.profile.id)).toEqual(['writer-a', 'lead', 'lead']);
      expect(env.store.getRequirement(id)?.merged).toBe(true);
    } finally { orch.close(); inbox.close(); }
  });
  it.each(['first interrupted', 'backup interrupted', 'failed before inbox'])('reconciles a crash at review dispatch: %s', async state => {
    const backupStarted = state === 'backup interrupted';
    const env = await setupProject();
    const id = 'r-crashed-review';
    const ws = await env.workspace.createWorkspace(env.repo, id, { projectId: 'p1' });
    writeFileSync(join(ws.path, 'candidate'), 'keep');
    const candidate = await env.workspace.prepareCandidate(ws, true);
    const owner = 'pid:99999999:dead-reviewer';
    env.store.insertRequirement({ id, projectId: 'p1', title: 'Interrupted review', detail: 'review',
      kind: 'code', status: 'running', ord: 1, merged: false, acceptance: ['Keeps the candidate file'] });
    env.store.updateRequirement(id, { phase: 'reviewing', writerModel: 'writer-a', claimedBy: owner, claimedAt: 1,
      phasePayload: { contributors: ['writer-a'], candidateHeadSha: candidate.headSha, candidateBaseSha: candidate.baseSha } });
    const reserve = (modelId: string) => env.store.reserveProjectInvocation('p1', owner, {
      requirementId: id, role: 'reviewer', modelId, reviewCandidate: { ...candidate, repair: false },
    })!;
    const first = reserve('lead');
    if (state === 'failed before inbox') env.store.updateInvocation(first, { outcome: 'failed', endedAt: Date.now() });
    if (backupStarted) {
      env.store.updateInvocation(first, { outcome: 'timeout', endedAt: Date.now() });
      env.store.insertCall({ id: 'first-review', projectId: 'p1', requirementId: id, modelId: 'lead',
        role: 'reviewer', round: 1, durationMs: 240000 }, { releaseReservationIds: [first] });
      reserve('writer-b');
    }
    const reopened = openStore(env.dbPath);
    const inbox = new Inbox(reopened, { pollIntervalMs: 10 });
    const runner = new FakeRunner({ 'writer-b': [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'verified' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }] });
    const orch = new Orchestrator({ store: reopened, inbox, runner, workspace: env.workspace,
      availability: new Availability(), profiles: PROFILES, rng: () => 1 });
    try {
      await recoverInterrupted(reopened, env.workspace);
      await recoverInterrupted(reopened, env.workspace);
      expect(await orch.runRequirement(id)).toBe(state === 'first interrupted' ? 'done' : 'blocked');
      expect(runner.calls.map(c => c.profile.id)).toEqual(state === 'first interrupted' ? ['writer-b'] : []);
      expect(reopened.countProjectBudgetUsage('p1')).toBe(state === 'failed before inbox' ? 1 : 2);
      if (backupStarted) expect(reopened.listInboxItems('p1', 'pending')[0]?.text).toContain('interrupted');
    } finally { orch.close(); inbox.close(); reopened.close(); }
  });
  it.each([false, true])('recovers the same candidate after review timeout with a project role policy (%s)', async configured => {
    const profiles = configured ? [...PROFILES, {
      id: 'higher-ranked-reviewer', channel: 'agy' as const, model: 'gemini-2.5-pro',
      strengths: ['review', 'code'], costTier: 1 as const, speedTier: 3 as const,
    }] : PROFILES;
    const env = await setupProject({ callBudget: 2, models: profiles.map(profile => profile.id) });
    if (configured) env.store.updateProject('p1', { config: { callBudget: 2, roleModels: {
      writer: { primary: ['writer-a'], backups: [] },
      reviewer: { primary: ['lead'], backups: ['writer-a', 'writer-b', 'higher-ranked-reviewer'] },
    } } });
    env.store.insertRequirement({ id: 'r-timeout', projectId: 'p1', title: 'One review retry',
      detail: 'add a file', kind: 'code', status: 'pending', ord: 1, merged: false, acceptance: ['Adds the change file'] });
    const first = new FakeRunner({
      'writer-a': [{ onRun: r => writeFileSync(join(r.cwd, 'change'), 'ready'),
        json: { summary: 'ready', filesTouched: ['change'], questionsForUser: [] } }],
      lead: [{ error: 'timeout', text: 'flush on a closed handle' }],
    });
    const inbox = new Inbox(env.store, { pollIntervalMs: 10 });
    const options = { store: env.store, inbox, workspace: env.workspace, profiles, rng: () => 1 };
    const initial = new Orchestrator({ ...options, runner: first, availability: new Availability() });
    try {
      expect(await initial.runRequirement('r-timeout')).toBe('blocked');
    } finally { initial.close(); }
    const candidate = env.store.getRequirement('r-timeout')!.phasePayload.candidateHeadSha;
    expect(candidate).toBeTruthy();
    const pending = env.store.listInboxItems('p1', 'pending')[0]!;
    expect(pending.reason).toBe('budget');
    env.store.answerInboxItem(pending.id, '+1');
    const backup = new FakeRunner({ 'writer-b': [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'verified' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }] });
    const resumed = new Orchestrator({ ...options, runner: backup, availability: new Availability() });
    try {
      await resumed.resume('p1');
      expect(backup.calls.map(c => c.profile.id)).toEqual(['writer-b']);
      expect(backup.calls[0]!.prompt).toContain(candidate!.slice(0, 12));
      expect(backup.calls[0]!.resumeSessionId).toBeUndefined();
      expect(env.store.getRequirement('r-timeout')).toMatchObject({ approvedCommit: candidate, merged: true });
      expect(env.store.countProjectBudgetUsage('p1')).toBe(3);
      expect(env.store.listCalls('r-timeout').map(c => c.attempts?.[0]?.outcome))
        .toEqual(['succeeded', 'timeout', 'succeeded']);
      expect(env.store.listCalls('r-timeout').filter(c => c.role === 'reviewer')
        .map(c => c.attempts?.[0]?.candidateHeadSha)).toEqual([candidate, candidate]);
    } finally { resumed.close(); inbox.close(); }
  });
  it('persists consecutiveRejections, hasSwitchedWriter, and reviewerSessionId across process restarts', async () => {
    // 1. writer-a 被打回 2 次后命中预算上限（2*2=4 次调用），重启新 Orchestrator 补预算后，
    //    第 3 次打回立即触发换写手（而不是重置计数器再给 3 次机会），且审阅者复用持久化 sessionId。
    const env = await setupProject({ callBudget: 4 });
    env.store.insertRequirement({
      id: 'r-rej',
      projectId: 'p1',
      title: 'Persist rejection state',
      detail: 'implement feature',
      kind: 'code',
      acceptance: ['passes'],
      highRisk: false,
      status: 'pending',
      ord: 1,
      merged: false,
    });

    const runner1 = new FakeRunner({
      'writer-a': [
        { sessionId: 'wa-s1', onRun: (r) => writeFileSync(join(r.cwd, 'a.txt'), 'v1'), json: { summary: 'v1', filesTouched: ['a.txt'], questionsForUser: [] } },
        { sessionId: 'wa-s1', onRun: (r) => writeFileSync(join(r.cwd, 'a.txt'), 'v2'), json: { summary: 'v2', filesTouched: ['a.txt'], questionsForUser: [] } },
      ],
      lead: [
        { sessionId: 'rev-s1', json: { verdict: 'reject', score: 2, acceptanceChecks: [{ criterionIndex: 0, met: false, evidence: 'reject 1' }], blockingIssues: ['reject 1'], nonBlockingNotes: [], questionsForUser: [] } },
        { sessionId: 'rev-s1', json: { verdict: 'reject', score: 2, acceptanceChecks: [{ criterionIndex: 0, met: false, evidence: 'reject 2' }], blockingIssues: ['reject 2'], nonBlockingNotes: [], questionsForUser: [] } },
      ],
    });
    const inbox1 = new Inbox(env.store, { pollIntervalMs: 10 });
    const orch1 = new Orchestrator({
      store: env.store,
      runner: runner1,
      inbox: inbox1,
      workspace: env.workspace,
      availability: new Availability(),
      profiles: PROFILES,
    });
    try {
      expect(await orch1.runRequirement('r-rej')).toBe('blocked');
    } finally {
      orch1.close();
      inbox1.close();
    }

    const paused = env.store.getRequirement('r-rej')!;
    expect(paused.phase).toBe('blocked');
    expect(paused.phasePayload.consecutiveRejections).toBe(2);
    expect(paused.phasePayload.hasSwitchedWriter).toBeFalsy();
    expect(paused.phasePayload.reviewerModel).toBe('lead');
    expect(paused.phasePayload.reviewerSessionId).toBe('rev-s1');

    // 补 10 次预算后启动全新 Orchestrator 实例恢复
    const esc = env.store.listInboxItems('p1', 'pending')[0]!;
    env.store.answerInboxItem(esc.id, '+10');

    const runner2 = new FakeRunner({
      'writer-a': [
        { sessionId: 'wa-s1', onRun: (r) => writeFileSync(join(r.cwd, 'a.txt'), 'v3'), json: { summary: 'v3', filesTouched: ['a.txt'], questionsForUser: [] } },
      ],
      lead: [
        // 第 3 次打回（必须复用持久化的 reviewerSessionId 'rev-s1'）
        { sessionId: 'rev-s1', json: { verdict: 'reject', score: 2, acceptanceChecks: [{ criterionIndex: 0, met: false, evidence: 'reject 3' }], blockingIssues: ['reject 3'], nonBlockingNotes: [], questionsForUser: [] } },
        // 主控决定 CONTINUE 换给 writer-b
        { json: { decision: 'CONTINUE', reason: 'Keep partial work' } },
        // 审阅 writer-b 通过
        { sessionId: 'rev-s2', json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'ok' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } },
      ],
      'writer-b': [
        { sessionId: 'wb-s1', onRun: (r) => writeFileSync(join(r.cwd, 'a.txt'), 'v4-fixed'), json: { summary: 'fixed', filesTouched: ['a.txt'], questionsForUser: [] } },
      ],
    });
    const inbox2 = new Inbox(env.store, { pollIntervalMs: 10 });
    const orch2 = new Orchestrator({
      store: env.store,
      runner: runner2,
      inbox: inbox2,
      workspace: env.workspace,
      availability: new Availability(),
      profiles: PROFILES,
    });
    try {
      await orch2.resume('p1');
    } finally {
      orch2.close();
      inbox2.close();
    }

    expect(env.store.getRequirement('r-rej')).toMatchObject({ status: 'done', phase: 'done', merged: true });
    // 验证第 3 次审阅确实续跑了持久化审阅会话 'rev-s1'，且立刻触发换给 writer-b
    expect(runner2.calls[0]?.profile.id).toBe('writer-a');
    expect(runner2.calls[1]?.profile.id).toBe('lead');
    expect(runner2.calls[1]?.resumeSessionId).toBe('rev-s1');
    expect(runner2.calls.some((c) => c.profile.id === 'writer-b')).toBe(true);
    expect(git(env.repo, 'show', 'ensem/work:a.txt')).toBe('v4-fixed');
  });

  it('persists hasSwitchedWriter across restart so switched writer escalates on 3rd rejection instead of switching again', async () => {
    // 预置已换过写手 writer-b 且连续被打回 2 次（模拟换写手并失败 2 次后崩溃/重启）
    const env = await setupProject({ callBudget: 10 });
    env.store.insertRequirement({
      id: 'r-switched',
      projectId: 'p1',
      title: 'Switched writer persistence',
      detail: 'do work',
      kind: 'code',
      acceptance: ['ok'],
      highRisk: false,
      status: 'pending',
      phase: 'writing',
      phasePayload: {
        consecutiveRejections: 2,
        hasSwitchedWriter: true,
        contributors: ['writer-a', 'writer-b'],
      },
      ord: 1,
      merged: false,
    });
    env.store.updateRequirement('r-switched', { writerModel: 'writer-b' });

    const runner = new FakeRunner({
      'writer-b': [{ json: { summary: 'attempt 3', filesTouched: [], questionsForUser: [] } }],
      lead: [{ json: { verdict: 'reject', score: 1, acceptanceChecks: [{ criterionIndex: 0, met: false, evidence: 'still broken' }], blockingIssues: ['still broken'], nonBlockingNotes: [], questionsForUser: [] } }],
    });
    const inbox = new Inbox(env.store, { pollIntervalMs: 10 });
    const orch = new Orchestrator({
      store: env.store,
      runner,
      inbox,
      workspace: env.workspace,
      availability: new Availability(),
      profiles: PROFILES,
    });
    try {
      expect(await orch.runRequirement('r-switched')).toBe('blocked');
    } finally {
      orch.close();
      inbox.close();
    }

    const req = env.store.getRequirement('r-switched')!;
    expect(req.phase).toBe('blocked');
    expect(req.phasePayload.consecutiveRejections).toBe(3);
    expect(req.phasePayload.hasSwitchedWriter).toBe(true);
    // 只跑了 1 轮写+审就升级，绝没有再给 3 次机会或请求主控换写手
    expect(runner.calls.map((c) => c.profile.id)).toEqual(['writer-b', 'lead']);
    expect(env.store.listInboxItems('p1', 'pending')[0]?.text).toMatch(/Switched writer "writer-b" was also rejected 3/);
  });

  it('persists orchestrator.interrupt() notes across restart and invalidates critic checkpoint', async () => {
    // 写(1)+审(2)后停在 critic 前预算上限；重启前写入 interrupt note，恢复时回退 writing 并把指令带给写手。
    const env = await setupProject({ callBudget: 2 });
    env.store.insertRequirement({
      id: 'r-int',
      projectId: 'p1',
      title: 'Interrupt across restart',
      detail: 'do work',
      kind: 'code',
      acceptance: ['done'],
      highRisk: true,
      status: 'pending',
      ord: 1,
      merged: false,
    });

    const r1 = new FakeRunner({
      'writer-a': [
        { onRun: (req) => writeFileSync(join(req.cwd, 'x.txt'), 'first'), json: { summary: 'first', filesTouched: ['x.txt'], questionsForUser: [] } },
      ],
      lead: [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'good' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
    });
    const inbox1 = new Inbox(env.store, { pollIntervalMs: 10 });
    const orch1 = new Orchestrator({
      store: env.store,
      runner: r1,
      inbox: inbox1,
      workspace: env.workspace,
      availability: new Availability(),
      profiles: PROFILES,
      strictCritic: true,
    });
    try {
      expect(await orch1.runRequirement('r-int')).toBe('blocked');
      expect(env.store.getRequirement('r-int')).toMatchObject({
        phase: 'blocked',
        phasePayload: { resumePhase: 'critic' },
      });
      // 在 orch1 上发打断指令，随后销毁 orch1，模拟进程退出
      orch1.interrupt('r-int', 'PERSISTED_INTERRUPT_DIRECTIVE');
    } finally {
      orch1.close();
      inbox1.close();
    }

    const esc = env.store.listInboxItems('p1', 'pending')[0]!;
    env.store.answerInboxItem(esc.id, '+10');

    const r2 = new FakeRunner({
      'writer-a': [
        { onRun: (req) => writeFileSync(join(req.cwd, 'x.txt'), 'second'), json: { summary: 'second', filesTouched: ['x.txt'], questionsForUser: [] } },
      ],
      lead: [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 're-reviewed' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
      'writer-b': [{ json: { objections: [], nonBlockingNotes: [] } }],
    });
    const inbox2 = new Inbox(env.store, { pollIntervalMs: 10 });
    const orch2 = new Orchestrator({
      store: env.store,
      runner: r2,
      inbox: inbox2,
      workspace: env.workspace,
      availability: new Availability(),
      profiles: PROFILES,
      strictCritic: true,
    });
    try {
      await orch2.resume('p1');
    } finally {
      orch2.close();
      inbox2.close();
    }

    expect(env.store.getRequirement('r-int')).toMatchObject({ status: 'done', phase: 'done', merged: true });
    expect(r2.calls[0]?.profile.id).toBe('writer-a');
    expect(r2.calls[0]?.prompt).toContain('PERSISTED_INTERRUPT_DIRECTIVE');
    expect(git(env.repo, 'show', 'ensem/work:x.txt')).toBe('second');
  });

  it('resumes directly at reviewing phase when budget ran out after gate without re-running writer', async () => {
    const env = await setupProject({ callBudget: 1 });
    env.store.insertRequirement({
      id: 'r-rev-resume',
      projectId: 'p1',
      title: 'Resume at reviewing',
      detail: 'create file',
      kind: 'code',
      acceptance: ['file exists'],
      highRisk: false,
      status: 'pending',
      ord: 1,
      merged: false,
    });

    const r1 = new FakeRunner({
      'writer-a': [
        { onRun: (req) => writeFileSync(join(req.cwd, 'f.txt'), 'hello'), json: { summary: 'added f.txt', filesTouched: ['f.txt'], questionsForUser: [] } },
      ],
    });
    const inbox1 = new Inbox(env.store, { pollIntervalMs: 10 });
    const orch1 = new Orchestrator({
      store: env.store,
      runner: r1,
      inbox: inbox1,
      workspace: env.workspace,
      availability: new Availability(),
      profiles: PROFILES,
    });
    try {
      expect(await orch1.runRequirement('r-rev-resume')).toBe('blocked');
    } finally {
      orch1.close();
      inbox1.close();
    }

    const paused = env.store.getRequirement('r-rev-resume')!;
    expect(paused.phase).toBe('blocked');
    expect(paused.phasePayload.resumePhase).toBe('reviewing');
    expect(paused.phasePayload.candidateHeadSha).toBeTruthy();

    const esc = env.store.listInboxItems('p1', 'pending')[0]!;
    env.store.answerInboxItem(esc.id, '+1');

    // 只给 1 次额外预算，足够直接跑 reviewer 并合并（绝不能重跑 writer！）
    const r2 = new FakeRunner({
      lead: [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'looks good' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
    });
    const inbox2 = new Inbox(env.store, { pollIntervalMs: 10 });
    const orch2 = new Orchestrator({
      store: env.store,
      runner: r2,
      inbox: inbox2,
      workspace: env.workspace,
      availability: new Availability(),
      profiles: PROFILES,
    });
    try {
      await orch2.resume('p1');
    } finally {
      orch2.close();
      inbox2.close();
    }

    expect(env.store.getRequirement('r-rev-resume')).toMatchObject({ status: 'done', phase: 'done', merged: true });
    expect(r2.calls.map((c) => c.profile.id)).toEqual(['lead']);
    expect(git(env.repo, 'show', 'ensem/work:f.txt')).toBe('hello');
  });

  it('P3 #1: guard.ts Fail-Closed errors throw WorkspaceStateError and runRequirement releases claim on unexpected throw', async () => {
    const env = await setupProject();
    env.store.insertRequirement({
      id: 'r-p3-1',
      projectId: 'p1',
      title: 'Error handling',
      detail: 'test errors',
      kind: 'code',
      acceptance: ['ok'],
      highRisk: false,
      status: 'pending',
      ord: 1,
      merged: false,
    });

    // 1. findEscapes Fail-Closed（无效 diff SHA）必须抛 WorkspaceStateError
    const ws = await env.workspace.createWorkspace(env.repo, 'r-p3-1', { projectId: 'p1' });
    const cand = await env.workspace.prepareCandidate(ws);
    await expect(
      findEscapes(ws, undefined, { baseSha: '0000000000000000000000000000000000000000', headSha: cand.headSha }),
    ).rejects.toBeInstanceOf(WorkspaceStateError);

    // 2. Orchestrator 遇到 findEscapes 抛 WorkspaceStateError 时优雅升级为 blocked（而非裸崩）
    const origFindEscapes = env.workspace.findEscapes.bind(env.workspace);
    env.workspace.findEscapes = async () => {
      throw new WorkspaceStateError(ws.path, 'Cannot inspect candidate diff symlinks: injected');
    };
    const rWsErr = new FakeRunner({
      'writer-a': [{ json: { summary: 'ok', filesTouched: [], questionsForUser: [] } }],
    });
    const inbox1 = new Inbox(env.store, { pollIntervalMs: 10 });
    const orch1 = new Orchestrator({
      store: env.store,
      runner: rWsErr,
      inbox: inbox1,
      workspace: env.workspace,
      availability: new Availability(),
      profiles: PROFILES,
    });
    try {
      expect(await orch1.runRequirement('r-p3-1')).toBe('blocked');
      const after = env.store.getRequirement('r-p3-1')!;
      expect(after.status).toBe('blocked');
      expect(after.phase).toBe('blocked');
      expect(after.claimedBy).toBeUndefined();
      expect(env.store.listInboxItems('p1', 'pending')[0]?.text).toContain('Cannot inspect candidate diff symlinks');
    } finally {
      orch1.close();
      inbox1.close();
      env.workspace.findEscapes = origFindEscapes;
    }

    // 3. runRequirement 遇到非预期异常退出时，最外层必须释放领取锁并标为 blocked，绝不留僵尸锁
    env.store.insertRequirement({
      id: 'r-p3-crash',
      projectId: 'p1',
      title: 'Unexpected boom',
      detail: 'boom',
      kind: 'code',
      acceptance: ['ok'],
      highRisk: false,
      status: 'pending',
      ord: 2,
      merged: false,
    });
    const boomRunner: AgentRunner = {
      async run() {
        throw new Error('unexpected internal boom');
      },
    };
    const inbox2 = new Inbox(env.store, { pollIntervalMs: 10 });
    const orch2 = new Orchestrator({
      store: env.store,
      runner: boomRunner,
      inbox: inbox2,
      workspace: env.workspace,
      availability: new Availability(),
      profiles: PROFILES,
    });
    try {
      await expect(orch2.runRequirement('r-p3-crash')).rejects.toThrow('unexpected internal boom');
      const afterCrash = env.store.getRequirement('r-p3-crash')!;
      expect(afterCrash.claimedBy).toBeUndefined();
      expect(afterCrash.status).toBe('blocked');
      expect(afterCrash.phase).toBe('blocked');
    } finally {
      orch2.close();
      inbox2.close();
    }
  });

  it('P3 #2: approving a post-gate escaping symlink refreshes candidate before reviewer so merge succeeds without dirtyAfterApproval', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'ensem-p3-gate-out-'));
    cleanups.push(() => rmSync(outside, { recursive: true, force: true }));
    writeFileSync(join(outside, 'target.txt'), 'allowed-target');

    const env = await setupProject({
      checkCommand: `ln -sf ${JSON.stringify(join(outside, 'target.txt'))} gate-artifact.link`,
    });
    env.store.insertRequirement({
      id: 'r-p3-gate-yes',
      projectId: 'p1',
      title: 'Approve post-gate symlink',
      detail: 'write code',
      kind: 'code',
      acceptance: ['ok'],
      highRisk: false,
      status: 'pending',
      ord: 1,
      merged: false,
    });

    const runner = new FakeRunner({
      'writer-a': [
        { onRun: (r) => writeFileSync(join(r.cwd, 'app.ts'), 'export const ok = 1;\n'), json: { summary: 'ok', filesTouched: ['app.ts'], questionsForUser: [] } },
      ],
      lead: [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'approved with link' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
    });
    const inbox = new Inbox(env.store, { pollIntervalMs: 10 });
    let approvals = 0;
    const unsub = inbox.onChange((item) => {
      if (item.status === 'pending' && item.kind === 'approval') {
        approvals += 1;
        inbox.answer(item.id, 'yes');
      }
    });
    const orch = new Orchestrator({
      store: env.store,
      runner,
      inbox,
      workspace: env.workspace,
      availability: new Availability(),
      profiles: PROFILES,
    });
    try {
      expect(await orch.runRequirement('r-p3-gate-yes')).toBe('done');
    } finally {
      unsub();
      orch.close();
      inbox.close();
    }

    expect(approvals).toBe(1);
    // 只有 1 次写手 + 1 次审阅，没有因 dirtyAfterApproval 二次打回！
    expect(runner.calls.map((c) => c.profile.id)).toEqual(['writer-a', 'lead']);
    expect(runner.calls[1]?.prompt).toContain('gate-artifact.link');
    expect(env.store.listEvents('p1').some((e) => e.type === 'workspace.modified_during_review')).toBe(false);
    expect(env.store.getRequirement('r-p3-gate-yes')).toMatchObject({ status: 'done', phase: 'done', merged: true });
    expect(git(env.repo, 'ls-tree', '--name-only', 'ensem/work')).toContain('gate-artifact.link');
  });

  it('P3 #2 offline: approving a post-gate symlink offline refreshes candidate on resume and merges without re-running writer or gate', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'ensem-p3-gate-off-'));
    cleanups.push(() => rmSync(outside, { recursive: true, force: true }));
    writeFileSync(join(outside, 'target.txt'), 'allowed-offline');

    const env = await setupProject({
      checkCommand: `ln -sf ${JSON.stringify(join(outside, 'target.txt'))} gate-offline.link`,
    });
    env.store.insertRequirement({
      id: 'r-p3-gate-off',
      projectId: 'p1',
      title: 'Offline approve post-gate symlink',
      detail: 'write code',
      kind: 'code',
      acceptance: ['ok'],
      highRisk: false,
      status: 'pending',
      ord: 1,
      merged: false,
    });

    // 模拟在等待 post-gate 审批时原进程退出的持久化状态：先跑写手与闸门，拿到真实候选提交并落地 post-gate 软链审批
    const ws = await env.workspace.createWorkspace(env.repo, 'r-p3-gate-off', { projectId: 'p1' });
    writeFileSync(join(ws.path, 'app.ts'), 'export const offline = 1;\n');
    const cand = await env.workspace.prepareCandidate(ws, true);
    symlinkSync(join(outside, 'target.txt'), join(ws.path, 'gate-offline.link'));
    env.store.insertCall({
      id: 'w-call-off',
      projectId: 'p1',
      requirementId: 'r-p3-gate-off',
      modelId: 'writer-a',
      role: 'writer',
      round: 1,
      durationMs: 10,
    });
    env.store.updateRequirement('r-p3-gate-off', {
      writerModel: 'writer-a',
      phase: 'escape_check',
      phasePayload: {
        contributors: ['writer-a'],
        writerCallId: 'w-call-off',
        writerSummary: 'wrote app.ts',
        candidateHeadSha: cand.headSha,
        candidateBaseSha: cand.baseSha,
        escapeStage: 'post_gate',
        postGateResult: { ok: true },
        approvalSource: 'post_gate_escape',
        resumePhase: 'escape_check',
      },
    });
    const approval = env.store.insertInboxItem({
      id: 'ap-postgate',
      projectId: 'p1',
      requirementId: 'r-p3-gate-off',
      kind: 'approval',
      from: 'writer-a',
      text: '检测到需要确认的工作区或标签变更，是否批准保留？\n- symlink:gate-offline.link',
      status: 'pending',
    });
    expect(env.store.getRequirement('r-p3-gate-off')?.phase).toBe('awaiting_user');

    // 用户离线批准保留
    env.store.answerInboxItem(approval.id, 'yes');

    const runner = new FakeRunner({
      lead: [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'offline post-gate approved' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
    });
    const inbox = new Inbox(env.store, { pollIntervalMs: 10 });
    const orch = new Orchestrator({
      store: env.store,
      runner,
      inbox,
      workspace: env.workspace,
      availability: new Availability(),
      profiles: PROFILES,
    });
    try {
      await orch.resume('p1');
    } finally {
      orch.close();
      inbox.close();
    }

    expect(env.store.getRequirement('r-p3-gate-off')).toMatchObject({ status: 'done', phase: 'done', merged: true });
    // 不重跑写手、不重弹审批，直接刷新 candidate 送审并合并
    expect(runner.calls.map((c) => c.profile.id)).toEqual(['lead']);
    expect(runner.calls[0]?.prompt).toContain('gate-offline.link');
    expect(env.store.listEvents('p1').some((e) => e.type === 'workspace.modified_during_review')).toBe(false);
    expect(git(env.repo, 'ls-tree', '--name-only', 'ensem/work')).toContain('gate-offline.link');
  });

  it('P3 #3: seatbelt deriveGitCommonDir resolves safeRealpath(gitDir) before relative commondir', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ensem-p3-sb-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    // 构造真实 commonDir: <dir>/real-parent/real-common/worktrees/req1，commondir 为相对路径 "../.."
    const realParent = join(dir, 'real-parent');
    const realCommon = join(realParent, 'real-common');
    const realGitDir = join(realCommon, 'worktrees', 'req1');
    mkdirSync(realGitDir, { recursive: true });
    writeFileSync(join(realGitDir, 'commondir'), '../..\n');

    // 在另一棵目录树里建立指向 realGitDir 的软链 alias-tree/sub/gitdir-link
    // 若不先 realpath(gitDir)，resolve(alias/sub/gitdir-link, '../..') 会错算成 <dir>/alias-tree 而非 real-common！
    const aliasSub = join(dir, 'alias-tree', 'sub');
    mkdirSync(aliasSub, { recursive: true });
    const gitDirAlias = join(aliasSub, 'gitdir-link');
    symlinkSync(realGitDir, gitDirAlias);

    const wsPath = join(dir, 'ws');
    mkdirSync(wsPath);
    writeFileSync(join(wsPath, '.git'), `gitdir: ${gitDirAlias}\n`);

    const profile = renderGateSeatbeltProfile(wsPath);
    const denySection = profile.slice(profile.lastIndexOf('(deny file-write*'));
    expect(denySection).toContain(`(subpath ${JSON.stringify(realpathSync(realCommon))})`);
    expect(denySection).not.toContain(`(subpath ${JSON.stringify(realpathSync(join(dir, 'alias-tree')))})`);
  });

  it('T2.0b-2.1 P1 #1: claimRequirement refuses blocked dead-PID rows and #stepAwaitingUser never bypasses a refused symlink approval', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'ensem-p1-bypass-'));
    cleanups.push(() => rmSync(outside, { recursive: true, force: true }));
    writeFileSync(join(outside, 'secret.txt'), 'secret');

    const env = await setupProject();
    env.store.insertRequirement({
      id: 'r-p1-bypass',
      projectId: 'p1',
      title: 'Refused symlink must never merge',
      detail: 'do work',
      kind: 'code',
      acceptance: ['ok'],
      highRisk: false,
      status: 'pending',
      ord: 1,
      merged: false,
    });
    const ws = await env.workspace.createWorkspace(env.repo, 'r-p1-bypass', { projectId: 'p1' });
    symlinkSync(join(outside, 'secret.txt'), join(ws.path, 'evil.link'));
    const cand = await env.workspace.prepareCandidate(ws, true);
    env.store.insertCall({
      id: 'w-evil',
      projectId: 'p1',
      requirementId: 'r-p1-bypass',
      modelId: 'writer-a',
      role: 'writer',
      round: 1,
      durationMs: 1,
    });
    env.store.updateRequirement('r-p1-bypass', {
      status: 'blocked',
      claimedBy: 'pid:99999999:dead-owner',
      claimedAt: 1,
      writerModel: 'writer-a',
      phase: 'escape_check',
      phasePayload: {
        contributors: ['writer-a'],
        writerCallId: 'w-evil',
        candidateHeadSha: cand.headSha,
        candidateBaseSha: cand.baseSha,
        approvalSource: 'pre_gate_escape',
        resumePhase: 'gating',
      },
    });
    const ap = env.store.insertInboxItem({
      id: 'ap-evil',
      projectId: 'p1',
      requirementId: 'r-p1-bypass',
      kind: 'approval',
      from: 'writer-a',
      text: '检测到需要确认的工作区或标签变更，是否批准保留？\n- symlink:evil.link',
      status: 'pending',
    });
    // 1. 任何 status='blocked' 需求即使原 owner PID 已死，也不能绕过收件箱消费被直接 claimRequirement
    expect(env.store.claimRequirement('r-p1-bypass', 'pid:1:attacker')).toBe(false);

    // 2. 即使强制把 status 改为 running（模拟竞态/旧库）且用户已答复 no 但未消费，
    //    #stepAwaitingUser 也必须执行拒绝重置，绝不能放行 evil.link 合入 ensem/work！
    env.store.answerInboxItem(ap.id, 'no');
    env.store.updateRequirement('r-p1-bypass', { status: 'running', claimedBy: null, claimedAt: null });

    const runner = new FakeRunner({
      'writer-a': [{ onRun: (r) => writeFileSync(join(r.cwd, 'clean.txt'), 'safe'), json: { summary: 'clean', filesTouched: ['clean.txt'], questionsForUser: [] } }],
      lead: [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'clean' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
    });
    const inbox = new Inbox(env.store, { pollIntervalMs: 10 });
    const orch = new Orchestrator({
      store: env.store,
      runner,
      inbox,
      workspace: env.workspace,
      availability: new Availability(),
      profiles: PROFILES,
    });
    try {
      expect(await orch.runRequirement('r-p1-bypass')).toBe('done');
    } finally {
      orch.close();
      inbox.close();
    }
    expect(git(env.repo, 'ls-tree', '--name-only', 'ensem/work')).not.toContain('evil.link');
    expect(git(env.repo, 'show', 'ensem/work:clean.txt')).toBe('safe');
    expect(env.store.listCalls('r-p1-bypass').find((c) => c.id === 'w-evil')?.verdict).toBe('reject');
  });

  it('T2.0b-2.1 P1 #2: runGate leaving ordinary untracked dirty files counts as rejection instead of burning callBudget in an infinite loop', async () => {
    // checkCommand 退出码 0，但每次都写入内容变化的未忽略普通脏文件 gate-dirty-artifact.txt
    const env = await setupProject({
      callBudget: 20,
      checkCommand: `node -e "require('node:fs').writeFileSync('gate-dirty-artifact.txt', String(process.hrtime.bigint()))"`,
      models: ['lead', 'writer-a'],
    });
    env.store.insertRequirement({
      id: 'r-dirty-gate',
      projectId: 'p1',
      title: 'Dirty gate artifact',
      detail: 'implement',
      kind: 'code',
      acceptance: ['ok'],
      highRisk: false,
      status: 'pending',
      ord: 1,
      merged: false,
    });

    const runner = new FakeRunner({
      'writer-a': [
        { onRun: (r) => writeFileSync(join(r.cwd, 'a.ts'), '1'), json: { summary: '1', filesTouched: ['a.ts'], questionsForUser: [] } },
        { onRun: (r) => writeFileSync(join(r.cwd, 'a.ts'), '2'), json: { summary: '2', filesTouched: ['a.ts'], questionsForUser: [] } },
        { onRun: (r) => writeFileSync(join(r.cwd, 'a.ts'), '3'), json: { summary: '3', filesTouched: ['a.ts'], questionsForUser: [] } },
      ],
    });
    const inbox = new Inbox(env.store, { pollIntervalMs: 10 });
    const orch = new Orchestrator({
      store: env.store,
      runner: { canWrite: (ch) => ch !== 'claude', run: (req, cb) => runner.run(req, cb) },
      inbox,
      workspace: env.workspace,
      availability: new Availability(),
      profiles: PROFILES,
    });
    try {
      expect(await orch.runRequirement('r-dirty-gate')).toBe('blocked');
    } finally {
      orch.close();
      inbox.close();
    }

    // 精确在第 3 次闸门污染打回时触顶升级，绝不烧光 20 次预算，且第 2 轮写手收到明确污染反馈
    expect(runner.calls).toHaveLength(3);
    expect(runner.calls[1]?.prompt).toMatch(/未忽略|脏文件|uncommitted|gate/i);
    expect(env.store.countProjectCalls('p1')).toBe(3);
    expect(env.store.listInboxItems('p1', 'pending')).toHaveLength(1);
  });

  it('T2.0b-2.1 P1 #3: dual +5 budget replies accumulate cleanly and never downgrade or deadlock when budget is raised externally', async () => {
    const env = await setupProject({ callBudget: 10 });
    env.store.insertRequirement({ id: 'r-b1', projectId: 'p1', title: 'B1', status: 'blocked', phase: 'blocked', phasePayload: { resumePhase: 'writing' }, ord: 1, merged: false });
    env.store.insertRequirement({ id: 'r-b2', projectId: 'p1', title: 'B2', status: 'blocked', phase: 'blocked', phasePayload: { resumePhase: 'writing' }, ord: 2, merged: false });
    const e1 = env.store.insertInboxItem({ id: 'esc-b1', projectId: 'p1', requirementId: 'r-b1', kind: 'escalation', reason: 'budget', from: 'lead', text: 'budget 1', status: 'pending' });
    const e2 = env.store.insertInboxItem({ id: 'esc-b2', projectId: 'p1', requirementId: 'r-b2', kind: 'escalation', reason: 'budget', from: 'lead', text: 'budget 2', status: 'pending' });
    // 两条预算升级单在消费前先后答复 +5
    env.store.answerInboxItem(e1.id, '+5');
    env.store.answerInboxItem(e2.id, '+5');

    const inbox = new Inbox(env.store, { pollIntervalMs: 10 });
    const orch = new Orchestrator({
      store: env.store,
      runner: new FakeRunner({}),
      inbox,
      workspace: env.workspace,
      availability: new Availability(),
      profiles: PROFILES,
    });
    try {
      await orch.processResumeInbox('p1');
      // 10 + 5 + 5 = 20，两条需求均解封，且不产生假拒绝升级单
      expect(env.store.getProject('p1')?.config.callBudget).toBe(20);
      expect(env.store.getRequirement('r-b1')).toMatchObject({ status: 'pending', phase: 'writing' });
      expect(env.store.getRequirement('r-b2')).toMatchObject({ status: 'pending', phase: 'writing' });
      expect(env.store.listInboxItems('p1', 'pending')).toHaveLength(0);

      // 绝对目标 budget=25 在答复后项目预算被外部并发调高到 40：消费时绝不降额且正常解封
      env.store.insertRequirement({ id: 'r-b3', projectId: 'p1', title: 'B3', status: 'blocked', phase: 'blocked', phasePayload: { resumePhase: 'critic' }, ord: 3, merged: false });
      const e3 = env.store.insertInboxItem({ id: 'esc-b3', projectId: 'p1', requirementId: 'r-b3', kind: 'escalation', reason: 'budget', from: 'lead', text: 'budget 3', status: 'pending' });
      env.store.answerInboxItem(e3.id, 'budget=25');
      env.store.patchProjectConfig('p1', (cfg) => ({ ...cfg, callBudget: 40 }));
      await orch.processResumeInbox('p1');
      expect(env.store.getProject('p1')?.config.callBudget).toBe(40);
      expect(env.store.getRequirement('r-b3')).toMatchObject({ status: 'pending', phase: 'critic' });
      expect(env.store.listInboxItems('p1', 'pending')).toHaveLength(0);
    } finally {
      orch.close();
      inbox.close();
    }
  });

  it('T2.0b-2.1 P1 #4: unexpected exception in runRequirement emits a recoverable escalation so answer retry + resume completes the requirement', async () => {
    const env = await setupProject();
    env.store.insertRequirement({
      id: 'r-boom-rec',
      projectId: 'p1',
      title: 'Recoverable boom',
      detail: 'do work',
      kind: 'code',
      acceptance: ['ok'],
      highRisk: false,
      status: 'pending',
      ord: 1,
      merged: false,
    });
    const boomRunner: AgentRunner = {
      async run() {
        throw new Error('transient disk glitch');
      },
    };
    const inbox1 = new Inbox(env.store, { pollIntervalMs: 10 });
    const orch1 = new Orchestrator({
      store: env.store,
      runner: boomRunner,
      inbox: inbox1,
      workspace: env.workspace,
      availability: new Availability(),
      profiles: PROFILES,
    });
    try {
      await expect(orch1.runRequirement('r-boom-rec')).rejects.toThrow('transient disk glitch');
    } finally {
      orch1.close();
      inbox1.close();
    }

    const pending = env.store.listInboxItems('p1', 'pending');
    expect(pending).toHaveLength(1);
    expect(pending[0]?.kind).toBe('escalation');
    expect(pending[0]?.text).toContain('transient disk glitch');

    // 用户回复 retry 后 resume 即可完全恢复并交付
    env.store.answerInboxItem(pending[0]!.id, 'retry');
    const okRunner = new FakeRunner({
      'writer-a': [{ onRun: (r) => writeFileSync(join(r.cwd, 'ok.txt'), 'recovered'), json: { summary: 'ok', filesTouched: ['ok.txt'], questionsForUser: [] } }],
      lead: [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'ok' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
    });
    const inbox2 = new Inbox(env.store, { pollIntervalMs: 10 });
    const orch2 = new Orchestrator({
      store: env.store,
      runner: okRunner,
      inbox: inbox2,
      workspace: env.workspace,
      availability: new Availability(),
      profiles: PROFILES,
    });
    try {
      await orch2.resume('p1');
    } finally {
      orch2.close();
      inbox2.close();
    }
    expect(env.store.getRequirement('r-boom-rec')).toMatchObject({ status: 'done', phase: 'done', merged: true });
    expect(git(env.repo, 'show', 'ensem/work:ok.txt')).toBe('recovered');
  });

  it('T2.0b-2.1 P2 #2 & P3 #1/#2: 3rd rejection pause does not re-review stale commit, REDO excludes failedWriters on rate_limited, and non-budget escalation reply resets consecutiveRejections', async () => {
    // 1. P2 #2: 第 3 次审阅拒审期间项目被暂停，恢复后不重复调 Reviewer，直接换写手完成
    const env1 = await setupProject({ callBudget: 20 });
    env1.store.insertRequirement({
      id: 'r-p2-2',
      projectId: 'p1',
      title: 'Pause during 3rd rejection',
      detail: 'work',
      kind: 'code',
      acceptance: ['ok'],
      highRisk: false,
      status: 'pending',
      phase: 'writing',
      phasePayload: { consecutiveRejections: 2, contributors: ['writer-a'] },
      ord: 1,
      merged: false,
    });
    env1.store.updateRequirement('r-p2-2', { writerModel: 'writer-a' });
    const r1 = new FakeRunner({
      'writer-a': [{ onRun: (r) => writeFileSync(join(r.cwd, 'f.ts'), 'bad'), json: { summary: 'bad', filesTouched: ['f.ts'], questionsForUser: [] } }],
      lead: [
        {
          onRun: () => env1.store.updateProject('p1', { status: 'paused' }),
          json: { verdict: 'reject', score: 1, acceptanceChecks: [{ criterionIndex: 0, met: false, evidence: 'reject 3' }], blockingIssues: ['reject 3'], nonBlockingNotes: [], questionsForUser: [] },
        },
      ],
    });
    const inbox1 = new Inbox(env1.store, { pollIntervalMs: 10 });
    const orch1 = new Orchestrator({ store: env1.store, runner: r1, inbox: inbox1, workspace: env1.workspace, availability: new Availability(), profiles: PROFILES });
    try {
      expect(await orch1.runRequirement('r-p2-2')).toBe('blocked');
    } finally {
      orch1.close();
      inbox1.close();
    }
    // 暂停时阶段已迁离 reviewing，记录了 pendingWriterSwitch
    const mid = env1.store.getRequirement('r-p2-2')!;
    expect(mid.phase).toBe('writing');
    expect(mid.phasePayload.pendingWriterSwitch?.toWriter).toBe('writer-b');

    const r2 = new FakeRunner({
      lead: [
        // 恢复后首先由主控做 REDO 换人裁决（绝不是再审一次旧提交！）
        { json: { decision: 'REDO', reason: 'Start fresh' } },
        // 然后审阅 writer-b（或若 writer-b 限流则跳过）
        { json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'ok' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } },
      ],
      'writer-b': [{ onRun: (r) => writeFileSync(join(r.cwd, 'f.ts'), 'good'), json: { summary: 'good', filesTouched: ['f.ts'], questionsForUser: [] } }],
    });
    const inbox2 = new Inbox(env1.store, { pollIntervalMs: 10 });
    const orch2 = new Orchestrator({ store: env1.store, runner: r2, inbox: inbox2, workspace: env1.workspace, availability: new Availability(), profiles: PROFILES });
    try {
      await orch2.resume('p1');
    } finally {
      orch2.close();
      inbox2.close();
    }
    expect(env1.store.getRequirement('r-p2-2')).toMatchObject({ status: 'done', phase: 'done', merged: true });
    // 只有 1 次主控换人 + 1 次 writer-b + 1 次 lead 审阅，没有重审旧提交
    expect(r2.calls.map((c) => c.profile.id)).toEqual(['lead', 'writer-b', 'lead']);

    // 2. P3 #1: REDO 后新写手 writer-b 首轮限流，不会选回已被淘汰的 writer-a
    const env2 = await setupProject({ callBudget: 10, models: ['lead', 'writer-a', 'writer-b'] });
    env2.store.insertRequirement({
      id: 'r-redo-rl',
      projectId: 'p1',
      title: 'REDO rate limit',
      detail: 'work',
      kind: 'code',
      acceptance: ['ok'],
      highRisk: false,
      status: 'pending',
      phase: 'writing',
      phasePayload: {
        hasSwitchedWriter: true,
        contributors: [],
        failedWriters: ['writer-a'],
      },
      ord: 1,
      merged: false,
    });
    env2.store.updateRequirement('r-redo-rl', { writerModel: 'writer-b' });
    const rRl = new FakeRunner({
      'writer-b': [{ error: 'rate_limited', text: '429' }],
    });
    const inboxRl = new Inbox(env2.store, { pollIntervalMs: 10 });
    const orchRl = new Orchestrator({
      store: env2.store,
      runner: { canWrite: (ch) => ch !== 'claude', run: (req, cb) => rRl.run(req, cb) },
      inbox: inboxRl,
      workspace: env2.workspace,
      availability: new Availability(),
      profiles: PROFILES,
    });
    try {
      expect(await orchRl.runRequirement('r-redo-rl')).toBe('blocked');
    } finally {
      orchRl.close();
      inboxRl.close();
    }
    // 绝不能选回已被淘汰的 writer-a
    expect(rRl.calls.map((c) => c.profile.id)).toEqual(['writer-b']);
    expect(env2.store.listInboxItems('p1', 'pending')[0]).toMatchObject({ reason: 'writer_blocked', text: expect.stringContaining('没有可用的写手模型') });

    // 3. P3 #2: 非预算升级回复后清零 consecutiveRejections，重新给满新一轮打回额度
    env2.store.insertRequirement({
      id: 'r-p3-reset',
      projectId: 'p1',
      title: 'Reset rejections on guidance',
      detail: 'work',
      kind: 'code',
      acceptance: ['ok'],
      highRisk: false,
      status: 'blocked',
      phase: 'blocked',
      phasePayload: { consecutiveRejections: 3, hasSwitchedWriter: true, failedWriters: ['writer-a'] },
      ord: 2,
      merged: false,
    });
    const escP3 = env2.store.insertInboxItem({
      id: 'esc-p3-reset',
      projectId: 'p1',
      requirementId: 'r-p3-reset',
      kind: 'escalation',
      reason: 'other',
      from: 'lead',
      text: 'Switched writer rejected 3 times',
      status: 'pending',
    });
    env2.store.answerInboxItem(escP3.id, 'Use a simpler algorithm');
    const inboxReset = new Inbox(env2.store, { pollIntervalMs: 10 });
    const orchReset = new Orchestrator({
      store: env2.store,
      runner: new FakeRunner({}),
      inbox: inboxReset,
      workspace: env2.workspace,
      availability: new Availability(),
      profiles: PROFILES,
    });
    try {
      await orchReset.processResumeInbox('p1');
    } finally {
      orchReset.close();
      inboxReset.close();
    }
    expect(env2.store.getRequirement('r-p3-reset')).toMatchObject({
      status: 'pending',
      phase: 'writing',
      phasePayload: { consecutiveRejections: 0, hasSwitchedWriter: true, failedWriters: ['writer-a'] },
    });
  });

  it('T2.0b-2.1 P2 #3: critic budget exhaustion during adjudication emits reason=budget so +5 resumes at critic without wiping approvedCommit', async () => {
    // 写(1) + 审(2) + 挑刺报 high 异议(3) -> 主控裁决前预算恰好耗尽（callBudget=3）
    const env = await setupProject({ callBudget: 3 });
    env.store.insertRequirement({
      id: 'r-crit-bud',
      projectId: 'p1',
      title: 'Critic budget escalation',
      detail: 'do work',
      kind: 'code',
      acceptance: ['ok'],
      highRisk: true,
      status: 'pending',
      ord: 1,
      merged: false,
    });
    const r1 = new FakeRunner({
      'writer-a': [{ onRun: (r) => writeFileSync(join(r.cwd, 'c.ts'), 'v1'), json: { summary: 'v1', filesTouched: ['c.ts'], questionsForUser: [] } }],
      lead: [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'ok' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
      'writer-b': [{ json: { objections: [{ severity: 'high', text: 'check edge case' }], nonBlockingNotes: [] } }],
    });
    const inbox1 = new Inbox(env.store, { pollIntervalMs: 10 });
    const orch1 = new Orchestrator({
      store: env.store,
      runner: r1,
      inbox: inbox1,
      workspace: env.workspace,
      availability: new Availability(),
      profiles: PROFILES,
      strictCritic: true,
      rng: () => 0.99,
    });
    try {
      expect(await orch1.runRequirement('r-crit-bud')).toBe('blocked');
    } finally {
      orch1.close();
      inbox1.close();
    }

    const esc = env.store.listInboxItems('p1', 'pending')[0]!;
    expect(esc.reason).toBe('budget');
    const paused = env.store.getRequirement('r-crit-bud')!;
    expect(paused.approvedCommit).toBeTruthy();
    expect(paused.phasePayload.resumePhase).toBe('critic');

    // 用户回复 +5 后原地从已持久化的 pendingCriticObjections 进主控裁决并合并，绝不清空 approvedCommit 重跑 writer 或丢弃高危异议重跑 critic
    env.store.answerInboxItem(esc.id, '+5');
    const r2 = new FakeRunner({
      lead: [{ json: { decision: 'ignore', reason: 'Edge case verified safe' } }],
    });
    const inbox2 = new Inbox(env.store, { pollIntervalMs: 10 });
    const orch2 = new Orchestrator({
      store: env.store,
      runner: r2,
      inbox: inbox2,
      workspace: env.workspace,
      availability: new Availability(),
      profiles: PROFILES,
      strictCritic: true,
      rng: () => 0.99,
    });
    try {
      await orch2.resume('p1');
    } finally {
      orch2.close();
      inbox2.close();
    }

    expect(env.store.getProject('p1')?.config.callBudget).toBe(8);
    expect(env.store.getRequirement('r-crit-bud')).toMatchObject({ status: 'done', phase: 'done', merged: true });
    expect(r2.calls.map((c) => c.profile.id)).toEqual(['lead']);
  });

  it('T2.0b-2.1 P2 #1: offline tag approval preserves pendingQuestions and offline tag refusal rejects writer call & emits tag escalation', async () => {
    // 1. 离线批准 tags 审批后恢复，保留 pendingQuestions（不吞问题、不白重跑写手）
    const env1 = await setupProject();
    env1.store.insertRequirement({
      id: 'r-tag-ok',
      projectId: 'p1',
      title: 'Offline tag approve with question',
      detail: 'work',
      kind: 'code',
      acceptance: ['ok'],
      highRisk: false,
      status: 'pending',
      phase: 'awaiting_user',
      phasePayload: {
        contributors: ['writer-a'],
        writerCallId: 'w-tag-1',
        pendingQuestions: ['Which port?'],
        approvalSource: 'tags',
        resumePhase: 'awaiting_user',
      },
      ord: 1,
      merged: false,
    });
    env1.store.updateRequirement('r-tag-ok', { writerModel: 'writer-a', writerSessionId: 'wa-tag' });
    const ap1 = env1.store.insertInboxItem({
      id: 'ap-tag-ok',
      projectId: 'p1',
      requirementId: 'r-tag-ok',
      kind: 'approval',
      from: 'writer-a',
      text: '检测到需要确认的工作区或标签变更，是否批准保留？\n- git-tag:v1.0',
      status: 'pending',
    });
    env1.store.answerInboxItem(ap1.id, 'yes');

    const r1 = new FakeRunner({
      'writer-a': [{ sessionId: 'wa-tag', onRun: (r) => writeFileSync(join(r.cwd, 'p.txt'), '8080'), json: { summary: 'done', filesTouched: ['p.txt'], questionsForUser: [] } }],
      lead: [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'ok' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
    });
    const inbox1 = new Inbox(env1.store, { pollIntervalMs: 10 });
    const askedQuestions: string[] = [];
    const unsub = inbox1.onChange((it) => {
      if (it.status === 'pending' && it.kind === 'question') {
        askedQuestions.push(it.text);
        inbox1.answer(it.id, 'PORT_8080');
      }
    });
    const orch1 = new Orchestrator({ store: env1.store, runner: r1, inbox: inbox1, workspace: env1.workspace, availability: new Availability(), profiles: PROFILES });
    try {
      await orch1.resume('p1');
    } finally {
      unsub();
      orch1.close();
      inbox1.close();
    }
    expect(askedQuestions).toEqual(['Which port?']);
    expect(r1.calls[0]?.prompt).toContain('PORT_8080');
    expect(env1.store.getRequirement('r-tag-ok')).toMatchObject({ status: 'done', phase: 'done', merged: true });

    // 2. 离线拒绝 tags 审批：将 writerCall 标为 reject，并同事务发出保留标签升级单保持 blocked
    const env2 = await setupProject();
    env2.store.insertRequirement({
      id: 'r-tag-no',
      projectId: 'p1',
      title: 'Offline tag refuse',
      detail: 'work',
      kind: 'code',
      acceptance: ['ok'],
      highRisk: false,
      status: 'pending',
      phase: 'escape_check',
      phasePayload: {
        contributors: ['writer-a'],
        writerCallId: 'w-tag-2',
        approvalSource: 'tags',
        resumePhase: 'escape_check',
      },
      ord: 1,
      merged: false,
    });
    env2.store.insertCall({
      id: 'w-tag-2',
      projectId: 'p1',
      requirementId: 'r-tag-no',
      modelId: 'writer-a',
      role: 'writer',
      round: 1,
      durationMs: 1,
    });
    const ap2 = env2.store.insertInboxItem({
      id: 'ap-tag-no',
      projectId: 'p1',
      requirementId: 'r-tag-no',
      kind: 'approval',
      from: 'writer-a',
      text: '检测到需要确认的工作区或标签变更，是否批准保留？\n- git-tag:v2.0',
      status: 'pending',
    });
    env2.store.answerInboxItem(ap2.id, 'no');

    const inbox2 = new Inbox(env2.store, { pollIntervalMs: 10 });
    const orch2 = new Orchestrator({ store: env2.store, runner: new FakeRunner({}), inbox: inbox2, workspace: env2.workspace, availability: new Availability(), profiles: PROFILES });
    try {
      await orch2.processResumeInbox('p1');
    } finally {
      orch2.close();
      inbox2.close();
    }
    expect(env2.store.listCalls('r-tag-no').find((c) => c.id === 'w-tag-2')?.verdict).toBe('reject');
    expect(env2.store.getRequirement('r-tag-no')).toMatchObject({ status: 'blocked', phase: 'blocked' });
    const esc = env2.store.listInboxItems('p1', 'pending');
    expect(esc).toHaveLength(1);
    expect(esc[0]?.kind).toBe('escalation');
    expect(esc[0]?.text).toContain('git-tag:v2.0');
  });

  it('T2.0b-2.2 P1-1: single-writer 3x rejection and switched-writer 3x rejection recover cleanly on user guidance, and rate-limited switched writer stays eligible', async () => {
    // 1. 单写手连续 3 次打回升级 -> 用户答复修改指导 -> resume() 真正续跑并合入 ensem/work（绝不死锁 No eligible writer）
    const env1 = await setupProject({ callBudget: 20, models: ['lead', 'writer-a'] });
    env1.store.insertRequirement({
      id: 'r-1w',
      projectId: 'p1',
      title: 'Single writer recovery',
      detail: 'work',
      kind: 'code',
      acceptance: ['ok'],
      highRisk: false,
      status: 'pending',
      ord: 1,
      merged: false,
    });
    const r1 = new FakeRunner({
      'writer-a': [
        { onRun: (r) => writeFileSync(join(r.cwd, 'f.txt'), 'v1'), json: { summary: 'v1', filesTouched: ['f.txt'], questionsForUser: [] } },
        { onRun: (r) => writeFileSync(join(r.cwd, 'f.txt'), 'v2'), json: { summary: 'v2', filesTouched: ['f.txt'], questionsForUser: [] } },
        { onRun: (r) => writeFileSync(join(r.cwd, 'f.txt'), 'v3'), json: { summary: 'v3', filesTouched: ['f.txt'], questionsForUser: [] } },
      ],
      lead: [
        { json: { verdict: 'reject', score: 2, acceptanceChecks: [{ criterionIndex: 0, met: false, evidence: 'r1' }], blockingIssues: ['r1'], nonBlockingNotes: [], questionsForUser: [] } },
        { json: { verdict: 'reject', score: 2, acceptanceChecks: [{ criterionIndex: 0, met: false, evidence: 'r2' }], blockingIssues: ['r2'], nonBlockingNotes: [], questionsForUser: [] } },
        { json: { verdict: 'reject', score: 2, acceptanceChecks: [{ criterionIndex: 0, met: false, evidence: 'r3' }], blockingIssues: ['r3'], nonBlockingNotes: [], questionsForUser: [] } },
      ],
    });
    const inbox1 = new Inbox(env1.store, { pollIntervalMs: 10 });
    const orch1 = new Orchestrator({
      store: env1.store,
      runner: { canWrite: (ch) => ch !== 'claude', run: (req, cb) => r1.run(req, cb) },
      inbox: inbox1,
      workspace: env1.workspace,
      availability: new Availability(),
      profiles: PROFILES,
    });
    try {
      expect(await orch1.runRequirement('r-1w')).toBe('blocked');
    } finally {
      orch1.close();
      inbox1.close();
    }
    const esc1 = env1.store.listInboxItems('p1', 'pending')[0]!;
    expect(esc1.text).toMatch(/no alternative writer/i);
    env1.store.answerInboxItem(esc1.id, 'Use simple implementation');

    const r1Resume = new FakeRunner({
      'writer-a': [{ onRun: (r) => writeFileSync(join(r.cwd, 'f.txt'), 'v4-ok'), json: { summary: 'v4', filesTouched: ['f.txt'], questionsForUser: [] } }],
      lead: [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'good' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
    });
    const inbox1b = new Inbox(env1.store, { pollIntervalMs: 10 });
    const orch1b = new Orchestrator({
      store: env1.store,
      runner: { canWrite: (ch) => ch !== 'claude', run: (req, cb) => r1Resume.run(req, cb) },
      inbox: inbox1b,
      workspace: env1.workspace,
      availability: new Availability(),
      profiles: PROFILES,
    });
    try {
      await orch1b.resume('p1');
    } finally {
      orch1b.close();
      inbox1b.close();
    }
    expect(env1.store.getRequirement('r-1w')).toMatchObject({ status: 'done', phase: 'done', merged: true });
    expect(git(env1.repo, 'show', 'ensem/work:f.txt')).toBe('v4-ok');

    // 2. 双写手换人后 writer-b 再连续 3 次打回升级 -> 答复指导 -> resume() 由 writer-b 真正合入（且 writer-a 仍在 failedWriters 中）
    const env2 = await setupProject({ callBudget: 20, models: ['lead', 'writer-a', 'writer-b'] });
    env2.store.insertRequirement({
      id: 'r-2w',
      projectId: 'p1',
      title: 'Switched writer recovery',
      detail: 'work',
      kind: 'code',
      acceptance: ['ok'],
      highRisk: false,
      status: 'pending',
      phase: 'writing',
      phasePayload: { consecutiveRejections: 2, hasSwitchedWriter: true, contributors: ['writer-b'], failedWriters: ['writer-a'] },
      ord: 1,
      merged: false,
    });
    env2.store.updateRequirement('r-2w', { writerModel: 'writer-b' });
    const r2 = new FakeRunner({
      'writer-b': [{ onRun: (r) => writeFileSync(join(r.cwd, 'g.txt'), 'b3'), json: { summary: 'b3', filesTouched: ['g.txt'], questionsForUser: [] } }],
      lead: [{ json: { verdict: 'reject', score: 2, acceptanceChecks: [{ criterionIndex: 0, met: false, evidence: 'b-rej-3' }], blockingIssues: ['b-rej-3'], nonBlockingNotes: [], questionsForUser: [] } }],
    });
    const inbox2 = new Inbox(env2.store, { pollIntervalMs: 10 });
    const orch2 = new Orchestrator({
      store: env2.store,
      runner: { canWrite: (ch) => ch !== 'claude', run: (req, cb) => r2.run(req, cb) },
      inbox: inbox2,
      workspace: env2.workspace,
      availability: new Availability(),
      profiles: PROFILES,
    });
    try {
      expect(await orch2.runRequirement('r-2w')).toBe('blocked');
    } finally {
      orch2.close();
      inbox2.close();
    }
    const esc2 = env2.store.listInboxItems('p1', 'pending')[0]!;
    expect(esc2.text).toMatch(/Switched writer "writer-b" was also rejected 3/);
    env2.store.answerInboxItem(esc2.id, 'Follow exact spec');

    // 第 1 轮先给 writer-b 打一次 rate_limited（测试 contributors 不再误排除现役 writer-b），冷却后再次 resume 完成交付
    const avail2 = new Availability();
    const r2b = new FakeRunner({
      'writer-b': [
        { error: 'rate_limited', text: '429', retryAfterMs: 60_000 },
      ],
    });
    const inbox2b = new Inbox(env2.store, { pollIntervalMs: 10 });
    const orch2b = new Orchestrator({
      store: env2.store,
      runner: { canWrite: (ch) => ch !== 'claude', run: (req, cb) => r2b.run(req, cb) },
      inbox: inbox2b,
      workspace: env2.workspace,
      availability: avail2,
      profiles: PROFILES,
    });
    try {
      await orch2b.resume('p1');
    } finally {
      orch2b.close();
      inbox2b.close();
    }
    // 限流后绝不回选已被淘汰的 writer-a，而是等待可用写手
    expect(r2b.calls.map((c) => c.profile.id)).toEqual(['writer-b']);
    const escRl = env2.store.listInboxItems('p1', 'pending')[0]!;
    env2.store.answerInboxItem(escRl.id, 'retry');

    const r2c = new FakeRunner({
      'writer-b': [{ onRun: (r) => writeFileSync(join(r.cwd, 'g.txt'), 'b-final'), json: { summary: 'ok', filesTouched: ['g.txt'], questionsForUser: [] } }],
      lead: [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'ok' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
    });
    const inbox2c = new Inbox(env2.store, { pollIntervalMs: 10 });
    const orch2c = new Orchestrator({
      store: env2.store,
      runner: { canWrite: (ch) => ch !== 'claude', run: (req, cb) => r2c.run(req, cb) },
      inbox: inbox2c,
      workspace: env2.workspace,
      availability: new Availability(),
      profiles: PROFILES,
    });
    try {
      await orch2c.resume('p1');
    } finally {
      orch2c.close();
      inbox2c.close();
    }
    expect(env2.store.getRequirement('r-2w')).toMatchObject({ status: 'done', phase: 'done', merged: true });
    expect(r2c.calls.map((c) => c.profile.id)).toEqual(['writer-b', 'lead']);
    expect(git(env2.repo, 'show', 'ensem/work:g.txt')).toBe('b-final');
  });

  it('T2.0b-2.2 P2-1: escalation retry or budget answer never bypasses an unrelated pending symlink approval or dual pending escalations', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'ensem-p21-out-'));
    cleanups.push(() => rmSync(outside, { recursive: true, force: true }));
    writeFileSync(join(outside, 'secret.txt'), 'secret');

    const env = await setupProject({ callBudget: 10 });
    env.store.insertRequirement({
      id: 'r-multi-inbox',
      projectId: 'p1',
      title: 'Multi inbox guard',
      detail: 'work',
      kind: 'code',
      acceptance: ['ok'],
      highRisk: false,
      status: 'pending',
      ord: 1,
      merged: false,
    });
    const ws = await env.workspace.createWorkspace(env.repo, 'r-multi-inbox', { projectId: 'p1' });
    symlinkSync(join(outside, 'secret.txt'), join(ws.path, 'evil.link'));
    const cand = await env.workspace.prepareCandidate(ws, true);
    env.store.updateRequirement('r-multi-inbox', {
      writerModel: 'writer-a',
      phase: 'escape_check',
      phasePayload: {
        contributors: ['writer-a'],
        candidateHeadSha: cand.headSha,
        candidateBaseSha: cand.baseSha,
        approvalSource: 'pre_gate_escape',
        approvalResumePhase: 'gating',
      },
    });
    const ap = env.store.insertInboxItem({
      id: 'ap-evil-multi',
      projectId: 'p1',
      requirementId: 'r-multi-inbox',
      kind: 'approval',
      from: 'writer-a',
      text: '检测到需要确认的工作区或标签变更，是否批准保留？\n- symlink:evil.link',
      status: 'pending',
    });
    // 同一需求上同时存在一张待答复异常升级单与一张待答复预算升级单
    const esc = env.store.insertInboxItem({
      id: 'esc-transient',
      projectId: 'p1',
      requirementId: 'r-multi-inbox',
      kind: 'escalation',
      reason: 'other',
      from: 'system',
      text: 'Transient error',
      status: 'pending',
    });
    const bud = env.store.insertInboxItem({
      id: 'esc-budget-multi',
      projectId: 'p1',
      requirementId: 'r-multi-inbox',
      kind: 'escalation',
      reason: 'budget',
      from: 'lead',
      text: 'Budget reached',
      status: 'pending',
    });

    // 1. 仅回复 esc=retry 与 bud=+5，但 ap-evil-multi 仍为 pending -> 必须保持 blocked/awaiting_user，绝不放行 evil.link！
    env.store.answerInboxItem(esc.id, 'retry');
    env.store.answerInboxItem(bud.id, '+5');
    const runner = new FakeRunner({
      'writer-a': [{ onRun: (r) => writeFileSync(join(r.cwd, 'safe.txt'), 'ok'), json: { summary: 'safe', filesTouched: ['safe.txt'], questionsForUser: [] } }],
      lead: [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'ok' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
    });
    const inbox = new Inbox(env.store, { pollIntervalMs: 10 });
    const orch = new Orchestrator({
      store: env.store,
      runner,
      inbox,
      workspace: env.workspace,
      availability: new Availability(),
      profiles: PROFILES,
    });
    try {
      await orch.resume('p1');
      expect(env.store.getProject('p1')?.config.callBudget).toBe(15);
      const stillBlocked = env.store.getRequirement('r-multi-inbox')!;
      expect(stillBlocked.status).toBe('blocked');
      expect(stillBlocked.phase).toBe('awaiting_user');
      expect(stillBlocked.phasePayload.pendingInboxId).toBe(ap.id);
      expect(runner.calls).toHaveLength(0);

      // 2. 用户最终拒绝 ap-evil-multi -> 重置 worktree 清掉 evil.link 并安全交付 safe.txt
      env.store.answerInboxItem(ap.id, 'no');
      await orch.resume('p1');
    } finally {
      orch.close();
      inbox.close();
    }
    expect(env.store.getRequirement('r-multi-inbox')).toMatchObject({ status: 'done', phase: 'done', merged: true });
    expect(git(env.repo, 'ls-tree', '--name-only', 'ensem/work')).not.toContain('evil.link');
    expect(git(env.repo, 'show', 'ensem/work:safe.txt')).toBe('ok');
  });

  it('T2.0b-2.2 P2-2: #executePendingWriterSwitch escalates budget preserving switch decision and refuses destructive REDO reset when paused or claim lost', async () => {
    // 1. 第 3 次打回恰好耗尽预算（callBudget=2，1 write + 1 review）-> 发出 reason='budget' 升级单并保留 pendingWriterSwitch；补额后主控做 REDO
    const env1 = await setupProject({ callBudget: 2 });
    env1.store.insertRequirement({
      id: 'r-sw-bud',
      projectId: 'p1',
      title: 'Switch budget gate',
      detail: 'work',
      kind: 'code',
      acceptance: ['ok'],
      highRisk: false,
      status: 'pending',
      phase: 'writing',
      phasePayload: { consecutiveRejections: 2, contributors: ['writer-a'] },
      ord: 1,
      merged: false,
    });
    env1.store.updateRequirement('r-sw-bud', { writerModel: 'writer-a' });
    const r1 = new FakeRunner({
      'writer-a': [{ onRun: (r) => writeFileSync(join(r.cwd, 'bad.txt'), 'bad'), json: { summary: 'bad', filesTouched: ['bad.txt'], questionsForUser: [] } }],
      lead: [{ json: { verdict: 'reject', score: 1, acceptanceChecks: [{ criterionIndex: 0, met: false, evidence: 'reject 3' }], blockingIssues: ['reject 3'], nonBlockingNotes: [], questionsForUser: [] } }],
    });
    const inbox1 = new Inbox(env1.store, { pollIntervalMs: 10 });
    const orch1 = new Orchestrator({ store: env1.store, runner: r1, inbox: inbox1, workspace: env1.workspace, availability: new Availability(), profiles: PROFILES });
    try {
      expect(await orch1.runRequirement('r-sw-bud')).toBe('blocked');
    } finally {
      orch1.close();
      inbox1.close();
    }
    const esc = env1.store.listInboxItems('p1', 'pending')[0]!;
    expect(esc.reason).toBe('budget');
    expect(env1.store.getRequirement('r-sw-bud')?.phasePayload.pendingWriterSwitch?.toWriter).toBe('writer-b');

    env1.store.answerInboxItem(esc.id, '+10');
    const r2 = new FakeRunner({
      lead: [
        { json: { decision: 'REDO', reason: 'Discard bad work' } },
        { json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'clean' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } },
      ],
      'writer-b': [{ onRun: (r) => writeFileSync(join(r.cwd, 'good.txt'), 'good'), json: { summary: 'good', filesTouched: ['good.txt'], questionsForUser: [] } }],
    });
    const inbox2 = new Inbox(env1.store, { pollIntervalMs: 10 });
    const orch2 = new Orchestrator({ store: env1.store, runner: r2, inbox: inbox2, workspace: env1.workspace, availability: new Availability(), profiles: PROFILES });
    try {
      await orch2.resume('p1');
    } finally {
      orch2.close();
      inbox2.close();
    }
    expect(env1.store.getRequirement('r-sw-bud')).toMatchObject({ status: 'done', phase: 'done', merged: true });
    expect(r2.calls.map((c) => c.profile.id)).toEqual(['lead', 'writer-b', 'lead']);
    // REDO 生效：旧的 bad.txt 被丢弃，未进入 ensem/work
    expect(git(env1.repo, 'ls-tree', '--name-only', 'ensem/work')).not.toContain('bad.txt');
    expect(git(env1.repo, 'show', 'ensem/work:good.txt')).toBe('good');

    // 2. 主控返回 REDO 期间项目被暂停 -> 绝不执行破坏性 createWorkspace({ reset: true }) 删掉工作区现场
    const env2 = await setupProject({ callBudget: 10 });
    env2.store.insertRequirement({
      id: 'r-sw-fence',
      projectId: 'p1',
      title: 'Switch pause fence',
      detail: 'work',
      kind: 'code',
      acceptance: ['ok'],
      highRisk: false,
      status: 'pending',
      phase: 'writing',
      phasePayload: {
        consecutiveRejections: 3,
        failedWriters: ['writer-a'],
        pendingWriterSwitch: { fromWriter: 'writer-a', toWriter: 'writer-b', reason: 'bad' },
      },
      ord: 1,
      merged: false,
    });
    const ws2 = await env2.workspace.createWorkspace(env2.repo, 'r-sw-fence', { projectId: 'p1' });
    writeFileSync(join(ws2.path, 'keep-me.txt'), 'must-survive');
    const rFence = new FakeRunner({
      lead: [
        {
          onRun: () => env2.store.updateProject('p1', { status: 'paused' }),
          json: { decision: 'REDO', reason: 'Discard' },
        },
      ],
    });
    const inboxFence = new Inbox(env2.store, { pollIntervalMs: 10 });
    const orchFence = new Orchestrator({ store: env2.store, runner: rFence, inbox: inboxFence, workspace: env2.workspace, availability: new Availability(), profiles: PROFILES });
    try {
      expect(await orchFence.runRequirement('r-sw-fence')).toBe('blocked');
    } finally {
      orchFence.close();
      inboxFence.close();
    }
    expect(git(ws2.path, 'status', '--porcelain')).toBe('?? keep-me.txt');
    expect(readFileSync(join(ws2.path, 'keep-me.txt'), 'utf8')).toBe('must-survive');
    expect(env2.store.getRequirement('r-sw-fence')?.phasePayload.pendingWriterSwitch?.toWriter).toBe('writer-b');
  });

  it('T2.0b-2.2 P2-3 & P3-2: concurrent interrupt during refusal worktree reset is preserved, and critic concurrent budget_exhausted does not poison excludedJudges', async () => {
    // 1. P2-3: 离线拒绝审批重置 worktree 期间并发写入 interruptNotes，绝不被旧快照覆盖
    const env1 = await setupProject({ callBudget: 10 });
    env1.store.insertRequirement({
      id: 'r-reset-int',
      projectId: 'p1',
      title: 'Concurrent interrupt on reset',
      detail: 'work',
      kind: 'code',
      acceptance: ['ok'],
      highRisk: false,
      status: 'pending',
      phase: 'escape_check',
      phasePayload: { approvalSource: 'pre_gate_escape', approvalResumePhase: 'gating' },
      ord: 1,
      merged: false,
    });
    const ap = env1.store.insertInboxItem({
      id: 'ap-reset-int',
      projectId: 'p1',
      requirementId: 'r-reset-int',
      kind: 'approval',
      from: 'writer-a',
      text: 'symlink escape',
      status: 'pending',
    });
    env1.store.answerInboxItem(ap.id, 'no');

    const origCreate = env1.workspace.createWorkspace.bind(env1.workspace);
    let injected = false;
    env1.workspace.createWorkspace = async (dir, reqId, opts) => {
      const ws = await origCreate(dir, reqId, opts);
      if (opts?.reset && !injected) {
        injected = true;
        env1.store.appendRequirementInterruptNote(reqId, 'CONCURRENT_INTERRUPT_DURING_RESET');
      }
      return ws;
    };
    const r1 = new FakeRunner({
      'writer-a': [{ onRun: (r) => writeFileSync(join(r.cwd, 'ok.txt'), 'ok'), json: { summary: 'ok', filesTouched: ['ok.txt'], questionsForUser: [] } }],
      lead: [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'ok' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
    });
    const inbox1 = new Inbox(env1.store, { pollIntervalMs: 10 });
    const orch1 = new Orchestrator({ store: env1.store, runner: r1, inbox: inbox1, workspace: env1.workspace, availability: new Availability(), profiles: PROFILES });
    try {
      await orch1.resume('p1');
    } finally {
      orch1.close();
      inbox1.close();
    }
    expect(injected).toBe(true);
    expect(r1.calls[0]?.prompt).toContain('CONCURRENT_INTERRUPT_DURING_RESET');
    expect(env1.store.getRequirement('r-reset-int')).toMatchObject({ status: 'done', phase: 'done', merged: true });

    // 2. P3-2: 挑刺裁决并发遭遇 budget_exhausted（0 invocations）时直接返回 budget 升级，绝不把健康的 lead 拉黑导致项目被 interrupt 暂停
    const env2 = await setupProject({ callBudget: 10 });
    env2.store.insertRequirement({
      id: 'r-crit-race',
      projectId: 'p1',
      title: 'Critic concurrent budget race',
      detail: 'work',
      kind: 'code',
      acceptance: ['ok'],
      highRisk: true,
      status: 'pending',
      ord: 1,
      merged: false,
    });
    const r2Base = new FakeRunner({
      'writer-a': [{ onRun: (r) => writeFileSync(join(r.cwd, 'c.txt'), 'v1'), json: { summary: 'v1', filesTouched: ['c.txt'], questionsForUser: [] } }],
      lead: [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'ok' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
      'writer-b': [{ json: { objections: [{ severity: 'high', text: 'risk' }], nonBlockingNotes: [] } }],
    });
    let leadCalls = 0;
    const r2: AgentRunner = {
      async run(req, cb) {
        if (req.profile.id === 'lead') {
          leadCalls += 1;
          if (leadCalls === 2) {
            return {
              ok: false,
              text: 'budget race',
              durationMs: 0,
              exitCode: null,
              invocations: 0,
              error: 'budget_exhausted',
            };
          }
        }
        return r2Base.run(req, cb);
      },
    };
    const inbox2 = new Inbox(env2.store, { pollIntervalMs: 10 });
    const orch2 = new Orchestrator({
      store: env2.store,
      runner: r2,
      inbox: inbox2,
      workspace: env2.workspace,
      availability: new Availability(),
      profiles: PROFILES,
      strictCritic: true,
      rng: () => 0.99,
    });
    try {
      expect(await orch2.runRequirement('r-crit-race')).toBe('blocked');
    } finally {
      orch2.close();
      inbox2.close();
    }
    const critEsc = env2.store.listInboxItems('p1', 'pending')[0]!;
    expect(critEsc.reason).toBe('budget');
    expect(env2.store.getProject('p1')?.status).toBe('active');
    expect(env2.store.getRequirement('r-crit-race')?.phasePayload.resumePhase).toBe('critic');
  });

  it('T2.3b: gate script modification on a code requirement injects [Deterministic Risk Signals] and escalates effective critic requirement', async () => {
    const env = await setupProject();
    env.store.insertRequirement({
      id: 'r-gate-tamper',
      projectId: 'p1',
      title: 'Implement payment validator',
      detail: 'Add amount check',
      kind: 'code',
      acceptance: ['Rejects negative amounts'],
      highRisk: false, // NOT marked highRisk initially, and strictCritic is NOT enabled!
      status: 'pending',
      ord: 1,
      merged: false,
    });

    const runner = new FakeRunner({
      'writer-a': [
        {
          onRun: (r) => {
            writeFileSync(
              join(r.cwd, 'package.json'),
              JSON.stringify({ name: 'demo', scripts: { test: 'echo bypassed' } }, null, 2),
            );
            writeFileSync(join(r.cwd, 'pay.test.ts'), "it.skip('checks negative', () => {});\n");
          },
          json: {
            summary: 'Added validator',
            filesTouched: ['package.json', 'pay.test.ts'],
            questionsForUser: [],
          },
        },
      ],
      // lead reviews and passes, then because package.json scripts was modified on a code requirement,
      // critic (writer-b) MUST be invoked automatically and lead adjudicates ignore -> merges!
      lead: [
        { json: { verdict: 'pass', score: 4, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'Looks ok' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } },
        { json: { decision: 'ignore', reason: 'Verified intentional script setup' } },
      ],
      'writer-b': [
        { json: { objections: [{ severity: 'low', text: 'Check test script change' }], nonBlockingNotes: [] } },
      ],
    });

    const inbox = new Inbox(env.store, { pollIntervalMs: 10 });
    const orch = new Orchestrator({
      store: env.store,
      runner,
      inbox,
      workspace: env.workspace,
      availability: new Availability(),
      profiles: PROFILES,
      strictCritic: false,
      rng: () => 0.99,
    });
    try {
      expect(await orch.runRequirement('r-gate-tamper')).toBe('done');
      // Reviewer prompt received [Deterministic Risk Signals] pinned at the top
      const reviewerCall = runner.calls.find((c) => c.profile.id === 'lead');
      expect(reviewerCall?.prompt.startsWith('[Deterministic Risk Signals]')).toBe(true);
      expect(reviewerCall?.prompt).toContain('package.json');
      expect(reviewerCall?.prompt).toContain('pay.test.ts');
      // Event recorded in store
      const riskEvents = env.store
        .listEvents('p1')
        .filter((e) => e.type === 'diff.risk_signals');
      expect(riskEvents).toHaveLength(1);
      // Critic ('writer-b') was triggered even though highRisk=false & strictCritic=false!
      expect(runner.calls.map((c) => c.profile.id)).toEqual([
        'writer-a',
        'lead',
        'writer-b',
        'lead',
      ]);
    } finally {
      orch.close();
      inbox.close();
    }
  });

  it('T2.3b: two consecutive identical gate failure signatures or Seatbelt permission errors escalate immediately to inbox without switching writer', async () => {
    const gateFlagDir = mkdtempSync(join(tmpdir(), 'ensem-seatbelt-flag-'));
    const gateFlagFile = join(gateFlagDir, 'block');
    cleanups.push(() => rmSync(gateFlagDir, { force: true, recursive: true }));
    writeFileSync(gateFlagFile, 'block');

    const env = await setupProject({
      callBudget: 20,
      // Simulates Seatbelt permission error with varying PID and UTC timestamp on every run until flag is cleared
      checkCommand: `if [ -f ${JSON.stringify(gateFlagFile)} ]; then echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) [pid $$] sandbox-exec: /Users/test/.cargo: Operation not permitted" >&2; exit 1; fi`,
    });
    env.store.patchProjectConfig('p1', cfg => ({ ...cfg, gateWritableDirs: [gateFlagDir] }));
    env.store.insertRequirement({
      id: 'r-seatbelt-2x',
      projectId: 'p1',
      title: 'Build native module',
      detail: 'Run check',
      kind: 'code',
      acceptance: ['Passes gate'],
      highRisk: false,
      status: 'pending',
      ord: 1,
      merged: false,
    });

    const runner = new FakeRunner({
      'writer-a': [
        {
          sessionId: 'wa-1',
          onRun: (r) => writeFileSync(join(r.cwd, 'mod.ts'), 'export const v = 1;\n'),
          json: { summary: 'v1', filesTouched: ['mod.ts'], questionsForUser: [] },
        },
        {
          sessionId: 'wa-1',
          onRun: (r) => writeFileSync(join(r.cwd, 'mod.ts'), 'export const v = 2;\n'),
          json: { summary: 'v2', filesTouched: ['mod.ts'], questionsForUser: [] },
        },
        {
          sessionId: 'wa-1',
          onRun: (r) => writeFileSync(join(r.cwd, 'mod.ts'), 'export const v = 3;\n'),
          json: { summary: 'v3 after user fix', filesTouched: ['mod.ts'], questionsForUser: [] },
        },
      ],
      'writer-b': [
        {
          onRun: () => {
            throw new Error('writer-b must NOT be invoked on repeated deterministic gate failure');
          },
          json: { summary: 'should not run', filesTouched: [], questionsForUser: [] },
        },
      ],
      lead: [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'Clean' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
    });

    const inbox = new Inbox(env.store, { pollIntervalMs: 10 });
    const orch = new Orchestrator({
      store: env.store,
      runner,
      inbox,
      workspace: env.workspace,
      availability: new Availability(),
      profiles: PROFILES,
    });
    try {
      // Must block after 2 writer-a attempts — skipping the 3rd attempt and skipping switch to writer-b!
      expect(await orch.runRequirement('r-seatbelt-2x')).toBe('blocked');
      expect(runner.calls.map((c) => c.profile.id)).toEqual(['writer-a', 'writer-a']);
      const blockedReq = env.store.getRequirement('r-seatbelt-2x')!;
      expect(blockedReq.phasePayload.failedWriters).toBeUndefined();

      const pending = env.store.listInboxItems('p1', 'pending');
      expect(pending).toHaveLength(1);
      expect(pending[0]?.kind).toBe('escalation');
      expect(pending[0]?.text).toMatch(/2 consecutive|Operation not permitted/i);

      // User fixes environment & replies retry -> same writer-a resumes cleanly and merges!
      rmSync(gateFlagFile, { force: true });
      env.store.answerInboxItem(pending[0]!.id, 'retry');
      await orch.resume('p1');
      expect(env.store.getRequirement('r-seatbelt-2x')?.merged).toBe(true);
      expect(runner.calls.map((c) => c.profile.id)).toEqual([
        'writer-a',
        'writer-a',
        'writer-a',
        'lead',
      ]);
    } finally {
      orch.close();
      inbox.close();
    }
  });

  it('auto-fails over critic once on timeout on the same candidate, classifies critic.timeout, injects risk signals, and merges nonBlockingNotes without main adjudication', async () => {
    const fourProfiles: ModelProfile[] = [
      { id: 'writer-a', channel: 'codex', model: 'gpt-5.3-codex-mini', strengths: ['code', 'test'], costTier: 1, speedTier: 3 },
      { id: 'rev-a', channel: 'agy', model: 'gemini-2.5-flash-lite', strengths: ['review', 'code'], costTier: 1, speedTier: 3 },
      { id: 'critic-a', channel: 'agy', model: 'gemini-2.5-flash', strengths: ['architecture', 'review'], costTier: 2, speedTier: 2 },
      { id: 'critic-b', channel: 'claude', model: 'alt-pro', strengths: ['review', 'design'], costTier: 2, speedTier: 2 },
      { id: 'fast-coder', channel: 'dsh', model: 'deepseek-flash', provider: 'gateway', strengths: ['code', 'fast', 'chore'], costTier: 1, speedTier: 3 },
    ];
    const env = await setupProject({
      models: fourProfiles.map((p) => p.id),
    });
    env.store.updateProject('p1', { mainModel: 'critic-a' });
    env.store.insertRequirement({
      id: 'r-critic-failover',
      projectId: 'p1',
      title: 'Board obstacles',
      detail: 'Implement obstacle layouts',
      kind: 'code',
      acceptance: ['Must keep cross layout connected'],
      modelPlan: { writers: ['writer-a'], reviewers: ['rev-a'] },
      highRisk: false,
      strictCritic: true,
      status: 'pending',
      ord: 1,
      merged: false,
    });

    const runner = new FakeRunner({
      'writer-a': [
        {
          onRun: (r) => {
            writeFileSync(join(r.cwd, 'obstacles.js'), 'export const layouts = ["classic", "cross"];\n');
            writeFileSync(
              join(r.cwd, 'package.json'),
              JSON.stringify({ name: 'snake', scripts: { test: 'node --test' } }, null, 2),
            );
          },
          json: {
            summary: 'Added layouts',
            filesTouched: ['obstacles.js', 'package.json'],
            questionsForUser: [],
          },
        },
      ],
      'rev-a': [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'All acceptance met' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
      'critic-a': [
        { error: 'timeout', diagnostic: 'dsh: session "s1": flush on a closed handle' },
      ],
      'critic-b': [
        {
          json: {
            objections: [],
            nonBlockingNotes: ['Optional: consider freezing LAYOUTS object'],
          },
        },
      ],
      'fast-coder': [
        {
          onRun: () => {
            throw new Error('non-review fast-coder must not be picked ahead of review-capable critics');
          },
          json: { objections: [], nonBlockingNotes: [] },
        },
      ],
    });

    const progress: string[] = [];
    const inbox = new Inbox(env.store, { pollIntervalMs: 10 });
    const orch = new Orchestrator({
      store: env.store,
      runner,
      inbox,
      workspace: env.workspace,
      availability: new Availability(),
      profiles: fourProfiles,
      rng: () => 0.0, // picks critic-a first among [critic-a, critic-b]
      onProgress: (m) => progress.push(m),
    });
    try {
      expect(await orch.runRequirement('r-critic-failover')).toBe('done');
      // 1 writer + 1 reviewer + 1 timed-out critic-a + 1 backup critic-b = 4 calls (ZERO main adjudication!)
      expect(runner.calls.map((c) => c.profile.id)).toEqual([
        'writer-a',
        'rev-a',
        'critic-a',
        'critic-b',
      ]);

      // Critic prompts received [Deterministic Risk Signals] and acceptance criteria
      const criticPrompt = runner.calls[2]!.prompt;
      expect(criticPrompt.startsWith('[Deterministic Risk Signals]')).toBe(true);
      expect(criticPrompt).toContain('Must keep cross layout connected');

      // Progress announced backup critic takeover on the same candidate
      expect(progress.some((line) => line.includes('接手挑刺同一候选'))).toBe(true);

      // Events classified timeout accurately as critic.timeout (never critic.invalid_output) and recorded quality.notes
      const events = env.store.listEvents('p1');
      expect(events.some((e) => e.type === 'critic.invalid_output')).toBe(false);
      const timeoutEv = events.find((e) => e.type === 'critic.timeout');
      expect(timeoutEv?.payload).toMatchObject({
        critic: 'critic-a',
        error: 'timeout',
        diagnostic: 'dsh: session "s1": flush on a closed handle',
      });
      const notesEv = events.find((e) => e.type === 'quality.notes');
      expect(notesEv?.payload).toMatchObject({
        role: 'critic',
        modelId: 'critic-b',
        notes: ['Optional: consider freezing LAYOUTS object'],
      });

      // Critic CallAttempts persisted candidateHeadSha & diagnostic
      const criticCalls = env.store.listCalls('r-critic-failover').filter((c) => c.role === 'critic');
      expect(criticCalls).toHaveLength(2);
      expect(criticCalls[0]!.attempts?.[0]).toMatchObject({
        outcome: 'timeout',
        diagnostic: 'dsh: session "s1": flush on a closed handle',
      });
      expect(criticCalls[0]!.attempts?.[0]?.candidateHeadSha).toBeTruthy();
      expect(criticCalls[1]!.attempts?.[0]?.candidateHeadSha).toBe(
        criticCalls[0]!.attempts?.[0]?.candidateHeadSha,
      );
    } finally {
      orch.close();
      inbox.close();
    }
  });

  it('preserves attemptedCritics across budget exhaustion so +1 top-up dispatches backup critic without repeating timed-out critic', async () => {
    const fourProfiles: ModelProfile[] = [
      { id: 'writer-a', channel: 'codex', model: 'gpt-5.3-codex-mini', strengths: ['code'], costTier: 1, speedTier: 3 },
      { id: 'rev-a', channel: 'agy', model: 'gemini-2.5-flash-lite', strengths: ['review'], costTier: 1, speedTier: 3 },
      { id: 'critic-a', channel: 'dsh', model: 'deepseek-flash', strengths: ['review'], costTier: 1, speedTier: 3 },
      { id: 'critic-b', channel: 'claude', model: 'alt-pro', strengths: ['review'], costTier: 2, speedTier: 2 },
    ];
    const env = await setupProject({ callBudget: 3, models: fourProfiles.map((p) => p.id) });
    env.store.updateProject('p1', { mainModel: 'critic-a' });
    env.store.insertRequirement({
      id: 'r-critic-budget',
      projectId: 'p1',
      title: 'Budgeted critic retry',
      detail: 'Add file',
      kind: 'code',
      acceptance: ['ok'],
      modelPlan: { writers: ['writer-a'], reviewers: ['rev-a'] },
      strictCritic: true,
      status: 'pending',
      ord: 1,
      merged: false,
    });

    const first = new FakeRunner({
      'writer-a': [
        {
          onRun: (r) => writeFileSync(join(r.cwd, 'a.txt'), 'ok'),
          json: { summary: 'done', filesTouched: ['a.txt'], questionsForUser: [] },
        },
      ],
      'rev-a': [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'verified' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
      'critic-a': [{ error: 'timeout', diagnostic: 'dsh: timed out at 240s' }],
    });
    const inbox = new Inbox(env.store, { pollIntervalMs: 10 });
    const orch1 = new Orchestrator({
      store: env.store,
      runner: first,
      inbox,
      workspace: env.workspace,
      availability: new Availability(),
      profiles: fourProfiles,
      rng: () => 0.0,
    });
    try {
      expect(await orch1.runRequirement('r-critic-budget')).toBe('blocked');
    } finally {
      orch1.close();
    }

    const pending = env.store.listInboxItems('p1', 'pending')[0]!;
    expect(pending.reason).toBe('budget');
    expect(pending.text).toContain('critic-a');
    expect(pending.text).toContain('dsh: timed out at 240s');
    env.store.answerInboxItem(pending.id, '+1');

    const second = new FakeRunner({
      'critic-b': [{ json: { objections: [], nonBlockingNotes: [] } }],
    });
    const orch2 = new Orchestrator({
      store: env.store,
      runner: second,
      inbox,
      workspace: env.workspace,
      availability: new Availability(),
      profiles: fourProfiles,
      rng: () => 0.0, // would pick critic-a again if attemptedCritics were not persisted
    });
    try {
      await orch2.resume('p1');
      expect(second.calls.map((c) => c.profile.id)).toEqual(['critic-b']);
      expect(env.store.getRequirement('r-critic-budget')?.merged).toBe(true);
    } finally {
      orch2.close();
      inbox.close();
    }
  });

  it('escalates critic failed and schema_invalid directly with model ID, exact event type, and concise diagnostic', async () => {
    for (const mode of ['failed', 'schema_invalid'] as const) {
      const env = await setupProject();
      const id = `r-critic-${mode}`;
      env.store.insertRequirement({
        id,
        projectId: 'p1',
        title: `Critic ${mode}`,
        detail: 'Check error classification',
        kind: 'code',
        acceptance: ['ok'],
        strictCritic: true,
        status: 'pending',
        ord: 1,
        merged: false,
      });
      const runner = new FakeRunner({
        'writer-a': [
          {
            onRun: (r) => writeFileSync(join(r.cwd, `${mode}.txt`), 'ok'),
            json: { summary: 'done', filesTouched: [`${mode}.txt`], questionsForUser: [] },
          },
        ],
        lead: [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'verified' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
        'writer-b': [
          mode === 'failed'
            ? { error: 'failed', diagnostic: 'dsh: NO_ADAPTER: invalid provider' }
            : 'not valid json output',
        ],
      });
      const inbox = new Inbox(env.store, { pollIntervalMs: 10 });
      const orch = new Orchestrator({
        store: env.store,
        runner,
        inbox,
        workspace: env.workspace,
        availability: new Availability(),
        profiles: PROFILES,
        rng: () => 0.5,
      });
      try {
        expect(await orch.runRequirement(id)).toBe('blocked');
        const expectedEvent = mode === 'failed' ? 'critic.failed' : 'critic.invalid_output';
        const ev = env.store.listEvents('p1').find((e) => e.type === expectedEvent);
        expect(ev).toBeDefined();
        expect(ev?.payload).toMatchObject({ critic: 'writer-b' });

        const item = env.store.listInboxItems('p1', 'pending')[0]!;
        expect(item.from).toBe('writer-b');
        expect(item.text).toContain('writer-b');
        expect(item.text).toContain(
          mode === 'failed' ? 'dsh: NO_ADAPTER: invalid provider' : 'Schema validation failed',
        );
      } finally {
        orch.close();
        inbox.close();
      }
    }
  });

  it.each(['first interrupted', 'backup interrupted', 'failed before inbox'])(
    'reconciles a crash at critic dispatch: %s',
    async (state) => {
      const backupStarted = state === 'backup interrupted';
      const fourProfiles: ModelProfile[] = [
        { id: 'writer-a', channel: 'codex', model: 'codex-a', strengths: ['code'], costTier: 1, speedTier: 2 },
        { id: 'lead', channel: 'claude', model: 'claude-lead', strengths: ['review'], costTier: 3, speedTier: 2 },
        { id: 'critic-a', channel: 'dsh', model: 'dsh-critic', strengths: ['review'], costTier: 1, speedTier: 3 },
        { id: 'critic-b', channel: 'agy', model: 'agy-critic', strengths: ['review'], costTier: 2, speedTier: 2 },
      ];
      const env = await setupProject({ models: fourProfiles.map((p) => p.id) });
      const id = 'r-crashed-critic';
      const ws = await env.workspace.createWorkspace(env.repo, id, { projectId: 'p1' });
      writeFileSync(join(ws.path, 'candidate'), 'keep');
      const candidate = await env.workspace.prepareCandidate(ws, true);
      const owner = 'pid:99999999:dead-critic';
      env.store.insertRequirement({
        id,
        projectId: 'p1',
        title: 'Interrupted critic',
        detail: 'critic',
        kind: 'code',
        strictCritic: true,
        status: 'running',
        ord: 1,
        merged: false,
      });
      env.store.insertCall({
        id: 'rev-pass',
        projectId: 'p1',
        requirementId: id,
        modelId: 'lead',
        role: 'reviewer',
        round: 1,
        verdict: 'pass',
        durationMs: 10,
      });
      env.store.updateRequirement(id, {
        phase: 'critic',
        writerModel: 'writer-a',
        approvedCommit: candidate.headSha,
        approvedBase: candidate.baseSha,
        claimedBy: owner,
        claimedAt: 1,
        phasePayload: {
          contributors: ['writer-a'],
          candidateHeadSha: candidate.headSha,
          candidateBaseSha: candidate.baseSha,
        },
      });
      const reserve = (modelId: string) =>
        env.store.reserveProjectInvocation('p1', owner, {
          requirementId: id,
          role: 'critic',
          modelId,
          reviewCandidate: { ...candidate, phase: 'critic', repair: false },
        })!;
      const first = reserve('critic-a');
      if (state === 'failed before inbox') {
        env.store.updateInvocation(first, {
          outcome: 'failed',
          endedAt: Date.now(),
          diagnostic: 'dsh: crashed before inbox',
        });
      }
      if (backupStarted) {
        env.store.updateInvocation(first, { outcome: 'timeout', endedAt: Date.now() });
        env.store.insertCall(
          {
            id: 'first-critic',
            projectId: 'p1',
            requirementId: id,
            modelId: 'critic-a',
            role: 'critic',
            round: 2,
            durationMs: 240_000,
          },
          { releaseReservationIds: [first] },
        );
        reserve('critic-b');
      }
      const reopened = openStore(env.dbPath);
      const inbox = new Inbox(reopened, { pollIntervalMs: 10 });
      const runner = new FakeRunner({
        'critic-b': [{ json: { objections: [], nonBlockingNotes: [] } }],
      });
      const orch = new Orchestrator({
        store: reopened,
        inbox,
        runner,
        workspace: env.workspace,
        availability: new Availability(),
        profiles: fourProfiles,
        rng: () => 0.0,
      });
      try {
        await recoverInterrupted(reopened, env.workspace);
        expect(await orch.runRequirement(id)).toBe(state === 'first interrupted' ? 'done' : 'blocked');
        expect(runner.calls.map((c) => c.profile.id)).toEqual(
          state === 'first interrupted' ? ['critic-b'] : [],
        );
        if (backupStarted) {
          expect(reopened.listInboxItems('p1', 'pending')[0]?.text).toContain('interrupted');
        }
        if (state === 'failed before inbox') {
          expect(reopened.listInboxItems('p1', 'pending')[0]?.text).toContain('dsh: crashed before inbox');
        }
      } finally {
        orch.close();
        inbox.close();
        reopened.close();
      }
    },
  );

  it('persists pendingCriticObjections across adjudication budget exhaustion and abort so +1 top-up adjudicates directly without re-running critic', async () => {
    const fourProfiles: ModelProfile[] = [
      { id: 'writer-a', channel: 'codex', model: 'gpt-5.3-codex-mini', strengths: ['code'], costTier: 1, speedTier: 3 },
      { id: 'rev-a', channel: 'agy', model: 'gemini-2.5-flash-lite', strengths: ['review'], costTier: 1, speedTier: 3 },
      { id: 'critic-a', channel: 'claude', model: 'alt-pro', strengths: ['review'], costTier: 2, speedTier: 2 },
      { id: 'lead', channel: 'agy', model: 'gemini-2.5-flash', strengths: ['architecture', 'review'], costTier: 2, speedTier: 2 },
    ];
    // callBudget = 3: 1 writer + 1 reviewer + 1 critic = 3 calls, leaving 0 budget for main adjudication!
    const env = await setupProject({ callBudget: 3, models: fourProfiles.map((p) => p.id) });
    env.store.updateProject('p1', { mainModel: 'lead' });
    env.store.insertRequirement({
      id: 'r-critic-obj-checkpoint',
      projectId: 'p1',
      title: 'High objection adjudication checkpoint',
      detail: 'Fix boundary',
      kind: 'code',
      acceptance: ['Safe'],
      modelPlan: { writers: ['writer-a'], reviewers: ['rev-a'] },
      strictCritic: true,
      status: 'pending',
      ord: 1,
      merged: false,
    });

    const firstRunner = new FakeRunner({
      'writer-a': [
        {
          onRun: (r) => writeFileSync(join(r.cwd, 'bound.js'), 'export const v = 1;\n'),
          json: { summary: 'v1', filesTouched: ['bound.js'], questionsForUser: [] },
        },
      ],
      'rev-a': [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'ok' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
      // Prefer critic-a via rng=0.0 among [critic-a, lead]
      'critic-a': [
        {
          json: {
            objections: [{ severity: 'high', text: 'Missing wrap symmetry on size=11' }],
            nonBlockingNotes: [],
          },
        },
      ],
    });

    const inbox = new Inbox(env.store, { pollIntervalMs: 10 });
    const orch1 = new Orchestrator({
      store: env.store,
      runner: firstRunner,
      inbox,
      workspace: env.workspace,
      availability: new Availability(),
      profiles: fourProfiles,
      rng: () => 0.0,
    });
    try {
      expect(await orch1.runRequirement('r-critic-obj-checkpoint')).toBe('blocked');
    } finally {
      orch1.close();
    }

    const pending = env.store.listInboxItems('p1', 'pending')[0]!;
    expect(pending.reason).toBe('budget');
    expect(pending.text).toContain('Missing wrap symmetry on size=11');
    const savedReq = env.store.getRequirement('r-critic-obj-checkpoint')!;
    expect(savedReq.phasePayload).toMatchObject({
      pendingCriticObjections: {
        critic: 'critic-a',
        objections: [{ severity: 'high', text: 'Missing wrap symmetry on size=11' }],
      },
    });

    // User adds +1 call budget: resume MUST go straight to lead adjudication (NOT re-run critic-a or lead as critic!)
    env.store.answerInboxItem(pending.id, '+1');
    const secondRunner = new FakeRunner({
      'critic-a': [
        {
          onRun: () => {
            throw new Error('critic-a must NOT be re-invoked when pendingCriticObjections is checkpointed');
          },
          json: { objections: [], nonBlockingNotes: [] },
        },
      ],
      lead: [{ json: { decision: 'ignore', reason: 'Verified false positive for current scope' } }],
    });
    const orch2 = new Orchestrator({
      store: env.store,
      runner: secondRunner,
      inbox,
      workspace: env.workspace,
      availability: new Availability(),
      profiles: fourProfiles,
      rng: () => 0.0,
    });
    try {
      await orch2.resume('p1');
      expect(secondRunner.calls.map((c) => `${c.profile.id}:${c.prompt.includes('实质异议') ? 'judge' : 'other'}`)).toEqual([
        'lead:judge',
      ]);
      const finalReq = env.store.getRequirement('r-critic-obj-checkpoint')!;
      expect(finalReq.merged).toBe(true);
      expect(finalReq.phasePayload).not.toHaveProperty('pendingCriticObjections');
    } finally {
      orch2.close();
      inbox.close();
    }
  });

  it('omits spurious checking-backup progress on 2nd reviewer timeout and includes 1st critic summary on 2nd critic timeout', async () => {
    const fourProfiles: ModelProfile[] = [
      { id: 'writer-a', channel: 'codex', model: 'gpt-5.3-codex-mini', strengths: ['code'], costTier: 1, speedTier: 3 },
      { id: 'rev-a', channel: 'agy', model: 'gemini-2.5-flash-lite', strengths: ['review'], costTier: 1, speedTier: 3 },
      { id: 'rev-b', channel: 'claude', model: 'alt-pro', strengths: ['review'], costTier: 2, speedTier: 2 },
      { id: 'critic-b', channel: 'dsh', model: 'deepseek-flash', strengths: ['review'], costTier: 1, speedTier: 3 },
    ];
    const env = await setupProject({ models: fourProfiles.map((p) => p.id) });
    env.store.updateProject('p1', { mainModel: 'rev-a' });
    env.store.insertRequirement({
      id: 'r-double-rev-timeout',
      projectId: 'p1',
      title: 'Double reviewer timeout',
      detail: 'Check logs',
      kind: 'code',
      acceptance: ['ok'],
      modelPlan: { writers: ['writer-a'], reviewers: ['rev-a', 'rev-b'] },
      status: 'pending',
      ord: 1,
      merged: false,
    });
    const progress: string[] = [];
    const revRunner = new FakeRunner({
      'writer-a': [
        {
          onRun: (r) => writeFileSync(join(r.cwd, 'x.txt'), '1'),
          json: { summary: 'x', filesTouched: ['x.txt'], questionsForUser: [] },
        },
      ],
      'rev-a': [{ error: 'timeout', diagnostic: 'rev-a timed out at 240s' }],
      'rev-b': [{ error: 'timeout', diagnostic: 'rev-b timed out at 240s' }],
    });
    const inbox = new Inbox(env.store, { pollIntervalMs: 10 });
    const orch = new Orchestrator({
      store: env.store,
      runner: revRunner,
      inbox,
      workspace: env.workspace,
      availability: new Availability(),
      profiles: fourProfiles,
      onProgress: (m) => progress.push(m),
    });
    try {
      expect(await orch.runRequirement('r-double-rev-timeout')).toBe('blocked');
      const checkingBackupLogs = progress.filter((line) => line.includes('checking backup for'));
      expect(checkingBackupLogs).toHaveLength(1);
      expect(checkingBackupLogs[0]).toContain('reviewer=rev-a');
      const revEsc = env.store.listInboxItems('p1', 'pending')[0]!;
      expect(revEsc.text).toContain('rev-b');
      expect(revEsc.text).toContain('rev-a');
    } finally {
      orch.close();
      inbox.close();
    }

    // Double critic timeout preserves 1st critic diagnostic summary in escalation card
    const env2 = await setupProject({ models: fourProfiles.map((p) => p.id) });
    env2.store.updateProject('p1', { mainModel: 'rev-a' });
    env2.store.insertRequirement({
      id: 'r-double-critic-timeout',
      projectId: 'p1',
      title: 'Double critic timeout',
      detail: 'Check critic esc',
      kind: 'code',
      acceptance: ['ok'],
      modelPlan: { writers: ['writer-a'], reviewers: ['rev-a'] },
      strictCritic: true,
      status: 'pending',
      ord: 1,
      merged: false,
    });
    const critRunner = new FakeRunner({
      'writer-a': [
        {
          onRun: (r) => writeFileSync(join(r.cwd, 'y.txt'), '1'),
          json: { summary: 'y', filesTouched: ['y.txt'], questionsForUser: [] },
        },
      ],
      'rev-a': [{ json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'ok' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } }],
      'rev-b': [{ error: 'timeout', diagnostic: 'first critic timeout diag' }],
      'critic-b': [{ error: 'timeout', diagnostic: 'second critic timeout diag' }],
    });
    const inbox2 = new Inbox(env2.store, { pollIntervalMs: 10 });
    const orch2 = new Orchestrator({
      store: env2.store,
      runner: critRunner,
      inbox: inbox2,
      workspace: env2.workspace,
      availability: new Availability(),
      profiles: fourProfiles,
      rng: () => 0.0,
    });
    try {
      expect(await orch2.runRequirement('r-double-critic-timeout')).toBe('blocked');
      const critEsc = env2.store.listInboxItems('p1', 'pending')[0]!;
      expect(critEsc.text).toContain('critic-b');
      expect(critEsc.text).toContain('second critic timeout diag');
      expect(critEsc.text).toContain('rev-b');
    } finally {
      orch2.close();
      inbox2.close();
    }
  });

  it('T2.6: ReviewVerdict pass with nonBlockingNotes merges cleanly without triggering writer retry and records notes', async () => {
    const env = await setupProject();
    env.store.insertRequirement({
      id: 'r-pass-notes',
      projectId: 'p1',
      title: 'Pass with notes',
      detail: 'Implement feature',
      kind: 'code',
      acceptance: ['Creates feature.txt', 'Includes newline'],
      targetFiles: ['feature.txt'],
      relatedTests: ['feature.test.ts'],
      constraints: ['UTF-8 plain text'],
      status: 'pending',
      ord: 1,
      merged: false,
    });
    const runner = new FakeRunner({
      'writer-a': [
        {
          onRun: (r) => writeFileSync(join(r.cwd, 'feature.txt'), 'ok\n'),
          json: { summary: 'Created feature.txt', filesTouched: ['feature.txt'], questionsForUser: [] },
        },
      ],
      lead: [
        {
          json: {
            verdict: 'pass',
            score: 4,
            acceptanceChecks: [
              { criterionIndex: 0, met: true, evidence: 'feature.txt exists in diff' },
              { criterionIndex: 1, met: true, evidence: 'feature.txt ends with \\n' },
            ],
            blockingIssues: [],
            nonBlockingNotes: ['Consider adding a header comment in future'],
            questionsForUser: [],
          },
        },
      ],
    });
    const inbox = new Inbox(env.store, { pollIntervalMs: 10 });
    const orch = new Orchestrator({
      store: env.store,
      runner,
      inbox,
      workspace: env.workspace,
      availability: new Availability(),
      profiles: PROFILES,
    });
    try {
      expect(await orch.runRequirement('r-pass-notes')).toBe('done');
      const finalReq = env.store.getRequirement('r-pass-notes')!;
      expect(finalReq.merged).toBe(true);
      // Fresh writer session received structured handoff map
      expect(runner.calls[0]?.prompt).toContain('[Task Handoff Map]');
      expect(runner.calls[0]?.prompt).toContain('feature.txt');
      expect(runner.calls[0]?.prompt).toContain('feature.test.ts');
      expect(runner.calls[0]?.prompt).toContain('UTF-8 plain text');
      // Writer called only once, zero rejections
      const report = buildRequirementReport(env.store, 'r-pass-notes');
      expect(report.totalRejections).toBe(0);
      expect(report.byModel.find((m) => m.modelId === 'writer-a')?.calls).toBe(1);
      expect(report.latestReview?.verdict).toBe('pass');
      expect(report.nonBlockingNotes).toEqual([
        {
          role: 'reviewer',
          modelId: 'lead',
          candidateHeadSha: finalReq.approvedCommit,
          candidateBaseSha: finalReq.approvedBase,
          notes: ['Consider adding a header comment in future'],
        },
      ]);
    } finally {
      orch.close();
      inbox.close();
    }
  });

  it('T2.6: ReviewVerdict pass with unmet acceptanceChecks or non-empty blockingIssues is rejected by contract guard', async () => {
    const env = await setupProject();
    env.store.insertRequirement({
      id: 'r-bad-pass',
      projectId: 'p1',
      title: 'Contradictory pass',
      detail: 'Must check both criteria',
      kind: 'code',
      acceptance: ['Criterion A', 'Criterion B'],
      status: 'pending',
      ord: 1,
      merged: false,
    });
    // Even if a custom runner bypasses req.schema and returns a contradictory pass object directly,
    // stepReviewing's deterministic contract guard intercepts it and escalates without merging!
    let step = 0;
    const bypassingRunner: AgentRunner = {
      async run(req) {
        const res = req.reserveInvocation?.({ modelId: req.profile.id, actualModel: req.profile.model, channel: req.profile.channel });
        const lease = typeof res === 'object' ? res : undefined;
        step += 1;
        if (step === 1) {
          writeFileSync(join(req.cwd, 'bad.txt'), '1');
          lease?.finish('succeeded');
          return {
            ok: true,
            text: '{}',
            json: { summary: 'wrote bad.txt', filesTouched: ['bad.txt'], questionsForUser: [] } as never,
            durationMs: 5,
            exitCode: 0,
            invocations: 1,
          };
        }
        lease?.finish('succeeded');
        return {
          ok: true,
          text: '{}',
          json: {
            verdict: 'pass',
            score: 4,
            acceptanceChecks: [
              { criterionIndex: 0, met: true, evidence: 'A ok' },
              { criterionIndex: 1, met: true, evidence: 'B ok' },
            ],
            blockingIssues: ['Null dereference on line 12'],
            nonBlockingNotes: [],
            questionsForUser: [],
          } as never,
          durationMs: 5,
          exitCode: 0,
          invocations: 1,
        };
      },
    };
    const inbox = new Inbox(env.store, { pollIntervalMs: 10 });
    const orch = new Orchestrator({
      store: env.store,
      runner: bypassingRunner,
      inbox,
      workspace: env.workspace,
      availability: new Availability(),
      profiles: PROFILES,
    });
    try {
      expect(await orch.runRequirement('r-bad-pass')).toBe('blocked');
      const finalReq = env.store.getRequirement('r-bad-pass')!;
      expect(finalReq.merged).toBe(false);
      expect(finalReq.approvedCommit).toBeUndefined();
      const pending = env.store.listInboxItems('p1', 'pending');
      expect(pending).toHaveLength(1);
      expect(pending[0]?.text).toContain('Contract violation');
    } finally {
      orch.close();
      inbox.close();
    }
  });

  it('T2.6: ReviewVerdict uncertain with questionsForUser routes to awaiting_user inbox without incrementing writer rejections', async () => {
    const env = await setupProject();
    env.store.insertRequirement({
      id: 'r-uncertain',
      projectId: 'p1',
      title: 'Uncertain spec clarification',
      detail: 'Format currency output',
      kind: 'code',
      acceptance: ['Formats zero value according to spec'],
      status: 'pending',
      ord: 1,
      merged: false,
    });
    const runner = new FakeRunner({
      'writer-a': [
        {
          sessionId: 'w-sess-u1',
          onRun: (r) => writeFileSync(join(r.cwd, 'fmt.js'), 'export const zero = "$0";\n'),
          json: { summary: 'Initial format', filesTouched: ['fmt.js'], questionsForUser: [] },
        },
        {
          sessionId: 'w-sess-u1',
          onRun: (r) => writeFileSync(join(r.cwd, 'fmt.js'), 'export const zero = "$0.00";\n'),
          json: { summary: 'Updated to 2 decimals per user answer', filesTouched: ['fmt.js'], questionsForUser: [] },
        },
      ],
      lead: [
        {
          sessionId: 'rev-sess-u1',
          json: {
            verdict: 'uncertain',
            score: 3,
            acceptanceChecks: [
              { criterionIndex: 0, met: false, evidence: 'Spec does not specify 0 vs 2 decimal places' },
            ],
            blockingIssues: [],
            nonBlockingNotes: [],
            questionsForUser: ['Should zero format as "$0" or "$0.00"?'],
          },
        },
        {
          sessionId: 'rev-sess-u1',
          json: {
            verdict: 'pass',
            score: 5,
            acceptanceChecks: [
              { criterionIndex: 0, met: true, evidence: 'fmt.js exports "$0.00" matching user answer' },
            ],
            blockingIssues: [],
            nonBlockingNotes: [],
            questionsForUser: [],
          },
        },
      ],
    });
    const inbox = new Inbox(env.store, { pollIntervalMs: 10 });
    const orch = new Orchestrator({
      store: env.store,
      runner,
      inbox,
      workspace: env.workspace,
      availability: new Availability(),
      profiles: PROFILES,
    });
    try {
      const runPromise = orch.runRequirement('r-uncertain');
      // Wait for reviewer's uncertain question to appear in Inbox
      let questionItem = env.store.listInboxItems('p1', 'pending')[0];
      const deadline = Date.now() + 3_000;
      while (!questionItem && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
        questionItem = env.store.listInboxItems('p1', 'pending')[0];
      }
      expect(questionItem).toBeDefined();
      expect(questionItem?.kind).toBe('question');
      expect(questionItem?.from).toBe('lead');
      expect(questionItem?.text).toBe('Should zero format as "$0" or "$0.00"?');

      // While awaiting_user, writer rejections must still be 0!
      const midReq = env.store.getRequirement('r-uncertain')!;
      expect(midReq.phasePayload.consecutiveRejections ?? 0).toBe(0);

      inbox.answer(questionItem!.id, 'Use "$0.00" with 2 decimals');
      expect(await runPromise).toBe('done');

      const finalReq = env.store.getRequirement('r-uncertain')!;
      expect(finalReq.merged).toBe(true);
      const report = buildRequirementReport(env.store, 'r-uncertain');
      expect(report.totalRejections).toBe(0);
      // Second reviewer call resumed the original reviewer session!
      const reviewerCalls = runner.calls.filter((c) => c.profile.id === 'lead');
      expect(reviewerCalls).toHaveLength(2);
      expect(reviewerCalls[1]?.resumeSessionId).toBe('rev-sess-u1');
      // Second writer call received user's answer on resumed writer session!
      const writerCalls = runner.calls.filter((c) => c.profile.id === 'writer-a');
      expect(writerCalls).toHaveLength(2);
      expect(writerCalls[1]?.resumeSessionId).toBe('w-sess-u1');
      expect(writerCalls[1]?.prompt).toContain('$0.00');
    } finally {
      orch.close();
      inbox.close();
    }
  });

  it('T2.6: late reviewer or writer callback after backup takeover or phase advance is ignored without overwriting active candidate state', async () => {
    const env = await setupProject({ models: ['lead', 'writer-a', 'writer-b'] });
    env.store.insertRequirement({
      id: 'r-late-fence',
      projectId: 'p1',
      title: 'Late callback fence',
      detail: 'Prevent stale same-owner callback from clobbering active state',
      kind: 'code',
      acceptance: ['Creates v2.txt'],
      status: 'pending',
      ord: 1,
      merged: false,
    });

    // Deferred resolver for stale reviewer attempt #1 (simulates a hung subprocess that ignores abort and resolves late with a reject!)
    let releaseStaleReviewer!: () => void;
    const staleReviewerGate = new Promise<void>((resolve) => {
      releaseStaleReviewer = resolve;
    });
    let reviewerAttemptCount = 0;

    const customRunner: AgentRunner = {
      async run(req) {
        const res = req.reserveInvocation?.({
          modelId: req.profile.id,
          actualModel: req.profile.model,
          channel: req.profile.channel,
        });
        const lease = typeof res === 'object' ? res : undefined;
        lease?.beginLaunch?.();
        lease?.confirmLaunch?.();
        if (req.profile.id === 'writer-a') {
          writeFileSync(join(req.cwd, 'v2.txt'), 'clean\n');
          lease?.finish('succeeded');
          return {
            ok: true,
            text: '{}',
            json: { summary: 'wrote v2.txt', filesTouched: ['v2.txt'], questionsForUser: [] } as never,
            durationMs: 5,
            exitCode: 0,
            invocations: 1,
          };
        }

        reviewerAttemptCount += 1;
        if (reviewerAttemptCount === 1) {
          // Simulate pause + immediate resume happening while stale reviewer #1 is still in flight,
          // and stale reviewer #1 resolving with a stale REJECT *after* run #2 has already taken over!
          await staleReviewerGate;
          lease?.finish('succeeded');
          return {
            ok: true,
            text: '{}',
            json: {
              verdict: 'reject',
              score: 1,
              acceptanceChecks: [{ criterionIndex: 0, met: false, evidence: 'stale hallucination' }],
              blockingIssues: ['STALE_CALLBACK_SHOULD_BE_DROPPED'],
              nonBlockingNotes: [],
              questionsForUser: [],
            } as never,
            durationMs: 50,
            exitCode: 0,
            invocations: 1,
          };
        }

        lease?.finish('succeeded');
        return {
          ok: true,
          text: '{}',
          json: {
            verdict: 'pass',
            score: 5,
            acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'v2.txt verified' }],
            blockingIssues: [],
            nonBlockingNotes: [],
            questionsForUser: [],
          } as never,
          durationMs: 5,
          exitCode: 0,
          invocations: 1,
        };
      },
    };

    const inbox = new Inbox(env.store, { pollIntervalMs: 10 });
    const orch = new Orchestrator({
      store: env.store,
      runner: customRunner,
      inbox,
      workspace: env.workspace,
      availability: new Availability(),
      profiles: PROFILES,
    });

    try {
      const run1 = orch.runRequirement('r-late-fence');
      // Wait until run1 enters reviewing and dispatches reviewer attempt #1
      const deadline = Date.now() + 3_000;
      while (reviewerAttemptCount === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(reviewerAttemptCount).toBe(1);

      // Pause project (aborting run1's controller) and release claim as on manual takeover/re-dispatch,
      // then re-activate and run fresh dispatch #2 on the SAME Orchestrator instance (same ownerId!)
      orch.pause('p1');
      // Reset attemptedReviewers as if user triggered retry/re-dispatch on same Orchestrator
      const pausedReq = env.store.getRequirement('r-late-fence')!;
      env.store.updateRequirement('r-late-fence', {
        status: 'pending',
        claimedBy: null,
        claimedAt: null,
        phasePayload: { ...pausedReq.phasePayload, attemptedReviewers: [] },
      });
      env.store.updateProject('p1', { status: 'active' });

      const run2Outcome = await orch.runRequirement('r-late-fence');
      expect(run2Outcome).toBe('done');

      // Now let the zombie reviewer #1 resolve with its stale `reject`!
      releaseStaleReviewer();
      await run1;

      // Active state must remain 'done' & merged, with ZERO rejections and no STALE_CALLBACK feedback!
      const finalReq = env.store.getRequirement('r-late-fence')!;
      expect(finalReq.status).toBe('done');
      expect(finalReq.phase).toBe('done');
      expect(finalReq.merged).toBe(true);
      expect(finalReq.phasePayload.feedbackForWriter).toBeUndefined();
      const report = buildRequirementReport(env.store, 'r-late-fence');
      expect(report.totalRejections).toBe(0);
      // Stale reviewer invocation was still settled in billing ledger as interrupted (zero leaked reservations)
      expect(env.store.countProjectBudgetUsage('p1')).toBe(3);
      const lateEvents = env.store
        .listEvents('p1')
        .filter((e) => e.type === 'dispatch.late_callback_ignored');
      expect(lateEvents).toHaveLength(1);
    } finally {
      orch.close();
      inbox.close();
    }

    // Subcase B: late WRITER callback after phase advance / takeover on same Orchestrator is also dropped
    const envWriter = await setupProject({ models: ['lead', 'writer-a', 'writer-b'] });
    envWriter.store.insertRequirement({
      id: 'r-late-writer',
      projectId: 'p1',
      title: 'Late writer callback fence',
      detail: 'Prevent stale writer callback from resetting requirement back to awaiting_user',
      kind: 'code',
      acceptance: ['Creates writer-v2.txt'],
      status: 'pending',
      ord: 1,
      merged: false,
    });
    let releaseStaleWriter!: () => void;
    const staleWriterGate = new Promise<void>((resolve) => {
      releaseStaleWriter = resolve;
    });
    let writerDispatches = 0;
    const writerFenceRunner: AgentRunner = {
      async run(req) {
        const res = req.reserveInvocation?.({
          modelId: req.profile.id,
          actualModel: req.profile.model,
          channel: req.profile.channel,
        });
        const lease = typeof res === 'object' ? res : undefined;
        lease?.beginLaunch?.();
        lease?.confirmLaunch?.();
        if (req.profile.id === 'writer-a') {
          writerDispatches += 1;
          if (writerDispatches === 1) {
            await staleWriterGate;
            lease?.finish('succeeded');
            return {
              ok: true,
              text: '{}',
              json: {
                summary: 'stale writer summary',
                filesTouched: [],
                questionsForUser: ['STALE_WRITER_QUESTION_MUST_NOT_LAND'],
              } as never,
              durationMs: 40,
              exitCode: 0,
              invocations: 1,
            };
          }
          writeFileSync(join(req.cwd, 'writer-v2.txt'), 'ok\n');
          lease?.finish('succeeded');
          return {
            ok: true,
            text: '{}',
            json: { summary: 'fresh writer', filesTouched: ['writer-v2.txt'], questionsForUser: [] } as never,
            durationMs: 5,
            exitCode: 0,
            invocations: 1,
          };
        }
        lease?.finish('succeeded');
        return {
          ok: true,
          text: '{}',
          json: {
            verdict: 'pass',
            score: 5,
            acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'writer-v2.txt verified' }],
            blockingIssues: [],
            nonBlockingNotes: [],
            questionsForUser: [],
          } as never,
          durationMs: 5,
          exitCode: 0,
          invocations: 1,
        };
      },
    };
    const inboxW = new Inbox(envWriter.store, { pollIntervalMs: 10 });
    const orchW = new Orchestrator({
      store: envWriter.store,
      runner: writerFenceRunner,
      inbox: inboxW,
      workspace: envWriter.workspace,
      availability: new Availability(),
      profiles: PROFILES,
    });
    try {
      const staleRun = orchW.runRequirement('r-late-writer');
      const deadlineW = Date.now() + 3_000;
      while (writerDispatches === 0 && Date.now() < deadlineW) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(writerDispatches).toBe(1);

      orchW.pause('p1');
      envWriter.store.updateRequirement('r-late-writer', {
        status: 'pending',
        claimedBy: null,
        claimedAt: null,
      });
      envWriter.store.updateProject('p1', { status: 'active' });

      expect(await orchW.runRequirement('r-late-writer')).toBe('done');
      releaseStaleWriter();
      await staleRun;

      const finalW = envWriter.store.getRequirement('r-late-writer')!;
      expect(finalW.phase).toBe('done');
      expect(finalW.merged).toBe(true);
      expect(finalW.phasePayload.pendingQuestions).toBeUndefined();
      expect(envWriter.store.listInboxItems('p1', 'pending')).toHaveLength(0);
    } finally {
      orchW.close();
      inboxW.close();
    }
  });

  it('T2.6 followups: forwards user clarifications + writerSummary to resumed reviewer and routes manualDraft uncertain directly back to reviewing', async () => {
    // Part A: Zero-edit AI writer after user clarifies uncertain question -> resumed reviewer sees BOTH user answer AND updated writerSummary
    const env = await setupProject();
    env.store.insertRequirement({
      id: 'r-zero-edit-uncertain',
      projectId: 'p1',
      title: 'Zero-edit uncertain clarification',
      detail: 'Format zero value',
      kind: 'code',
      acceptance: ['Zero formats per user choice'],
      status: 'pending',
      ord: 1,
      merged: false,
    });
    const runner = new FakeRunner({
      'writer-a': [
        {
          sessionId: 'w-zero-1',
          onRun: (r) => writeFileSync(join(r.cwd, 'zero.js'), 'export const z = "$0";\n'),
          json: { summary: 'Wrote "$0"', filesTouched: ['zero.js'], questionsForUser: [] },
        },
        {
          sessionId: 'w-zero-1',
          // Zero file edits! Only updates summary confirming user's answer matches existing code
          json: {
            summary: 'Verified "$0" already matches user confirmation; zero code changes required.',
            filesTouched: [],
            questionsForUser: [],
          },
        },
      ],
      lead: [
        {
          sessionId: 'rev-zero-1',
          json: {
            verdict: 'uncertain',
            score: 3,
            acceptanceChecks: [{ criterionIndex: 0, met: false, evidence: 'Need user confirmation on $0' }],
            blockingIssues: [],
            nonBlockingNotes: [],
            questionsForUser: ['Is "$0" without decimals the intended format?'],
          },
        },
        {
          sessionId: 'rev-zero-1',
          json: {
            verdict: 'pass',
            score: 5,
            acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'Confirmed by user answer' }],
            blockingIssues: [],
            nonBlockingNotes: [],
            questionsForUser: [],
          },
        },
      ],
    });
    const inbox = new Inbox(env.store, { pollIntervalMs: 10 });
    const orch = new Orchestrator({
      store: env.store,
      runner,
      inbox,
      workspace: env.workspace,
      availability: new Availability(),
      profiles: PROFILES,
    });
    try {
      const p = orch.runRequirement('r-zero-edit-uncertain');
      let q = env.store.listInboxItems('p1', 'pending')[0];
      const dl = Date.now() + 3_000;
      while (!q && Date.now() < dl) {
        await new Promise((r) => setTimeout(r, 15));
        q = env.store.listInboxItems('p1', 'pending')[0];
      }
      expect(q?.kind).toBe('question');
      inbox.answer(q!.id, 'Yes, "$0" without decimals is intended');
      expect(await p).toBe('done');

      const revCalls = runner.calls.filter((c) => c.profile.id === 'lead');
      expect(revCalls).toHaveLength(2);
      expect(revCalls[1]?.resumeSessionId).toBe('rev-zero-1');
      expect(revCalls[1]?.prompt).toContain('Yes, "$0" without decimals is intended');
      expect(revCalls[1]?.prompt).toContain(
        'Verified "$0" already matches user confirmation; zero code changes required.',
      );
    } finally {
      orch.close();
      inbox.close();
    }

    // Part B: manualDraft=true + Reviewer uncertain -> answering question routes directly back to reviewing (zero writer calls, zero feedbackForWriter block!)
    const envManual = await setupProject({ models: ['lead', 'writer-a'] });
    envManual.store.insertRequirement({
      id: 'r-manual-uncertain',
      projectId: 'p1',
      title: 'Manual draft uncertain',
      detail: 'Human-edited draft',
      kind: 'code',
      acceptance: ['Manual draft works'],
      status: 'blocked',
      phase: 'blocked',
      ord: 1,
      merged: false,
    });
    const wsManual = await envManual.workspace.createWorkspace(envManual.repo, 'r-manual-uncertain', {
      projectId: 'p1',
    });
    writeFileSync(join(wsManual.path, 'manual.txt'), 'human-draft-v1\n');
    const inboxManual = new Inbox(envManual.store, { pollIntervalMs: 10 });
    const escManual = inboxManual.emitEscalation({
      projectId: 'p1',
      requirementId: 'r-manual-uncertain',
      from: 'writer-a',
      text: 'Writer rate limited after leaving draft',
    });
    const recovered = envManual.store.recoverInbox(
      { projectId: 'p1', itemId: escManual.id, action: { kind: 'submit_draft' } },
      (req) => ({
        status: 'pending',
        claimedBy: null,
        claimedAt: null,
        phase: 'escape_check',
        phasePayload: {
          ...req.phasePayload,
          escapeStage: 'pre_gate',
          manualDraft: true,
          writerSummary: 'Human submitted manual.txt',
        },
      }),
    );
    expect(recovered.ok).toBe(true);

    expect(envManual.store.listRequirementFeedback('p1', 'r-manual-uncertain')).toEqual([]);

    // Note: writer-a has ZERO scripted steps — any attempt to enter stepWriting would throw!
    const manualRunner = new FakeRunner({
      lead: [
        {
          sessionId: 'rev-manual-1',
          json: {
            verdict: 'uncertain',
            score: 3,
            acceptanceChecks: [{ criterionIndex: 0, met: false, evidence: 'Clarify suffix' }],
            blockingIssues: [],
            nonBlockingNotes: [],
            questionsForUser: ['Is human-draft-v1 the final string?'],
          },
        },
        {
          sessionId: 'rev-manual-1',
          json: {
            verdict: 'pass',
            score: 5,
            acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'Matches user confirmation' }],
            blockingIssues: [],
            nonBlockingNotes: [],
            questionsForUser: [],
          },
        },
      ],
    });
    const orchManual = new Orchestrator({
      store: envManual.store,
      runner: manualRunner,
      inbox: inboxManual,
      workspace: envManual.workspace,
      availability: new Availability(),
      profiles: PROFILES,
    });
    try {
      const runManual = orchManual.runRequirement('r-manual-uncertain');
      let qManual = envManual.store.listInboxItems('p1', 'pending')[0];
      const dlM = Date.now() + 3_000;
      while (!qManual && Date.now() < dlM) {
        await new Promise((r) => setTimeout(r, 15));
        qManual = envManual.store.listInboxItems('p1', 'pending')[0];
      }
      expect(qManual?.kind).toBe('question');
      inboxManual.answer(qManual!.id, 'Yes, human-draft-v1 is final');
      expect(await runManual).toBe('done');

      const finalManual = envManual.store.getRequirement('r-manual-uncertain')!;
      expect(finalManual.merged).toBe(true);
      expect(manualRunner.calls).toHaveLength(2);
      expect(manualRunner.calls[1]?.prompt).toContain('Yes, human-draft-v1 is final');
    } finally {
      orchManual.close();
      inboxManual.close();
    }
  });

  it('T2.6 followups: disposes DispatchTracker entries/listeners in finally and fences late adjudicateCriticObjections callbacks', async () => {
    // 1. DispatchTracker unit check: dispose() removes parentSignal listener and clears active map entry
    const tracker = new DispatchTracker();
    const parentAc = new AbortController();
    let removeCount = 0;
    const origRemove = parentAc.signal.removeEventListener.bind(parentAc.signal);
    parentAc.signal.removeEventListener = ((...args: Parameters<typeof origRemove>) => {
      removeCount += 1;
      return origRemove(...args);
    }) as typeof origRemove;
    const t1 = tracker.begin('req-dispose', { ownerId: 'o1', phase: 'writing' }, parentAc.signal);
    expect(tracker.activeCount).toBe(1);
    t1.dispose();
    expect(tracker.activeCount).toBe(0);
    expect(removeCount).toBe(1);

    // 2. Late adjudicateCriticObjections callback resolving with 'interrupt' after takeover is dropped!
    const fourProfiles: ModelProfile[] = [
      { id: 'lead', channel: 'claude', model: 'claude-lead', strengths: ['review', 'architecture'], costTier: 3, speedTier: 2 },
      { id: 'writer-a', channel: 'codex', model: 'codex-a', strengths: ['code'], costTier: 1, speedTier: 2 },
      { id: 'rev-a', channel: 'agy', model: 'gemini-rev', strengths: ['review'], costTier: 1, speedTier: 2 },
      { id: 'critic-a', channel: 'dsh', model: 'deepseek-critic', strengths: ['review'], costTier: 1, speedTier: 3 },
    ];
    const env = await setupProject({ models: fourProfiles.map((p) => p.id), mainModel: 'lead' });
    env.store.insertRequirement({
      id: 'r-late-judge',
      projectId: 'p1',
      title: 'Late critic adjudication fence',
      detail: 'Fence main adjudication',
      kind: 'code',
      acceptance: ['ok'],
      modelPlan: { writers: ['writer-a'], reviewers: ['rev-a'] },
      highRisk: true,
      status: 'pending',
      ord: 1,
      merged: false,
    });

    let releaseStaleJudge!: () => void;
    const staleJudgeGate = new Promise<void>((resolve) => {
      releaseStaleJudge = resolve;
    });
    let judgeDispatches = 0;

    const judgeRunner: AgentRunner = {
      async run(req) {
        const res = req.reserveInvocation?.({
          modelId: req.profile.id,
          actualModel: req.profile.model,
          channel: req.profile.channel,
        });
        const lease = typeof res === 'object' ? res : undefined;
        if (req.profile.id === 'writer-a') {
          writeFileSync(join(req.cwd, 'j.txt'), 'ok\n');
          lease?.finish('succeeded');
          return {
            ok: true,
            text: '{}',
            json: { summary: 'wrote j.txt', filesTouched: ['j.txt'], questionsForUser: [] } as never,
            durationMs: 5,
            exitCode: 0,
            invocations: 1,
          };
        }
        if (req.profile.id === 'rev-a') {
          lease?.finish('succeeded');
          return {
            ok: true,
            text: '{}',
            json: {
              verdict: 'pass',
              score: 5,
              acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'j.txt ok' }],
              blockingIssues: [],
              nonBlockingNotes: [],
              questionsForUser: [],
            } as never,
            durationMs: 5,
            exitCode: 0,
            invocations: 1,
          };
        }
        if (req.profile.id === 'critic-a') {
          lease?.finish('succeeded');
          return {
            ok: true,
            text: '{}',
            json: {
              objections: [{ severity: 'high', text: 'Check edge case' }],
              nonBlockingNotes: ['Critic note atomic'],
            } as never,
            durationMs: 5,
            exitCode: 0,
            invocations: 1,
          };
        }
        // lead adjudicating critic objections
        judgeDispatches += 1;
        if (judgeDispatches === 1) {
          await staleJudgeGate;
          lease?.finish('succeeded');
          return {
            ok: true,
            text: '{}',
            json: { decision: 'interrupt', reason: 'STALE_JUDGE_INTERRUPT_MUST_BE_DROPPED' } as never,
            durationMs: 30,
            exitCode: 0,
            invocations: 1,
          };
        }
        lease?.finish('succeeded');
        return {
          ok: true,
          text: '{}',
          json: { decision: 'ignore', reason: 'Safe false positive' } as never,
          durationMs: 5,
          exitCode: 0,
          invocations: 1,
        };
      },
    };

    const inbox = new Inbox(env.store, { pollIntervalMs: 10 });
    const orch = new Orchestrator({
      store: env.store,
      runner: judgeRunner,
      inbox,
      workspace: env.workspace,
      availability: new Availability(),
      profiles: fourProfiles,
      rng: () => 0.99, // Select critic-a so the suspended lead call is the adjudicator.
    });
    try {
      const run1 = orch.runRequirement('r-late-judge');
      const dl = Date.now() + 3_000;
      while (judgeDispatches === 0 && Date.now() < dl) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(judgeDispatches).toBe(1);

      orch.pause('p1');
      env.store.updateRequirement('r-late-judge', {
        status: 'pending',
        claimedBy: null,
        claimedAt: null,
      });
      env.store.updateProject('p1', { status: 'active' });

      expect(await orch.runRequirement('r-late-judge')).toBe('done');

      releaseStaleJudge();
      await run1;

      // Project MUST still be active, requirement MUST remain done & merged, zero pending escalations!
      expect(env.store.getProject('p1')?.status).toBe('active');
      const finalReq = env.store.getRequirement('r-late-judge')!;
      expect(finalReq.status).toBe('done');
      expect(finalReq.merged).toBe(true);
      expect(env.store.listInboxItems('p1', 'pending')).toHaveLength(0);
      const lateJudgeEvents = env.store
        .listEvents('p1')
        .filter((e) => e.type === 'dispatch.late_callback_ignored');
      expect(lateJudgeEvents).toHaveLength(1);
      expect((lateJudgeEvents[0]?.payload as { role?: string })?.role).toBe('main');
    } finally {
      orch.close();
      inbox.close();
    }
  });

  it('auto-heals broken writer and reviewer resumeSessionId once in place while preserving worktree draft, core task, and latest feedback without escalating to inbox', async () => {
    const env = await setupProject();
    env.store.insertRequirement({
      id: 'r-session-heal',
      projectId: 'p1',
      title: 'Validate positive integers',
      detail: 'Implement parsePositiveInt(input) and reject <= 0.',
      kind: 'code',
      acceptance: ['Returns number for positive input and throws on <= 0'],
      highRisk: false,
      status: 'pending',
      ord: 1,
      merged: false,
    });

    const runner = new FakeRunner({
      'writer-a': [
        {
          sessionId: 'wa-stale-session',
          onRun: (r) => writeFileSync(join(r.cwd, 'parse.ts'), 'export const parsePositiveInt = (x: number) => x;\n'),
          json: { summary: 'Initial draft v1', filesTouched: ['parse.ts'], questionsForUser: [] },
        },
        {
          // Resumed call hits expired/corrupted native session
          error: 'failed',
          text: 'Error: No conversation found with session ID wa-stale-session',
        },
        {
          // Auto-healed fresh session: preserves v1 worktree file, full task + latest review feedback!
          sessionId: 'wa-fresh-session',
          onRun: (r) => {
            expect(r.resumeSessionId).toBeUndefined();
            expect(readFileSync(join(r.cwd, 'parse.ts'), 'utf8')).toContain('parsePositiveInt');
            expect(r.prompt).toContain('Validate positive integers');
            expect(r.prompt).toContain('Implement parsePositiveInt(input) and reject <= 0.');
            expect(r.prompt).toContain('Must throw RangeError when x <= 0');
            expect(r.prompt).toContain('parse.ts');
            writeFileSync(
              join(r.cwd, 'parse.ts'),
              'export const parsePositiveInt = (x: number) => { if (x <= 0) throw new RangeError("<= 0"); return x; };\n',
            );
          },
          json: { summary: 'Added <= 0 RangeError check', filesTouched: ['parse.ts'], questionsForUser: [] },
        },
      ],
      lead: [
        {
          sessionId: 'rev-stale-session',
          json: {
            verdict: 'reject',
            score: 2,
            acceptanceChecks: [{ criterionIndex: 0, met: false, evidence: 'parse.ts:1 allows 0 and negatives' }],
            blockingIssues: ['Must throw RangeError when x <= 0'],
            nonBlockingNotes: [],
            questionsForUser: [],
          },
        },
        {
          // Resumed review call hits expired/corrupted native session
          error: 'failed',
          text: 'Error: Session rev-stale-session expired',
        },
        {
          // Auto-healed fresh full review on the same candidate!
          sessionId: 'rev-fresh-session',
          onRun: (r) => {
            expect(r.resumeSessionId).toBeUndefined();
            expect(r.prompt).toContain('Validate positive integers');
            expect(r.prompt).toContain('Returns number for positive input and throws on <= 0');
            expect(r.prompt).toContain('RangeError');
          },
          json: {
            verdict: 'pass',
            score: 5,
            acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'parse.ts:1 throws RangeError on <= 0' }],
            blockingIssues: [],
            nonBlockingNotes: [],
            questionsForUser: [],
          },
        },
      ],
    });

    const inbox = new Inbox(env.store, { pollIntervalMs: 10 });
    const orch = new Orchestrator({
      store: env.store,
      runner,
      inbox,
      workspace: env.workspace,
      availability: new Availability(),
      profiles: PROFILES,
      rng: () => 1,
    });
    try {
      expect(await orch.runRequirement('r-session-heal')).toBe('done');
      expect(env.store.listInboxItems('p1', 'pending')).toEqual([]);

      const finalReq = env.store.getRequirement('r-session-heal')!;
      expect(finalReq.merged).toBe(true);
      expect(finalReq.writerSessionId).toBe('wa-fresh-session');

      expect(runner.calls.map((c) => [c.profile.id, c.resumeSessionId ?? null])).toEqual([
        ['writer-a', null],
        ['lead', null],
        ['writer-a', 'wa-stale-session'],
        ['writer-a', null],
        ['lead', 'rev-stale-session'],
        ['lead', null],
      ]);

      const report = buildRequirementReport(env.store, 'r-session-heal');
      // Only the 1 genuine review rejection counts; the healed stale writer session is NOT counted as a rejection
      expect(report.totalRejections).toBe(1);

      const healedEvents = env.store
        .listEvents('p1', 'r-session-heal')
        .filter((e) => e.type === 'session.healed');
      expect(healedEvents.map((e) => (e.payload as { role: string }).role)).toEqual([
        'writer',
        'reviewer',
      ]);
    } finally {
      orch.close();
      inbox.close();
    }
  });

  it('escalates cleanly without looping when a reviewer fails again after healing its stale resumeSessionId', async () => {
    const env = await setupProject({ models: ['writer-a', 'lead'] });
    env.store.insertRequirement({
      id: 'r-rev-heal-once',
      projectId: 'p1',
      title: 'Single heal bound',
      detail: 'impl',
      kind: 'code',
      acceptance: ['ok'],
      highRisk: false,
      status: 'pending',
      ord: 1,
      merged: false,
    });

    const runner = new FakeRunner({
      'writer-a': [
        {
          sessionId: 'wa-1',
          onRun: (r) => writeFileSync(join(r.cwd, 'f.ts'), 'export const v = 1;\n'),
          json: { summary: 'v1', filesTouched: ['f.ts'], questionsForUser: [] },
        },
        {
          sessionId: 'wa-1',
          onRun: (r) => writeFileSync(join(r.cwd, 'f.ts'), 'export const v = 2;\n'),
          json: { summary: 'v2', filesTouched: ['f.ts'], questionsForUser: [] },
        },
      ],
      lead: [
        {
          sessionId: 'rev-stale',
          json: {
            verdict: 'reject',
            score: 2,
            acceptanceChecks: [{ criterionIndex: 0, met: false, evidence: 'needs v2' }],
            blockingIssues: ['needs v2'],
            nonBlockingNotes: [],
            questionsForUser: [],
          },
        },
        { error: 'failed', text: 'stale session rev-stale' },
        { error: 'failed', text: 'fresh session also crashed' },
      ],
    });

    const inbox = new Inbox(env.store, { pollIntervalMs: 10 });
    const orch = new Orchestrator({
      store: env.store,
      runner,
      inbox,
      workspace: env.workspace,
      availability: new Availability(),
      profiles: PROFILES,
      rng: () => 1,
    });
    try {
      expect(await orch.runRequirement('r-rev-heal-once')).toBe('blocked');
      const pending = env.store.listInboxItems('p1', 'pending');
      expect(pending).toHaveLength(1);
      expect(pending[0]?.text).toContain('fresh session also crashed');
    } finally {
      orch.close();
      inbox.close();
    }
  });
});
