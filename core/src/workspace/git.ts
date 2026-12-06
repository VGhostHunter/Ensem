import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { copyFile, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path';
import { bridgeMissingFiles, collectBridgeCandidates } from './bridge.ts';
import { deliverWorkToBranch, prepareDeliveryForProject, readWorkBranchHead, recoverDeliveryWorktrees } from './delivery.ts';
import { extractChangedPackageJsonPaths } from './diff-signals.ts';
import {
  commitFilesToWorkBranchImpl,
  incubationRefName,
} from './work-commit.ts';
import type {
  CommitFilesToWorkBranchOptions,
  CommitFilesToWorkBranchResult,
  WorkBranchFile,
} from './work-commit.ts';
import {
  defaultWorktreesRoot,
  NeedsConsentError,
  ProjectDirectoryError,
  WorkspaceStateError,
  WorkspaceRetentionError,
  assertWorktreeIntegrity,
  internalGitArgs,
  registeredWorktrees,
  resolveProjectRoot,
  runGit,
  runGitRaw,
} from './git-exec.ts';
import { gitEnvironment } from './git-process.ts';
import type {
  CandidateSnapshot,
  DeliveryOptions,
  InitProjectResult,
  ManifestRevisionPair,
  MergeOptions,
  MergeResult,
  Workspace,
  WorkspaceDeliverResult,
  WorkspaceDeliveryPrep,
} from './git-exec.ts';
import { captureSnapshot, findEscapes } from './guard.ts';
import type { Snapshot } from './guard.ts';

export {
  NeedsConsentError,
  ProjectDirectoryError,
  WorkspaceStateError,
  WorkspaceRetentionError,
  assertWorktreeIntegrity,
  collectBridgeCandidates,
  commitFilesToWorkBranchImpl as commitFilesToWorkBranch,
  incubationRefName,
  resolveProjectRoot,
  runGitRaw,
};
export type {
  CandidateSnapshot,
  CommitFilesToWorkBranchOptions,
  CommitFilesToWorkBranchResult,
  InitProjectResult,
  MergeOptions,
  MergeResult,
  WorkBranchFile,
  Workspace,
  WorkspaceDeliverResult,
  WorkspaceDeliveryPrep,
};

export type WorkspaceResolution =
  | { ok: true; path: string; branch: string; projectDir: string }
  | { ok: false; reason: 'worktree_missing' | 'ownership_mismatch'; message: string };

export interface WorkspaceDraftInspection {
  path?: string;
  state: 'draft' | 'clean' | 'missing' | 'unverified';
}

export interface WorkspaceApi {
  initProject(dir: string, opts: { allowInit: boolean }): Promise<InitProjectResult>;
  createWorkspace(
    projectDir: string,
    requirementId: string,
    opts?: { projectId?: string; reset?: boolean; draftReset?: 'require_clean' | 'allow' },
  ): Promise<Workspace>;
  /** 把基线分支合进 ensem/work，让新需求从它起步；冲突时抛 WorkspaceStateError 且不改仓库。 */
  syncWorkBranch?(projectDir: string, baseBranch: string): Promise<'synced' | 'current' | 'missing'>;
  resolveWorkspace?(
    projectDir: string,
    requirementId: string,
    opts?: { projectId?: string },
  ): Promise<WorkspaceResolution>;
  inspectWorkspaceDraft?(
    projectDir: string,
    requirementId: string,
    opts: { projectId: string },
  ): Promise<WorkspaceDraftInspection>;
  prepareCandidate(ws: Workspace, integrateWork?: boolean): Promise<CandidateSnapshot>;
  hasUncommittedChanges(ws: Workspace): Promise<boolean>;
  diffOf(ws: Workspace, opts?: { readOnly?: boolean }): Promise<string>;
  headOf(ws: Workspace, ref?: 'HEAD' | 'refs/heads/ensem/work'): Promise<string>;
  isMergedIntoWork(projectDir: string, commitSha: string, requirementId?: string): Promise<boolean>;
  mergeWorkspace(ws: Workspace, expectedHead?: string, options?: MergeOptions): Promise<MergeResult>;
  discardWorkspace(ws: Workspace, onlyIfAtSha?: string): Promise<void>;
  cleanupMergedWorkspace?(
    projectDir: string,
    requirementId: string,
    opts?: { projectId?: string; onlyIfAtSha?: string },
  ): Promise<void>;
  listWorkBranchNames?(projectDir: string): Promise<string[]>;
  assertWorktreeIntegrity(ws: Workspace): void;
  captureSnapshot(projectDir: string): Promise<Snapshot>;
  findEscapes(
    ws: Workspace,
    before?: Snapshot,
    candidate?: Pick<CandidateSnapshot, 'baseSha' | 'headSha'>,
  ): Promise<string[]>;
  readWorkHead(projectDir: string): Promise<string | undefined>;
  recoverDeliveryWorktrees?(projectDir: string, dataDir: string): Promise<void>;
  prepareDelivery(projectDir: string, targetBranch?: string, signal?: AbortSignal): Promise<WorkspaceDeliveryPrep>;
  deliver(
    projectDir: string,
    target: string,
    expectedWorkSha?: string,
    options?: DeliveryOptions,
  ): Promise<WorkspaceDeliverResult>;
  commitFilesToWorkBranch?(
    projectDir: string,
    files: readonly WorkBranchFile[],
    message: string,
    opts: CommitFilesToWorkBranchOptions,
  ): Promise<CommitFilesToWorkBranchResult>;
}

function hasNonBridgeStatusEntries(porcelainNul: string, bridgedSet: ReadonlySet<string>): boolean {
  if (!porcelainNul) return false;
  const tokens = porcelainNul.split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i]!;
    if (!entry) continue;
    const xy = entry.slice(0, 2);
    const rel = entry.slice(3);
    if (xy[0] === 'R' || xy[0] === 'C') {
      // -z 模式下重命名/复制后紧跟原路径 token
      i += 1;
    }
    if (xy === '??' && bridgedSet.has(rel)) {
      continue;
    }
    return true;
  }
  return false;
}

