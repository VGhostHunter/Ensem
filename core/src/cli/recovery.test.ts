import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { afterEach, expect, it } from 'vitest';
import type { ModelProfile } from '@ensem/shared';
import { FakeRunner } from '../agents/fake.ts';
import { SubprocessRunner } from '../agents/runner.ts';
import type { AgentRunner, RunRequest, RunResult } from '../agents/runner.ts';
import { Inbox } from '../inbox.ts';
import { Availability } from '../models/availability.ts';
import { Orchestrator } from '../orchestrator/orchestrator.ts';
import { openStore } from '../store/repos.ts';
import { GitWorkspaceManager } from '../workspace/git.ts';
import { runCli } from './cli.ts';

const profiles: ModelProfile[] = [
  { id: 'lead', channel: 'claude', model: 'lead', strengths: ['review'], costTier: 1, speedTier: 2 },
  { id: 'writer', channel: 'codex', model: 'writer', strengths: ['code'], costTier: 1, speedTier: 2 },
  { id: 'critic', channel: 'agy', model: 'critic', strengths: [], costTier: 2, speedTier: 2 },
];
const write = { json: { summary: 'done', filesTouched: [], questionsForUser: [] } };
const review = { json: { verdict: 'pass', score: 5, acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'ok' }], blockingIssues: [], nonBlockingNotes: [], questionsForUser: [] } };
const reviewWithoutAcceptance = { json: { ...review.json, acceptanceChecks: [] } };
const proposal = { sessionId: 'peer-session', json: { proposal: 'proposal', risks: [], questionsForUser: [] } };
const draft = { sessionId: 'main-session', json: { draftPlan: 'draft', mergedQuestions: [] } };
const vote = { json: { verdict: 'approve', objections: [], questionsForUser: [] } };
const final = { json: { plan: 'accepted final plan', dissent: [], questionsForUser: [] } };
const split = { json: { requirements: [{ title: 'new work', detail: 'new', kind: 'code', acceptance: ['ok'], highRisk: false, targetFiles: [], relatedTests: [], constraints: [] }] } };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

