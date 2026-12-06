import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GitWorkspaceManager } from './git.ts';
import { incubationRefName } from './work-commit.ts';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

describe('T2.3 commitFilesToWorkBranch atomic dual-ref transaction & crash recovery', () => {
  it('both Git refs survive a post-commit crash and neither changes on a failed precondition or pre-commit crash', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ensem-t23-work-commit-'));
    const repoDir = join(root, 'repo');
    const wtRoot = join(root, 'worktrees');
    const hookMarker = join(root, 'hook-pwned.txt');
    mkdirSync(repoDir, { recursive: true });

    try {
      git(repoDir, 'init', '-q', '-b', 'main');
      git(repoDir, 'config', 'user.name', 'Test User');
      git(repoDir, 'config', 'user.email', 'test@example.com');
      writeFileSync(join(repoDir, 'README.md'), '# Existing Repo\n');
      git(repoDir, 'add', 'README.md');
      git(repoDir, 'commit', '-q', '-m', 'init');

      // Configure a Git 2.54 style named hook to verify commitFilesToWorkBranch isolates hooks completely
      git(repoDir, 'config', 'hook.pwn.event', 'reference-transaction');
      git(repoDir, 'config', 'hook.pwn.command', `touch "${hookMarker}"`);

      const wsManager = new GitWorkspaceManager({ worktreesRoot: wtRoot });
      await wsManager.initProject(repoDir, { allowInit: true });

      const initialWorkSha = git(repoDir, 'rev-parse', 'refs/heads/ensem/work');
      const mainShaBefore = git(repoDir, 'rev-parse', 'refs/heads/main');

      // Leave uncommitted user work in projectDir (including docs/plans/) to ensure 100% zero working-tree intrusion
      mkdirSync(join(repoDir, 'docs', 'plans'), { recursive: true });
      writeFileSync(join(repoDir, 'docs', 'plans', 'local-draft.md'), 'user local draft\n');

      const docs = [
        {
          path: 'docs/plans/2026-11-30-demo-design.md',
          content: '# Demo Design\n\nConfirmed decisions only.\n',
        },
        {
          path: 'docs/plans/2026-11-30-demo-plan.md',
          content: '# Demo Plan\n\n1. Step one\n2. Step two\n',
        },
      ];
      const commitMsg = 'docs(ensem): add incubation design and plan for demo';

      // 1. Failed precondition (stale expectedWorkSha): neither ref changes
      const staleRes = await wsManager.commitFilesToWorkBranch(repoDir, docs, commitMsg, {
        expectedWorkSha: '0000000000000000000000000000000000000000',
        incubationId: 'inc-stale',
      });
      expect(staleRes).toMatchObject({
        committed: false,
        conflict: true,
        reason: 'work_moved',
        currentWorkSha: initialWorkSha,
      });
      expect(git(repoDir, 'rev-parse', 'refs/heads/ensem/work')).toBe(initialWorkSha);
      expect(() => git(repoDir, 'rev-parse', '--verify', 'refs/ensem/incubations/inc-stale')).toThrow();

      // 2. Pre-commit crash (throws before update-ref): neither ref changes
      await expect(
        wsManager.commitFilesToWorkBranch(repoDir, docs, commitMsg, {
          expectedWorkSha: initialWorkSha,
          incubationId: 'inc-pre-crash',
          beforeUpdateRef: () => {
            throw new Error('SIMULATED_PRE_COMMIT_CRASH');
          },
        }),
      ).rejects.toThrow('SIMULATED_PRE_COMMIT_CRASH');
      expect(git(repoDir, 'rev-parse', 'refs/heads/ensem/work')).toBe(initialWorkSha);
      expect(() => git(repoDir, 'rev-parse', '--verify', 'refs/ensem/incubations/inc-pre-crash')).toThrow();

      // 3. Post-commit crash (throws after git update-ref --stdin, before SQLite commitSha writeback):
      //    BOTH refs MUST survive on disk, and retry MUST verify and reuse the existing commit idempotently!
      let capturedCommitSha = '';
      await expect(
        wsManager.commitFilesToWorkBranch(repoDir, docs, commitMsg, {
          expectedWorkSha: initialWorkSha,
          incubationId: 'inc-1',
          afterUpdateRef: (sha) => {
            capturedCommitSha = sha;
            throw new Error('SIMULATED_POST_COMMIT_CRASH_BEFORE_SQLITE');
          },
        }),
      ).rejects.toThrow('SIMULATED_POST_COMMIT_CRASH_BEFORE_SQLITE');

      expect(capturedCommitSha).toMatch(/^[0-9a-f]{40}$/);
      expect(git(repoDir, 'rev-parse', 'refs/heads/ensem/work')).toBe(capturedCommitSha);
      expect(git(repoDir, 'rev-parse', 'refs/ensem/incubations/inc-1')).toBe(capturedCommitSha);

      // Retry with identical incubation parameters reuses refs/ensem/incubations/inc-1 without creating a duplicate commit
      const recovered = await wsManager.commitFilesToWorkBranch(repoDir, docs, commitMsg, {
        expectedWorkSha: initialWorkSha,
        incubationId: 'inc-1',
      });
      expect(recovered).toEqual({
        committed: true,
        commitSha: capturedCommitSha,
        workSha: capturedCommitSha,
        deduplicated: true,
      });
      expect(git(repoDir, 'rev-list', '--count', `${initialWorkSha}..refs/heads/ensem/work`)).toBe('1');
      expect(git(repoDir, 'show', 'refs/heads/ensem/work:docs/plans/2026-11-30-demo-design.md')).toContain(
        'Confirmed decisions only.',
      );
      expect(git(repoDir, 'show', 'refs/heads/ensem/work:docs/plans/2026-11-30-demo-plan.md')).toContain(
        '1. Step one',
      );
      expect(git(repoDir, 'show', 'refs/heads/ensem/work:README.md')).toBe('# Existing Repo');

      // Retry with mismatched files on already-created incubation ref fails closed with ref_mismatch
      const tampered = await wsManager.commitFilesToWorkBranch(
        repoDir,
        [{ path: 'docs/plans/2026-11-30-demo-design.md', content: 'TAMPERED\n' }],
        commitMsg,
        {
          expectedWorkSha: initialWorkSha,
          incubationId: 'inc-1',
        },
      );
      expect(tampered).toMatchObject({
        committed: false,
        conflict: true,
        reason: 'ref_mismatch',
      });

      // User's checked-out main branch, working tree files, and hook isolation remain 100% untouched
      expect(git(repoDir, 'rev-parse', 'refs/heads/main')).toBe(mainShaBefore);
      expect(existsSync(join(repoDir, 'docs', 'plans', '2026-11-30-demo-design.md'))).toBe(false);
      expect(readFileSync(join(repoDir, 'docs', 'plans', 'local-draft.md'), 'utf8')).toBe(
        'user local draft\n',
      );
      expect(existsSync(hookMarker)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

async function withWorkRepo<T>(
  fn: (ctx: { repoDir: string; wsManager: GitWorkspaceManager; workSha: string }) => Promise<T>,
): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), 'ensem-t23-work-fail-'));
  const repoDir = join(root, 'repo');
  mkdirSync(repoDir, { recursive: true });
  try {
    git(repoDir, 'init', '-q', '-b', 'main');
    git(repoDir, 'config', 'user.name', 'Test User');
    git(repoDir, 'config', 'user.email', 'test@example.com');
    writeFileSync(join(repoDir, 'README.md'), '# Existing Repo\n');
    git(repoDir, 'add', 'README.md');
    git(repoDir, 'commit', '-q', '-m', 'init');
    const wsManager = new GitWorkspaceManager({ worktreesRoot: join(root, 'worktrees') });
    await wsManager.initProject(repoDir, { allowInit: true });
    return await fn({
      repoDir,
      wsManager,
      workSha: git(repoDir, 'rev-parse', 'refs/heads/ensem/work'),
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('T2.3 commitFilesToWorkBranch failure attribution', () => {
  const docs = [{ path: 'docs/plans/demo-design.md', content: '# Demo\n' }];

  it('reports a work-branch move that happens after the commit object was built as work_moved', async () => {
    await withWorkRepo(async ({ repoDir, wsManager, workSha }) => {
      const res = await wsManager.commitFilesToWorkBranch(repoDir, docs, 'docs: demo', {
        expectedWorkSha: workSha,
        incubationId: 'inc-race',
        beforeUpdateRef: () => {
          // 他人在我们建好提交、发布引用之前推进了 ensem/work。
          const tree = git(repoDir, 'rev-parse', `${workSha}^{tree}`);
          const other = git(repoDir, 'commit-tree', tree, '-p', workSha, '-m', 'concurrent');
          git(repoDir, 'update-ref', 'refs/heads/ensem/work', other, workSha);
        },
      });
      expect(res).toMatchObject({ committed: false, conflict: true, reason: 'work_moved' });
      expect(git(repoDir, 'rev-parse', 'refs/heads/ensem/work')).not.toBe(workSha);
      expect(() => git(repoDir, 'rev-parse', '--verify', 'refs/ensem/incubations/inc-race')).toThrow();
    });
  });

  it('throws with Git stderr when update-ref fails without any competing ref change', async () => {
    await withWorkRepo(async ({ repoDir, wsManager, workSha }) => {
      // 残留的 ref 锁文件使事务失败，但 ensem/work 与孵化引用都没有被别人改动。
      const lockDir = join(repoDir, '.git', 'refs', 'ensem', 'incubations');
      mkdirSync(lockDir, { recursive: true });
      writeFileSync(join(lockDir, 'inc-locked.lock'), '');

      await expect(
        wsManager.commitFilesToWorkBranch(repoDir, docs, 'docs: demo', {
          expectedWorkSha: workSha,
          incubationId: 'inc-locked',
        }),
      ).rejects.toThrow(/update-ref --stdin failed.*inc-locked/s);
      expect(git(repoDir, 'rev-parse', 'refs/heads/ensem/work')).toBe(workSha);
    });
  });

  it('validates incubationId with a strict ref-segment whitelist instead of lossy replacement', () => {
    expect(incubationRefName('inc-01_a.b')).toBe('refs/ensem/incubations/inc-01_a.b');
    expect(incubationRefName('550e8400-e29b-41d4-a716-446655440000')).toBe(
      'refs/ensem/incubations/550e8400-e29b-41d4-a716-446655440000',
    );
    for (const bad of [
      '',
      '   ',
      '.',
      '..',
      '.leading',
      'trailing.',
      'x..y',
      'foo.lock',
      'a/b',
      'inc~1',
      'inc{1}',
      'inc|1',
      'inc`1',
      'inc^1',
      'inc:1',
      'inc?1',
      'inc*1',
      'inc[1]',
      'inc space',
    ]) {
      expect(() => incubationRefName(bad)).toThrow(/Invalid incubationId/);
    }
  });
});
