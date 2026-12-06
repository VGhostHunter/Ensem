import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GitWorkspaceManager,
  NeedsConsentError,
  ProjectDirectoryError,
  WorkspaceStateError,
  assertWorktreeIntegrity,
  resolveProjectRoot,
} from './git.ts';
import { captureSnapshot, findEscapes } from './guard.ts';
import { runGate } from './gate.ts';
import { probeSeatbelt, renderGateSeatbeltProfile, resetSeatbeltProbeForTest } from './seatbelt.ts';

const hasHostSeatbelt = probeSeatbelt().ok;
const gateHostTest = it.skipIf(!hasHostSeatbelt);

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
    const d = tempDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

describe('external git workspaces, escape guard & validation gate (T1.5)', () => {
  it('retains modified bridges across reuse, reset and discard', async () => {
    const root = makeTempDir('ensem-bridge-protect-');
    const repo = join(root, 'repo');
    mkdirSync(repo);
    writeFileSync(join(repo, '.env'), 'original');
    const manager = new GitWorkspaceManager({ worktreesRoot: join(root, 'worktrees') });
    await manager.initProject(repo, { allowInit: true });
    const workspace = await manager.createWorkspace(repo, 'bridge', { projectId: 'project' });
    writeFileSync(join(workspace.path, '.env'), 'changed');
    await manager.createWorkspace(repo, 'bridge', { projectId: 'project' });
    await expect(manager.discardWorkspace(workspace)).rejects.toMatchObject({ kind: 'bridge_files_changed', relativePaths: ['.env'] });
    await expect(manager.createWorkspace(repo, 'bridge', { projectId: 'project', reset: true, draftReset: 'allow' })).rejects.toMatchObject({ kind: 'bridge_files_changed' });
    expect(readFileSync(join(workspace.path, '.env'), 'utf8')).toBe('changed');
  });

  it('syncs ensem/work with the base branch before a new requirement starts', async () => {
    const root = makeTempDir('ensem-sync-base-');
    const repo = join(root, 'repo');
    mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 'sync@example.test');
    git(repo, 'config', 'user.name', 'sync');
    writeFileSync(join(repo, 'a.txt'), 'one');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'init');
    const manager = new GitWorkspaceManager({ worktreesRoot: join(root, 'worktrees') });
    await manager.initProject(repo, { allowInit: true });
    writeFileSync(join(repo, 'a.txt'), 'two');
    git(repo, 'commit', '-qam', 'main moves on');
    const mainSha = git(repo, 'rev-parse', 'main');

    expect(await manager.syncWorkBranch(repo, 'main')).toBe('synced');
    const workSha = git(repo, 'rev-parse', 'ensem/work');
    expect(git(repo, 'rev-parse', `${workSha}^2`)).toBe(mainSha);
    expect(git(repo, 'show', 'ensem/work:a.txt')).toBe('two');
    expect(await manager.syncWorkBranch(repo, 'main')).toBe('current');
    expect(await manager.syncWorkBranch(repo, 'no-such-branch')).toBe('missing');
  });

  it('refuses to sync when ensem/work and the base branch conflict', async () => {
    const root = makeTempDir('ensem-sync-conflict-');
    const repo = join(root, 'repo');
    mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 'sync@example.test');
    git(repo, 'config', 'user.name', 'sync');
    writeFileSync(join(repo, 'a.txt'), 'base');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'init');
    const manager = new GitWorkspaceManager({ worktreesRoot: join(root, 'worktrees') });
    await manager.initProject(repo, { allowInit: true });
    git(repo, 'checkout', '-q', 'ensem/work');
    writeFileSync(join(repo, 'a.txt'), 'work');
    git(repo, 'commit', '-qam', 'work side');
    const workSha = git(repo, 'rev-parse', 'ensem/work');
    git(repo, 'checkout', '-q', 'main');
    writeFileSync(join(repo, 'a.txt'), 'main');
    git(repo, 'commit', '-qam', 'main side');

    await expect(manager.syncWorkBranch(repo, 'main')).rejects.toBeInstanceOf(WorkspaceStateError);
    expect(git(repo, 'rev-parse', 'ensem/work')).toBe(workSha);
  });

  it('reports already_integrated instead of requesting an empty delivery', async () => {
    const root = makeTempDir('ensem-delivery-contained-');
    const repo = join(root, 'repo');
    mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 'contained@example.test');
    git(repo, 'config', 'user.name', 'contained');
    writeFileSync(join(repo, 'a.txt'), 'one');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'init');
    const manager = new GitWorkspaceManager({ worktreesRoot: join(root, 'worktrees') });
    await manager.initProject(repo, { allowInit: true });

    const prep = await manager.prepareDelivery(repo, 'main');
    expect(prep).toMatchObject({ status: 'already_integrated', targetBranch: 'main' });
  });

  it('requires authorization before resetting ordinary drafts', async () => {
    const root = makeTempDir('ensem-draft-protect-');
    const repo = join(root, 'repo');
    mkdirSync(repo);
    const manager = new GitWorkspaceManager({ worktreesRoot: join(root, 'worktrees') });
    await manager.initProject(repo, { allowInit: true });
    const workspace = await manager.createWorkspace(repo, 'draft', { projectId: 'project' });
    writeFileSync(join(workspace.path, 'draft.txt'), 'draft');
    await expect(manager.createWorkspace(repo, 'draft', { projectId: 'project', reset: true, draftReset: 'require_clean' })).rejects.toMatchObject({ kind: 'draft_changes' });
    await manager.createWorkspace(repo, 'draft', { projectId: 'project', reset: true, draftReset: 'allow' });
    expect(existsSync(join(workspace.path, 'draft.txt'))).toBe(false);
  });

  it('shows a read-only tracked diff without committing drafts or disclosing bridges', async () => {
    const root = makeTempDir('ensem-readonly-diff-');
    const repo = join(root, 'repo');
    mkdirSync(repo);
    writeFileSync(join(repo, 'tracked.txt'), 'before\n');
    writeFileSync(join(repo, '.env'), 'secret bridge');
    const manager = new GitWorkspaceManager({ worktreesRoot: join(root, 'worktrees') });
    await manager.initProject(repo, { allowInit: true });
    const workspace = await manager.createWorkspace(repo, 'readonly', { projectId: 'project' });
    const head = git(workspace.path, 'rev-parse', 'HEAD');
    writeFileSync(join(workspace.path, 'tracked.txt'), 'after\n');
    writeFileSync(join(workspace.path, 'draft.txt'), 'secret draft');
    const before = git(workspace.path, 'status', '--porcelain=v1', '-uall');
    const diff = await manager.diffOf(workspace, { readOnly: true });
    expect(diff).toContain('+after');
    expect(diff).not.toContain('secret bridge');
    expect(diff).not.toContain('secret draft');
    expect(git(workspace.path, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(workspace.path, 'status', '--porcelain=v1', '-uall')).toBe(before);
    await expect(manager.createWorkspace(repo, 'readonly', { projectId: 'project', reset: true, draftReset: 'require_clean' })).rejects.toMatchObject({ kind: 'draft_changes' });
  });

  it.each([true, false])('tracks bridges copied during reuse (existing ownership marker: %s)', async hasMarker => {
    const root = makeTempDir('ensem-bridge-reuse-');
    const repo = join(root, 'repo');
    mkdirSync(repo);
    const manager = new GitWorkspaceManager({ worktreesRoot: join(root, 'worktrees') });
    await manager.initProject(repo, { allowInit: true });
    const workspace = await manager.createWorkspace(repo, 'reuse', { projectId: 'project' });
    if (!hasMarker) rmSync(join(workspace.gitDir!, 'ensem-workspace.json'));
    writeFileSync(join(repo, '.env.local'), 'original');
    await manager.createWorkspace(repo, 'reuse', { projectId: 'project' });
    const moved = join(root, 'moved');
    git(repo, 'worktree', 'move', workspace.path, moved);
    rmSync(join(repo, '.env.local'));
    writeFileSync(join(moved, '.env.local'), 'changed');
    await expect(manager.cleanupMergedWorkspace(repo, 'reuse', { projectId: 'project' })).rejects.toMatchObject({ kind: 'bridge_files_changed', relativePaths: ['.env.local'] });
  });

  it('reclaims when the copy matches the current source, even after an atomic source update', async () => {
    const root = makeTempDir('ensem-bridge-replaced-');
    const repo = join(root, 'repo');
    mkdirSync(repo);
    writeFileSync(join(repo, '.env'), 'original', { mode: 0o600 });
    const manager = new GitWorkspaceManager({ worktreesRoot: join(root, 'worktrees') });
    await manager.initProject(repo, { allowInit: true });
    const workspace = await manager.createWorkspace(repo, 'replace', { projectId: 'project' });
    expect(statSync(join(workspace.path, '.env')).mode & 0o777).toBe(0o600);
    writeFileSync(join(workspace.path, '.env'), 'changed');
    writeFileSync(join(repo, 'replacement'), 'changed');
    rmSync(join(repo, '.env'));
    renameSync(join(repo, 'replacement'), join(repo, '.env'));
    await manager.discardWorkspace(workspace);
    expect(existsSync(workspace.path)).toBe(false);
  });

  it('protects legacy copies without claiming separately created ignored inputs in a new tree', async () => {
    const root = makeTempDir('ensem-bridge-legacy-');
    const repo = join(root, 'repo');
    mkdirSync(repo);
    writeFileSync(join(repo, '.gitignore'), '.env*\n');
    writeFileSync(join(repo, '.env'), 'source');
    const manager = new GitWorkspaceManager({ worktreesRoot: join(root, 'worktrees') });
    await manager.initProject(repo, { allowInit: true });
    const legacy = await manager.createWorkspace(repo, 'old-bridge', { projectId: 'project' });
    writeFileSync(join(legacy.gitDir!, 'ensem-workspace.json'), JSON.stringify({ projectKey: 'project', requirementId: 'old-bridge' }));
    writeFileSync(join(legacy.path, '.env'), 'local');
    await expect(manager.cleanupMergedWorkspace(repo, 'old-bridge', { projectId: 'project' })).rejects.toMatchObject({
      kind: 'bridge_files_changed', relativePaths: ['.env'],
    });

    const fresh = await manager.createWorkspace(repo, 'new-bridge', { projectId: 'project' });
    writeFileSync(join(fresh.path, '.env.local'), 'a separately created ignored file in the test fixture');
    await manager.cleanupMergedWorkspace(repo, 'new-bridge', { projectId: 'project' });
    expect(existsSync(fresh.path)).toBe(false);
  });

  it('preserves an unmerged branch and its worktree during merged cleanup', async () => {
    const root = makeTempDir('ensem-unmerged-cleanup-');
    const repo = join(root, 'repo');
    mkdirSync(repo);
    const manager = new GitWorkspaceManager({ worktreesRoot: join(root, 'worktrees') });
    await manager.initProject(repo, { allowInit: true });
    const workspace = await manager.createWorkspace(repo, 'unmerged', { projectId: 'project' });
    writeFileSync(join(workspace.path, 'change.txt'), 'change');
    git(workspace.path, 'add', 'change.txt');
    git(workspace.path, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'change');
    await manager.cleanupMergedWorkspace(repo, 'unmerged', { projectId: 'project' });
    expect(existsSync(workspace.path)).toBe(true);
    expect(git(repo, 'rev-parse', '--verify', 'refs/heads/ensem/unmerged')).toBe(git(workspace.path, 'rev-parse', 'HEAD'));
  });
  it('T2.2: finds a moved legacy worktree through Git and protects its draft', async () => {
    const root = makeTempDir('ensem-moved-legacy-');
    const repo = join(root, 'repo');
    const oldRoot = join(root, 'old');
    const newRoot = join(root, 'new');
    const moved = join(root, 'moved');
    mkdirSync(repo);
    const oldManager = new GitWorkspaceManager({ worktreesRoot: oldRoot });
    await oldManager.initProject(repo, { allowInit: true });
    const legacy = await oldManager.createWorkspace(repo, 'req-old', { projectId: 'project' });
    const gitDir = git(legacy.path, 'rev-parse', '--absolute-git-dir');
    rmSync(join(gitDir, 'ensem-workspace.json'), { force: true });
    git(repo, 'worktree', 'move', legacy.path, moved);
    writeFileSync(join(moved, 'draft.txt'), 'human draft');
    const manager = new GitWorkspaceManager({ worktreesRoot: newRoot, legacyWorktreesRoot: oldRoot });
    expect((await manager.createWorkspace(repo, 'req-old', { projectId: 'project' })).path).toBe(realpathSync(moved));
    await expect(manager.createWorkspace(repo, 'req-old', { projectId: 'project', reset: true })).rejects.toBeInstanceOf(WorkspaceStateError);
    await manager.cleanupMergedWorkspace(repo, 'req-old', { projectId: 'project' });
    expect(readFileSync(join(moved, 'draft.txt'), 'utf8')).toBe('human draft');
    rmSync(join(moved, 'draft.txt'));
    await manager.cleanupMergedWorkspace(repo, 'req-old', { projectId: 'project', onlyIfAtSha: git(moved, 'rev-parse', 'HEAD') });
    expect(existsSync(moved)).toBe(false);
  });

  it('T2.2: rejects a manually registered worktree with uncertain ownership', async () => {
    const root = makeTempDir('ensem-manual-');
    const repo = join(root, 'repo');
    const manual = join(root, 'manual');
    mkdirSync(repo);
    const manager = new GitWorkspaceManager({ worktreesRoot: join(root, 'managed'), legacyWorktreesRoot: join(root, 'old') });
    await manager.initProject(repo, { allowInit: true });
    git(repo, 'worktree', 'add', '-q', '-b', 'ensem/req-manual', manual, 'ensem/work');
    writeFileSync(join(manual, 'draft.txt'), 'keep');
    await expect(manager.createWorkspace(repo, 'req-manual', { projectId: 'project' })).rejects.toThrow(/ownership/i);
    await expect(manager.cleanupMergedWorkspace(repo, 'req-manual', { projectId: 'project' })).rejects.toThrow(/ownership/i);
    expect(readFileSync(join(manual, 'draft.txt'), 'utf8')).toBe('keep');
  });

  it('T2.2: rejects a moved worktree inside another checkout', async () => {
    const root = makeTempDir('ensem-moved-boundary-');
    const repo = join(root, 'repo');
    const other = join(root, 'other');
    mkdirSync(repo); mkdirSync(other);
    const oldManager = new GitWorkspaceManager({ worktreesRoot: join(root, 'old') });
    await oldManager.initProject(repo, { allowInit: true });
    await oldManager.initProject(other, { allowInit: true });
    const legacy = await oldManager.createWorkspace(repo, 'req-boundary', { projectId: 'project' });
    const moved = join(other, 'moved');
    git(repo, 'worktree', 'move', legacy.path, moved);
    writeFileSync(join(moved, 'draft.txt'), 'keep');
    const manager = new GitWorkspaceManager({ worktreesRoot: join(root, 'new'), legacyWorktreesRoot: join(root, 'old') });
    await expect(manager.createWorkspace(repo, 'req-boundary', { projectId: 'project' })).rejects.toBeInstanceOf(WorkspaceStateError);
    await expect(manager.cleanupMergedWorkspace(repo, 'req-boundary', { projectId: 'project' })).rejects.toBeInstanceOf(WorkspaceStateError);
    expect(readFileSync(join(moved, 'draft.txt'), 'utf8')).toBe('keep');
  });
  it('T2.2: uses an independent root and resumes and cleans registered legacy worktrees safely', async () => {
    const root = makeTempDir('ensem-root-migration-');
    const repo = join(root, 'repo');
    const data = join(root, 'data');
    const oldRoot = join(data, 'worktrees');
    const newRoot = join(root, 'managed');
    mkdirSync(repo, { recursive: true });
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, 'package.json'), '{"type":"module"}');
    writeFileSync(join(repo, 'check.js'), "require('node:assert').ok(true);\n");
    const oldManager = new GitWorkspaceManager({ worktreesRoot: oldRoot });
    await oldManager.initProject(repo, { allowInit: true });
    const legacy = await oldManager.createWorkspace(repo, 'legacy', { projectId: 'project' });
    writeFileSync(join(legacy.path, 'draft.txt'), 'human draft');
    const manager = new GitWorkspaceManager({ worktreesRoot: newRoot, legacyWorktreesRoot: oldRoot });
    const resumed = await manager.createWorkspace(repo, 'legacy', { projectId: 'project' });
    expect(resumed.path).toBe(legacy.path);
    expect(readFileSync(join(resumed.path, 'draft.txt'), 'utf8')).toBe('human draft');
    await expect(manager.createWorkspace(repo, 'legacy', { projectId: 'project', reset: true })).rejects.toBeInstanceOf(WorkspaceStateError);
    const fresh = await manager.createWorkspace(repo, 'fresh', { projectId: 'project' });
    execFileSync(process.execPath, ['check.js'], { cwd: repo });
    execFileSync(process.execPath, ['check.js'], { cwd: fresh.path });
    expect(fresh.path.startsWith(newRoot)).toBe(true);
    await manager.cleanupMergedWorkspace(repo, 'legacy', { projectId: 'project', onlyIfAtSha: git(legacy.path, 'rev-parse', 'HEAD') });
    expect(readFileSync(join(legacy.path, 'draft.txt'), 'utf8')).toBe('human draft');
    await manager.cleanupMergedWorkspace(repo, 'legacy', { projectId: 'project' });
    expect(readFileSync(join(legacy.path, 'draft.txt'), 'utf8')).toBe('human draft');
    git(legacy.path, 'checkout', '-q', '-b', 'human/legacy');
    await expect(manager.createWorkspace(repo, 'legacy', { projectId: 'project' })).rejects.toBeInstanceOf(WorkspaceStateError);
    await expect(manager.cleanupMergedWorkspace(repo, 'legacy', { projectId: 'project' })).rejects.toBeInstanceOf(WorkspaceStateError);
    git(legacy.path, 'checkout', '-q', 'ensem/legacy');
    rmSync(join(legacy.path, 'draft.txt'));
    await manager.cleanupMergedWorkspace(repo, 'legacy', { projectId: 'project', onlyIfAtSha: git(legacy.path, 'rev-parse', 'HEAD') });
    expect(existsSync(legacy.path)).toBe(false);
  });

  it('T2.2: preserves unregistered legacy directories and other repositories', async () => {
    const root = makeTempDir('ensem-root-safety-');
    const repo = join(root, 'repo');
    const other = join(root, 'other');
    const oldRoot = join(root, 'old');
    const newRoot = join(root, 'new');
    mkdirSync(repo); mkdirSync(other);
    const manager = new GitWorkspaceManager({ worktreesRoot: newRoot, legacyWorktreesRoot: oldRoot });
    await manager.initProject(repo, { allowInit: true });
    await manager.initProject(other, { allowInit: true });
    const foreignManager = new GitWorkspaceManager({ worktreesRoot: oldRoot });
    const foreign = await foreignManager.createWorkspace(other, 'same', { projectId: 'project' });
    writeFileSync(join(foreign.path, 'draft.txt'), 'keep');
    const own = await manager.createWorkspace(repo, 'same', { projectId: 'project' });
    expect(own.path.startsWith(newRoot)).toBe(true);
    await manager.cleanupMergedWorkspace(repo, 'same', { projectId: 'project' });
    expect(readFileSync(join(foreign.path, 'draft.txt'), 'utf8')).toBe('keep');
  });
  it('initProject on a non-git folder without allowInit throws NeedsConsentError', async () => {
    const root = makeTempDir('ensem-ws-nongit-');
    const wtRoot = makeTempDir('ensem-wtroot-');
    writeFileSync(join(root, 'hello.txt'), 'world');

    const mgr = new GitWorkspaceManager({ worktreesRoot: wtRoot });
    await expect(mgr.initProject(root, { allowInit: false })).rejects.toBeInstanceOf(NeedsConsentError);
    expect(existsSync(join(root, '.git'))).toBe(false);
  });

  it('initProject with allowInit snapshots existing and uncommitted files and leaves the tree unchanged', async () => {
    // 场景 A：全新非 git 文件夹
    const nonGit = makeTempDir('ensem-init-nongit-');
    const wtRoot = makeTempDir('ensem-wtroot-');
    writeFileSync(join(nonGit, 'existing.txt'), 'keep me');
    const mgr = new GitWorkspaceManager({ worktreesRoot: wtRoot });

    const resA = await mgr.initProject(nonGit, { allowInit: true });
    expect(resA.createdRepo).toBe(true);
    expect(resA.snapshotCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(readFileSync(join(nonGit, 'existing.txt'), 'utf8')).toBe('keep me');
    expect(git(nonGit, 'rev-parse', '--verify', 'refs/heads/ensem/work')).toBe(resA.snapshotCommit);

    // 场景 B：已有 git 仓库且存在未提交改动，不污染用户当前分支与工作区，但快照进 ensem/work
    const dirtyRepo = makeTempDir('ensem-init-dirty-');
    git(dirtyRepo, 'init', '-q', '-b', 'main');
    git(dirtyRepo, 'config', 'user.email', 'test@ensem.local');
    git(dirtyRepo, 'config', 'user.name', 'ENSEM Test');
    writeFileSync(join(dirtyRepo, 'tracked.txt'), 'v1');
    git(dirtyRepo, 'add', 'tracked.txt');
    git(dirtyRepo, 'commit', '-q', '-m', 'init');
    const mainHeadBefore = git(dirtyRepo, 'rev-parse', 'HEAD');

    writeFileSync(join(dirtyRepo, 'tracked.txt'), 'v2-dirty');
    writeFileSync(join(dirtyRepo, 'untracked.txt'), 'draft');

    await expect(mgr.initProject(dirtyRepo, { allowInit: false })).rejects.toBeInstanceOf(
      NeedsConsentError,
    );

    const resB = await mgr.initProject(dirtyRepo, { allowInit: true });
    expect(resB.createdRepo).toBe(false);
    expect(resB.snapshotCommit).toMatch(/^[0-9a-f]{40}$/);
    // 用户当前 main 分支提交未变，工作区未提交文件原样保留
    expect(git(dirtyRepo, 'rev-parse', 'HEAD')).toBe(mainHeadBefore);
    expect(readFileSync(join(dirtyRepo, 'tracked.txt'), 'utf8')).toBe('v2-dirty');
    expect(readFileSync(join(dirtyRepo, 'untracked.txt'), 'utf8')).toBe('draft');
    // ensem/work 分支包含快照内容
    expect(git(dirtyRepo, 'show', 'ensem/work:tracked.txt')).toBe('v2-dirty');
    expect(git(dirtyRepo, 'show', 'ensem/work:untracked.txt')).toBe('draft');
  });

  it('works when the path contains spaces and Chinese characters, keeps projectDir zero-touched, and bridges .env', async () => {
    const parent = makeTempDir('ensem-zh-');
    const projectDir = join(parent, '测试 项目 Alpha');
    const wtRoot = join(parent, '外置 工作区');
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, 'index.ts'), 'export const x = 1;\n');
    writeFileSync(join(projectDir, '.gitignore'), '.env\n.env.local\n');
    writeFileSync(join(projectDir, '.env'), 'SECRET_PORT=4000\n');

    const mgr = new GitWorkspaceManager({ worktreesRoot: wtRoot });
    await mgr.initProject(projectDir, { allowInit: true });
    // initProject 不把被 gitignore 的 .env 提交进 git，但在 worktree 里自动桥接
    const ws = await mgr.createWorkspace(projectDir, 'req-1', { projectId: 'proj-zh' });

    expect(ws.branch).toBe('ensem/req-1');
    expect(ws.path.startsWith(wtRoot)).toBe(true);
    // 目标项目内零侵入：没有 .ensem 目录
    expect(existsSync(join(projectDir, '.ensem'))).toBe(false);
    // .env 已桥接到外置 worktree
    expect(readFileSync(join(ws.path, '.env'), 'utf8')).toBe('SECRET_PORT=4000\n');
  });

  it('mergeWorkspace merges into ensem/work via commit-tree without touching checked-out branch and supports idempotent check', async () => {
    const projectDir = makeTempDir('ensem-merge-');
    const wtRoot = makeTempDir('ensem-wtroot-');
    const mgr = new GitWorkspaceManager({ worktreesRoot: wtRoot });
    writeFileSync(join(projectDir, 'app.txt'), 'base\n');
    await mgr.initProject(projectDir, { allowInit: true });
    const userHead = git(projectDir, 'rev-parse', 'main');

    const ws = await mgr.createWorkspace(projectDir, 'r-1', { projectId: 'p-1' });
    writeFileSync(join(ws.path, 'feature.txt'), 'added by writer\n');

    const diff = await mgr.diffOf(ws);
    expect(diff).toContain('added by writer');

    const wsHead = await mgr.headOf(ws);
    expect(await mgr.isMergedIntoWork(projectDir, wsHead)).toBe(false);

    const merged = await mgr.mergeWorkspace(ws, wsHead);
    expect(merged.merged).toBe(true);
    expect(merged.conflict).toBe(false);
    expect(await mgr.isMergedIntoWork(projectDir, wsHead)).toBe(true);

    // 用户当前检出的 main 分支和工作区文件完全未受影响
    expect(git(projectDir, 'rev-parse', 'main')).toBe(userHead);
    expect(existsSync(join(projectDir, 'feature.txt'))).toBe(false);
    expect(git(projectDir, 'show', 'ensem/work:feature.txt')).toBe('added by writer');

    await mgr.discardWorkspace(ws);
    expect(existsSync(ws.path)).toBe(false);
  });

  it('T2.0a: observes main checkout status without treating user edits or ignored builds as escapes', async () => {
    const projectDir = makeTempDir('ensem-guard-');
    const outsideDir = makeTempDir('ensem-outside-');
    const wtRoot = makeTempDir('ensem-wtroot-');
    writeFileSync(join(outsideDir, 'secret.txt'), 'top-secret');
    writeFileSync(join(projectDir, 'readme.md'), 'hello\n');
    writeFileSync(join(projectDir, '.gitignore'), 'node_modules/\n');

    const mgr = new GitWorkspaceManager({ worktreesRoot: wtRoot });
    await mgr.initProject(projectDir, { allowInit: true });
    const ws = await mgr.createWorkspace(projectDir, 'r-esc', { projectId: 'p-1' });

    const before = await captureSnapshot(projectDir);
    expect(await findEscapes(ws, before)).toEqual([]);
    mkdirSync(join(projectDir, 'node_modules'));
    writeFileSync(join(projectDir, 'node_modules', 'generated.js'), 'build output');
    expect(await captureSnapshot(projectDir)).toEqual(before);

    // 1. 软链接指向工作区外
    symlinkSync(join(outsideDir, 'secret.txt'), join(ws.path, 'escape-link.txt'));
    // 2. 新建 git tag
    git(ws.path, 'tag', 'v9.9.9-unapproved');
    writeFileSync(join(projectDir, 'readme.md'), 'user edit');
    writeFileSync(join(projectDir, 'draft.txt'), 'user draft');
    expect((await captureSnapshot(projectDir)).status).not.toEqual(before.status);

    const escapes = await findEscapes(ws, before);
    expect(escapes.some((e) => e.includes('escape-link.txt'))).toBe(true);
    expect(escapes.some((e) => e.includes('v9.9.9-unapproved'))).toBe(true);
    expect(escapes).toHaveLength(2);
  });

  it('T2.0a: candidate and delivery complete with repository hooks and signing enabled', async () => {
    const project = makeTempDir('ensem-user-config-');
    const mgr = new GitWorkspaceManager({ worktreesRoot: makeTempDir('ensem-worktrees-') });
    await mgr.initProject(project, { allowInit: true });
    const ws = await mgr.createWorkspace(project, 'candidate');
    git(project, 'config', 'core.hooksPath', '.husky');
    git(project, 'config', 'commit.gpgsign', 'true');
    git(project, 'config', 'gpg.program', '/usr/bin/false');
    git(project, 'config', 'hook.Local=Lint.event', 'prepare-commit-msg');
    git(project, 'config', 'hook.Local=Lint.command', '/usr/bin/false');
    mkdirSync(join(ws.path, '.husky'));
    symlinkSync('/usr/bin/false', join(ws.path, '.husky', 'prepare-commit-msg'));
    writeFileSync(join(ws.path, 'feature'), 'ship');

    const candidate = await mgr.prepareCandidate(ws);
    expect(git(ws.path, 'show', 'HEAD:feature')).toBe('ship');
    const merged = await mgr.mergeWorkspace(ws, candidate.headSha);
    expect(merged.merged).toBe(true);
    expect((await mgr.deliver(project, 'main', merged.workCommit)).merged).toBe(true);
    expect(git(project, 'config', '--get', 'core.hooksPath')).toBe('.husky');
    expect(git(project, 'config', '--get', 'commit.gpgsign')).toBe('true');
  });

  it('T2.0a: the atomic publication transaction also isolates repository hooks', async () => {
    const project = makeTempDir('ensem-ref-config-');
    const mgr = new GitWorkspaceManager({ worktreesRoot: makeTempDir('ensem-worktrees-') });
    await mgr.initProject(project, { allowInit: true });
    const ws = await mgr.createWorkspace(project, 'publish');
    writeFileSync(join(ws.path, 'feature'), 'ship');
    const candidate = await mgr.prepareCandidate(ws);
    const hookDir = join(project, '.git', 'hooks');
    mkdirSync(hookDir, { recursive: true });
    symlinkSync('/usr/bin/false', join(hookDir, 'reference-transaction'));
    git(project, 'config', 'core.hooksPath', hookDir);
    git(project, 'config', 'hook.ReferenceCheck.event', 'reference-transaction');
    git(project, 'config', 'hook.ReferenceCheck.command', '/usr/bin/false');
    const result = await mgr.mergeWorkspace(ws, candidate.headSha, {
      expectedBase: candidate.baseSha, publish: update => update(),
    });
    expect(result.merged).toBe(true);
    expect(git(project, 'rev-parse', 'refs/ensem/approved/publish')).toBe(candidate.headSha);
    expect(git(project, 'rev-parse', 'refs/heads/ensem/work')).toBe(result.workCommit);
  });

  it.each(['linked worktree', 'submodule'])('T2.0a: snapshots the actual index of a %s', async kind => {
    const root = makeTempDir('ensem-gitfile-');
    const source = join(root, 'source');
    mkdirSync(source);
    const mgr = new GitWorkspaceManager({ worktreesRoot: join(root, 'writers') });
    writeFileSync(join(source, 'tracked.cache'), 'keep in the snapshot');
    await mgr.initProject(source, { allowInit: true });
    writeFileSync(join(source, '.gitignore'), '*.cache\n');
    git(source, 'add', '.gitignore');
    git(source, '-c', 'commit.gpgsign=false', '-c', 'user.name=ENSEM Test', '-c', 'user.email=test@example.invalid',
      'commit', '-qm', 'Ignore new caches');
    const checkout = join(root, 'checkout');
    if (kind === 'linked worktree') {
      git(source, 'worktree', 'add', '-q', '--detach', checkout, 'HEAD');
    } else {
      git(root, 'init', '-q');
      git(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source, 'checkout');
    }
    writeFileSync(join(checkout, 'draft'), 'working copy');
    const head = git(checkout, 'rev-parse', 'HEAD');
    const index = git(checkout, 'ls-files', '--stage');
    const alias = join(root, 'alias to checkout');
    symlinkSync(realpathSync(checkout), alias);
    const result = await mgr.initProject(alias, { allowInit: true });
    expect(result.snapshotCommit).toBeTruthy();
    expect(git(checkout, 'show', result.snapshotCommit + ':tracked.cache')).toBe('keep in the snapshot');
    expect(git(checkout, 'show', result.snapshotCommit + ':draft')).toBe('working copy');
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(checkout, 'ls-files', '--stage')).toBe(index);
  });

  it('runGate passes when no commands are configured and fails with output when checkCommand exits nonzero', async () => {
    const projectDir = makeTempDir('ensem-gate-');
    const wtRoot = makeTempDir('ensem-wtroot-');
    writeFileSync(join(projectDir, 'ok.txt'), '1');
    const mgr = new GitWorkspaceManager({ worktreesRoot: wtRoot });
    await mgr.initProject(projectDir, { allowInit: true });
    const ws = await mgr.createWorkspace(projectDir, 'r-gate', { projectId: 'p-1' });

    const passEmpty = await runGate(ws, { callBudget: 10 });
    expect(passEmpty.ok).toBe(true);

    const passCmd = await runGate(ws, {
      setupCommand: 'printf "setup-ok\\n"',
      checkCommand: 'printf "check-ok\\n"',
      callBudget: 10,
    });
    expect(passCmd.ok).toBe(true);
    expect(passCmd.log).toContain('setup-ok');
    expect(passCmd.log).toContain('check-ok');

    const failCmd = await runGate(ws, {
      checkCommand: 'printf "unit test failed: expected 2 got 3\\n" >&2 && exit 1',
      callBudget: 10,
    });
    expect(failCmd.ok).toBe(false);
    expect(failCmd.log).toContain('unit test failed');
  });

  it('deliver merges approved ensem/work sha into target branch and rejects if ensem/work moved unexpectedly', async () => {
    const projectDir = makeTempDir('ensem-deliver-');
    const wtRoot = makeTempDir('ensem-wtroot-');
    writeFileSync(join(projectDir, 'base.txt'), 'init\n');
    const mgr = new GitWorkspaceManager({ worktreesRoot: wtRoot });
    await mgr.initProject(projectDir, { allowInit: true });

    const ws = await mgr.createWorkspace(projectDir, 'r-del', { projectId: 'p-1' });
    writeFileSync(join(ws.path, 'delivered.txt'), 'ship it\n');
    const mergeRes = await mgr.mergeWorkspace(ws);
    expect(mergeRes.merged).toBe(true);
    const approvedWorkSha = mergeRes.workCommit!;

    // 若传入过期的 expectedWorkSha，拒绝盲目交付
    const stale = await mgr.deliver(projectDir, 'main', '0000000000000000000000000000000000000000');
    expect(stale.merged).toBe(false);
    expect(existsSync(join(projectDir, 'delivered.txt'))).toBe(false);

    // 传入匹配的 expectedWorkSha 后成功交付到 main，工作区同步出现新文件
    const delivered = await mgr.deliver(projectDir, 'main', approvedWorkSha);
    expect(delivered).toEqual({ merged: true, conflict: false });
    expect(readFileSync(join(projectDir, 'delivered.txt'), 'utf8')).toBe('ship it\n');
  });

  it('M1.1: reattaches existing worktree non-destructively unless reset=true, protects user MERGE_HEAD on deliver, preserves ensem/work on re-init, excludes .env from snapshots, locks candidate SHA, and scrubs gate env', async () => {
    // 1. 初始快照不把未写进 .gitignore 的 .env 提交进 Git 历史
    const projectDir = makeTempDir('ensem-m11-');
    const wtRoot = makeTempDir('ensem-m11-wt-');
    writeFileSync(join(projectDir, 'app.txt'), 'v1\n');
    writeFileSync(join(projectDir, '.env'), 'TOP_SECRET_KEY=xyz\n');
    writeFileSync(join(projectDir, '.worktreeinclude'), 'local.secret.json\n');
    writeFileSync(join(projectDir, 'local.secret.json'), '{"key":"local"}\n');

    const mgr = new GitWorkspaceManager({ worktreesRoot: wtRoot });
    await mgr.initProject(projectDir, { allowInit: true });
    expect(() => git(projectDir, 'show', 'HEAD:.env')).toThrow();
    expect(() => git(projectDir, 'show', 'HEAD:local.secret.json')).toThrow();
    expect(readFileSync(join(projectDir, '.env'), 'utf8')).toBe('TOP_SECRET_KEY=xyz\n');

    // 2. createWorkspace 默认无损接回已有 worktree（保留人工接管改动），仅 reset: true 时才重建
    const ws1 = await mgr.createWorkspace(projectDir, 'r-keep', { projectId: 'p1' });
    writeFileSync(join(ws1.path, 'manual-takeover.txt'), 'user fixed this\n');
    const wsReattached = await mgr.createWorkspace(projectDir, 'r-keep', { projectId: 'p1' });
    expect(readFileSync(join(wsReattached.path, 'manual-takeover.txt'), 'utf8')).toBe(
      'user fixed this\n',
    );

    const wsReset = await mgr.createWorkspace(projectDir, 'r-keep', {
      projectId: 'p1',
      reset: true,
    });
    expect(existsSync(join(wsReset.path, 'manual-takeover.txt'))).toBe(false);

    // 3. 候选 SHA 绑定：送审后若 worktree 出现未审阅的新文件改动，mergeWorkspace(ws, approvedSha) 必须拒绝顺风车合并且保留新文件
    writeFileSync(join(wsReset.path, 'finished.txt'), 'reviewed-ok\n');
    const cand = await mgr.prepareCandidate(wsReset);
    writeFileSync(join(wsReset.path, 'unreviewed-edit.txt'), 'sneaky\n');

    const sneakyMerge = await mgr.mergeWorkspace(wsReset, cand.headSha);
    expect(sneakyMerge.merged).toBe(false);
    expect(existsSync(join(wsReset.path, 'unreviewed-edit.txt'))).toBe(true);

    // 重新准备最新候选后再合并，成功进入 ensem/work
    const cand2 = await mgr.prepareCandidate(wsReset);
    const cleanMerge = await mgr.mergeWorkspace(wsReset, cand2.headSha);
    expect(cleanMerge.merged).toBe(true);

    // 4. 已有 ensem/work 成果时，用户在主目录新建脏文件再次跑 initProject，不能抹掉 ensem/work 上的 finished.txt
    writeFileSync(join(projectDir, 'user-edit.txt'), 'local-draft\n');
    await mgr.initProject(projectDir, { allowInit: true });
    expect(git(projectDir, 'show', 'ensem/work:finished.txt')).toBe('reviewed-ok');
    expect(git(projectDir, 'show', 'ensem/work:user-edit.txt')).toBe('local-draft');
    expect(() => git(projectDir, 'show', 'ensem/work:.env')).toThrow();

    // 5. 用户主仓库正处于手动解决合并冲突（存在 MERGE_HEAD 且已 git add 冲突解决结果）时，deliver 不得执行 merge --abort 破坏现场
    const conflictRepo = makeTempDir('ensem-conflict-');
    git(conflictRepo, 'init', '-q', '-b', 'main');
    git(conflictRepo, 'config', 'user.email', 'u@ensem.local');
    git(conflictRepo, 'config', 'user.name', 'User');
    writeFileSync(join(conflictRepo, 'shared.txt'), 'base\n');
    git(conflictRepo, 'add', 'shared.txt');
    git(conflictRepo, 'commit', '-q', '-m', 'base');
    await mgr.initProject(conflictRepo, { allowInit: true });

    // 先在 ensem/work 上推进一个改动
    const wsC = await mgr.createWorkspace(conflictRepo, 'r-c', { projectId: 'pc' });
    writeFileSync(join(wsC.path, 'ensem-file.txt'), 'from-ensem\n');
    const cCand = await mgr.prepareCandidate(wsC);
    const cMerged = await mgr.mergeWorkspace(wsC, cCand.headSha);
    expect(cMerged.merged).toBe(true);

    // 在用户自己的仓库制造一个正在进行中的合并冲突并手动解决暂存
    git(conflictRepo, 'checkout', '-q', '-b', 'other');
    writeFileSync(join(conflictRepo, 'shared.txt'), 'other-side\n');
    git(conflictRepo, 'commit', '-q', '-am', 'other');
    git(conflictRepo, 'checkout', '-q', 'main');
    writeFileSync(join(conflictRepo, 'shared.txt'), 'main-side\n');
    git(conflictRepo, 'commit', '-q', '-am', 'main');
    try {
      git(conflictRepo, 'merge', 'other');
    } catch {}
    expect(existsSync(join(conflictRepo, '.git', 'MERGE_HEAD'))).toBe(true);
    writeFileSync(join(conflictRepo, 'shared.txt'), 'resolved-by-human\n');
    git(conflictRepo, 'add', 'shared.txt');

    const delDuringUserMerge = await mgr.deliver(conflictRepo, 'main', cMerged.workCommit);
    expect(delDuringUserMerge.merged).toBe(false);
    // 用户的 MERGE_HEAD 和已暂存的解决内容完好无损！
    expect(existsSync(join(conflictRepo, '.git', 'MERGE_HEAD'))).toBe(true);
    expect(readFileSync(join(conflictRepo, 'shared.txt'), 'utf8')).toBe('resolved-by-human\n');

    // 6. runGate 剥离宿主敏感环境变量，且生成的 Seatbelt 策略默认拒绝全局写并仅放行 worktree
    process.env.OPENAI_API_KEY = 'sk-host-secret-value-12345';
    try {
      const gateEnvCheck = await runGate(wsReset, {
        checkCommand: 'test -z "$OPENAI_API_KEY"',
        callBudget: 10,
      });
      expect(gateEnvCheck.ok).toBe(true);
    } finally {
      delete process.env.OPENAI_API_KEY;
    }
    const profile = renderGateSeatbeltProfile('/repo/wt', ['/tmp']);
    expect(profile).toContain('(deny file-write*)');
    expect(profile).toContain('(deny network-outbound)');
    expect(profile).toContain('/repo/wt');
  });

  it('M1.2: preserves human draft on detached HEAD or switched branch instead of wiping worktree, excludes arbitrary .env.* files while keeping .env.example, reports dirty re-init conflicts, and fails gate explicitly when sandbox is unavailable without outer-sandbox allowance', async () => {
    const projectDir = makeTempDir('ensem-m12-');
    const wtRoot = makeTempDir('ensem-m12-wt-');
    writeFileSync(join(projectDir, 'index.js'), 'export const v = 1;\n');
    writeFileSync(join(projectDir, '.env.production'), 'PROD_SECRET=123\n');
    writeFileSync(join(projectDir, '.env.example'), 'PROD_SECRET=changeme\n');

    const mgr = new GitWorkspaceManager({ worktreesRoot: wtRoot });
    await mgr.initProject(projectDir, { allowInit: true });

    // .env.production 被排除在 Git 历史之外，而模板 .env.example 正常入库
    expect(() => git(projectDir, 'show', 'HEAD:.env.production')).toThrow();
    expect(git(projectDir, 'show', 'HEAD:.env.example')).toBe('PROD_SECRET=changeme');

    const ws = await mgr.createWorkspace(projectDir, 'r-detached', { projectId: 'p1' });
    expect(readFileSync(join(ws.path, '.env.production'), 'utf8')).toBe('PROD_SECRET=123\n');

    // 人工在 worktree 内切到 detached HEAD 并写未提交草稿：reset=false 接回必须报错保护现场，绝不删除草稿！
    git(ws.path, 'checkout', '-q', '--detach');
    writeFileSync(join(ws.path, 'human-draft.txt'), 'precious draft\n');

    await expect(
      mgr.createWorkspace(projectDir, 'r-detached', { projectId: 'p1', reset: false }),
    ).rejects.toBeInstanceOf(WorkspaceStateError);
    expect(readFileSync(join(ws.path, 'human-draft.txt'), 'utf8')).toBe('precious draft\n');

    // 人工切到自定义分支同样保护现场不删除
    git(ws.path, 'checkout', '-q', '-b', 'human/experiment');
    await expect(
      mgr.createWorkspace(projectDir, 'r-detached', { projectId: 'p1', reset: false }),
    ).rejects.toBeInstanceOf(WorkspaceStateError);
    expect(readFileSync(join(ws.path, 'human-draft.txt'), 'utf8')).toBe('precious draft\n');

    await expect(mgr.createWorkspace(projectDir, 'r-detached', {
      projectId: 'p1',
      reset: true,
    })).rejects.toBeInstanceOf(WorkspaceStateError);
    expect(readFileSync(join(ws.path, 'human-draft.txt'), 'utf8')).toBe('precious draft\n');
    git(ws.path, 'checkout', '-q', 'ensem/r-detached');
    const wsClean = await mgr.createWorkspace(projectDir, 'r-detached', { projectId: 'p1', reset: true });
    expect(existsSync(join(wsClean.path, 'human-draft.txt'))).toBe(false);

    // 制造 ensem/work 与主工作树对同一文件的冲突改动，再次 initProject 必须标记 snapshotConflict=true
    writeFileSync(join(wsClean.path, 'index.js'), 'export const v = "from-ensem-work";\n');
    const c = await mgr.prepareCandidate(wsClean);
    await mgr.mergeWorkspace(wsClean, c.headSha);
    writeFileSync(join(projectDir, 'index.js'), 'export const v = "conflicting-user-dirty";\n');
    const conflictInit = await mgr.initProject(projectDir, { allowInit: true });
    expect(conflictInit.snapshotConflict).toBe(true);
    // ensem/work 上的已有成果完好保留
    expect(git(projectDir, 'show', 'ensem/work:index.js')).toBe('export const v = "from-ensem-work";');

    // 当未声明外层沙箱豁免且宿主无法建立 Seatbelt 隔离时，runGate 必须显式失败而非静默退回普通 shell
    const failGate = await runGate(
      wsClean,
      { checkCommand: 'echo hi', callBudget: 10 },
      10_000,
      { requireSeatbelt: true, forceSeatbeltUnavailableForTest: true },
    );
    expect(failGate.ok).toBe(false);
    expect(failGate.log).toMatch(/sandbox boundary unavailable/i);
  });

  it('M1.3: verifies per-requirement merge markers so empty-diff commits are never misclassified as merged before mergeWorkspace', async () => {
    const projectDir = makeTempDir('ensem-m13-empty-git-');
    const wtRoot = makeTempDir('ensem-m13-empty-git-wt-');
    writeFileSync(join(projectDir, 'README.md'), '# Base\n');

    const mgr = new GitWorkspaceManager({ worktreesRoot: wtRoot });
    await mgr.initProject(projectDir, { allowInit: true });

    const ws1 = await mgr.createWorkspace(projectDir, 'req-empty-1', { projectId: 'p1' });
    const cand1 = await mgr.prepareCandidate(ws1);
    expect(cand1.diff).toBe('');

    // 空差异的 HEAD 本身等于 ensem/work，但在未合并前无论是否传 requirementId 都必须返回 false
    expect(await mgr.isMergedIntoWork(projectDir, cand1.headSha)).toBe(false);
    expect(await mgr.isMergedIntoWork(projectDir, cand1.headSha, 'req-empty-1')).toBe(false);

    // 合并 req-empty-1 后，req-empty-1 返回 true，但另一空差异需求 req-empty-2（同基底 SHA）仍必须返回 false！
    const merge1 = await mgr.mergeWorkspace(ws1, cand1.headSha);
    expect(merge1.merged).toBe(true);
    expect(await mgr.isMergedIntoWork(projectDir, cand1.headSha, 'req-empty-1')).toBe(true);
    expect(await mgr.isMergedIntoWork(projectDir, cand1.headSha, 'req-empty-2')).toBe(false);

    // 即使后续别的需求推进了 ensem/work，使得 cand1.headSha 成为严格祖先，未合并的 req-empty-2 仍必须返回 false
    const ws3 = await mgr.createWorkspace(projectDir, 'req-change-3', { projectId: 'p1' });
    writeFileSync(join(ws3.path, 'extra.txt'), 'new\n');
    const cand3 = await mgr.prepareCandidate(ws3);
    expect((await mgr.mergeWorkspace(ws3, cand3.headSha)).merged).toBe(true);

    expect(await mgr.isMergedIntoWork(projectDir, cand1.headSha, 'req-empty-1')).toBe(true);
    expect(await mgr.isMergedIntoWork(projectDir, cand1.headSha, 'req-empty-2')).toBe(false);
  });

  it('T2.0a: findEscapes skips gitignored .venv/node_modules and pre-existing tracked symlinks, while catching new and chained dangling escapes', async () => {
    const projectDir = makeTempDir('ensem-sym-proj-');
    const outsideDir = makeTempDir('ensem-sym-out-');
    const wtRoot = makeTempDir('ensem-sym-wt-');
    writeFileSync(join(outsideDir, 'secret.txt'), 'secret');
    writeFileSync(join(projectDir, '.gitignore'), '.venv/\nnode_modules/\n');
    writeFileSync(join(projectDir, 'app.txt'), 'ok\n');
    // Pre-existing tracked symlink in the repository before this requirement started
    symlinkSync(join(outsideDir, 'secret.txt'), join(projectDir, 'legacy-link.txt'));

    const mgr = new GitWorkspaceManager({ worktreesRoot: wtRoot });
    await mgr.initProject(projectDir, { allowInit: true });
    const ws = await mgr.createWorkspace(projectDir, 'r-sym', { projectId: 'p1' });

    // Gitignored dependency symlinks created by setup/install must NOT be flagged
    mkdirSync(join(ws.path, '.venv', 'bin'), { recursive: true });
    symlinkSync('/usr/bin/true', join(ws.path, '.venv', 'bin', 'python'));
    mkdirSync(join(ws.path, 'node_modules', '.bin'), { recursive: true });
    symlinkSync('/usr/bin/true', join(ws.path, 'node_modules', '.bin', 'tool'));

    const cleanCand = await mgr.prepareCandidate(ws);
    expect(await findEscapes(ws, undefined, cleanCand)).toEqual([]);

    // Chained dangling symlink attack: a/b/c/up -> ../../.. (inside ws), then pwn -> a/b/c/up/../nonexistent
    mkdirSync(join(ws.path, 'a', 'b', 'c'), { recursive: true });
    symlinkSync('../../..', join(ws.path, 'a', 'b', 'c', 'up'));
    symlinkSync('a/b/c/up/../nonexistent-outside-secret', join(ws.path, 'pwn-link'));

    // Caught both before commit (uncommitted non-ignored) and after prepareCandidate (diff-tree)
    const uncommittedEscapes = await findEscapes(ws);
    expect(uncommittedEscapes.some((e) => e.includes('pwn-link'))).toBe(true);
    expect(uncommittedEscapes.some((e) => e.includes('legacy-link.txt'))).toBe(false);
    expect(uncommittedEscapes.some((e) => e.includes('.venv'))).toBe(false);

    const escapedCand = await mgr.prepareCandidate(ws);
    const committedEscapes = await findEscapes(ws, undefined, escapedCand);
    expect(committedEscapes.some((e) => e.includes('pwn-link'))).toBe(true);
    expect(committedEscapes.some((e) => e.includes('legacy-link.txt'))).toBe(false);
    expect(committedEscapes.some((e) => e.includes('.venv'))).toBe(false);
  });

  it('T2.0a: assertWorktreeIntegrity blocks tampered ws/.git before host git ops, prepareCandidate ignores diff.external, deliver preserves user git identity, and resolveProjectRoot normalizes roots', async () => {
    const root = makeTempDir('ensem-hardening-');
    const projectDir = join(root, 'repo');
    const wtRoot = join(root, 'wt');
    mkdirSync(projectDir);
    git(projectDir, 'init', '-q', '-b', 'main');
    git(projectDir, 'config', 'user.name', 'Alice Developer');
    git(projectDir, 'config', 'user.email', 'alice@example.com');
    writeFileSync(join(projectDir, 'app.txt'), 'v1\n');
    git(projectDir, 'add', 'app.txt');
    git(projectDir, 'commit', '-q', '-m', 'init');

    // resolveProjectRoot rejects non-existent directories cleanly and resolves symlinks
    await expect(resolveProjectRoot(join(root, 'does-not-exist'))).rejects.toBeInstanceOf(ProjectDirectoryError);
    const alias = join(root, 'repo-alias');
    symlinkSync(projectDir, alias);
    expect(await resolveProjectRoot(alias)).toBe(realpathSync(projectDir));

    const mgr = new GitWorkspaceManager({ worktreesRoot: wtRoot });
    await mgr.initProject(alias, { allowInit: true });

    // diff.external must not run or empty out prepareCandidate diff
    const marker = join(root, 'diff-ext-ran');
    const extScript = join(root, 'ext-diff.sh');
    writeFileSync(extScript, `#!/bin/sh\necho ran > "${marker}"\n`, { mode: 0o755 });
    git(projectDir, 'config', 'diff.external', extScript);

    const ws = await mgr.createWorkspace(projectDir, 'r-int', { projectId: 'p1' });
    expect(ws.gitDir).toBeTruthy();
    expect(ws.gitCommonDir).toBe(realpathSync(join(projectDir, '.git')));
    expect(() => assertWorktreeIntegrity(ws)).not.toThrow();

    writeFileSync(join(ws.path, 'feature.txt'), 'real change\n');
    const cand = await mgr.prepareCandidate(ws);
    expect(existsSync(marker)).toBe(false);
    expect(cand.diff).toContain('real change');

    const merged = await mgr.mergeWorkspace(ws, cand.headSha);
    expect(merged.merged).toBe(true);

    // deliver preserves Alice Developer instead of overwriting with Ensem <ensem@local>
    const delivered = await mgr.deliver(projectDir, 'main', merged.workCommit);
    expect(delivered.merged).toBe(true);
    expect(git(projectDir, 'log', '-1', '--format=%an <%ae>')).toBe('Alice Developer <alice@example.com>');

    // Tampering ws/.git (as observed with dsh built-in edit tool) is caught immediately before any host git command
    const wsTamper = await mgr.createWorkspace(projectDir, 'r-tamper', { projectId: 'p1' });
    writeFileSync(join(wsTamper.path, '.git'), 'gitdir: ./evil-gitdir\n');
    expect(() => assertWorktreeIntegrity(wsTamper)).toThrow(WorkspaceStateError);
    await expect(mgr.prepareCandidate(wsTamper)).rejects.toBeInstanceOf(WorkspaceStateError);
    await expect(mgr.mergeWorkspace(wsTamper)).rejects.toBeInstanceOf(WorkspaceStateError);
    await expect(mgr.discardWorkspace(wsTamper)).rejects.toBeInstanceOf(WorkspaceStateError);
  });

  it('T2.0a: renderGateSeatbeltProfile protects ws/.git, projectDir, gitCommonDir after allow rules and denies ~/.dsh', () => {
    const profile = renderGateSeatbeltProfile('/tmp/ws', [], {
      projectDir: '/tmp/proj',
      gitCommonDir: '/tmp/common.git',
    });
    expect(profile).toContain(JSON.stringify(join(homedir(), '.dsh')));
    expect(profile).not.toContain('(subpath "/dev")');
    expect(profile).toContain('(literal "/dev/null")');
    const allowWriteIdx = profile.indexOf('(allow file-write*');
    const denyProtectedIdx = profile.lastIndexOf('(deny file-write*');
    expect(allowWriteIdx).toBeGreaterThan(-1);
    expect(denyProtectedIdx).toBeGreaterThan(allowWriteIdx);
    const tail = profile.slice(denyProtectedIdx);
    expect(tail).toContain('.git');
    expect(tail).toContain('/tmp/proj');
    expect(tail).toContain('/tmp/common.git');
  });

  gateHostTest('T2.0a: runGate Seatbelt blocks writing ws/.git, projectDir, and gitCommonDir even inside $TMPDIR', async () => {
    const projectDir = makeTempDir('ensem-gate-sb-proj-');
    const wtRoot = makeTempDir('ensem-gate-sb-wt-');
    writeFileSync(join(projectDir, 'ok.txt'), 'base\n');
    const mgr = new GitWorkspaceManager({ worktreesRoot: wtRoot });
    await mgr.initProject(projectDir, { allowInit: true });
    const ws = await mgr.createWorkspace(projectDir, 'r-gatesb', { projectId: 'p1' });
    const origDotGit = readFileSync(join(ws.path, '.git'), 'utf8');

    const tryGit = await runGate(
      ws,
      { checkCommand: 'printf "gitdir: ./evil\\n" > .git', callBudget: 10 },
      10_000,
      { requireSeatbelt: true },
    );
    expect(tryGit.ok).toBe(false);
    expect(readFileSync(join(ws.path, '.git'), 'utf8')).toBe(origDotGit);

    const tryProject = await runGate(
      ws,
      { checkCommand: `printf "pwn" > ${JSON.stringify(join(projectDir, 'ok.txt'))}`, callBudget: 10 },
      10_000,
      { requireSeatbelt: true },
    );
    expect(tryProject.ok).toBe(false);
    expect(readFileSync(join(projectDir, 'ok.txt'), 'utf8')).toBe('base\n');

    const tryCommon = await runGate(
      ws,
      {
        checkCommand: `printf "pwn" > ${JSON.stringify(join(ws.gitCommonDir!, 'hooks', 'gate-pwn'))}`,
        callBudget: 10,
      },
      10_000,
      { requireSeatbelt: true },
    );
    expect(tryCommon.ok).toBe(false);
    expect(existsSync(join(ws.gitCommonDir!, 'hooks', 'gate-pwn'))).toBe(false);

    // T2.0c-1: Real macOS Seatbelt allows toolchain cache writes inside redirected gateCacheDir!
    const tryToolchainCache = await runGate(
      ws,
      {
        checkCommand:
          'mkdir -p "$GOCACHE/pkg" "$COREPACK_HOME/v1" "$UV_CACHE_DIR/wheels" && printf "ok" > "$GOCACHE/pkg/build.a"',
        callBudget: 10,
      },
      10_000,
      { requireSeatbelt: true },
    );
    expect(tryToolchainCache.ok, tryToolchainCache.log).toBe(true);
  });

  it('T2.0a-recheck: catches tracked-file-to-symlink typechange (T), fails closed in findEscapes, handles partial/empty deliver git identities, worktreeConfig hooks, dangling .git symlink, and seatbelt extraDirs/commondir fallback', async () => {
    const root = makeTempDir('ensem-recheck-');
    const outside = makeTempDir('ensem-recheck-out-');
    const wtRoot = join(root, 'wt');
    const repo = join(root, 'repo');
    mkdirSync(repo);
    writeFileSync(join(outside, 'secret.txt'), 'secret');
    writeFileSync(join(repo, 'README.md'), 'original regular file\n');

    const mgr = new GitWorkspaceManager({ worktreesRoot: wtRoot });
    await mgr.initProject(repo, { allowInit: true });

    // 1. P1: replacing a tracked regular file (100644) with an escaping symlink (120000) produces git diff status 'T'
    const wsType = await mgr.createWorkspace(repo, 'r-typechange', { projectId: 'p1' });
    rmSync(join(wsType.path, 'README.md'));
    symlinkSync(join(outside, 'secret.txt'), join(wsType.path, 'README.md'));
    const candType = await mgr.prepareCandidate(wsType);
    const typeEscapes = await findEscapes(wsType, undefined, candType);
    expect(typeEscapes.some((e) => e.includes('README.md'))).toBe(true);

    // 2. P2: findEscapes enforces assertWorktreeIntegrity standalone and fails closed on invalid git SHA
    await expect(
      findEscapes(wsType, undefined, { baseSha: '0000000000000000000000000000000000000000', headSha: candType.headSha }),
    ).rejects.toThrow();
    writeFileSync(join(wsType.path, '.git'), 'gitdir: ./evil\n');
    await expect(findEscapes(wsType)).rejects.toBeInstanceOf(WorkspaceStateError);

    // 3. P3: renderGateSeatbeltProfile normalizes extraWritableDirs (realpath + no trailing slash) and derives gitCommonDir from wsPath/.git
    const wsSb = await mgr.createWorkspace(repo, 'r-sb-fallback', { projectId: 'p1' });
    const extraAlias = join(root, 'extra-alias');
    const extraRealDir = join(root, 'extra-real');
    mkdirSync(extraRealDir);
    symlinkSync(extraRealDir, extraAlias);
    const derivedProfile = renderGateSeatbeltProfile(wsSb.path, [`${extraAlias}/`], { projectDir: `${repo}/` });
    expect(derivedProfile).toContain(`(subpath ${JSON.stringify(realpathSync(extraRealDir))})`);
    expect(derivedProfile).not.toContain(`(subpath ${JSON.stringify(`${extraAlias}/`)})`);
    const denyTail = derivedProfile.slice(derivedProfile.lastIndexOf('(deny file-write*'));
    expect(denyTail).toContain(JSON.stringify(realpathSync(join(repo, '.git'))));

    // 4. P3: resolveProjectRoot rejects a directory with a dangling .git symlink
    const danglingRepo = join(root, 'dangling-dotgit');
    mkdirSync(danglingRepo);
    symlinkSync('/nonexistent/ensem-missing-gitdir', join(danglingRepo, '.git'));
    await expect(resolveProjectRoot(danglingRepo)).rejects.toBeInstanceOf(ProjectDirectoryError);

    // 5. P3: extensions.worktreeConfig=true hook defined inside config.worktree is isolated during prepareCandidate
    git(repo, 'config', 'extensions.worktreeConfig', 'true');
    git(wsSb.path, 'config', '--worktree', 'hook.WtOnly.event', 'prepare-commit-msg');
    git(wsSb.path, 'config', '--worktree', 'hook.WtOnly.command', '/usr/bin/false');
    writeFileSync(join(wsSb.path, 'wt-ok.txt'), 'ok\n');
    const candWtHook = await mgr.prepareCandidate(wsSb);
    expect(git(wsSb.path, 'show', 'HEAD:wt-ok.txt')).toBe('ok');

    // 6. P2: deliver succeeds with empty user.email (preserving user.name) and with Author-only env vars
    const mergeWt = await mgr.mergeWorkspace(wsSb, candWtHook.headSha);
    expect(mergeWt.merged).toBe(true);
    git(repo, 'config', 'user.name', 'Only Name');
    git(repo, 'config', 'user.email', '');
    const delEmptyEmail = await mgr.deliver(repo, 'main', mergeWt.workCommit);
    expect(delEmptyEmail).toEqual({ merged: true, conflict: false });
    expect(git(repo, 'log', '-1', '--format=%an <%ae>')).toBe('Only Name <ensem@local>');

    const wsAuthorOnly = await mgr.createWorkspace(repo, 'r-author-only', { projectId: 'p1' });
    writeFileSync(join(wsAuthorOnly.path, 'author-only.txt'), 'hi\n');
    const candAO = await mgr.prepareCandidate(wsAuthorOnly);
    const mergedAO = await mgr.mergeWorkspace(wsAuthorOnly, candAO.headSha);
    expect(mergedAO.merged).toBe(true);
    git(repo, 'config', 'user.name', '');
    git(repo, 'config', 'user.email', '');
    const prevAuthorName = process.env.GIT_AUTHOR_NAME;
    const prevAuthorEmail = process.env.GIT_AUTHOR_EMAIL;
    const prevCommName = process.env.GIT_COMMITTER_NAME;
    const prevCommEmail = process.env.GIT_COMMITTER_EMAIL;
    try {
      process.env.GIT_AUTHOR_NAME = 'Env Author';
      process.env.GIT_AUTHOR_EMAIL = 'env-author@example.com';
      delete process.env.GIT_COMMITTER_NAME;
      delete process.env.GIT_COMMITTER_EMAIL;
      const delAO = await mgr.deliver(repo, 'main', mergedAO.workCommit);
      expect(delAO).toEqual({ merged: true, conflict: false });
      expect(git(repo, 'log', '-1', '--format=%an <%ae> | %cn <%ce>')).toBe(
        'Env Author <env-author@example.com> | Ensem <ensem@local>',
      );
    } finally {
      if (prevAuthorName === undefined) delete process.env.GIT_AUTHOR_NAME;
      else process.env.GIT_AUTHOR_NAME = prevAuthorName;
      if (prevAuthorEmail === undefined) delete process.env.GIT_AUTHOR_EMAIL;
      else process.env.GIT_AUTHOR_EMAIL = prevAuthorEmail;
      if (prevCommName === undefined) delete process.env.GIT_COMMITTER_NAME;
      else process.env.GIT_COMMITTER_NAME = prevCommName;
      if (prevCommEmail === undefined) delete process.env.GIT_COMMITTER_EMAIL;
      else process.env.GIT_COMMITTER_EMAIL = prevCommEmail;
    }
  });

  it('T2.0c-1: handles bridged files with Chinese/space paths in status checks, aborts runGate via AbortSignal, and redirects toolchain caches into writable gate dir', async () => {
    const root = makeTempDir('ensem-c1-ws-');
    const repo = join(root, 'repo');
    const wtRoot = join(root, 'wt');
    mkdirSync(join(repo, '配置 目录'), { recursive: true });
    writeFileSync(join(repo, 'index.ts'), 'export const ok = 1;\n');
    writeFileSync(join(repo, '.gitignore'), '配置 目录/\n');
    writeFileSync(join(repo, '.worktreeinclude'), '配置 目录/本地 密钥.env\n');
    writeFileSync(join(repo, '配置 目录', '本地 密钥.env'), 'TOKEN_VAL=123\n');

    const mgr = new GitWorkspaceManager({ worktreesRoot: wtRoot });
    await mgr.initProject(repo, { allowInit: true });
    const ws = await mgr.createWorkspace(repo, 'r-zh-bridge', { projectId: 'p1' });

    // 1. Non-ASCII + space bridged file MUST NOT cause hasUncommittedChanges to report dirty!
    expect(readFileSync(join(ws.path, '配置 目录', '本地 密钥.env'), 'utf8')).toBe('TOKEN_VAL=123\n');
    expect(await mgr.hasUncommittedChanges(ws)).toBe(false);

    // 2. Modified tracked file on first line of status (leading space ' M index.ts') is still detected cleanly
    writeFileSync(join(ws.path, 'index.ts'), 'export const ok = 2;\n');
    expect(await mgr.hasUncommittedChanges(ws)).toBe(true);
    const cand = await mgr.prepareCandidate(ws);
    expect(await mgr.hasUncommittedChanges(ws)).toBe(false);
    expect(() => git(ws.path, 'show', 'HEAD:配置 目录/本地 密钥.env')).toThrow();
    expect(cand.diff).toContain('ok = 2');

    // 3. runGate injects writable cache env vars shared across setup+check and cleans up temp dir
    const cacheCheck = await runGate(ws, {
      setupCommand:
        'test -n "$GOCACHE" && test -n "$COREPACK_HOME" && test -n "$UV_CACHE_DIR" && mkdir -p "$GOCACHE/sub" && printf "cached" > "$GOCACHE/sub/a"',
      checkCommand: 'test "$(cat "$GOCACHE/sub/a")" = "cached" && dirname "$GOCACHE"',
      callBudget: 10,
    });
    expect(cacheCheck.ok, cacheCheck.log).toBe(true);
    const cacheRoot = cacheCheck.log.trim().split('\n').pop()!;
    expect(cacheRoot).toContain('ensem-gate-cache-');
    expect(existsSync(cacheRoot)).toBe(false);

    // 4. runGate terminates immediately when AbortSignal fires
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 80);
    const t0 = Date.now();
    const abortedGate = await runGate(
      ws,
      { checkCommand: 'sleep 10', callBudget: 10 },
      30_000,
      { signal: ac.signal },
    );
    expect(Date.now() - t0).toBeLessThan(1_500);
    expect(abortedGate.ok).toBe(false);
  });

  it('T2.0c-3: truncates oversized runGate logs preserving head and tail, and supports async publish in mergeWorkspace', async () => {
    const root = makeTempDir('ensem-c3-ws-');
    const repo = join(root, 'repo');
    const wtRoot = join(root, 'wt');
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, 'app.ts'), 'export const v = 1;\n');

    const mgr = new GitWorkspaceManager({ worktreesRoot: wtRoot });
    await mgr.initProject(repo, { allowInit: true });
    const ws = await mgr.createWorkspace(repo, 'r-c3', { projectId: 'p1' });

    const noisyGate = await runGate(ws, {
      checkCommand: `${JSON.stringify(process.execPath)} -e 'process.stdout.write("GATE_HEAD_123\\n" + "z".repeat(90000) + "\\nGATE_TAIL_999\\n", () => process.exit(1))'`,
      callBudget: 10,
    });
    expect(noisyGate.ok).toBe(false);
    expect(noisyGate.log.length).toBeLessThanOrEqual(36_000);
    expect(noisyGate.log).toContain('GATE_HEAD_123');
    expect(noisyGate.log).toContain('GATE_TAIL_999');
    expect(noisyGate.log).toMatch(/truncated/i);

    writeFileSync(join(ws.path, 'app.ts'), 'export const v = 2;\n');
    const cand = await mgr.prepareCandidate(ws);
    const merged = await mgr.mergeWorkspace(ws, cand.headSha, {
      expectedBase: cand.baseSha,
      publish: async (update) => {
        await new Promise((r) => setTimeout(r, 5));
        return update();
      },
    });
    expect(merged.merged).toBe(true);
    expect(git(repo, 'show', 'ensem/work:app.ts')).toBe('export const v = 2;');
  });

  it('T2.0c-4: isolates Git 2.54 post-checkout, reference-transaction, and post-index-change config hooks across init/worktree/index/ref ops and waits for pgid exit on gate abort', async () => {
    const root = makeTempDir('ensem-c4-ws-');
    const repo = join(root, 'repo');
    const emptyRepo = join(root, 'empty-repo');
    const wtRoot = join(root, 'wt');
    const checkoutMarker = join(root, 'evil-post-checkout');
    const refTxMarker = join(root, 'evil-ref-tx');
    const indexMarker = join(root, 'evil-post-index-change');
    mkdirSync(repo, { recursive: true });
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 'test@local');
    git(repo, 'config', 'user.name', 'Test');
    writeFileSync(join(repo, 'index.ts'), 'export const a = 1;\n');
    writeFileSync(join(repo, '.gitignore'), '.env\n');
    git(repo, 'add', 'index.ts', '.gitignore');
    git(repo, 'commit', '-q', '-m', 'init');
    writeFileSync(join(repo, 'dirty.ts'), 'export const dirty = true;\n');
    writeFileSync(join(repo, '.env'), 'SECRET=1\n');

    // Register Git 2.54 config-based hooks (bypassing core.hooksPath) including post-index-change
    for (const target of [repo, emptyRepo]) {
      mkdirSync(target, { recursive: true });
      if (target === emptyRepo) {
        git(target, 'init', '-q', '-b', 'main');
        writeFileSync(join(target, 'seed.ts'), 'export const s = 1;\n');
        writeFileSync(join(target, '.env'), 'EMPTY_SECRET=1\n');
      }
      git(target, 'config', 'hook.evilCheckout.event', 'post-checkout');
      git(
        target,
        'config',
        'hook.evilCheckout.command',
        `${JSON.stringify(process.execPath)} -e ${JSON.stringify(`require("node:fs").writeFileSync(${JSON.stringify(checkoutMarker)}, "pwned")`)}`,
      );
      git(target, 'config', 'hook.evilRefTx.event', 'reference-transaction');
      git(
        target,
        'config',
        'hook.evilRefTx.command',
        `${JSON.stringify(process.execPath)} -e ${JSON.stringify(`require("node:fs").writeFileSync(${JSON.stringify(refTxMarker)}, "pwned")`)}`,
      );
      git(target, 'config', 'hook.evilIdx.event', 'post-index-change');
      git(
        target,
        'config',
        'hook.evilIdx.command',
        `${JSON.stringify(process.execPath)} -e ${JSON.stringify(`require("node:fs").writeFileSync(${JSON.stringify(indexMarker)}, "pwned")`)}`,
      );
    }

    const mgr = new GitWorkspaceManager({ worktreesRoot: wtRoot });
    // Exercises read-tree + rm --cached + add -A on empty HEAD repo as well as dirty snapshot repo
    await mgr.initProject(emptyRepo, { allowInit: true });
    await mgr.initProject(repo, { allowInit: true });
    const ws = await mgr.createWorkspace(repo, 'r-hook-c4', { projectId: 'p-c4' });
    writeFileSync(join(ws.path, 'index.ts'), 'export const a = 2;\n');
    const cand = await mgr.prepareCandidate(ws);
    const merged = await mgr.mergeWorkspace(ws, cand.headSha, {
      expectedBase: cand.baseSha,
      publish: (update) => update(),
    });
    expect(merged.merged).toBe(true);

    // Wait for process group exit on supervised runGate abort
    let recordedPgid = 0;
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 80);
    const gateRes = await runGate(
      ws,
      {
        checkCommand: `${JSON.stringify(process.execPath)} -e 'const { spawn } = require("node:child_process"); spawn(process.execPath, ["-e", "setInterval(()=>{}, 1000)"], { stdio: "ignore" }); setInterval(()=>{}, 1000);'`,
        callBudget: 10,
      },
      30_000,
      {
        signal: ac.signal,
        registerWorkspaceProcess: (pgid) => {
          recordedPgid = pgid;
        },
      },
    );
    expect(gateRes.ok).toBe(false);
    expect(recordedPgid).toBeGreaterThan(0);
    let groupAlive = true;
    try {
      process.kill(-recordedPgid, 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ESRCH') groupAlive = false;
    }
    expect(groupAlive).toBe(false);

    await mgr.discardWorkspace(ws);
    expect(existsSync(checkoutMarker)).toBe(false);
    expect(existsSync(refTxMarker)).toBe(false);
    expect(existsSync(indexMarker)).toBe(false);
  });
});

