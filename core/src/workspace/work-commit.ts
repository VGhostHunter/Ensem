import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runGit, runGitRaw } from './git-exec.ts';

export interface WorkBranchFile {
  path: string;
  content: string;
}

export interface CommitFilesToWorkBranchOptions {
  expectedWorkSha: string;
  incubationId: string;
  createOnly?: boolean;
  beforeUpdateRef?: () => void | Promise<void>;
  afterUpdateRef?: (commitSha: string) => void | Promise<void>;
}

export type CommitFilesToWorkBranchResult =
  | { committed: true; commitSha: string; workSha: string; deduplicated: boolean }
  | {
      committed: false;
      conflict: true;
      currentWorkSha?: string;
      reason: 'work_moved' | 'no_work_branch' | 'ref_mismatch' | 'path_exists';
    };

function sanitizeRefSegment(raw: string): string {
  if (
    !raw ||
    !/^[A-Za-z0-9._-]+$/.test(raw) ||
    raw.startsWith('.') ||
    raw.endsWith('.') ||
    raw.includes('..') ||
    raw.endsWith('.lock')
  ) {
    throw new Error(`Invalid incubationId for Git ref: ${raw}`);
  }
  return raw;
}

export function incubationRefName(incubationId: string): string {
  return `refs/ensem/incubations/${sanitizeRefSegment(incubationId)}`;
}

function normalizeWorkBranchFiles(files: readonly WorkBranchFile[]): WorkBranchFile[] {
  if (files.length === 0) {
    throw new Error('commitFilesToWorkBranch requires at least one file');
  }
  const seen = new Set<string>();
  const out: WorkBranchFile[] = [];
  for (const file of files) {
    const raw = file.path.replaceAll('\\', '/').trim();
    if (!raw || raw.startsWith('/') || raw.endsWith('/') || raw.includes('\0')) {
      throw new Error(`Invalid work-branch relative path: ${file.path}`);
    }
    const segments = raw.split('/');
    if (
      segments.some(
        (seg) => !seg || seg === '.' || seg === '..' || seg.toLowerCase() === '.git',
      )
    ) {
      throw new Error(`Disallowed path segment in work-branch path: ${file.path}`);
    }
    const normalized = segments.join('/');
    if (seen.has(normalized)) {
      throw new Error(`Duplicate work-branch file path: ${normalized}`);
    }
    seen.add(normalized);
    out.push({ path: normalized, content: file.content });
  }
  return out;
}

async function buildOverlayTree(
  repoDir: string,
  baseCommitSha: string,
  files: readonly WorkBranchFile[],
): Promise<string> {
  const scratchDir = await mkdtemp(join(tmpdir(), 'ensem-work-commit-'));
  const tmpIndex = join(scratchDir, 'index');
  const tmpBlob = join(scratchDir, 'blob');
  try {
    await runGit(repoDir, ['read-tree', baseCommitSha], { GIT_INDEX_FILE: tmpIndex });
    for (const file of files) {
      await writeFile(tmpBlob, file.content, 'utf8');
      const blobSha = await runGit(repoDir, ['hash-object', '-w', '--', tmpBlob]);
      await runGit(
        repoDir,
        ['update-index', '--add', '--replace', '--cacheinfo', `100644,${blobSha},${file.path}`],
        { GIT_INDEX_FILE: tmpIndex },
      );
    }
    return await runGit(repoDir, ['write-tree'], { GIT_INDEX_FILE: tmpIndex });
  } finally {
    await rm(scratchDir, { recursive: true, force: true });
  }
}