type BridgeMarker = {
  projectKey?: string;
  requirementId?: string;
  bridgeManifestVersion?: 1;
  bridgeHashes?: Record<string, string>;
};

function readBridgeMarker(markerPath: string): BridgeMarker {
  if (!existsSync(markerPath)) return {};
  const parsed = JSON.parse(readFileSync(markerPath, 'utf8'));
  const marker = parsed as BridgeMarker;
  const hashes = marker?.bridgeHashes;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
      (marker.bridgeManifestVersion !== undefined && marker.bridgeManifestVersion !== 1) ||
      (hashes !== undefined && (!hashes || typeof hashes !== 'object' || Array.isArray(hashes) ||
        Object.values(hashes).some(hash => typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash))))) {
    throw new WorkspaceStateError(dirname(markerPath), 'Cannot validate the bridge manifest.');
  }
  return marker;
}

function bridgeHash(root: string, relativePath: string): string | null | undefined {
  try {
    let path = realpathSync(root);
    const parts = relativePath.split(sep);
    for (const [index, part] of parts.entries()) {
      path = join(path, part);
      const entry = lstatSync(path, { throwIfNoEntry: false });
      if (!entry) return null;
      if (index === parts.length - 1 ? !entry.isFile() : !entry.isDirectory()) return undefined;
    }
    return createHash('sha256').update(readFileSync(path)).digest('hex');
  } catch {
    return undefined;
  }
}

async function assertBridgesUnchanged(ws: Workspace, gitDir: string): Promise<void> {
  const marker = readBridgeMarker(join(gitDir, 'ensem-workspace.json'));
  const hashes = new Map(Object.entries(marker.bridgeHashes ?? {}));
  const paths = new Set(hashes.keys());
  if (marker.bridgeManifestVersion === undefined) {
    const trackedResult = await runGitRaw(ws.path, ['ls-files', '-z']);
    if (!trackedResult.ok) throw new WorkspaceStateError(ws.path, 'Cannot inspect tracked bridge paths.');
    const tracked = new Set(trackedResult.stdout.split('\0'));
    for (const path of collectBridgeCandidates(ws.projectDir)) if (!tracked.has(path) && !path.split(sep).some(part => part.toLowerCase() === '.git')) paths.add(path);
  }
  const changed: string[] = [];
  for (const relativePath of paths) {
    if (!relativePath || relativePath === '.' || isAbsolute(relativePath) || normalize(relativePath) !== relativePath || relativePath.split(sep).some(part => part === '..' || part.toLowerCase() === '.git')) {
      throw new WorkspaceStateError(ws.path, 'Invalid bridge path in workspace marker.');
    }
    const current = bridgeHash(ws.path, relativePath);
    if (current === null) continue;
    if (current === undefined || (current !== hashes.get(relativePath) && current !== bridgeHash(ws.projectDir, relativePath))) {
      changed.push(relativePath);
    }
  }
  if (changed.length) throw new WorkspaceRetentionError(ws.path, 'bridge_files_changed', changed.sort());
}

async function bridgeWithMarker(ws: Workspace, candidates: readonly string[], markerPath: string): Promise<string[]> {
  const copied = await bridgeMissingFiles(ws.projectDir, ws.path, candidates, async (relativePath, hash) => {
    const marker = readBridgeMarker(markerPath);
    marker.projectKey ??= ws.projectId;
    marker.requirementId ??= ws.requirementId;
    marker.bridgeHashes = { ...marker.bridgeHashes, [relativePath]: hash };
    const temporary = markerPath + '.' + randomUUID();
    try {
      await writeFile(temporary, JSON.stringify(marker), { flag: 'wx' });
      await rename(temporary, markerPath);
    } finally {
      await rm(temporary, { force: true });
    }
  });
  return [...new Set([...copied, ...Object.keys(readBridgeMarker(markerPath).bridgeHashes ?? {})])];
}

function sanitizeSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-\u4e00-\u9fa5]/g, '_') || 'default';
}

function approvedRefName(requirementId: string): string {
  return `refs/ensem/approved/${sanitizeSegment(requirementId)}`;
}

async function buildFilteredTree(
  repoDir: string,
  baseCommitSha: string | null,
  excludedRelPaths: readonly string[],
): Promise<string> {
  const tmpIndex = join(tmpdir(), `ensem-tree-index-${randomUUID()}`);
  const origIndex = await runGit(repoDir, ['rev-parse', '--path-format=absolute', '--git-path', 'index']);
  try {
    if (existsSync(origIndex)) {
      await copyFile(origIndex, tmpIndex);
    }
    await runGit(repoDir, ['add', '-A'], { GIT_INDEX_FILE: tmpIndex });

    for (const rel of excludedRelPaths) {
      let trackedInBase = false;
      if (baseCommitSha) {
        const checkTracked = await runGitRaw(repoDir, [
          'cat-file',
          '-e',
          `${baseCommitSha}:${rel}`,
        ]);
        trackedInBase = checkTracked.ok;
      }
      if (!trackedInBase) {
        await runGitRaw(
          repoDir,
          ['rm', '--cached', '--ignore-unmatch', '-q', '--', rel],
          { GIT_INDEX_FILE: tmpIndex },
        );
      }
    }

    return await runGit(repoDir, ['write-tree'], { GIT_INDEX_FILE: tmpIndex });
  } finally {
    await rm(tmpIndex, { force: true });
  }
}