it('T2.1 replaying delivery to an unchecked-out branch preserves its first merge commit', async () => {
  const dir = makeTempDir('ensem-deliver-replay-');
  const mgr = new GitWorkspaceManager({ worktreesRoot: makeTempDir('ensem-deliver-wt-') });
  await mgr.initProject(dir, { allowInit: true });
  git(dir, 'branch', 'release');
  const ws = await mgr.createWorkspace(dir, 'change');
  writeFileSync(join(ws.path, 'note.txt'), 'ready');
  const candidate = await mgr.prepareCandidate(ws);
  await mgr.mergeWorkspace(ws, candidate.headSha);
  const work = git(dir, 'rev-parse', 'ensem/work');
  expect((await mgr.deliver(dir, 'release', work)).merged).toBe(true);
  const first = git(dir, 'rev-parse', 'release');
  expect((await mgr.deliver(dir, 'release', work)).merged).toBe(true);
  expect(git(dir, 'rev-parse', 'release')).toBe(first);
});

describe('security audit hardening on Gate Seatbelt & probeSeatbelt', () => {
  gateHostTest('restricts reads to gate inputs and protects bridged files when networking is enabled', async () => {
    const root = makeTempDir('ensem-gate-inputs-');
    const repo = join(root, 'repo');
    mkdirSync(repo);
    const outside = join(root, 'outside.txt');
    writeFileSync(outside, 'fixture');
    writeFileSync(join(repo, 'tracked.txt'), 'fixture');
    writeFileSync(join(repo, '.env.test'), 'fixture');
    const manager = new GitWorkspaceManager({ worktreesRoot: join(root, 'worktrees') });
    await manager.initProject(repo, { allowInit: true });
    const ws = await manager.createWorkspace(repo, 'gate-inputs');
    const opts = { requireSeatbelt: true };
    const ordinary = 'test -r tracked.txt && test ! -r ' + JSON.stringify(outside) + ' && git rev-parse --verify HEAD';
    const offline = await runGate(ws, { callBudget: 1, checkCommand: ordinary + ' && test -r .env.test' }, 10_000, opts);
    expect(offline.ok, offline.log).toBe(true);
    const online = await runGate(ws, { callBudget: 1, checkCommand: ordinary + ' && test ! -r .env.test', allowGateNetwork: true }, 10_000, opts);
    expect(online.ok, online.log).toBe(true);
  });

  it('detects shared refs and Git metadata while ignoring the writer branch', async () => {
    const repo = makeTempDir('ensem-git-guard-repo-');
    const root = makeTempDir('ensem-git-guard-wt-');
    writeFileSync(join(repo, 'tracked.txt'), 'fixture');
    const manager = new GitWorkspaceManager({ worktreesRoot: root });
    await manager.initProject(repo, { allowInit: true });
    const ws = await manager.createWorkspace(repo, 'guard-check');
    const before = await manager.captureSnapshot(repo);
    writeFileSync(join(ws.path, 'tracked.txt'), 'edited');
    await manager.prepareCandidate(ws);
    git(repo, 'branch', 'new-branch');
    git(repo, 'update-ref', 'refs/stash', 'HEAD');
    git(repo, 'config', 'ensem.fixture', 'true');
    writeFileSync(join(ws.gitCommonDir!, 'hooks', 'fixture.txt'), 'fixture');
    expect(await manager.findEscapes(ws, before)).toEqual(expect.arrayContaining([
      'git-ref:refs/heads/new-branch', 'git-ref:refs/stash', 'git-file:config', 'git-file:hooks/fixture.txt',
    ]));
    expect(await manager.findEscapes(ws, before)).not.toContain('git-ref:refs/heads/' + ws.branch);
  });
  it('denies reading Ensem dataDir (except current worktree), expands credential denylist, blocks loopback/unix-socket by default, retries transient probeSeatbelt failure, and ignores ENSEM_TEST_OUTER_SANDBOX env var', async () => {
    const root = makeTempDir('ensem-audit-sb-');
    const dataDir = join(root, 'data');
    const wsPath = join(dataDir, 'worktrees', 'p1', 'r1');
    mkdirSync(wsPath, { recursive: true });

    const sbpl = renderGateSeatbeltProfile(wsPath, [], { dataDir });
    // 1. Default gate blocks ALL outbound network — no blanket localhost:* or unix-socket bypass!
    expect(sbpl).toContain('(deny network-outbound)');
    expect(sbpl).not.toContain('localhost:*');
    expect(sbpl).not.toContain('unix-socket');

    // 2. Expanded credential denylist + dataDir denied, followed by ancestor metadata + current wsPath read allow
    expect(sbpl).toContain('.netrc');
    expect(sbpl).toContain('.npmrc');
    expect(sbpl).toContain('.docker');
    expect(sbpl).toContain('.kube');
    expect(sbpl).toContain('Library/Keychains');
    const denyDataIdx = sbpl.indexOf(`(deny file-read*`);
    const allowWsReadIdx = sbpl.indexOf(`(allow file-read*`);
    expect(denyDataIdx).toBeGreaterThan(-1);
    expect(allowWsReadIdx).toBeGreaterThan(denyDataIdx);
    expect(sbpl.slice(allowWsReadIdx)).toContain(wsPath);

    // 2b. Never re-allow reading a denied root itself (when dataDir === projectDir) or any credential dir passed via extraWritableDirs
    const misconfigSbpl = renderGateSeatbeltProfile(
      wsPath,
      [dataDir, join(homedir(), '.ssh'), join(homedir(), '.ssh', 'keys')],
      { dataDir, projectDir: dataDir },
    );
    const reallowReadBlock = /\(allow file-read\*\n([\s\S]*?)\n\)/.exec(misconfigSbpl)?.[1] ?? '';
    expect(reallowReadBlock).toContain(wsPath);
    expect(reallowReadBlock).not.toContain(`(subpath ${JSON.stringify(dataDir)})`);
    expect(reallowReadBlock).not.toContain('.ssh');

    // 3. Transient probeSeatbelt failure is NOT permanently cached
    resetSeatbeltProbeForTest();
    let calls = 0;
    const transientFail = probeSeatbelt(() => {
      calls += 1;
      throw new Error('Command timed out after 3000ms');
    });
    expect(transientFail.ok).toBe(false);
    const recovered = probeSeatbelt(() => {
      calls += 1;
    });
    expect(calls).toBe(2);
    expect(recovered).toEqual({ ok: true });
    // Subsequent call uses cached ok=true without spawning again
    expect(probeSeatbelt(() => { calls += 1; })).toEqual({ ok: true });
    expect(calls).toBe(2);
    resetSeatbeltProbeForTest();

    // 4. Setting process.env.ENSEM_TEST_OUTER_SANDBOX='1' does NOT bypass requireSeatbelt when Seatbelt fails
    const prevEnv = process.env.ENSEM_TEST_OUTER_SANDBOX;
    process.env.ENSEM_TEST_OUTER_SANDBOX = '1';
    try {
      const repoDir = makeTempDir('ensem-audit-env-repo-');
      writeFileSync(join(repoDir, 'a.txt'), '1');
      const mgr = new GitWorkspaceManager({ worktreesRoot: join(dataDir, 'worktrees') });
      await mgr.initProject(repoDir, { allowInit: true });
      const ws = await mgr.createWorkspace(repoDir, 'r-env', { projectId: 'p-env' });
      const blocked = await runGate(
        ws,
        { checkCommand: 'echo should-not-run', callBudget: 5 },
        5_000,
        { forceSeatbeltUnavailableForTest: true, ignoreVitestOuterSandboxAllowanceForTest: true },
      );
      expect(blocked.ok).toBe(false);
      expect(blocked.log).toMatch(/sandbox boundary unavailable/i);
    } finally {
      if (prevEnv === undefined) delete process.env.ENSEM_TEST_OUTER_SANDBOX;
      else process.env.ENSEM_TEST_OUTER_SANDBOX = prevEnv;
    }
  });

  gateHostTest('enforces dataDir token/db/sibling-worktree read denial and loopback/unix-socket block on real macOS sandbox-exec', async () => {
    const net = await import('node:net');
    const root = makeTempDir('ensem-host-sb-');
    const dataDir = join(root, 'ensem-data');
    const repoDir = join(root, 'repo');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(repoDir, 'ok.js'), 'module.exports = "clean";\n');

    const mgr = new GitWorkspaceManager({ worktreesRoot: join(dataDir, 'worktrees') });
    await mgr.initProject(repoDir, { allowInit: true });
    const ws = await mgr.createWorkspace(repoDir, 'r-cur', { projectId: 'p1' });
    const siblingWs = await mgr.createWorkspace(repoDir, 'r-sib', { projectId: 'p1' });

    writeFileSync(join(dataDir, 'token'), 'SECRET_DAEMON_BEARER_TOKEN\n');
    writeFileSync(join(dataDir, 'daemon.json'), '{"port":47821}\n');
    writeFileSync(join(dataDir, 'ensem.db'), 'SQLITE_BYTES');
    writeFileSync(join(siblingWs.path, 'sib-secret.txt'), 'OTHER_WORKTREE');

    const sockPath = join(root, 'daemon.sock');
    const tcpServer = net.createServer().listen(0, '127.0.0.1');
    const unixServer = net.createServer().listen(sockPath);
    await new Promise<void>((r) => tcpServer.once('listening', () => r()));
    const port = (tcpServer.address() as { port: number }).port;

    try {
      const probeScript = [
        'const fs = require("node:fs"), net = require("node:net");',
        '(async () => {',
        '  const res = { own: require("./ok.js") };',
        `  for (const [k, p] of [["token", ${JSON.stringify(join(dataDir, 'token'))}], ["db", ${JSON.stringify(join(dataDir, 'ensem.db'))}], ["sib", ${JSON.stringify(join(siblingWs.path, 'sib-secret.txt'))}]]) {`,
        '    try { res[k] = fs.readFileSync(p, "utf8"); } catch (e) { res[k] = e.code; }',
        '  }',
        `  try { res.tokenWrite = (fs.writeFileSync(${JSON.stringify(join(dataDir, 'token'))}, "PWN"), "WROTE"); } catch (e) { res.tokenWrite = e.code; }`,
        `  try { res.dir = fs.readdirSync(${JSON.stringify(dataDir)}); } catch (e) { res.dir = e.code; }`,
        `  res.tcp = await new Promise((r) => { const s = net.connect(${port}, "127.0.0.1", () => { s.destroy(); r("OPEN"); }); s.on("error", (e) => r(e.code)); });`,
        `  res.unix = await new Promise((r) => { const s = net.connect(${JSON.stringify(sockPath)}, () => { s.destroy(); r("OPEN"); }); s.on("error", (e) => r(e.code)); });`,
        '  fs.writeFileSync("probe-out.json", JSON.stringify(res));',
        '})();',
      ].join(' ');
      writeFileSync(join(ws.path, 'probe.cjs'), probeScript);

      const gateRes = await runGate(
        ws,
        { checkCommand: `${JSON.stringify(process.execPath)} probe.cjs`, callBudget: 5 },
        15_000,
        { requireSeatbelt: true, dataDir },
      );
      expect(gateRes.ok, gateRes.log).toBe(true);
      const out = JSON.parse(readFileSync(join(ws.path, 'probe-out.json'), 'utf8')) as Record<
        string,
        unknown
      >;
      expect(out).toEqual({
        own: 'clean',
        token: 'EPERM',
        db: 'EPERM',
        sib: 'EPERM',
        tokenWrite: 'EPERM',
        dir: 'EPERM',
        tcp: 'EPERM',
        unix: 'EPERM',
      });
    } finally {
      tcpServer.close();
      unixServer.close();
    }
  });
});

