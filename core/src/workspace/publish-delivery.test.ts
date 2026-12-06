import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { publishDeliveryCandidate } from './publish-delivery.ts';

import * as gitExec from './git-exec.ts';
import * as gitProcess from './git-process.ts';
import { bridgeMissingFiles } from './bridge.ts';
import { GitWorkspaceManager } from './git.ts';
import { openStore } from '../store/repos.ts';
import { recoverInterrupted } from '../daemon/recovery.ts';

const roots: string[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function repo(): { root: string; dir: string; targetSha: string; workSha: string; candidateSha: string } {
  const root = mkdtempSync(join(tmpdir(), 'ensem-publish-delivery-'));
  roots.push(root);
  const dir = join(root, 'repo');
  mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Test User');
  git(dir, 'config', 'user.email', 'test@example.com');
  writeFileSync(join(dir, 'base.txt'), 'base\n');
  git(dir, 'add', 'base.txt');
  git(dir, 'commit', '-q', '-m', 'base');
  const targetSha = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'checkout', '-q', '-b', 'ensem/work');
  writeFileSync(join(dir, 'feature.txt'), 'feature\n');
  git(dir, 'add', 'feature.txt');
  git(dir, 'commit', '-q', '-m', 'work');
  const workSha = git(dir, 'rev-parse', 'HEAD');
  const tree = git(dir, 'rev-parse', `${workSha}^{tree}`);
  const candidateSha = git(dir, 'commit-tree', tree, '-p', targetSha, '-p', workSha, '-m', 'checked merge');
  return { root, dir, targetSha, workSha, candidateSha };
}