async function hasExistingPath(repo: string, base: string, files: readonly WorkBranchFile[]): Promise<boolean> {
  const names = new Set(files.map(file => file.path));
  const pathspecs = new Set(names);
  for (const name of names) {
    for (let slash = name.indexOf('/'); slash >= 0; slash = name.indexOf('/', slash + 1)) {
      pathspecs.add(name.slice(0, slash));
    }
  }
  const args = ['ls-tree', '-z', '--full-tree', base, '--', ...pathspecs];
  const entries = await runGit(repo, args, { GIT_LITERAL_PATHSPECS: '1' });
  return entries.split('\0').some(entry => {
    const separator = entry.indexOf('\t');
    if (separator < 0) return false;
    const name = entry.slice(separator + 1);
    return names.has(name) || (pathspecs.has(name) && !entry.startsWith('040000 '));
  });
}

function extractCommitMessage(rawCommitObj: string): string {
  const idx = rawCommitObj.indexOf('\n\n');
  return idx === -1 ? '' : rawCommitObj.slice(idx + 2).trim();
}

async function verifyExistingIncubationCommit(
  repoDir: string,
  incRef: string,
  expectedWorkSha: string,
  expectedTreeSha: string,
  expectedMessage: string,
): Promise<
  | { status: 'absent' }
  | { status: 'matched'; commitSha: string; workSha: string }
  | { status: 'mismatch'; currentWorkSha?: string }
> {
  const markerRes = await runGitRaw(repoDir, ['rev-parse', '--verify', incRef]);
  if (!markerRes.ok) {
    return { status: 'absent' };
  }
  const existingSha = markerRes.stdout.trim();
  const workRes = await runGitRaw(repoDir, ['rev-parse', '--verify', 'refs/heads/ensem/work']);
  if (!workRes.ok) {
    return { status: 'mismatch' };
  }
  const currentWorkSha = workRes.stdout.trim();

  const ancRes = await runGitRaw(repoDir, [
    'merge-base',
    '--is-ancestor',
    existingSha,
    'refs/heads/ensem/work',
  ]);
  if (!ancRes.ok) {
    return { status: 'mismatch', currentWorkSha };
  }

  const parentsRes = await runGitRaw(repoDir, ['rev-list', '--parents', '-n', '1', existingSha]);
  if (!parentsRes.ok) {
    return { status: 'mismatch', currentWorkSha };
  }
  const parts = parentsRes.stdout.trim().split(/\s+/);
  if (parts.length !== 2 || parts[0] !== existingSha || parts[1] !== expectedWorkSha) {
    return { status: 'mismatch', currentWorkSha };
  }

  const treeRes = await runGitRaw(repoDir, ['rev-parse', `${existingSha}^{tree}`]);
  if (!treeRes.ok || treeRes.stdout.trim() !== expectedTreeSha) {
    return { status: 'mismatch', currentWorkSha };
  }

  const commitObjRes = await runGitRaw(repoDir, ['cat-file', 'commit', existingSha]);
  if (!commitObjRes.ok || extractCommitMessage(commitObjRes.stdout) !== expectedMessage.trim()) {
    return { status: 'mismatch', currentWorkSha };
  }

  return { status: 'matched', commitSha: existingSha, workSha: currentWorkSha };
}