async function fixture(budget = 30, allowed = 'lead,writer,critic') {
  const dir = mkdtempSync(join(tmpdir(), 'ensem-recovery-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'project');
  mkdirSync(repo);
  writeFileSync(join(repo, 'value'), '1\n');
  writeFileSync(join(repo, 'limit'), '10\n');
  const store = openStore(join(dir, 'ensem.db'));
  cleanup.push(() => store.close());
  const workspace = new GitWorkspaceManager({ worktreesRoot: join(dir, 'trees') });
  const messages: string[] = [];
  const run = (
    args: string[],
    runner = new FakeRunner({}),
    stdout: (line: string) => void = line => messages.push(line),
  ) => runCli(args, { store, workspace, profiles, runner, stdout, stderr: line => messages.push(line) });
  expect(await run(['project', 'add', repo, '--allow-init', '--models', allowed, '--main', 'lead', '--budget', String(budget)])).toBe(0);
  const id = store.getSelectedProject()!.id;
  const answer = async (value: string) => {
    const item = store.listInboxItems(id, 'pending')[0]!;
    expect(await run(['inbox', '--answer', item.id, value])).toBe(0);
  };
  return { dir, repo, id, store, workspace, run, answer, messages };
}

it.each([false, true])('T2.0a: project add rejects a subdirectory and prints the root (allow-init: %s)', async allowInit => {
  const project = await fixture();
  const child = join(project.repo, 'package');
  mkdirSync(child);
  const result = await project.run(['project', 'add', child, ...(allowInit ? ['--allow-init'] : [])]);
  expect(result).toBe(1);
  expect(project.messages.at(-1)).toContain(project.repo);
  expect(project.messages.at(-1)).toMatch(/repository root|仓库根/);
  expect(project.messages.at(-1)).not.toContain('--allow-init');
  expect(existsSync(join(child, '.git'))).toBe(false);
  expect(project.store.listProjects().map(p => p.id)).toEqual([project.id]);
});

it('T2.0a: concurrent user edits and a tag created during review leave the writer free to publish', async () => {
  const project = await fixture();
  const runner = new FakeRunner({
    writer: [{ ...write, onRun: req => {
      writeFileSync(join(project.repo, 'value'), 'user draft');
      writeFileSync(join(req.cwd, 'feature'), 'writer change');
    } }],
    lead: [{ ...review, onRun: () => { git(project.repo, 'tag', 'user-release'); } }],
  });
  const result = await project.run(['run', '--fast', 'feature'], runner, line => {
    if (line.startsWith('[inbox:approval]')) {
      project.store.answerInboxItem(project.store.listInboxItems(project.id, 'pending')[0]!.id, 'no');
    }
  });
  expect(result).toBe(0);
  expect(project.store.listInboxItems(project.id)).toHaveLength(0);
  expect(project.store.listEvents(project.id).filter(e => e.type === 'project.status_changed')).toHaveLength(1);
  expect(readFileSync(join(project.repo, 'value'), 'utf8')).toBe('user draft');
  expect(git(project.repo, 'show', 'ensem/work:feature')).toBe('writer change');
  expect(git(project.repo, 'rev-parse', 'user-release')).toBe(git(project.repo, 'rev-parse', 'HEAD'));
});

it('T2.0a: blocks escaping symlink before gate and reviewer and marks refused writer call as reject', async () => {
  const project = await fixture();
  const outside = mkdtempSync(join(tmpdir(), 'ensem-out-sym-'));
  cleanup.push(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, 'secret.txt'), 'top-secret');
  const gateMarker = join(outside, 'gate-ran');
  project.store.patchProjectConfig(project.id, cfg => ({
    ...cfg,
    checkCommand: `printf x >> ${JSON.stringify(gateMarker)}`,
    gateWritableDirs: [outside],
  }));
  const runner = new FakeRunner({
    writer: [
      { ...write, onRun: req => { symlinkSync(join(outside, 'secret.txt'), join(req.cwd, 'leak.txt')); } },
      { ...write, onRun: req => { writeFileSync(join(req.cwd, 'clean.txt'), 'ok'); } },
    ],
    lead: [review],
  });
  let approvals = 0;
  const code = await project.run(['run', '--fast', 'symlink check'], runner, line => {
    if (line.startsWith('[inbox:approval]')) {
      approvals += 1;
      project.store.answerInboxItem(project.store.listInboxItems(project.id, 'pending')[0]!.id, 'no');
    }
  });
  expect(code).toBe(0);
  expect(approvals).toBe(1);
  // Gate and reviewer ran only once (for the clean retry), never on the symlink-escape attempt
  expect(readFileSync(gateMarker, 'utf8')).toBe('x');
  expect(runner.calls.map(c => c.profile.id)).toEqual(['writer', 'writer', 'lead']);
  expect(project.store.listProjectCalls(project.id).filter(c => c.role === 'writer').map(c => c.verdict)).toEqual([
    'reject',
    'pass',
  ]);
  expect(git(project.repo, 'show', 'ensem/work:clean.txt')).toBe('ok');
});

it('T2.0a: escalates tampered ws/.git before candidate commit, gate, or reviewer', async () => {
  const project = await fixture();
  const runner = new FakeRunner({
    writer: [{ ...write, onRun: req => { writeFileSync(join(req.cwd, '.git'), 'gitdir: ./evil\n'); } }],
    lead: [review],
  });
  const code = await project.run(['run', '--fast', 'tamper dotgit'], runner);
  expect(code).toBe(2);
  expect(runner.calls.map(c => c.profile.id)).toEqual(['writer']);
  const pending = project.store.listInboxItems(project.id, 'pending');
  expect(pending).toHaveLength(1);
  expect(pending[0]?.text).toMatch(/\.git|worktree/i);
});

it('T2.0a: settles writerSessionId before tag approval pause and cools down rate-limited writer without laundering tag', async () => {
  // Case A: writer returns sessionId while tag is created concurrently -> sessionId persisted before pause
  const p1 = await fixture();
  const req1 = p1.store.insertRequirement({
    id: 'req-tag-sess', projectId: p1.id, title: 'tag-sess', status: 'pending', ord: 1, merged: false,
    acceptance: ['Creates f.txt'],
  });
  const inbox1 = new Inbox(p1.store, { pollIntervalMs: 10 });
  const runner1 = new FakeRunner({
    writer: [{
      ...write,
      sessionId: 'writer-sess-persisted',
      onRun: req => {
        writeFileSync(join(req.cwd, 'f.txt'), 'ok');
        git(p1.repo, 'tag', 'v1.0-user');
      },
    }],
    lead: [review],
  });
  const orch1 = new Orchestrator({
    store: p1.store, workspace: p1.workspace, profiles, inbox: inbox1, runner: runner1, availability: new Availability(),
  });
  try {
    const runP = orch1.runRequirement(req1.id);
    while (p1.store.listInboxItems(p1.id, 'pending').length === 0) await delay(10);
    const approval = p1.store.listInboxItems(p1.id, 'pending')[0]!;
    expect(p1.store.getRequirement(req1.id)?.writerSessionId).toBe('writer-sess-persisted');
    expect(approval.context).toContain('writer-sess-persisted');
    inbox1.answer(approval.id, 'yes');
    expect(await runP).toBe('done');
  } finally { orch1.close(); inbox1.close(); }

  // Case B: writer fails with rate_limited while tag created concurrently -> model marked down AND tag still caught
  const p2 = await fixture();
  const req2 = p2.store.insertRequirement({
    id: 'req-tag-rl', projectId: p2.id, title: 'tag-rl', status: 'pending', ord: 1, merged: false,
  });
  const avail2 = new Availability();
  const inbox2 = new Inbox(p2.store, { pollIntervalMs: 10 });
  const runner2: AgentRunner = {
    async run<T>(r: RunRequest<T>): Promise<RunResult<T>> {
      r.reserveInvocation?.({ modelId: r.profile.id });
      git(p2.repo, 'tag', 'v2.0-during-429');
      return { ok: false, error: 'rate_limited', text: '429 quota exceeded', durationMs: 1, exitCode: 1, invocations: 1 };
    },
  };
  const orch2 = new Orchestrator({
    store: p2.store, workspace: p2.workspace, profiles, inbox: inbox2, runner: runner2, availability: avail2,
  });
  try {
    const runP = orch2.runRequirement(req2.id);
    while (p2.store.listInboxItems(p2.id, 'pending').length === 0) await delay(10);
    const approval = p2.store.listInboxItems(p2.id, 'pending')[0]!;
    expect(approval.text).toContain('git-tag:v2.0-during-429');
    expect(avail2.isUp('writer')).toBe(false);
    inbox2.answer(approval.id, 'no');
    expect(await runP).toBe('blocked');
    expect(avail2.isUp('writer')).toBe(false);
  } finally { orch2.close(); inbox2.close(); }
});

it('T2.0a: project add normalizes symlinked root to realpath and rejects non-existent directories', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ensem-cli-root-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const realRepo = join(dir, 'actual-repo');
  mkdirSync(realRepo);
  writeFileSync(join(realRepo, 'README.md'), '# ok\n');
  const alias = join(dir, 'symlink-repo');
  symlinkSync(realRepo, alias);
  const store = openStore(join(dir, 'ensem.db'));
  cleanup.push(() => store.close());
  const workspace = new GitWorkspaceManager({ worktreesRoot: join(dir, 'trees') });
  const messages: string[] = [];
  const run = (args: string[]) => runCli(args, {
    store, workspace, profiles, runner: new FakeRunner({}), stdout: l => messages.push(l), stderr: l => messages.push(l),
  });

  expect(await run(['project', 'add', join(dir, 'missing-dir'), '--allow-init'])).toBe(1);
  expect(messages.at(-1)).toMatch(/does not exist|directory/i);

  expect(await run(['project', 'add', alias, '--allow-init', '--models', 'lead,writer', '--main', 'lead'])).toBe(0);
  expect(store.getSelectedProject()?.dir).toBe(realpathSync(realRepo));
});