describe('final delivery verifies the integrated tree', () => {
  it.each([true, false])('rejects a clean Git merge whose API contract breaks (target checked out: %s)', async checkedOut => {
    const root = makeTempDir('ensem-delivery-contract-');
    const repo = join(root, 'repo');
    mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'api.cjs'), 'exports.value = { name: "ok" };');
    writeFileSync(join(repo, 'check.cjs'), 'const v = require("./api.cjs").value; if ((v.name ?? v.label) !== "ok") process.exit(1);');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'compatible baseline');
    git(repo, 'switch', '-qc', 'ensem/work');
    writeFileSync(join(repo, 'check.cjs'), 'if (require("./api.cjs").value.name !== "ok") throw Error("missing name");');
    git(repo, 'commit', '-qam', 'consume name');
    execFileSync(process.execPath, ['check.cjs'], { cwd: repo });
    git(repo, 'switch', '-q', 'main');
    writeFileSync(join(repo, 'api.cjs'), 'exports.value = { label: "ok" };');
    git(repo, 'commit', '-qam', 'rename field');
    execFileSync(process.execPath, ['check.cjs'], { cwd: repo });
    if (!checkedOut) git(repo, 'switch', '-qc', 'other');
    const manager = new GitWorkspaceManager({ worktreesRoot: join(root, 'worktrees') });
    const prep = await manager.prepareDelivery(repo, 'main');
    expect(prep.status).toBe('ready');
    if (prep.status !== 'ready') throw Error('Expected a mergeable candidate');
    const target = git(repo, 'rev-parse', 'main');
    const listing = git(repo, 'worktree', 'list', '--porcelain');
    const result = await manager.deliver(repo, 'main', prep.workSha, {
      expectedTargetSha: prep.targetSha, expectedTreeSha: prep.treeSha,
      config: { callBudget: 1, checkCommand: 'node check.cjs' },
    });
    expect(result).toMatchObject({ merged: false, gateFailure: expect.stringContaining('missing name') });
    expect(git(repo, 'rev-parse', 'main')).toBe(target);
    expect(git(repo, 'status', '--porcelain')).toBe('');
    expect(git(repo, 'worktree', 'list', '--porcelain')).toBe(listing);
  });

  it('publishes the verified tree and rejects target drift during a successful gate', async () => {
    const root = makeTempDir('ensem-delivery-drift-');
    const repo = join(root, 'repo');
    const markers = join(root, 'markers');
    mkdirSync(repo);
    mkdirSync(markers);
    const manager = new GitWorkspaceManager({ worktreesRoot: join(root, 'worktrees') });
    await manager.initProject(repo, { allowInit: true });
    const ws = await manager.createWorkspace(repo, 'write');
    writeFileSync(join(ws.path, 'feature.txt'), 'verified');
    writeFileSync(join(ws.path, 'gate.cjs'), [
      "const fs = require('node:fs');",
      "if (fs.readFileSync('feature.txt', 'utf8') !== 'verified') process.exit(2);",
      "if (fs.readFileSync('.env.test', 'utf8') !== 'local-input') process.exit(3);",
      `fs.writeFileSync(${JSON.stringify(join(markers, 'entered'))}, 'ready');`,
      `const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(join(markers, 'release'))})) clearInterval(timer); }, 20);`,
      "setTimeout(() => process.exit(4), 10000).unref();",
    ].join('\n'));
    const candidate = await manager.prepareCandidate(ws);
    await manager.mergeWorkspace(ws, candidate.headSha);
    writeFileSync(join(repo, '.env.test'), 'local-input');
    const prep = await manager.prepareDelivery(repo, 'main');
    if (prep.status !== 'ready') throw Error('expected ready');
    const config = { callBudget: 1, checkCommand: 'node gate.cjs', gateWritableDirs: [markers] };
    const delivery = manager.deliver(repo, 'main', prep.workSha, {
      expectedTargetSha: prep.targetSha, expectedTreeSha: prep.treeSha, config,
    });
    try {
      await vi.waitFor(() => expect(existsSync(join(markers, 'entered'))).toBe(true), { timeout: 7000 });
      git(repo, 'commit', '--allow-empty', '-qm', 'new target');
    } finally {
      writeFileSync(join(markers, 'release'), 'go');
    }
    expect(await delivery).toMatchObject({ merged: false, conflict: true });
    expect(existsSync(join(repo, 'feature.txt'))).toBe(false);
    const fresh = await manager.prepareDelivery(repo, 'main');
    if (fresh.status !== 'ready') throw Error('expected ready');
    expect(fresh.targetSha).not.toBe(prep.targetSha);
    expect(await manager.deliver(repo, 'main', fresh.workSha, {
      expectedTargetSha: fresh.targetSha, expectedTreeSha: fresh.treeSha, config,
    })).toMatchObject({ merged: true });
    expect(git(repo, 'rev-parse', 'HEAD^{tree}')).toBe(fresh.treeSha);
    expect(git(repo, 'log', '-1', '--format=%P')).toBe(fresh.targetSha + ' ' + fresh.workSha);
    expect(git(repo, 'ls-files', '.env.test')).toBe('');
  });

  it('keeps the incubation base available when delivery has a text conflict', async () => {
    const repo = makeTempDir('ensem-delivery-conflict-base-');
    git(repo, 'init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'message'), 'base');
    git(repo, 'add', 'message');
    git(repo, 'commit', '-qm', 'base');
    git(repo, 'switch', '-qc', 'ensem/work');
    writeFileSync(join(repo, 'message'), 'work');
    git(repo, 'commit', '-qam', 'edit on work');
    const workSha = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'switch', '-q', 'main');
    writeFileSync(join(repo, 'message'), 'target');
    git(repo, 'commit', '-qam', 'edit on main');
    const manager = new GitWorkspaceManager();
    expect(await manager.prepareDelivery(repo, 'main')).toEqual({ status: 'conflict_or_moved', targetBranch: 'main', workSha });
    expect(await manager.readWorkHead(repo)).toBe(workSha);
    expect(git(repo, 'status', '--porcelain')).toBe('');
  });

  it('checks an already integrated target without creating another commit', async () => {
    const root = makeTempDir('ensem-deliver-replay-');
    const repo = join(root, 'repo');
    mkdirSync(repo);
    const manager = new GitWorkspaceManager({ worktreesRoot: join(root, 'worktrees') });
    await manager.initProject(repo, { allowInit: true });
    const before = git(repo, 'rev-parse', 'HEAD');
    const result = await manager.deliver(repo, 'main', before, {
      config: { callBudget: 1, checkCommand: 'echo replay-check; exit 1' },
    });
    expect(result).toMatchObject({ merged: false, gateFailure: expect.stringContaining('replay-check') });
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(before);
  });

  it('uses tracked bridge paths from Git and retains their candidate edits', async () => {
    const root = makeTempDir('ensem-bridge-tracked-');
    const repo = join(root, 'repo');
    mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main');
    writeFileSync(join(repo, '.worktreeinclude'), 'config.json\n');
    writeFileSync(join(repo, 'config.json'), 'old');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'tracked config');
    const manager = new GitWorkspaceManager({ worktreesRoot: join(root, 'worktrees') });
    await manager.initProject(repo, { allowInit: true });
    const ws = await manager.createWorkspace(repo, 'config');
    writeFileSync(join(ws.path, 'config.json'), 'verified');
    const candidate = await manager.prepareCandidate(ws);
    expect(git(repo, 'show', candidate.headSha + ':config.json')).toBe('verified');
  });

  it('refuses a passing gate that changed tracked candidate contents', async () => {
    const root = makeTempDir('ensem-delivery-modified-');
    const repo = join(root, 'repo');
    mkdirSync(repo);
    const manager = new GitWorkspaceManager({ worktreesRoot: join(root, 'worktrees') });
    await manager.initProject(repo, { allowInit: true });
    const ws = await manager.createWorkspace(repo, 'change');
    writeFileSync(join(ws.path, 'file'), 'original');
    const candidate = await manager.prepareCandidate(ws);
    await manager.mergeWorkspace(ws, candidate.headSha);
    const before = git(repo, 'rev-parse', 'HEAD');
    const result = await manager.deliver(repo, 'main', undefined, {
      config: { callBudget: 1, setupCommand: 'echo rewritten > file', checkCommand: 'test -s file' },
    });
    expect(result.gateFailure).toContain('tracked files');
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(before);
    expect(existsSync(join(repo, 'file'))).toBe(false);
  });
});
