import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModelProfile } from '@ensem/shared';
import { afterEach, expect, it } from 'vitest';
import { FakeRunner } from '../agents/fake.ts';
import { AppService } from '../app/index.ts';
import { runCli } from '../cli/cli.ts';
import { recoverInterrupted } from '../daemon/recovery.ts';
import { Inbox } from '../inbox.ts';
import { Availability } from '../models/availability.ts';
import { openStore } from '../store/repos.ts';
import { GitWorkspaceManager } from '../workspace/git.ts';
import { Orchestrator } from './orchestrator.ts';

const profiles: ModelProfile[] = [
  { id: 'lead', channel: 'claude', model: 'lead', strengths: ['review'], costTier: 3, speedTier: 2 },
  { id: 'first', channel: 'codex', model: 'first', strengths: ['code'], costTier: 1, speedTier: 2 },
  { id: 'backup', channel: 'dsh', model: 'backup', strengths: ['code'], costTier: 2, speedTier: 1 },
];
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

async function fixture(callBudget = 20, runner = new FakeRunner({})) {
  const root = mkdtempSync(join(tmpdir(), 'ensem-worktree-protection-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  writeFileSync(join(repo, '.gitignore'), '.env\nnode_modules/\n');
  writeFileSync(join(repo, '.env'), 'FIXTURE_ONLY=original\n');
  writeFileSync(join(repo, 'file.txt'), 'base\n');
  const dbPath = join(root, 'ensem.db');
  const store = openStore(dbPath);
  cleanups.push(() => store.close());
  const workspace = new GitWorkspaceManager({ worktreesRoot: join(root, 'worktrees') });
  await workspace.initProject(repo, { allowInit: true });
  const project = store.insertProject({ id: 'project', dir: repo, name: 'Fixture', status: 'active',
    allowedModels: profiles.map(p => p.id), mainModel: 'lead', config: { callBudget } });
  const req = store.insertRequirement({ id: 'requirement', projectId: project.id, title: 'Worktree fixture',
    status: 'pending', merged: false, ord: 1 });
  const ws = await workspace.createWorkspace(repo, req.id, { projectId: project.id });
  const inbox = new Inbox(store);
  cleanups.push(() => inbox.close());
  const orch = new Orchestrator({ store, inbox, runner, workspace, profiles, availability: new Availability() });
  cleanups.push(() => orch.close());
  return { repo, dbPath, store, workspace, project, req, ws, inbox, orch, runner, env: join(ws.path, '.env') };
}

it('retains the merged tree and rechecks just the cleanup reply without dispatching a model', async () => {
  const f = await fixture();
  writeFileSync(join(f.ws.path, 'file.txt'), 'approved change\n');
  const candidate = await f.workspace.prepareCandidate(f.ws);
  writeFileSync(f.env, 'FIXTURE_ONLY=local-edit\n');
  mkdirSync(join(f.ws.path, 'node_modules'));
  f.store.updateRequirement(f.req.id, {
    phase: 'publishing', writerModel: 'first', approvedCommit: candidate.headSha, approvedBase: candidate.baseSha,
    criticApprovedCommit: candidate.headSha,
  });

  expect(await f.orch.runRequirement(f.req.id)).toBe('done');
  expect(f.store.getRequirement(f.req.id)).toMatchObject({ merged: true, phase: 'done' });
  const [notice] = f.inbox.list(f.project.id, 'pending');
  expect(notice).toMatchObject({ reason: 'worktree_cleanup', requirementId: f.req.id, text: expect.stringContaining('.env') });
  expect(notice?.text).not.toContain('local-edit');
  expect(readFileSync(f.env, 'utf8')).toBe('FIXTURE_ONLY=local-edit\n');

  const app = new AppService({ store: f.store, inbox: f.inbox, runner: f.runner, workspace: f.workspace, profiles });
  cleanups.push(() => app.close());
  expect(app.answerInbox({ itemId: notice!.id, answer: 'retry' })).toMatchObject({ ok: true });
  await app.waitForIdle();
  const [again] = f.inbox.list(f.project.id, 'pending');
  expect(again).toMatchObject({ reason: 'worktree_cleanup' });
  expect(again?.id).not.toBe(notice?.id);
  expect(existsSync(f.env)).toBe(true);

  writeFileSync(f.env, 'FIXTURE_ONLY=original\n');
  expect(await runCli(['inbox', '--answer', again!.id, 'retry'], {
    store: f.store, runner: f.runner, workspace: f.workspace, profiles, stdout: () => {},
  })).toBe(0);
  expect(existsSync(f.ws.path)).toBe(false);
  expect(f.inbox.list(f.project.id, 'pending')).toEqual([]);
  expect(f.store.getRequirement(f.req.id)).toMatchObject({ merged: true, phase: 'done' });
  expect(f.runner.calls).toHaveLength(0);
});

it('recovers the cleanup of a recorded publication after a restart before the first cleanup attempt', async () => {
  const f = await fixture();
  writeFileSync(join(f.ws.path, 'file.txt'), 'approved change\n');
  const candidate = await f.workspace.prepareCandidate(f.ws);
  expect(await f.workspace.mergeWorkspace(f.ws, candidate.headSha)).toMatchObject({ merged: true });
  f.store.updateRequirement(f.req.id, {
    status: 'done', phase: 'done', merged: true,
    approvedCommit: candidate.headSha, approvedBase: candidate.baseSha, criticApprovedCommit: candidate.headSha,
  });
  writeFileSync(f.env, 'FIXTURE_ONLY=local-edit\n');

  const reopened = openStore(f.dbPath);
  cleanups.push(() => reopened.close());
  await recoverInterrupted(reopened, f.workspace);
  expect(reopened.listInboxItems(f.project.id, 'pending')).toMatchObject([{ reason: 'worktree_cleanup' }]);
  expect(readFileSync(f.env, 'utf8')).toBe('FIXTURE_ONLY=local-edit\n');

  writeFileSync(f.env, 'FIXTURE_ONLY=original\n');
  await recoverInterrupted(reopened, f.workspace);
  expect(existsSync(f.ws.path)).toBe(false);
  expect(reopened.listInboxItems(f.project.id, 'pending')).toEqual([]);
  expect(reopened.getRequirement(f.req.id)).toMatchObject({ merged: true, phase: 'done' });
});

it('rechecks a denied approval after restart without consuming it while the bridge is changed', async () => {
  const f = await fixture();
  const approval = f.inbox.createApproval({ projectId: f.project.id, requirementId: f.req.id,
    from: 'first', text: 'Approve these changes?' });
  f.inbox.answer(approval.id, false);
  writeFileSync(f.env, 'FIXTURE_ONLY=local-edit\n');
  writeFileSync(join(f.ws.path, 'kept.txt'), 'work in rejected workspace');

  await f.orch.processResumeInbox(f.project.id, false);
  expect(f.store.getInboxItem(approval.id)?.consumedAt).toBeUndefined();
  const [notice] = f.inbox.list(f.project.id, 'pending');
  expect(notice).toMatchObject({ reason: 'worktree_reset', requirementId: f.req.id });

  const reopened = openStore(f.dbPath);
  cleanups.push(() => reopened.close());
  await recoverInterrupted(reopened, f.workspace);
  expect(reopened.listInboxItems(f.project.id, 'pending').map(item => item.id)).toEqual([notice?.id]);
  expect(readFileSync(f.env, 'utf8')).toBe('FIXTURE_ONLY=local-edit\n');
  expect(existsSync(join(f.ws.path, 'kept.txt'))).toBe(true);

  writeFileSync(f.env, 'FIXTURE_ONLY=original\n');
  await recoverInterrupted(reopened, f.workspace);
  expect(reopened.getInboxItem(approval.id)?.consumedAt).toBeDefined();
  expect(existsSync(join(f.ws.path, 'kept.txt'))).toBe(false);
  expect(reopened.listInboxItems(f.project.id, 'pending')).toEqual([]);
  expect(reopened.getRequirement(f.req.id)).toMatchObject({ status: 'pending', phase: 'writing' });
});

it('persists REDO when the bridge is changed and resumes the same switch after restart', async () => {
  const f = await fixture(20, new FakeRunner({ lead: [{ json: { decision: 'REDO', reason: 'Start over cleanly' } }] }));
  f.store.updateRequirement(f.req.id, { writerModel: 'first', phasePayload: {
    pendingWriterSwitch: { fromWriter: 'first', toWriter: 'backup', reason: 'Review did not pass' },
  } });
  writeFileSync(f.env, 'FIXTURE_ONLY=local-edit\n');

  expect(await f.orch.runRequirement(f.req.id)).toBe('blocked');
  expect(f.runner.calls.map(c => c.profile.id)).toEqual(['lead']);
  expect(f.inbox.list(f.project.id, 'pending')).toMatchObject([{ reason: 'worktree_reset' }]);

  writeFileSync(f.env, 'FIXTURE_ONLY=original\n');
  const reopened = openStore(f.dbPath);
  cleanups.push(() => reopened.close());
  await recoverInterrupted(reopened, f.workspace);
  expect(reopened.getRequirement(f.req.id)).toMatchObject({ status: 'pending', phase: 'writing', writerModel: 'backup' });
  expect(reopened.getRequirement(f.req.id)?.phasePayload.pendingWriterSwitch).toBeUndefined();
  expect(reopened.listInboxItems(f.project.id, 'pending')).toEqual([]);
  expect(f.runner.calls).toHaveLength(1);
});

it.each([true, false])('allows a human to decide whether to discard an ordinary draft on REDO (approved: %s)', async approved => {
  const f = await fixture(1, new FakeRunner({ lead: [{ json: { decision: 'REDO', reason: 'Start over cleanly' } }] }));
  f.store.updateRequirement(f.req.id, { writerModel: 'first', phasePayload: {
    pendingWriterSwitch: { fromWriter: 'first', toWriter: 'backup', reason: 'Review did not pass' },
  } });
  const draft = join(f.ws.path, 'draft.md');
  writeFileSync(draft, 'uncommitted text\n');
  const headBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: f.ws.path, encoding: 'utf8' });

  expect(await f.orch.runRequirement(f.req.id)).toBe('blocked');
  const [approval] = f.inbox.list(f.project.id, 'pending');
  expect(approval).toMatchObject({ kind: 'approval', reason: 'writer_redo_confirmation' });
  expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: f.ws.path, encoding: 'utf8' })).toBe(headBefore);
  expect(readFileSync(draft, 'utf8')).toBe('uncommitted text\n');

  f.inbox.answer(approval!.id, approved);
  await f.orch.processResumeInbox(f.project.id, false);
  await f.orch.runRequirement(f.req.id);
  if (approved) expect(existsSync(draft)).toBe(false);
  else expect(readFileSync(draft, 'utf8')).toBe('uncommitted text\n');
  expect(f.store.getRequirement(f.req.id)?.writerModel).toBe('backup');
  expect(f.runner.calls.map(c => c.profile.id)).toEqual(['lead']);
});