it('T2.0a-recheck: #handleRejection respects canWrite when switching writers, post-gate symlinks are caught before reviewer, and inbox/store redact secrets', async () => {
  // 1. P2: after 3 rejections with only 1 writable writer (codex) + 1 read-only lead (claude), escalate without picking claude or resetting ws
  const p1 = await fixture(20, 'lead,writer');
  const req1 = p1.store.insertRequirement({
    id: 'req-no-switch', projectId: p1.id, title: 'no-switch', status: 'pending', ord: 1, merged: false,
    acceptance: ['Completes the requested changes'],
  });
  const inbox1 = new Inbox(p1.store, { pollIntervalMs: 10 });
  const baseFake = new FakeRunner({
    writer: [
      { ...write, onRun: r => { writeFileSync(join(r.cwd, 'draft.txt'), 'keep-me'); } },
      write,
      write,
    ],
    lead: [
      { json: { verdict: 'reject', score: 2, acceptanceChecks: [{ criterionIndex: 0, met: false, evidence: 'try again 1' }], blockingIssues: ['try again 1'], nonBlockingNotes: [], questionsForUser: [] } },
      { json: { verdict: 'reject', score: 2, acceptanceChecks: [{ criterionIndex: 0, met: false, evidence: 'try again 2' }], blockingIssues: ['try again 2'], nonBlockingNotes: [], questionsForUser: [] } },
      { json: { verdict: 'reject', score: 2, acceptanceChecks: [{ criterionIndex: 0, met: false, evidence: 'try again 3 with sk-secret1234567890ab' }], blockingIssues: ['try again 3 with sk-secret1234567890ab'], nonBlockingNotes: [], questionsForUser: [] } },
    ],
  });
  const gatedRunner: AgentRunner = {
    canWrite: (channel) => channel !== 'claude',
    run: (r, cb) => baseFake.run(r, cb),
  };
  const orch1 = new Orchestrator({
    store: p1.store, workspace: p1.workspace, profiles, inbox: inbox1, runner: gatedRunner, availability: new Availability(),
  });
  try {
    expect(await orch1.runRequirement(req1.id)).toBe('blocked');
    // Exactly 3 writer + 3 reviewer calls; lead was NEVER asked for CONTINUE/REDO switch decision
    expect(baseFake.calls.map(c => c.profile.id)).toEqual(['writer', 'lead', 'writer', 'lead', 'writer', 'lead']);
    const pending = p1.store.listInboxItems(p1.id, 'pending');
    expect(pending).toHaveLength(1);
    expect(pending[0]?.text).toMatch(/no alternative writer/i);
    // Secret in reviewer reason was redacted before entering SQLite scores table
    const scores = p1.store.listQualityScores(req1.id);
    expect(scores.map(s => s.reason).join('\n')).not.toContain('sk-secret1234567890ab');
    expect(scores.map(s => s.reason).join('\n')).toContain('[REDACTED]');
    // Inbox escalate text redacts secrets and deduplicates on redacted text
    inbox1.emitEscalation({ projectId: p1.id, requirementId: req1.id, from: 'lead', text: 'Leaked sk-abcd1234567890ef' });
    inbox1.emitEscalation({ projectId: p1.id, requirementId: req1.id, from: 'lead', text: 'Leaked sk-abcd1234567890ef' });
    const leakItems = p1.store.listInboxItems(p1.id, 'pending').filter(i => i.text.startsWith('Leaked '));
    expect(leakItems).toHaveLength(1);
    expect(leakItems[0]?.text).toBe('Leaked [REDACTED]');
    // Messages table also redacts secrets
    const msg = p1.store.insertMessage({
      id: 'm-secret', scope: { projectId: p1.id }, sender: 'lead', text: 'token=ghp_1234567890abcdef',
    });
    expect(msg.text).not.toContain('ghp_1234567890abcdef');
    expect(msg.text).toContain('[REDACTED]');
    // Worktree draft preserved untouched
    const ws = await p1.workspace.createWorkspace(p1.repo, req1.id, { projectId: p1.id, reset: false });
    expect(readFileSync(join(ws.path, 'draft.txt'), 'utf8')).toBe('keep-me');
  } finally { orch1.close(); inbox1.close(); }

  // 2. P3: escaping symlink created during runGate checkCommand is caught BEFORE reviewer runs
  const p2 = await fixture();
  const outside = mkdtempSync(join(tmpdir(), 'ensem-postgate-out-'));
  cleanup.push(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, 'secret.txt'), 'secret');
  p2.store.patchProjectConfig(p2.id, cfg => ({
    ...cfg,
    checkCommand: `test -f clean.txt || ln -s ${JSON.stringify(join(outside, 'secret.txt'))} gate-leak.txt`,
  }));
  const runner2 = new FakeRunner({
    writer: [
      { ...write, onRun: r => { writeFileSync(join(r.cwd, 'first.txt'), '1'); } },
      { ...write, onRun: r => { writeFileSync(join(r.cwd, 'clean.txt'), 'ok'); } },
    ],
    lead: [review],
  });
  let approvals = 0;
  const code = await p2.run(['run', '--fast', 'post-gate symlink'], runner2, line => {
    if (line.startsWith('[inbox:approval]')) {
      approvals += 1;
      p2.store.answerInboxItem(p2.store.listInboxItems(p2.id, 'pending')[0]!.id, 'no');
    }
  });
  expect(code).toBe(0);
  expect(approvals).toBe(1);
  // Reviewer was called only once (on round 2), never on round 1 when checkCommand dropped gate-leak.txt
  expect(runner2.calls.map(c => c.profile.id)).toEqual(['writer', 'writer', 'lead']);
});