export async function commitFilesToWorkBranchImpl(
  projectDir: string,
  files: readonly WorkBranchFile[],
  message: string,
  opts: CommitFilesToWorkBranchOptions,
): Promise<CommitFilesToWorkBranchResult> {
  const resolvedDir = resolve(projectDir);
  const normalizedFiles = normalizeWorkBranchFiles(files);
  const trimmedMsg = message.trim();
  if (!trimmedMsg) {
    throw new Error('Commit message must not be empty');
  }
  const incRef = incubationRefName(opts.incubationId);

  const workRes = await runGitRaw(resolvedDir, ['rev-parse', '--verify', 'refs/heads/ensem/work']);
  if (!workRes.ok) {
    return { committed: false, conflict: true, reason: 'no_work_branch' };
  }
  const currentWorkSha = workRes.stdout.trim();

  // Check if refs/ensem/incubations/<id> already exists from a prior post-commit crash
  const markerPreCheck = await runGitRaw(resolvedDir, ['rev-parse', '--verify', incRef]);
  let cachedTreeSha: string | undefined;
  if (markerPreCheck.ok) {
    const parentExists = await runGitRaw(resolvedDir, [
      'cat-file',
      '-e',
      `${opts.expectedWorkSha}^{commit}`,
    ]);
    if (!parentExists.ok) {
      return { committed: false, conflict: true, currentWorkSha, reason: 'ref_mismatch' };
    }
    cachedTreeSha = await buildOverlayTree(resolvedDir, opts.expectedWorkSha, normalizedFiles);
    const verified = await verifyExistingIncubationCommit(
      resolvedDir,
      incRef,
      opts.expectedWorkSha,
      cachedTreeSha,
      trimmedMsg,
    );
    if (verified.status === 'matched') {
      return {
        committed: true,
        commitSha: verified.commitSha,
        workSha: verified.workSha,
        deduplicated: true,
      };
    }
    return {
      committed: false,
      conflict: true,
      ...(verified.status === 'mismatch' && verified.currentWorkSha
        ? { currentWorkSha: verified.currentWorkSha }
        : { currentWorkSha }),
      reason: 'ref_mismatch',
    };
  }

  if (currentWorkSha !== opts.expectedWorkSha) {
    return {
      committed: false,
      conflict: true,
      currentWorkSha,
      reason: 'work_moved',
    };
  }

  if (opts.createOnly && await hasExistingPath(resolvedDir, currentWorkSha, normalizedFiles)) {
    return { committed: false, conflict: true, currentWorkSha, reason: 'path_exists' };
  }

  const treeSha =
    cachedTreeSha ?? (await buildOverlayTree(resolvedDir, opts.expectedWorkSha, normalizedFiles));
  const commitSha = await runGit(resolvedDir, [
    'commit-tree',
    treeSha,
    '-p',
    opts.expectedWorkSha,
    '-m',
    trimmedMsg,
  ]);

  await opts.beforeUpdateRef?.();

  const stdinScript = [
    `update refs/heads/ensem/work ${commitSha} ${opts.expectedWorkSha}`,
    `create ${incRef} ${commitSha}`,
    '',
  ].join('\n');
  const updateRes = await runGitRaw(resolvedDir, ['update-ref', '--stdin'], undefined, {
    input: stdinScript,
  });

  if (!updateRes.ok) {
    // 事务失败后按实际状态归因：并发先手已发布同一提交 → 幂等；引用或工作分支被他人改动 → 冲突；
    // 两者都没变说明是 Git 自身故障（锁、权限、磁盘等），不能伪装成冲突，原样上抛并带上 stderr。
    const raceCheck = await verifyExistingIncubationCommit(
      resolvedDir,
      incRef,
      opts.expectedWorkSha,
      treeSha,
      trimmedMsg,
    );
    if (raceCheck.status === 'matched') {
      return {
        committed: true,
        commitSha: raceCheck.commitSha,
        workSha: raceCheck.workSha,
        deduplicated: true,
      };
    }
    const freshWork = await runGitRaw(resolvedDir, ['rev-parse', '--verify', 'refs/heads/ensem/work']);
    if (!freshWork.ok) {
      return { committed: false, conflict: true, reason: 'no_work_branch' };
    }
    const freshWorkSha = freshWork.stdout.trim();
    if (raceCheck.status === 'mismatch') {
      return { committed: false, conflict: true, currentWorkSha: freshWorkSha, reason: 'ref_mismatch' };
    }
    if (freshWorkSha !== opts.expectedWorkSha) {
      return { committed: false, conflict: true, currentWorkSha: freshWorkSha, reason: 'work_moved' };
    }
    throw new Error(
      `git update-ref --stdin failed (${updateRes.code}) for ${incRef}: ${updateRes.stderr.trim()}`,
    );
  }

  await opts.afterUpdateRef?.(commitSha);

  return {
    committed: true,
    commitSha,
    workSha: commitSha,
    deduplicated: false,
  };
}