function runGitUpdateRefStdinSync(cwd: string, args: string[], input: string): boolean {
  const res = spawnSync('git', args, {
    cwd,
    env: gitEnvironment(undefined, true),
    input,
    stdio: ['pipe', 'ignore', 'ignore'],
    timeout: 2_000,
    killSignal: 'SIGKILL',
  });
  return res.status === 0;
}

export class GitWorkspaceManager implements WorkspaceApi {
  readonly #worktreesRoot: string;
  readonly #legacyWorktreesRoot: string | undefined;

  constructor(opts?: { worktreesRoot?: string; legacyWorktreesRoot?: string }) {
    this.#worktreesRoot = resolve(opts?.worktreesRoot ?? defaultWorktreesRoot());
    this.#legacyWorktreesRoot = opts?.legacyWorktreesRoot ? resolve(opts.legacyWorktreesRoot) : undefined;
  }

  #currentPath(projectKey: string, requirementId: string): string {
    return join(this.#worktreesRoot, sanitizeSegment(projectKey), sanitizeSegment(requirementId));
  }

  async #workspacePath(projectDir: string, projectKey: string, requirementId: string): Promise<string> {
    const current = this.#currentPath(projectKey, requirementId);
    if (existsSync(current)) return current;
    const registered = await registeredWorktrees(projectDir);
    const branch = `refs/heads/ensem/${requirementId}`;
    const legacy = this.#legacyWorktreesRoot && join(this.#legacyWorktreesRoot, sanitizeSegment(projectKey), sanitizeSegment(requirementId));
    if (legacy && existsSync(legacy)) {
      const registration = registered.find(w => w.path === realpathSync(legacy));
      if (registration && registration.branch !== branch) {
        throw new WorkspaceStateError(legacy, 'Registered legacy worktree has an unexpected branch.');
      }
      if (registration) return legacy;
    }
    const moved = registered.find(w => w.branch === branch);
    if (!moved) return current;
    const path = moved.path;
    const ownershipError = new WorkspaceStateError(path, 'Cannot verify ownership of the registered worktree at ' + path);
    const project = realpathSync(projectDir);
    if (!existsSync(path) || path === project || project.startsWith(path + sep)) throw ownershipError;
    const parent = await runGitRaw(dirname(path), ['rev-parse', '--git-dir'], { LC_ALL: 'C' });
    if (parent.ok || !parent.stderr.includes('not a git repository')) throw ownershipError;

    const common = realpathSync(await runGit(projectDir, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
    const admin = realpathSync(await runGit(path, ['rev-parse', '--absolute-git-dir']));
    if (dirname(admin) !== join(common, 'worktrees')) throw ownershipError;
    const marker = join(admin, 'ensem-workspace.json');
    if (existsSync(marker)) {
      try {
        const owner = JSON.parse(readFileSync(marker, 'utf8'));
        if (owner.projectKey !== projectKey || owner.requirementId !== requirementId) throw ownershipError;
      } catch { throw ownershipError; }
    } else if (!this.#legacyWorktreesRoot || basename(admin) !== sanitizeSegment(requirementId)) {
      // A v1 worktree retains its original Git administrative name after a move.
      throw ownershipError;
    }
    return path;
  }

  async #assertRegistered(ws: Workspace): Promise<void> {
    const worktrees = await registeredWorktrees(ws.projectDir);
    const actual = realpathSync(ws.path);
    const registered = worktrees.some(w => w.path === actual && w.branch === `refs/heads/${ws.branch}`);
    if (!registered) throw new WorkspaceStateError(ws.path, 'Worktree registration or branch does not match; preserved untouched.');
    assertWorktreeIntegrity(ws);
  }