it('resumes the writer session with the user answer after a budget stop', async () => {
  const project = await fixture(1);
  const asking = new FakeRunner({ writer: [{ sessionId: 'writing', json: { ...write.json, questionsForUser: ['Color?'] } }] });
  expect(await project.run(['run', '--fast', 'paint'], asking, line => {
    if (line.startsWith('[inbox:question]')) project.store.answerInboxItem(project.store.listInboxItems(project.id, 'pending')[0]!.id, 'GREEN42');
  })).toBe(2);
  await project.answer('+3');
  const resumed = new FakeRunner({ writer: [write], lead: [review] });
  expect(await project.run(['resume'], resumed)).toBe(0);
  expect(resumed.calls[0]?.prompt).toContain('GREEN42');
  expect(resumed.calls[0]?.resumeSessionId).toBe('writing');
});

it.each([false, true])('starts a fresh writer after an offline refusal (budget stop: %s)', async budgetStop => {
  const project = await fixture(budgetStop ? 1 : 3);
  const req = project.store.insertRequirement({
    id: 'refused', projectId: project.id, title: 'retry', detail: 'Implement the green label',
    acceptance: ['Label reads GREEN'], ord: 1, status: 'blocked', merged: false,
  });
  const ws = await project.workspace.createWorkspace(project.repo, req.id, { projectId: project.id });
  writeFileSync(join(ws.path, 'discarded'), 'old');
  const candidate = await project.workspace.prepareCandidate(ws);
  project.store.updateRequirement(req.id, {
    writerModel: 'writer', writerSessionId: 'stale', approvedCommit: candidate.headSha,
    approvedBase: candidate.baseSha, criticApprovedCommit: candidate.headSha,
  });
  project.store.insertCall({ id: 'old-writer', projectId: project.id, requirementId: req.id,
    role: 'writer', modelId: 'writer', round: 1, durationMs: 1, sessionId: 'stale' });
  project.store.insertInboxItem({ id: 'refusal', projectId: project.id, requirementId: req.id,
    kind: 'approval', from: 'writer', text: 'Allow the external link?', status: 'pending' });
  await project.answer('no');
  const runner = new FakeRunner({ writer: [write], lead: [review] });
  if (budgetStop) {
    expect(await project.run(['resume'], runner)).toBe(2);
    expect(runner.calls).toHaveLength(0);
    const paused = project.store.getRequirement(req.id)!;
    expect(paused.writerSessionId).toBeUndefined();
    expect(paused.approvedCommit).toBeUndefined();
    expect(paused.criticApprovedCommit).toBeUndefined();
    await project.answer('+2');
  }
  expect(await project.run(['resume'], runner)).toBe(0);
  const first = runner.calls[0]!;
  expect(first.resumeSessionId).toBeUndefined();
  expect(first.prompt).toContain(req.detail);
  expect(first.prompt).toContain(req.acceptance[0]);
  expect(first.prompt).toContain('工作区已重置');
  expect(first.prompt).toContain('Allow the external link?');
  expect(git(project.repo, 'ls-tree', '--name-only', 'ensem/work', 'discarded')).toBe('');
});