afterEach(() => {
  vi.restoreAllMocks();
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('publishDeliveryCandidate', () => {
  it.each(['main', 'ensem/work'])('aborts if HEAD switches away from %s before prepare', async initial => {
    const r = repo();
    git(r.dir, 'switch', '-q', initial);
    const raw = gitExec.runGitRaw;
    let switched = false;
    vi.spyOn(gitExec, 'runGitRaw').mockImplementation(async (...args) => {
      const result = await raw(...args);
      if (!switched && args[1].join(' ') === 'symbolic-ref --quiet HEAD') {
        switched = true;
        git(r.dir, 'switch', '-qc', 'other');
      }
      return result;
    });
    expect(await publishDeliveryCandidate(r.dir, 'main', r.targetSha, r.workSha, r.candidateSha))
      .toEqual({ merged: false, conflict: true });
    expect(switched).toBe(true);
    expect(git(r.dir, 'rev-parse', 'main')).toBe(r.targetSha);
    expect(git(r.dir, 'status', '--porcelain')).toBe('');
  });

  it('excludes non-file destinations from the bridge record', async () => {
    const r = repo();
    const dest = join(r.root, 'checkout');
    git(r.dir, 'worktree', 'add', '-q', '--detach', dest);
    const names = ['.env.local', '.env.test', '.env'];
    for (const name of names) writeFileSync(join(r.dir, name), 'input');
    mkdirSync(join(dest, '.env.local'));
    symlinkSync('missing', join(dest, '.env.test'));
    expect(await bridgeMissingFiles(r.dir, dest, names)).toEqual(['.env']);
  });

  it('keeps the gate diagnostic on cleanup failure and recovers only its locked checkout', async () => {
    const r = repo();
    const root = join(r.root, 'checkouts');
    const manager = new GitWorkspaceManager({ worktreesRoot: root });
    const raw = gitExec.runGit;
    const remove = vi.spyOn(gitExec, 'runGit').mockImplementation(async (...args) => {
      if (args[1][0] === 'worktree' && args[1][1] === 'remove') throw Error('remove failed');
      return raw(...args);
    });
    const store = openStore(join(r.root, 'ensem.db'));
    try {
      store.insertProject({ id: 'p', name: 'P', dir: r.dir, status: 'active', mainModel: 'lead',
        allowedModels: ['lead'], config: { callBudget: 1 } });
      const result = await manager.deliver(r.dir, 'main', r.workSha, {
        dataDir: r.root, config: { callBudget: 1, checkCommand: 'echo failed-check; exit 1' },
      });
      expect(result.gateFailure).toContain('failed-check');
      remove.mockRestore();
      const userPath = join(root, 'delivery-000001');
      git(r.dir, 'worktree', 'add', '-q', '--detach', userPath);
      const otherDaemon = join(root, 'delivery-000002');
      git(r.dir, 'worktree', 'add', '-q', '--detach', '--lock', '--reason', 'Ensem delivery other', otherDaemon);
      const replaced = join(root, 'delivery-000003');
      git(r.dir, 'worktree', 'add', '-q', '--detach', '--lock', '--reason', 'Ensem delivery ' + realpathSync(r.root), replaced);
      rmSync(join(replaced, '.git'));
      writeFileSync(join(replaced, 'user.txt'), 'keep');
      const before = git(r.dir, 'worktree', 'list');
      expect(before.split('\n')).toHaveLength(5);
      await recoverInterrupted(store, manager);
      await recoverInterrupted(store, manager);
      const after = git(r.dir, 'worktree', 'list');
      expect(after.split('\n')).toHaveLength(4);
      expect(readFileSync(join(replaced, 'user.txt'), 'utf8')).toBe('keep');
      expect(after).toContain(otherDaemon);
      expect(after).toContain(userPath);
    } finally { store.close(); }
  });

  it('cleans a partially created, unregistered checkout without hiding the git error', async () => {
    const r = repo();
    const root = join(r.root, 'checkouts');
    const manager = new GitWorkspaceManager({ worktreesRoot: root });
    const raw = gitExec.runGit;
    vi.spyOn(gitExec, 'runGit').mockImplementation(async (...args) => {
      if (args[1][0] === 'worktree' && args[1][1] === 'add') {
        writeFileSync(join(args[1].at(-2)!, 'partial'), 'incomplete');
        throw Error('checkout failed');
      }
      return raw(...args);
    });
    const result = await manager.deliver(r.dir, 'main', r.workSha, {
      config: { callBudget: 1, checkCommand: 'exit 0' },
    });
    expect(result.gateFailure).toContain('checkout failed');
    expect(readdirSync(root)).toEqual([]);
  });

  it('stops a running delivery gate before publication', async () => {
    const r = repo();
    const root = join(r.root, 'checkouts');
    const manager = new GitWorkspaceManager({ worktreesRoot: root });
    const controller = new AbortController();
    const result = await manager.deliver(r.dir, 'main', r.workSha, {
      config: { callBudget: 1, checkCommand: 'sleep 1' }, signal: controller.signal,
      registerWorkspaceProcess: () => controller.abort(),
    });
    expect(result).toEqual({ merged: false, conflict: false, aborted: true });
    expect(git(r.dir, 'rev-parse', 'main')).toBe(r.targetSha);
    expect(git(r.dir, 'worktree', 'list').split('\n')).toHaveLength(1);
  });

  it('requires an explicit delivery branch when the checkout is detached', async () => {
    const r = repo();
    git(r.dir, 'switch', '--detach', r.targetSha);
    const manager = new GitWorkspaceManager();
    await expect(manager.prepareDelivery(r.dir)).rejects.toThrow(/detached HEAD/i);
    await expect(manager.prepareDelivery(r.dir, 'main')).resolves.toMatchObject({ status: 'ready', targetBranch: 'main' });
  });

  it('reports Git failures during preparation separately from merge conflicts', async () => {
    const r = repo();
    const raw = gitExec.runGitRaw;
    vi.spyOn(gitExec, 'runGitRaw').mockImplementation((...args) => args[1][0] === 'merge-tree'
      ? Promise.resolve({ ok: false, code: 128, stdout: '', stderr: 'fixture Git error' }) : raw(...args));
    await expect(new GitWorkspaceManager().prepareDelivery(r.dir, 'main')).rejects.toThrow('fixture Git error');
  });

  it('publishes an immutable checked merge candidate when target is not checked out', async () => {
    const r = repo();
    git(r.dir, 'checkout', '-q', 'ensem/work');
    const result = await publishDeliveryCandidate(r.dir, 'main', r.targetSha, r.workSha, r.candidateSha);
    expect(result).toEqual({ merged: true, conflict: false });
    expect(git(r.dir, 'rev-parse', 'refs/heads/main')).toBe(r.candidateSha);
    expect(git(r.dir, 'rev-parse', 'HEAD')).toBe(r.workSha);
  });

  it('updates the checked out target worktree and index while holding the ref locks', async () => {
    const r = repo();
    git(r.dir, 'checkout', '-q', 'main');
    const result = await publishDeliveryCandidate(r.dir, 'main', r.targetSha, r.workSha, r.candidateSha);
    expect(result).toEqual({ merged: true, conflict: false });
    expect(git(r.dir, 'rev-parse', 'HEAD')).toBe(r.candidateSha);
    expect(git(r.dir, 'rev-parse', 'refs/heads/main')).toBe(r.candidateSha);
    expect(readFileSync(join(r.dir, 'feature.txt'), 'utf8')).toBe('feature\n');
    expect(git(r.dir, 'status', '--porcelain')).toBe('');
  });

  it('applies the lock deadline to the reference transaction subprocess', async () => {
    const r = repo();
    const launch = vi.spyOn(gitProcess, 'startGit');
    expect(await publishDeliveryCandidate(r.dir, 'main', r.targetSha, r.workSha, r.candidateSha))
      .toMatchObject({ merged: true });
    const transaction = launch.mock.calls.find(([, args]) => args.includes('update-ref') && args.includes('--stdin'));
    expect(transaction?.[3]).toEqual({ timeoutMs: 20_000 });
  });

  it.each([false, true])('recovers a failed reference commit while respecting a checkout edit: %s', async edited => {
    const r = repo();
    git(r.dir, 'switch', '-q', 'main');
    const launch = gitProcess.startGit;
    let inject = true;
    vi.spyOn(gitProcess, 'startGit').mockImplementation((...args) => {
      const childProcess = launch(...args);
      if (!inject || !args[1].includes('update-ref')) return childProcess;
      inject = false;
      const stdin = childProcess.child.stdin;
      const end = stdin.end.bind(stdin);
      let refused = false;
      vi.spyOn(stdin, 'end').mockImplementation(((chunk?: string) => {
        if (chunk !== 'commit\n') return end(chunk);
        refused = true;
        if (edited) writeFileSync(join(r.dir, 'feature.txt'), 'concurrent edit\n');
        return end('abort\n');
      }) as typeof stdin.end);
      return { ...childProcess, closed: childProcess.closed.then(exit => refused
        ? { ...exit, code: 128, message: 'injected ref commit failure' } : exit) };
    });
    const dataDir = join(r.root, 'data');
    await expect(publishDeliveryCandidate(r.dir, 'main', r.targetSha, r.workSha, r.candidateSha, undefined, dataDir))
      .rejects.toThrow(edited ? /recovery requires inspection/ : /injected ref commit failure/);
    expect(git(r.dir, 'rev-parse', 'main')).toBe(r.targetSha);
    const journal = join(dataDir, 'delivery-publications');
    if (edited) {
      expect(readFileSync(join(r.dir, 'feature.txt'), 'utf8')).toBe('concurrent edit\n');
      expect(readdirSync(journal)).toHaveLength(1);
      // Re-create the saved candidate in the test repository so startup can
      // finish the interrupted rollback without discarding the fixture edit.
      const restored = join(r.dir, 'feature.txt');
      writeFileSync(restored, 'feature\n');
      utimesSync(restored, 1, 1);
      await new GitWorkspaceManager({ worktreesRoot: join(r.root, 'absent') }).recoverDeliveryWorktrees(r.dir, dataDir);
    }
    expect(readdirSync(journal)).toEqual([]);
    expect(git(r.dir, 'status', '--porcelain')).toBe('');
    expect(existsSync(join(r.dir, 'feature.txt'))).toBe(false);
  });

  it('preserves a checked out target with untracked and ignored files on collisions', async () => {
    const r = repo();
    git(r.dir, 'checkout', '-q', 'main');
    writeFileSync(join(r.dir, '.gitignore'), 'ignored.txt\n');
    writeFileSync(join(r.dir, 'ignored.txt'), 'precious ignored file');
    writeFileSync(join(r.dir, 'feature.txt'), 'untracked collision');
    git(r.dir, 'add', '.gitignore');
    git(r.dir, 'commit', '-q', '-m', 'ignore rule');
    const movedTarget = git(r.dir, 'rev-parse', 'HEAD');
    const mergedTree = git(r.dir, 'merge-tree', '--write-tree', movedTarget, r.workSha).split('\n')[0]!;
    const candidateSha = git(r.dir, 'commit-tree', mergedTree, '-p', movedTarget, '-p', r.workSha, '-m', 'candidate');
    const result = await publishDeliveryCandidate(r.dir, 'main', movedTarget, r.workSha, candidateSha);
    expect(result).toMatchObject({ merged: false, conflict: true });
    expect(git(r.dir, 'rev-parse', 'HEAD')).toBe(movedTarget);
    expect(readFileSync(join(r.dir, 'feature.txt'), 'utf8')).toBe('untracked collision');
    expect(readFileSync(join(r.dir, 'ignored.txt'), 'utf8')).toBe('precious ignored file');
    expect(git(r.dir, 'rev-parse', 'refs/heads/main')).toBe(movedTarget);
  });

  it('preserves an ignored local file when the candidate tracks the same name', async () => {
    const r = repo();
    git(r.dir, 'switch', '-q', 'main');
    writeFileSync(join(r.dir, '.git', 'info', 'exclude'), 'feature.txt\n');
    writeFileSync(join(r.dir, 'feature.txt'), 'local');
    const result = await publishDeliveryCandidate(r.dir, 'main', r.targetSha, r.workSha, r.candidateSha);
    expect(result).toMatchObject({ merged: false });
    expect(readFileSync(join(r.dir, 'feature.txt'), 'utf8')).toBe('local');
  });

  it('rejects stale refs, invalid merge parents, and target branches checked out elsewhere', async () => {
    const r = repo();
    git(r.dir, 'checkout', '-q', 'main');
    const stale = await publishDeliveryCandidate(r.dir, 'main', '0'.repeat(r.targetSha.length), r.workSha, r.candidateSha);
    expect(stale).toMatchObject({ merged: false, conflict: true });
    const badCandidate = git(r.dir, 'commit-tree', `${r.workSha}^{tree}`, '-p', r.workSha, '-m', 'not a merge');
    const invalid = await publishDeliveryCandidate(r.dir, 'main', r.targetSha, r.workSha, badCandidate);
    expect(invalid).toMatchObject({ merged: false, conflict: true });
    git(r.dir, 'checkout', '-q', 'ensem/work');
    const other = join(r.root, 'other');
    git(r.dir, 'worktree', 'add', '-q', other, 'main');
    const checkedOut = await publishDeliveryCandidate(r.dir, 'main', r.targetSha, r.workSha, r.candidateSha);
    expect(checkedOut).toMatchObject({ merged: false, conflict: true, checkedOutAt: realpathSync(other) });
  });

  it('preserves a checked-out branch when a symbolic branch name aliases it', async () => {
    const r = repo();
    const other = join(r.root, 'other');
    git(r.dir, 'worktree', 'add', '-q', other, 'main');
    git(r.dir, 'symbolic-ref', 'refs/heads/release', 'refs/heads/main');
    const result = await publishDeliveryCandidate(r.dir, 'release', r.targetSha, r.workSha, r.candidateSha);
    expect(result.merged).toBe(false);
    expect(git(other, 'rev-parse', 'HEAD')).toBe(r.targetSha);
    expect(git(r.dir, 'status', '--porcelain')).toBe('');
  });

  it('rejects a candidate if the work ref moved after verification', async () => {
    const r = repo();
    git(r.dir, 'switch', '-q', 'main');
    git(r.dir, 'update-ref', 'refs/heads/ensem/work', r.targetSha, r.workSha);
    const result = await publishDeliveryCandidate(r.dir, 'main', r.targetSha, r.workSha, r.candidateSha);
    expect(result.merged).toBe(false);
    expect(git(r.dir, 'rev-parse', 'HEAD')).toBe(r.targetSha);
    expect(git(r.dir, 'status', '--porcelain')).toBe('');
  });

  it('preserves the no-op result when target already contains the work commit', async () => {
    const r = repo();
    git(r.dir, 'checkout', '-q', 'main');
    git(r.dir, 'update-ref', 'refs/heads/main', r.workSha);
    const result = await publishDeliveryCandidate(r.dir, 'main', r.workSha, r.workSha, r.workSha);
    expect(result).toEqual({ merged: true, conflict: false });
  });

  it('verifies the source ref even when the target and source branch names match', async () => {
    const r = repo();
    git(r.dir, 'update-ref', 'refs/heads/ensem/work', r.candidateSha);
    const result = await publishDeliveryCandidate(r.dir, 'ensem/work', r.candidateSha, r.workSha, r.candidateSha);
    expect(result).toMatchObject({ merged: false, conflict: true });
    expect(await publishDeliveryCandidate(r.dir, 'ensem/work', r.candidateSha, r.candidateSha, r.candidateSha))
      .toMatchObject({ merged: true });
  });

  it('does not alter the user checkout when the target is not the current branch', async () => {
    const r = repo();
    git(r.dir, 'checkout', '-q', 'ensem/work');
    writeFileSync(join(r.dir, 'human.txt'), 'keep');
    const before = git(r.dir, 'status', '--porcelain');
    expect(await publishDeliveryCandidate(r.dir, 'main', r.targetSha, r.workSha, r.candidateSha)).toMatchObject({ merged: true });
    expect(git(r.dir, 'status', '--porcelain')).toBe(before);
    expect(readFileSync(join(r.dir, 'human.txt'), 'utf8')).toBe('keep');
    expect(readFileSync(join(r.dir, 'feature.txt'), 'utf8')).toBe('feature\n');
  });
});