  async initProject(dir: string, opts: { allowInit: boolean }): Promise<InitProjectResult> {
    const targetDir = await resolveProjectRoot(dir);
    const gitDir = await runGitRaw(targetDir, ['rev-parse', '--git-dir'], { LC_ALL: 'C' });

    const bridgeSecrets = collectBridgeCandidates(targetDir);
    if (!gitDir.ok) {
      if (!opts.allowInit) {
        throw new NeedsConsentError(`Directory is not a Git repository: ${targetDir}`);
      }
      await runGit(targetDir, ['init', '-q', '-b', 'main']);
      const treeSha = await buildFilteredTree(targetDir, null, bridgeSecrets);
      const snapshotCommit = await runGit(targetDir, [
        'commit-tree',
        treeSha,
        '-m',
        'chore(ensem): initial project snapshot',
      ]);
      await runGit(targetDir, ['update-ref', 'refs/heads/main', snapshotCommit]);
      await runGit(targetDir, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
      await runGit(targetDir, ['read-tree', 'HEAD']);
      await runGit(targetDir, ['update-ref', 'refs/heads/ensem/work', snapshotCommit]);
      return { createdRepo: true, snapshotCommit };
    }

    const headCheck = await runGitRaw(targetDir, ['rev-parse', '--verify', 'HEAD']);
    if (!headCheck.ok) {
      if (!opts.allowInit) {
        throw new NeedsConsentError(`Git repository has no initial commit: ${targetDir}`);
      }
      const curBranchRes = await runGitRaw(targetDir, ['symbolic-ref', '--quiet', 'HEAD']);
      const branchRef = curBranchRes.ok ? curBranchRes.stdout.trim() : 'refs/heads/main';
      const treeSha = await buildFilteredTree(targetDir, null, bridgeSecrets);
      const snapshotCommit = await runGit(targetDir, [
        'commit-tree',
        treeSha,
        '-m',
        'chore(ensem): initial project snapshot',
      ]);
      await runGit(targetDir, ['update-ref', branchRef, snapshotCommit]);
      await runGit(targetDir, ['read-tree', 'HEAD']);
      await runGit(targetDir, ['update-ref', 'refs/heads/ensem/work', snapshotCommit]);
      return { createdRepo: false, snapshotCommit };
    }

    const headSha = headCheck.stdout.trim();
    const statusRes = await runGitRaw(targetDir, ['status', '--porcelain=v1', '-z', '-uall']);
    if (!statusRes.ok) {
      throw new Error(`git status failed (${statusRes.code}): ${statusRes.stderr.trim()}`);
    }
    const bridgeSet = new Set(bridgeSecrets);
    const hasMeaningfulDirty = hasNonBridgeStatusEntries(statusRes.stdout, bridgeSet);

    if (hasMeaningfulDirty) {
      if (!opts.allowInit) {
        throw new NeedsConsentError(`Git repository has uncommitted changes: ${targetDir}`);
      }
      const dirtyTree = await buildFilteredTree(targetDir, headSha, bridgeSecrets);
      const dirtyCommit = await runGit(targetDir, [
        'commit-tree',
        dirtyTree,
        '-p',
        headSha,
        '-m',
        'chore(ensem): snapshot uncommitted workspace',
      ]);

      const existingWork = await runGitRaw(targetDir, [
        'rev-parse',
        '--verify',
        'refs/heads/ensem/work',
      ]);
      if (!existingWork.ok) {
        await runGit(targetDir, ['update-ref', 'refs/heads/ensem/work', dirtyCommit]);
        return { createdRepo: false, snapshotCommit: dirtyCommit };
      }

      const workSha = existingWork.stdout.trim();
      if (workSha === headSha) {
        await runGit(targetDir, ['update-ref', 'refs/heads/ensem/work', dirtyCommit, workSha]);
        return { createdRepo: false, snapshotCommit: dirtyCommit };
      }

      const mergedTreeRes = await runGitRaw(targetDir, [
        'merge-tree',
        '--write-tree',
        workSha,
        dirtyCommit,
      ]);
      if (!mergedTreeRes.ok) {
        return { createdRepo: false, snapshotCommit: workSha, snapshotConflict: true };
      }
      const mergedTreeSha = mergedTreeRes.stdout.trim().split('\n')[0]!.trim();
      const mergedCommit = await runGit(targetDir, [
        'commit-tree',
        mergedTreeSha,
        '-p',
        workSha,
        '-p',
        dirtyCommit,
        '-m',
        'chore(ensem): merge uncommitted user workspace into ensem/work',
      ]);
      await runGit(targetDir, ['update-ref', 'refs/heads/ensem/work', mergedCommit, workSha]);
      return { createdRepo: false, snapshotCommit: mergedCommit };
    }

    const workCheck = await runGitRaw(targetDir, ['rev-parse', '--verify', 'refs/heads/ensem/work']);
    if (!workCheck.ok) {
      await runGit(targetDir, ['update-ref', 'refs/heads/ensem/work', headSha]);
    }
    return { createdRepo: false };
  }

  async syncWorkBranch(projectDir: string, baseBranch: string): Promise<'synced' | 'current' | 'missing'> {
    const resolvedProjectDir = resolve(projectDir);
    if (baseBranch === 'ensem/work') {
      return 'current';
    }
    // 常见情况是基线已经在 ensem/work 里：先花一次 Git 调用确认，避免每条需求都多跑几次 rev-parse。
    const alreadyContained = await runGitRaw(resolvedProjectDir, [
      'merge-base', '--is-ancestor', `refs/heads/${baseBranch}`, 'refs/heads/ensem/work',
    ]);
    if (alreadyContained.ok) {
      return 'current';
    }
    const base = await runGitRaw(resolvedProjectDir, ['rev-parse', '--verify', `refs/heads/${baseBranch}`]);
    const work = await runGitRaw(resolvedProjectDir, ['rev-parse', '--verify', 'refs/heads/ensem/work']);
    if (!base.ok || !work.ok) {
      return 'missing';
    }
    // 项目目录正检出 ensem/work 时不动它：移动引用会让工作区看起来满是回滚。
    const head = await runGitRaw(resolvedProjectDir, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    if (head.ok && head.stdout.trim() === 'ensem/work') {
      return 'current';
    }
    const baseSha = base.stdout.trim();
    const workSha = work.stdout.trim();
    const tree = await runGitRaw(resolvedProjectDir, ['merge-tree', '--write-tree', workSha, baseSha]);
    if (!tree.ok) {
      throw new WorkspaceStateError(
        resolvedProjectDir,
        `ensem/work 与基线分支 ${baseBranch} 存在合并冲突；请先在项目目录解决冲突，再开始新需求。`,
      );
    }
    const treeSha = tree.stdout.trim().split('\n')[0]!;
    const commit = await runGit(resolvedProjectDir, [
      'commit-tree', treeSha, '-p', workSha, '-p', baseSha,
      '-m', `chore(ensem): sync ${baseBranch} into ensem/work`,
    ]);
    await runGit(resolvedProjectDir, ['update-ref', 'refs/heads/ensem/work', commit.trim(), workSha]);
    return 'synced';
  }

  async createWorkspace(
    projectDir: string,
    requirementId: string,
    opts?: { projectId?: string; reset?: boolean; draftReset?: 'require_clean' | 'allow' },
  ): Promise<Workspace> {
    const resolvedProjectDir = resolve(projectDir);
    const projectCommonDir = realpathSync(
      await runGit(resolvedProjectDir, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
    );
    const workCheck = await runGitRaw(resolvedProjectDir, [
      'rev-parse',
      '--verify',
      'refs/heads/ensem/work',
    ]);
    if (!workCheck.ok) {
      const headSha = await runGit(resolvedProjectDir, ['rev-parse', 'HEAD']);
      await runGit(resolvedProjectDir, ['update-ref', 'refs/heads/ensem/work', headSha]);
    }

    const projectKey = opts?.projectId ?? basename(resolvedProjectDir);
    const wsPath = await this.#workspacePath(resolvedProjectDir, projectKey, requirementId);
    const branch = `ensem/${requirementId}`;
    const bridgeCandidates = collectBridgeCandidates(resolvedProjectDir);

    if (existsSync(wsPath)) {
      const preCheckWs: Workspace = {
        projectId: projectKey,
        requirementId,
        projectDir: resolvedProjectDir,
        path: wsPath,
        branch,
        bridgedFiles: [],
        gitCommonDir: projectCommonDir,
      };
      await this.#assertRegistered(preCheckWs);
      const existingGitDir = realpathSync(await runGit(wsPath, ['rev-parse', '--absolute-git-dir']));
      const marker = readBridgeMarker(join(existingGitDir, 'ensem-workspace.json'));
      const recordedBridges = Object.keys(marker.bridgeHashes ?? {});
      preCheckWs.bridgedFiles = marker.bridgeManifestVersion === 1
        ? recordedBridges
        : [...new Set([...bridgeCandidates, ...recordedBridges])];

      const validCheck = await runGitRaw(wsPath, ['rev-parse', '--is-inside-work-tree']);
      const curBranch = await runGitRaw(wsPath, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
      if (validCheck.ok && curBranch.ok && curBranch.stdout.trim() === branch) {
        if (opts?.reset) {
          const requireClean = opts.draftReset === 'require_clean' ||
            (opts.draftReset === undefined && wsPath !== this.#currentPath(projectKey, requirementId));
          const draftChanges = requireClean && await this.hasUncommittedChanges(preCheckWs);
          await assertBridgesUnchanged(preCheckWs, existingGitDir);
          if (draftChanges) throw new WorkspaceRetentionError(wsPath, 'draft_changes');
          await runGit(resolvedProjectDir, ['worktree', 'remove', '--force', wsPath]);
        } else {
          const bridgedFiles = await bridgeWithMarker(preCheckWs, bridgeCandidates, join(existingGitDir, 'ensem-workspace.json'));
          return {
            ...preCheckWs,
            bridgedFiles,
            gitDir: existingGitDir,
          };
        }
      } else {
        const stateDesc = !validCheck.ok
          ? 'not a valid git worktree'
          : !curBranch.ok
            ? 'detached HEAD'
            : `branch "${curBranch.stdout.trim()}" (expected "${branch}")`;
        throw new WorkspaceStateError(
          wsPath,
          `Existing worktree at ${wsPath} is in ${stateDesc}; preserved untouched to protect human drafts.`,
        );
      }
    }

    await runGitRaw(resolvedProjectDir, ['worktree', 'prune']);
    await mkdir(dirname(wsPath), { recursive: true });

    await runGit(resolvedProjectDir, ['worktree', 'add', '-q', '-B', branch, wsPath, 'ensem/work']);
    const wsGitDir = realpathSync(
      await runGit(wsPath, ['rev-parse', '--path-format=absolute', '--git-dir']),
    );
    await writeFile(join(wsGitDir, 'ensem-workspace.json'), JSON.stringify({ projectKey, requirementId, bridgeManifestVersion: 1 }));
    const workspace: Workspace = {
      projectId: projectKey,
      requirementId,
      projectDir: resolvedProjectDir,
      path: wsPath,
      branch,
      bridgedFiles: [],
      gitDir: wsGitDir,
      gitCommonDir: projectCommonDir,
    };
    workspace.bridgedFiles = await bridgeWithMarker(workspace, bridgeCandidates, join(wsGitDir, 'ensem-workspace.json'));
    return workspace;
  }

  async hasUncommittedChanges(ws: Workspace): Promise<boolean> {
    assertWorktreeIntegrity(ws);
    const statusRes = await runGitRaw(ws.path, ['status', '--porcelain=v1', '-z', '-uall']);
    if (!statusRes.ok) {
      throw new Error(`git status failed (${statusRes.code}): ${statusRes.stderr.trim()}`);
    }
    return hasNonBridgeStatusEntries(statusRes.stdout, new Set(ws.bridgedFiles));
  }

  async #commitWorktreeIfDirty(ws: Workspace): Promise<void> {
    assertWorktreeIntegrity(ws);
    if (!(await this.hasUncommittedChanges(ws))) return;

    await runGit(ws.path, ['add', '-A']);
    for (const bridged of ws.bridgedFiles) {
      await runGitRaw(ws.path, ['reset', '-q', 'HEAD', '--', bridged]);
    }
    const stagedDiff = await runGitRaw(ws.path, [
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--cached',
      '--quiet',
    ]);
    if (!stagedDiff.ok) {
      await runGit(ws.path, [
        'commit',
        '--no-verify',
        '-q',
        '-m',
        `feat(ensem): changes for ${ws.requirementId}`,
      ]);
    }
  }

  async prepareCandidate(ws: Workspace, integrateWork?: boolean): Promise<CandidateSnapshot> {
    assertWorktreeIntegrity(ws);
    await this.#commitWorktreeIfDirty(ws);
    const baseSha = await runGit(ws.projectDir, ['rev-parse', 'refs/heads/ensem/work']);
    let headSha = await runGit(ws.path, ['rev-parse', 'HEAD']);
    if (integrateWork && !(await runGitRaw(ws.path, ['merge-base', '--is-ancestor', baseSha, headSha])).ok) {
      const tree = await runGitRaw(ws.path, ['merge-tree', '--write-tree', headSha, baseSha]);
      if (!tree.ok) throw new WorkspaceStateError(ws.path, 'Resolve the conflict with ensem/work in the task worktree');
      const integrated = await runGit(ws.path, [
        'commit-tree',
        tree.stdout.trim().split('\n')[0]!,
        '-p',
        headSha,
        '-p',
        baseSha,
        '-m',
        'Integrate current ensem/work for validation',
      ]);
      await runGit(ws.path, ['merge', '--ff-only', integrated]);
      headSha = integrated;
    }
    const diff = await runGit(ws.path, ['diff', '--no-ext-diff', '--no-textconv', `${baseSha}..${headSha}`]);
    const pkgPaths = extractChangedPackageJsonPaths(diff);
    let changedManifests: Record<string, ManifestRevisionPair> | undefined;
    if (pkgPaths.length > 0) {
      changedManifests = {};
      for (const relPath of pkgPaths) {
        const [beforeRes, afterRes] = await Promise.all([
          runGitRaw(ws.path, ['cat-file', '-p', `${baseSha}:${relPath}`]),
          runGitRaw(ws.path, ['cat-file', '-p', `${headSha}:${relPath}`]),
        ]);
        if (beforeRes.ok || afterRes.ok) {
          changedManifests[relPath] = {
            ...(beforeRes.ok ? { before: beforeRes.stdout } : {}),
            ...(afterRes.ok ? { after: afterRes.stdout } : {}),
          };
        }
      }
    }
    return {
      baseSha,
      headSha,
      diff,
      ...(changedManifests !== undefined ? { changedManifests } : {}),
    };
  }

  async diffOf(ws: Workspace, opts?: { readOnly?: boolean }): Promise<string> {
    if (opts?.readOnly) {
      assertWorktreeIntegrity(ws);
      const gitDir = realpathSync(await runGit(ws.path, ['rev-parse', '--absolute-git-dir']));
      const marker = readBridgeMarker(join(gitDir, 'ensem-workspace.json'));
      const bridges = new Set([...ws.bridgedFiles, ...Object.keys(marker.bridgeHashes ?? {})]);
      return runGit(ws.path, ['diff', '--no-ext-diff', '--no-textconv', 'refs/heads/ensem/work', '--', '.', ...[...bridges].map(path => `:(exclude,literal)${path}`)], { GIT_OPTIONAL_LOCKS: '0' });
    }
    const cand = await this.prepareCandidate(ws);
    return cand.diff;
  }

  async headOf(ws: Workspace, ref: 'HEAD' | 'refs/heads/ensem/work' = 'HEAD'): Promise<string> {
    assertWorktreeIntegrity(ws);
    return runGit(ws.path, ['rev-parse', ref]);
  }

  async isMergedIntoWork(
    projectDir: string,
    commitSha: string,
    requirementId?: string,
  ): Promise<boolean> {
    const resolvedProjectDir = resolve(projectDir);
    const workRes = await runGitRaw(resolvedProjectDir, [
      'rev-parse',
      '--verify',
      'refs/heads/ensem/work',
    ]);
    if (!workRes.ok) return false;
    const workSha = workRes.stdout.trim();

    if (requirementId !== undefined) {
      const markerRes = await runGitRaw(resolvedProjectDir, [
        'rev-parse',
        '--verify',
        approvedRefName(requirementId),
      ]);
      if (!markerRes.ok || markerRes.stdout.trim() !== commitSha) {
        return false;
      }
      const anc = await runGitRaw(resolvedProjectDir, [
        'merge-base',
        '--is-ancestor',
        commitSha,
        'refs/heads/ensem/work',
      ]);
      return anc.ok;
    }

    if (workSha === commitSha) {
      const mergedMarker = await runGitRaw(resolvedProjectDir, [
        'for-each-ref',
        '--format=%(objectname)',
        'refs/ensem/approved/',
      ]);
      return (
        mergedMarker.ok &&
        mergedMarker.stdout
          .split('\n')
          .map((s) => s.trim())
          .includes(commitSha)
      );
    }

    const anc = await runGitRaw(resolvedProjectDir, [
      'merge-base',
      '--is-ancestor',
      commitSha,
      'refs/heads/ensem/work',
    ]);
    return anc.ok;
  }

  async mergeWorkspace(ws: Workspace, expectedHead?: string, options?: MergeOptions): Promise<MergeResult> {
    assertWorktreeIntegrity(ws);
    let targetCommit: string;

    if (expectedHead !== undefined) {
      if (await this.hasUncommittedChanges(ws)) {
        return { merged: false, conflict: true, dirtyAfterApproval: true };
      }
      const currentHead = await runGit(ws.path, ['rev-parse', 'HEAD']);
      if (currentHead !== expectedHead) {
        return { merged: false, conflict: true, dirtyAfterApproval: true };
      }
      targetCommit = expectedHead;
    } else {
      await this.#commitWorktreeIfDirty(ws);
      targetCommit = await runGit(ws.path, ['rev-parse', 'HEAD']);
    }

    const reqRef = approvedRefName(ws.requirementId);
    const workHead = await runGit(ws.projectDir, ['rev-parse', 'refs/heads/ensem/work']);
    if (options && options.expectedBase !== workHead) {
      return { merged: false, conflict: false, baseChanged: true };
    }
    let workCommit = workHead;
    if (!(await runGitRaw(ws.projectDir, ['merge-base', '--is-ancestor', targetCommit, workHead])).ok) {
      const tree = await runGitRaw(ws.projectDir, ['merge-tree', '--write-tree', workHead, targetCommit]);
      if (!tree.ok) return { merged: false, conflict: true };
      const treeSha = tree.stdout.trim().split('\n')[0]!;
      workCommit = await runGit(ws.projectDir, [
        'commit-tree',
        treeSha,
        '-p',
        workHead,
        '-p',
        targetCommit,
        '-m',
        `Merge ${ws.branch} into ensem/work`,
      ]);
    }
    if (options && workCommit !== targetCommit) {
      const trees = await runGit(ws.projectDir, ['rev-parse', `${workCommit}^{tree}`, `${targetCommit}^{tree}`]);
      const [publishedTree, reviewedTree] = trees.split('\n');
      if (publishedTree !== reviewedTree) return { merged: false, conflict: false, baseChanged: true };
    }
    let attempted = false;
    const publishArgs = await internalGitArgs(ws.projectDir, ['update-ref', '--stdin']);
    const updateRefs = (): boolean => {
      attempted = true;
      const action =
        workHead === workCommit
          ? 'verify refs/heads/ensem/work ' + workHead
          : 'update refs/heads/ensem/work ' + workCommit + ' ' + workHead;
      return runGitUpdateRefStdinSync(
        ws.projectDir,
        publishArgs,
        [action, 'update ' + reqRef + ' ' + targetCommit, ''].join('\n'),
      );
    };
    const published = await (options ? options.publish(updateRefs) : updateRefs());
    if (!published) {
      if (!attempted) return { merged: false, conflict: false, paused: true };
      const moved = (await runGit(ws.projectDir, ['rev-parse', 'refs/heads/ensem/work'])) !== workHead;
      return { merged: false, conflict: !moved, baseChanged: moved };
    }
    return { merged: true, conflict: false, workCommit };
  }

  async discardWorkspace(ws: Workspace, onlyIfAtSha?: string, requireMerged = onlyIfAtSha !== undefined): Promise<void> {
    let gitDir: string | undefined;
    let retainDraft = false;
    if (existsSync(ws.path)) {
      const commonDir = realpathSync(await runGit(ws.projectDir, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
      await this.#assertRegistered({ ...ws, gitCommonDir: commonDir });
      gitDir = realpathSync(await runGit(ws.path, ['rev-parse', '--absolute-git-dir']));
      if (requireMerged) {
        const marker = readBridgeMarker(join(gitDir, 'ensem-workspace.json'));
        const paths = Object.keys(marker.bridgeHashes ?? {});
        const bridgedFiles = marker.bridgeManifestVersion === 1 ? paths : [...new Set([...ws.bridgedFiles, ...paths])];
        retainDraft = await this.hasUncommittedChanges({ ...ws, bridgedFiles }).catch(() => true);
        if (onlyIfAtSha !== undefined) {
          const head = await runGitRaw(ws.path, ['rev-parse', 'HEAD']);
          retainDraft ||= !head.ok || head.stdout.trim() !== onlyIfAtSha;
        }
      }
    }
    const branchRef = `refs/heads/${ws.branch}`;
    const workRef = 'refs/heads/ensem/work';
    const [branchResult, workResult] = await Promise.all([
      runGitRaw(ws.projectDir, ['rev-parse', '--verify', branchRef]),
      runGitRaw(ws.projectDir, ['rev-parse', '--verify', workRef]),
    ]);
    const branchTip = branchResult.ok ? branchResult.stdout.trim() : undefined;
    const workTip = workResult.ok ? workResult.stdout.trim() : undefined;
    const merged = branchTip && workTip && (await runGitRaw(ws.projectDir, ['merge-base', '--is-ancestor', branchTip, workTip])).ok;
    if (gitDir) await assertBridgesUnchanged(ws, gitDir);
    if (requireMerged && (retainDraft || !merged || (onlyIfAtSha !== undefined && branchTip !== onlyIfAtSha))) return;
    if (gitDir) await runGit(ws.projectDir, ['worktree', 'remove', '--force', ws.path]);
    await runGitRaw(ws.projectDir, ['worktree', 'prune']);
    if (merged && branchTip) {
      const worktrees = await registeredWorktrees(ws.projectDir);
      if (!worktrees.some(worktree => worktree.branch === branchRef)) {
        const args = await internalGitArgs(ws.projectDir, ['update-ref', '--stdin']);
        runGitUpdateRefStdinSync(ws.projectDir, args, [`verify ${workRef} ${workTip}`, `delete ${branchRef} ${branchTip}`, ''].join('\n'));
      }
    }
  }

  async cleanupMergedWorkspace(
    projectDir: string,
    requirementId: string,
    opts?: { projectId?: string; onlyIfAtSha?: string },
  ): Promise<void> {
    const resolvedProjectDir = resolve(projectDir);
    const projectKey = opts?.projectId ?? basename(resolvedProjectDir);
    const wsPath = await this.#workspacePath(resolvedProjectDir, projectKey, requirementId);
    const branch = `ensem/${requirementId}`;
    await this.discardWorkspace({
      projectId: projectKey,
      requirementId,
      projectDir: resolvedProjectDir,
      path: wsPath,
      branch,
      bridgedFiles: collectBridgeCandidates(resolvedProjectDir),
    }, opts?.onlyIfAtSha, true);
  }

  async listWorkBranchNames(projectDir: string): Promise<string[]> {
    const output = await runGit(projectDir, ['for-each-ref', '--format=%(refname:strip=2)', 'refs/heads/ensem/']);
    return output.split('\n').filter(branch => branch.startsWith('ensem/') && branch !== 'ensem/work');
  }

  assertWorktreeIntegrity(ws: Workspace): void {
    assertWorktreeIntegrity(ws);
  }

  async resolveWorkspace(
    projectDir: string,
    requirementId: string,
    opts?: { projectId?: string },
  ): Promise<WorkspaceResolution> {
    const resolvedProjectDir = resolve(projectDir);
    if (!existsSync(resolvedProjectDir)) {
      return {
        ok: false,
        reason: 'ownership_mismatch',
        message: `Project directory does not exist: ${resolvedProjectDir}`,
      };
    }
    const realProjectDir = realpathSync(resolvedProjectDir);
    const commonRes = await runGitRaw(realProjectDir, [
      'rev-parse',
      '--path-format=absolute',
      '--git-common-dir',
    ]);
    if (!commonRes.ok) {
      return {
        ok: false,
        reason: 'ownership_mismatch',
        message: `Project directory is not a Git repository: ${realProjectDir}`,
      };
    }
    const projectCommonDir = realpathSync(commonRes.stdout.trim());
    const projectKey = opts?.projectId ?? basename(resolvedProjectDir);
    const branch = `ensem/${requirementId}`;

    let candidatePath: string;
    try {
      candidatePath = await this.#workspacePath(resolvedProjectDir, projectKey, requirementId);
    } catch (err) {
      return {
        ok: false,
        reason: 'ownership_mismatch',
        message: err instanceof Error ? err.message : String(err),
      };
    }

    if (!existsSync(candidatePath)) {
      return {
        ok: false,
        reason: 'worktree_missing',
        message: `Worktree does not exist for requirement "${requirementId}".`,
      };
    }

    try {
      const realWsPath = realpathSync(candidatePath);
      if (realWsPath === realProjectDir || realProjectDir.startsWith(realWsPath + sep)) {
        return {
          ok: false,
          reason: 'ownership_mismatch',
          message: 'Worktree path aliases or contains the project directory.',
        };
      }
      await this.#assertRegistered({
        projectId: projectKey,
        requirementId,
        projectDir: realProjectDir,
        path: realWsPath,
        branch,
        bridgedFiles: [],
        gitCommonDir: projectCommonDir,
      });
      const curBranch = await runGitRaw(realWsPath, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
      if (!curBranch.ok || curBranch.stdout.trim() !== branch) {
        return {
          ok: false,
          reason: 'ownership_mismatch',
          message: `Worktree HEAD branch does not match "${branch}".`,
        };
      }
      const admin = realpathSync(await runGit(realWsPath, ['rev-parse', '--absolute-git-dir']));
      if (dirname(admin) !== join(projectCommonDir, 'worktrees')) {
        return {
          ok: false,
          reason: 'ownership_mismatch',
          message: 'Worktree Git admin directory does not belong to the project repository.',
        };
      }
      const marker = join(admin, 'ensem-workspace.json');
      if (existsSync(marker)) {
        const owner = JSON.parse(readFileSync(marker, 'utf8')) as {
          projectKey?: unknown;
          requirementId?: unknown;
        };
        if (owner.projectKey !== projectKey || owner.requirementId !== requirementId) {
          return {
            ok: false,
            reason: 'ownership_mismatch',
            message: 'Worktree ownership marker does not match project and requirement.',
          };
        }
      } else {
        const current = this.#currentPath(projectKey, requirementId);
        const legacy =
          this.#legacyWorktreesRoot &&
          join(
            this.#legacyWorktreesRoot,
            sanitizeSegment(projectKey),
            sanitizeSegment(requirementId),
          );
        const inKnownLegacySlot =
          (legacy !== undefined && existsSync(legacy) && realpathSync(legacy) === realWsPath) ||
          (existsSync(current) && realpathSync(current) === realWsPath);
        if (!inKnownLegacySlot || basename(admin) !== sanitizeSegment(requirementId)) {
          return {
            ok: false,
            reason: 'ownership_mismatch',
            message: 'Missing worktree ownership marker.',
          };
        }
      }
      return { ok: true, path: realWsPath, branch, projectDir: realProjectDir };
    } catch (err) {
      return {
        ok: false,
        reason: 'ownership_mismatch',
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async inspectWorkspaceDraft(
    projectDir: string,
    requirementId: string,
    opts: { projectId: string },
  ): Promise<WorkspaceDraftInspection> {
    const workspace = await this.resolveWorkspace(projectDir, requirementId, opts);
    if (!workspace.ok) {
      return { state: workspace.reason === 'worktree_missing' ? 'missing' : 'unverified' };
    }
    const { path } = workspace;
    const [status, commits] = await Promise.all([
      runGitRaw(path, ['status', '--porcelain=v1', '-z', '-uall']),
      runGitRaw(path, ['merge-base', '--is-ancestor', 'HEAD', 'refs/heads/ensem/work']),
    ]);
    if (!status.ok || (commits.code !== 0 && commits.code !== 1)) return { path, state: 'unverified' };
    return { path, state: status.stdout || commits.code === 1 ? 'draft' : 'clean' };
  }

  captureSnapshot(projectDir: string): Promise<Snapshot> {
    return captureSnapshot(projectDir);
  }

  findEscapes(
    ws: Workspace,
    before?: Snapshot,
    candidate?: Pick<CandidateSnapshot, 'baseSha' | 'headSha'>,
  ): Promise<string[]> {
    return findEscapes(ws, before, candidate);
  }

  readWorkHead(projectDir: string): Promise<string | undefined> {
    return readWorkBranchHead(projectDir);
  }

  prepareDelivery(projectDir: string, explicitTarget?: string, signal?: AbortSignal): Promise<WorkspaceDeliveryPrep> {
    return prepareDeliveryForProject(projectDir, explicitTarget, signal);
  }

  recoverDeliveryWorktrees(projectDir: string, dataDir: string): Promise<void> {
    return recoverDeliveryWorktrees(projectDir, this.#worktreesRoot, dataDir);
  }

  deliver(
    projectDir: string,
    target: string,
    expectedWorkSha?: string,
    options?: DeliveryOptions,
  ): Promise<WorkspaceDeliverResult> {
    return deliverWorkToBranch(projectDir, target, expectedWorkSha, options, this.#worktreesRoot);
  }

  commitFilesToWorkBranch(
    projectDir: string,
    files: readonly WorkBranchFile[],
    message: string,
    opts: CommitFilesToWorkBranchOptions,
  ): Promise<CommitFilesToWorkBranchResult> {
    return commitFilesToWorkBranchImpl(projectDir, files, message, opts);
  }
}