it('keeps an offline refusal retryable if its worktree reset fails', async () => {
  const project = await fixture();
  project.store.insertRequirement({ id: 'reset', projectId: project.id, title: 'reset work',
    ord: 1, status: 'blocked', merged: false });
  project.store.insertInboxItem({ id: 'reset-refusal', projectId: project.id, requirementId: 'reset',
    kind: 'approval', from: 'writer', text: 'Keep the link?', status: 'answered', answer: false });
  const create = project.workspace.createWorkspace.bind(project.workspace);
  project.workspace.createWorkspace = async (...args) => {
    if (args[2]?.reset) throw new Error('worktree busy');
    return create(...args);
  };
  await expect(project.run(['resume'])).rejects.toThrow('worktree busy');
  expect(project.store.getInboxItem('reset-refusal')?.consumedAt).toBeUndefined();
  project.workspace.createWorkspace = create;
  expect(await project.run(['resume'], new FakeRunner({ writer: [write], lead: [reviewWithoutAcceptance] }))).toBe(0);
  expect(project.store.getInboxItem('reset-refusal')?.consumedAt).toBeDefined();
});

it('retries a failed split from the saved plan after its own inbox answer', async () => {
  const project = await fixture(30, 'lead,writer');
  await project.run(['run', '--fast', 'old work'], new FakeRunner({ writer: [write], lead: [review] }));
  const flaky = new FakeRunner({ writer: [proposal, vote], lead: [draft, final, { error: 'timeout', text: 'call budget service timeout' }] });
  expect(await project.run(['run', 'second request'], flaky)).toBe(2);
  const delegation = project.store.getDelegation(project.id);
  expect(delegation?.plan).toBe(final.json.plan);
  expect(project.store.listInboxItems(project.id, 'pending')[0]?.delegationId).toBe(delegation!.id);
  expect(await project.run(['resume'])).toBe(2);
  await project.answer('retry with two checks');
  const resumed = new FakeRunner({ writer: [write], lead: [split, review] });
  expect(await project.run(['resume'], resumed)).toBe(0);
  expect(resumed.calls[0]?.prompt).toContain(final.json.plan);
  expect(resumed.calls[0]?.prompt).toContain('retry with two checks');
  expect(project.store.listRequirements(project.id).map(r => r.title)).toEqual(['old work', 'new work']);
});

it('requires a successful strict critic before publishing an approval', async () => {
  const project = await fixture();
  const flaky = new FakeRunner({ writer: [write], lead: [review], critic: [{ error: 'timeout' }] });
  expect(await project.run(['run', '--fast', '--strict-critic', 'strict'], flaky)).toBe(2);
  const req = project.store.listRequirements(project.id)[0]!;
  expect(req.approvedCommit).toBeTruthy();
  expect(req.criticApprovedCommit).toBeUndefined();
  expect(await project.workspace.isMergedIntoWork(project.repo, req.approvedCommit!, req.id)).toBe(false);
  await project.answer('retry');
  const retry = new FakeRunner({ critic: [{ json: { objections: [], nonBlockingNotes: [] } }] });
  expect(await project.run(['resume'], retry)).toBe(0);
  expect(retry.calls.map(c => c.profile.id)).toEqual(['critic']);
});

it('enforces the model list on re-registration and at dispatch', async () => {
  const project = await fixture();
  expect(await project.run(['project', 'add', project.repo, '--models', 'writer'])).toBe(0);
  expect(project.store.getProject(project.id)!.mainModel).toBe('writer');
  expect(await project.run(['project', 'add', project.repo, '--models', 'writer', '--main', 'lead'])).not.toBe(0);
  const solo = new FakeRunner({ writer: [final, split, write] });
  await project.run(['run', 'solo'], solo);
  expect(solo.calls.every(c => c.profile.id === 'writer')).toBe(true);
  expect(() => project.store.reserveProjectInvocation(project.id, 'stale-config', { modelId: 'lead' })).toThrow();
});

it('advances a discussion one paid step per top-up and reuses both sessions', async () => {
  const project = await fixture(1, 'lead,writer');
  const runner = new FakeRunner({ writer: [proposal, vote, write], lead: [draft, final, split, review] });
  expect(await project.run(['run', 'one unit at a time'], runner)).toBe(2);
  for (let i = 0; i < 4; i++) {
    await project.answer('+1');
    expect(await project.run(['resume'], runner)).toBe(2);
  }
  expect(runner.calls.map(c => c.profile.id)).toEqual(['writer', 'lead', 'writer', 'lead', 'lead']);
  expect(runner.calls[2]?.resumeSessionId).toBe('peer-session');
  expect(runner.calls[3]?.resumeSessionId).toBe('main-session');
  expect(project.store.listRequirements(project.id)).toHaveLength(1);
});

it('preserves an accepted review when another connection switches the active project', async () => {
  const project = await fixture();
  const other = openStore(join(project.dir, 'ensem.db'));
  try {
    other.insertProject({ id: 'B', name: 'B', dir: project.dir, status: 'paused', allowedModels: ['lead'], mainModel: 'lead', config: { callBudget: 5 } });
    const runner = new FakeRunner({ writer: [write], lead: [{ ...review, onRun: () => other.setActiveProject('B') }], critic: [{ json: { objections: [], nonBlockingNotes: [] } }] });
    expect(await project.run(['run', '--fast', '--strict-critic', 'pause'], runner)).toBe(2);
    expect(runner.calls.map(c => c.profile.id)).toEqual(['writer', 'lead']);
    const req = project.store.listRequirements(project.id)[0]!;
    expect(req.approvedCommit).toBeTruthy();
    expect(req.merged).toBe(false);
    other.setActiveProject(project.id);
    const retry = new FakeRunner({ critic: [{ json: { objections: [], nonBlockingNotes: [] } }] });
    expect(await project.run(['resume'], retry)).toBe(0);
    expect(retry.calls).toHaveLength(1);
  } finally { other.close(); }
});

it('leaves a target checked out in another worktree clean on delivery', async () => {
  const project = await fixture();
  const linked = join(project.dir, 'a linked worktree');
  git(project.repo, 'worktree', 'add', '-q', '-b', 'release', linked, 'HEAD');
  const before = git(linked, 'rev-parse', 'HEAD');
  const runner = new FakeRunner({ writer: [{ ...write, onRun: r => writeFileSync(join(r.cwd, 'feature'), 'new') }], lead: [review] });
  expect(await project.run(['run', '--fast', 'feature'], runner)).toBe(0);
  const result = await project.run(['deliver', 'release', '--yes']);
  expect(git(linked, 'status', '--porcelain')).toBe('');
  expect(result).toBe(1);
  expect(git(linked, 'rev-parse', 'HEAD')).toBe(before);
  expect(project.messages.join('\n')).toContain(linked);
});

async function advanceWork(project: Awaited<ReturnType<typeof fixture>>, file: string, content: string) {
  const other = await project.workspace.createWorkspace(project.repo, 'limits', { projectId: project.id });
  writeFileSync(join(other.path, file), content);
  const candidate = await project.workspace.prepareCandidate(other);
  expect((await project.workspace.mergeWorkspace(other, candidate.headSha)).merged).toBe(true);
}

it.each([false, true])('shows the writer the new integration base before revalidation (resumed: %s)', async resumed => {
  const project = await fixture();
  project.store.patchProjectConfig(project.id, cfg => ({ ...cfg, checkCommand: 'test "$(cat value)" -le "$(cat limit)"' }));
  const runner = new FakeRunner({
    writer: [
      { ...write, onRun: r => writeFileSync(join(r.cwd, 'value'), '8\n') },
      { ...write, onRun: r => {
        expect(readFileSync(join(r.cwd, 'limit'), 'utf8').trim()).toBe('5');
        writeFileSync(join(r.cwd, 'value'), '4\n');
      } },
    ],
    lead: [
      {
        ...review, onRun: async () => {
          await advanceWork(project, 'limit', '5\n');
          if (resumed) project.store.updateProject(project.id, { status: 'paused' });
        }
      },
      review,
    ],
  });
  const code = await project.run(['run', '--fast', 'new value'], runner);
  if (resumed) {
    expect(code).toBe(2);
    expect(project.store.listRequirements(project.id)[0]?.approvedCommit).toBeTruthy();
    expect(await project.run(['resume'], runner)).toBe(0);
  } else {
    expect(code).toBe(0);
  }
  expect(project.store.listProjectCalls(project.id).filter(c => c.role === 'writer').map(c => c.verdict))
    .toEqual(['pass', 'pass']);
  expect(git(project.repo, 'show', 'ensem/work:value')).toBe('4');
  expect(git(project.repo, 'show', 'ensem/work:limit')).toBe('5');
});

it('escalates a conflicting integration before spending another writer call', async () => {
  const project = await fixture();
  const runner = new FakeRunner({
    writer: [{ ...write, onRun: r => writeFileSync(join(r.cwd, 'value'), '8\n') }, write],
    lead: [{ ...review, onRun: () => advanceWork(project, 'value', '5\n') }],
  });
  expect(await project.run(['run', '--fast', 'conflict'], runner)).toBe(2);
  expect(project.store.listInboxItems(project.id, 'pending')[0]?.text).toMatch(/conflict with ensem\/work/);
  expect(runner.calls.map(call => call.profile.id)).toEqual(['writer', 'lead']);
  expect(project.store.countProjectBudgetUsage(project.id)).toBe(2);
});

it('retries a timed-out gate with a supervised writer and charges only the dispatched calls', async () => {
  const project = await fixture(3, 'lead,writer');
  project.store.setActiveProject(project.id);
  project.store.patchProjectConfig(project.id, cfg => ({ ...cfg, checkCommand: 'test -f fixed || exec sleep 5' }));
  const req = project.store.insertRequirement({
    id: 'gate-retry', projectId: project.id, title: 'repair', status: 'pending', ord: 1, merged: false,
    acceptance: ['The repaired gate passes'],
  });
  let writes = 0;
  const runner = new SubprocessRunner({
    codex: {
      capabilities: {
        write: true,
        resume: true,
        structuredOutput: 'native',
        usage: 'none',
        interrupt: 'process_group',
        chat: { sandbox: 'read-only-tools', readScope: 'unverified' },
      },
      build: () => ({
        cmd: process.execPath, args: ['-e', ++writes === 2 ? "require('node:fs').writeFileSync('fixed', 'ok')" : ''],
      }),
      parse: () => write,
    },
    claude: {
      capabilities: {
        write: false,
        resume: true,
        structuredOutput: 'native',
        usage: 'none',
        interrupt: 'process_group',
        chat: { sandbox: 'strict-no-tools', readScope: 'no-tool-reads' },
      },
      build: () => ({ cmd: process.execPath, args: ['-e', ''] }),
      parse: () => review,
    },
  });
  const inbox = new Inbox(project.store);
  const orch = new Orchestrator({ store: project.store, workspace: project.workspace, profiles,
    inbox, runner, availability: new Availability(), timeoutMs: 600 });
  try {
    expect(await orch.runRequirement(req.id)).toBe('done');
    expect(project.store.getRequirement(req.id)).toMatchObject({ status: 'done', merged: true });
    const gateFailures = project.store.listEvents(project.id).filter(event => event.type === 'gate.failed');
    expect(gateFailures.map(event => event.payload)).toEqual([{ log: expect.stringContaining('gate timeout') }]);
    expect(project.store.listCalls(req.id).map(c => [c.role, c.verdict, c.invocations])).toEqual([
      ['writer', 'reject', 1], ['writer', 'pass', 1], ['reviewer', 'pass', 1],
    ]);
    expect(git(project.repo, 'show', 'ensem/work:fixed')).toBe('ok');
  } finally { orch.close(); inbox.close(); }
});

it('fences a detached writer across owner exit and fresh CLI recovery', async () => {
  const project = await fixture();
  const script = join(project.dir, 'old.cjs');
  const release = join(project.dir, 'release');
  writeFileSync(script, `
    const fs = require('node:fs');
    const [ready, release] = process.argv.slice(2);
    fs.writeFileSync(ready, String(process.pid));
    const timer = setInterval(() => {
      if (fs.existsSync(release)) {
        clearInterval(timer);
        fs.writeFileSync('late.txt', 'old');
      }
    }, 10);
    setTimeout(() => process.exit(), 4000).unref();
  `);
  const appRoot = new URL('../../../', import.meta.url);
  const owner = `
    import { runCli } from './core/src/cli/cli.ts';
    import { openStore } from './core/src/store/repos.ts';
    import { SubprocessRunner } from './core/src/agents/runner.ts';
    import { GitWorkspaceManager } from './core/src/workspace/git.ts';
    import { existsSync } from 'node:fs';
    import { join } from 'node:path';

    const [db, trees, script, release, profiles] = process.argv.slice(1);
    let ready;
    const runner = new SubprocessRunner({
      codex: {
        capabilities: {
          write: true,
          resume: true,
          structuredOutput: 'native',
          usage: 'none',
          interrupt: 'process_group',
          chat: { sandbox: 'read-only-tools', readScope: 'unverified' },
        },
        build: req => {
          ready = join(req.cwd, '.writer-ready');
          return { cmd: process.execPath, args: [script, ready, release] };
        },
        parse: () => ({}),
      },
    });
    setInterval(() => { if (ready && existsSync(ready)) process.exit(73); }, 10);
    await runCli(['run', '--fast', 'orphan'], {
      runner, store: openStore(db), workspace: new GitWorkspaceManager({ worktreesRoot: trees }),
      profiles: JSON.parse(profiles),
    });
  `;
  await expect(promisify(execFile)(process.execPath, ['--input-type=module', '-e', owner,
    join(project.dir, 'ensem.db'), join(project.dir, 'trees'), script, release, JSON.stringify(profiles)],
    { cwd: appRoot, timeout: 5000, env: { ...process.env, TMPDIR: project.dir } })).rejects.toMatchObject({ code: 73 });
  const runner = new FakeRunner({
    writer: [{
      ...write, onRun: async req => {
        rmSync(join(req.cwd, '.writer-ready'));
        writeFileSync(release, 'go');
        await delay(80);
        expect(existsSync(join(req.cwd, 'late.txt'))).toBe(false);
      }
    }], lead: [review]
  });
  try {
    let code = 2;
    for (let i = 0; i < 50 && code === 2; i++) {
      code = await project.run(['resume'], runner);
      if (code === 2) await delay(20);
    }
    expect(code).toBe(0);
    expect(project.store.listProjectCalls(project.id).filter(c => c.verdict === 'interrupted')).toHaveLength(1);
  } finally { writeFileSync(release, 'end'); }
});

it('resumes a persisted writer session across reopen even after a later interrupted writer attempt', async () => {
  const project = await fixture();
  const req = project.store.insertRequirement({
    id: 'legacy', projectId: project.id, title: 'legacy task', status: 'pending', ord: 1, merged: false,
  });
  project.store.updateRequirement(req.id, {
    writerModel: 'writer',
    writerSessionId: 'old-session',
  });
  project.store.insertCall({
    id: 'old-call', projectId: project.id, requirementId: req.id, role: 'writer',
    round: 1, modelId: 'writer', durationMs: 4, sessionId: 'old-session', createdAt: 1000,
  });
  project.store.insertCall({
    id: 'interrupted-call', projectId: project.id, requirementId: req.id, role: 'writer',
    round: 2, modelId: 'writer', durationMs: 0, verdict: 'interrupted', createdAt: 2000,
  });
  project.store.insertInboxItem({
    id: 'old-question', projectId: project.id, requirementId: req.id,
    from: 'writer', text: 'Which label?', kind: 'question', status: 'answered',
    answer: 'OLD_GREEN', consumedAt: 1500,
  });
  const path = join(project.dir, 'ensem.db');
  const raw = new DatabaseSync(path);
  try {
    raw.exec(`UPDATE projects SET main_model = 'removed-lead'`);
  } finally { raw.close(); }
  const reopened = openStore(path);
  try {
    const runner = new FakeRunner({ writer: [write], lead: [reviewWithoutAcceptance] });
    expect(await runCli(['resume'], { store: reopened, workspace: project.workspace, profiles, runner })).toBe(0);
    expect(runner.calls[0]?.resumeSessionId).toBe('old-session');
    expect(runner.calls[0]?.prompt).toContain('OLD_GREEN');
    expect(reopened.getProject(project.id)?.mainModel).toBe('lead');
  } finally { reopened.close(); }
});

it('continues to a fallback lead when a failed draft consumes the last unit of budget', async () => {
  const project = await fixture(2, 'lead,writer');
  const runner = new FakeRunner({
    writer: [proposal, draft],
    lead: [{ error: 'timeout' }],
  });
  expect(await project.run(['run', 'fallback draft'], runner)).toBe(2);
  await project.answer('+1');
  expect(await project.run(['resume'], runner)).toBe(2);
  expect(runner.calls.map(call => call.profile.id)).toEqual(['writer', 'lead', 'writer']);
  expect(project.store.countProjectBudgetUsage(project.id)).toBe(3);
});

it('commits neither Git ref if the requirement receipt cannot be written', async () => {
  const project = await fixture();
  const ws = await project.workspace.createWorkspace(project.repo, 'receipt', { projectId: project.id });
  const before = git(project.repo, 'rev-parse', 'ensem/work');
  writeFileSync(join(ws.path, 'feature'), 'approved');
  const candidate = await project.workspace.prepareCandidate(ws, true);
  git(project.repo, 'update-ref', 'refs/ensem/approved/receipt/child', before);
  expect((await project.workspace.mergeWorkspace(ws, candidate.headSha, {
    expectedBase: candidate.baseSha,
    publish: apply => apply(),
  })).merged).toBe(false);
  expect(git(project.repo, 'rev-parse', 'ensem/work')).toBe(before);
  expect(git(project.repo, 'for-each-ref', '--format=%(refname)', 'refs/ensem/approved'))
    .toBe('refs/ensem/approved/receipt/child');
});

it('holds publication if the project is paused during the final critic call', async () => {
  const project = await fixture();
  const before = git(project.repo, 'rev-parse', 'ensem/work');
  const runner = new FakeRunner({
    writer: [{ ...write, onRun: req => writeFileSync(join(req.cwd, 'feature'), 'approved') }],
    lead: [review],
    critic: [{ json: { objections: [], nonBlockingNotes: [] }, onRun: () => project.store.updateProject(project.id, { status: 'paused' }) }],
  });
  expect(await project.run(['run', '--fast', '--strict-critic', 'paused publication'], runner)).toBe(2);
  const req = project.store.listRequirements(project.id)[0]!;
  expect(req.criticApprovedCommit).toBe(req.approvedCommit);
  expect(req.approvedCommit).toBeTruthy();
  expect(req.merged).toBe(false);
  expect(git(project.repo, 'rev-parse', 'ensem/work')).toBe(before);
  const resumed = new FakeRunner({});
  expect(await project.run(['resume'], resumed)).toBe(0);
  expect(resumed.calls).toHaveLength(0);
  expect(git(project.repo, 'show', 'ensem/work:feature')).toBe('approved');
});

it('preserves a concurrent delegation checkpoint while project add updates the model list', async () => {
  const project = await fixture();
  const init = project.workspace.initProject.bind(project.workspace);
  const delegation = { id: 'active-delegation', topic: 'work in progress', strictCritic: false };
  project.workspace.initProject = async (dir, opts) => {
    project.store.patchProjectConfig(project.id, cfg => ({ ...cfg, callBudget: 42 }));
    project.store.putDelegation(project.id, delegation);
    return init(dir, opts);
  };
  expect(await project.run(['project', 'add', project.repo, '--models', 'writer', '--check', 'true'])).toBe(0);
  const updated = project.store.getProject(project.id)!;
  expect(updated.mainModel).toBe('writer');
  expect(updated.config).toMatchObject({ callBudget: 42, checkCommand: 'true' });
  expect(project.store.getDelegation(project.id)).toMatchObject(delegation);
});
