import type { ProjectConfig } from '@ensem/shared';
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { defaultDataDir } from '../app-data.ts';
import { gitEnvironment, startGit } from './git-process.ts';
import type { GitFailure } from './git-process.ts';

export class NeedsConsentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NeedsConsentError';
  }
}

export class ProjectDirectoryError extends Error {}

export class WorkspaceStateError extends Error {
  readonly workspacePath: string;
  constructor(workspacePath: string, message: string) {
    super(message);
    this.name = 'WorkspaceStateError';
    this.workspacePath = workspacePath;
  }
}

export class WorkspaceRetentionError extends WorkspaceStateError {
  readonly kind: 'bridge_files_changed' | 'draft_changes';
  readonly relativePaths: readonly string[];
  constructor(workspacePath: string, kind: 'bridge_files_changed' | 'draft_changes', relativePaths: readonly string[] = []) {
    super(workspacePath, kind === 'draft_changes' ? 'Worktree has uncommitted draft changes.' : 'Worktree bridge files changed.');
    this.name = 'WorkspaceRetentionError';
    this.kind = kind;
    this.relativePaths = relativePaths;
  }
}

export function defaultWorktreesRoot(): string {
  return join(defaultDataDir(), 'worktrees');
}

export interface Workspace {
  projectId: string;
  requirementId: string;
  projectDir: string;
  path: string;
  branch: string;
  bridgedFiles: string[];
  gitDir?: string;
  gitCommonDir?: string;
}

export interface InitProjectResult {
  createdRepo: boolean;
  snapshotCommit?: string;
  snapshotConflict?: boolean;
}

export interface ManifestRevisionPair {
  readonly before?: string;
  readonly after?: string;
}

export interface CandidateSnapshot {
  baseSha: string;
  headSha: string;
  diff: string;
  changedManifests?: Readonly<Record<string, ManifestRevisionPair>>;
}

export interface MergeResult {
  merged: boolean;
  conflict: boolean;
  workCommit?: string;
  dirtyAfterApproval?: boolean;
  baseChanged?: boolean;
  paused?: boolean;
}

export interface MergeOptions {
  expectedBase: string;
  publish: (updateRefs: () => boolean) => boolean | Promise<boolean>;
}

export type WorkspaceDeliveryPrep =
  | { status: 'no_work_branch'; targetBranch: string }
  | { status: 'target_branch_not_found'; targetBranch: string; workSha: string }
  | { status: 'conflict_or_moved'; targetBranch: string; workSha: string }
  | { status: 'already_integrated'; targetBranch: string; workSha: string; targetSha: string }
  | { status: 'ready'; targetBranch: string; workSha: string; targetSha: string; treeSha: string };

export interface DeliveryOptions {
  signal?: AbortSignal;
  registerWorkspaceProcess?: (pgid: number) => void;
  expectedTargetSha?: string;
  expectedTreeSha?: string;
  config?: ProjectConfig;
  dataDir?: string;
}

export interface WorkspaceDeliverResult {
  merged: boolean;
  conflict: boolean;
  checkedOutAt?: string;
  targetNotFound?: boolean;
  gateFailure?: string;
  aborted?: true;
}

export const INTERNAL_GIT_OPTIONS = [
  '--no-optional-locks',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'commit.gpgsign=false',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'diff.mnemonicPrefix=false',
  '-c',
  'diff.noprefix=false',
  '-c',
  'diff.suppressBlankEmpty=false',
  '-c',
  'gc.auto=0',
  '-c',
  'maintenance.auto=false',
];

// Strictly read-only and pure object-DB commands that never write the index or refs (and thus never invoke any Git 2.54 hook, including post-index-change).
export const GIT_HOOKLESS_COMMANDS = new Set([
  'rev-parse',
  'rev-list',
  'cat-file',
  'hash-object',
  'merge-base',
  'for-each-ref',
  'status',
  'config',
  'diff',
  'diff-tree',
  'ls-tree',
  'commit-tree',
  'check-ref-format',
  'show-ref',
  'ls-files',
  'diff-files',
  'diff-index',
  'merge-tree',
  'var',
]);

export interface GitExecResult {
  ok: boolean;
  code: number;
  stdout: string;
  stderr: string;
  failure?: GitFailure;
}

export interface GitExecOptions {
  preserveUserIdentity?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** 写入子进程 stdin 的内容（如 `update-ref --stdin` 的事务脚本）。 */
  input?: string;
}

export class GitCommandError extends Error {
  readonly result: GitExecResult;

  constructor(args: readonly string[], result: GitExecResult) {
    super(`git ${args.join(' ')} failed (${result.code}): ${result.stderr.trim()}`);
    this.result = result;
  }
}

export function expectGitExit(args: readonly string[], result: GitExecResult, ...allowedCodes: number[]): GitExecResult {
  if (!result.ok && (result.failure || !allowedCodes.includes(result.code))) throw new GitCommandError(args, result);
  return result;
}

const MAX_GIT_OUTPUT_BYTES = 32 * 1024 * 1024;

export async function execGit(
  cwd: string,
  args: string[],
  extraEnv?: Record<string, string>,
  opts?: GitExecOptions,
): Promise<GitExecResult> {
  if (opts?.signal?.aborted) {
    return { ok: false, code: 128, stdout: '', stderr: 'Git operation canceled', failure: 'aborted' };
  }
  const { child, closed, stop } = startGit(cwd, args, gitEnvironment(extraEnv, opts?.preserveUserIdentity), opts);
  const capture = (stream: typeof child.stdout) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    stream.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_GIT_OUTPUT_BYTES) stop('output_limit');
      else chunks.push(chunk);
    });
    return () => Buffer.concat(chunks).toString('utf8');
  };
  const stdout = capture(child.stdout);
  const stderr = capture(child.stderr);
  child.stdin.end(opts?.input);
  const exit = await closed;
  return {
    ok: exit.code === 0 && !exit.failure, code: exit.code, stdout: stdout(),
    stderr: [exit.message, stderr()].filter(Boolean).join('\n'),
    ...(exit.failure ? { failure: exit.failure } : {}),
  };
}

export async function internalGitArgs(
  cwd: string,
  args: string[],
  extraEnv?: Record<string, string>,
  opts?: Omit<GitExecOptions, 'input'>,
): Promise<string[]> {
  if (GIT_HOOKLESS_COMMANDS.has(args[0]!)) return [...INTERNAL_GIT_OPTIONS, ...args];
  // Git 2.54 can register named hooks independently of core.hooksPath.
  const config = await execGit(
    cwd,
    [...INTERNAL_GIT_OPTIONS, 'config', '--includes', '--null', '--name-only', '--list'],
    extraEnv,
    opts,
  );
  if (!config.ok) throw new GitCommandError(['config', '--includes', '--list'], {
    ...config, code: 128, stderr: 'Cannot inspect Git hook configuration: ' + config.stderr.trim(),
  });
  const overrides = new Set<string>();
  for (const key of config.stdout.split('\0')) {
    if (key.startsWith('hook.') && key.endsWith('.event')) {
      overrides.add('--config-env=' + key.slice(0, -'.event'.length) + '.enabled=ENSEM_GIT_HOOK_ENABLED');
    }
  }
  return [...INTERNAL_GIT_OPTIONS, ...overrides, ...args];
}

export async function runGitRaw(
  cwd: string,
  args: string[],
  extraEnv?: Record<string, string>,
  opts?: GitExecOptions,
): Promise<GitExecResult> {
  try {
    const { input, ...setup } = opts ?? {};
    return await execGit(cwd, await internalGitArgs(cwd, args, extraEnv, setup), extraEnv, { ...setup, ...(input === undefined ? {} : { input }) });
  } catch (err) {
    if (err instanceof GitCommandError) return err.result;
    return { ok: false, code: 128, stdout: '', stderr: err instanceof Error ? err.message : String(err), failure: 'launch' };
  }
}

export async function runGit(
  cwd: string,
  args: string[],
  extraEnv?: Record<string, string>,
  opts?: GitExecOptions,
): Promise<string> {
  const res = expectGitExit(args, await runGitRaw(cwd, args, extraEnv, opts));
  return res.stdout.trim();
}

function pathEntryExists(target: string): boolean {
  try {
    lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

export async function resolveProjectRoot(dir: string): Promise<string> {
  const targetDir = resolve(dir);
  if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) {
    throw new ProjectDirectoryError(`Project directory does not exist: ${targetDir}`);
  }
  const realTarget = realpathSync(targetDir);
  const gitDir = await runGitRaw(realTarget, ['rev-parse', '--git-dir'], { LC_ALL: 'C' });
  if (gitDir.ok) {
    const top = await runGitRaw(realTarget, ['rev-parse', '--show-toplevel']);
    if (!top.ok) {
      throw new ProjectDirectoryError('Register the repository root of a working tree: ' + realTarget);
    }
    const root = realpathSync(top.stdout.replace(/\n$/, ''));
    if (realTarget !== root) {
      throw new ProjectDirectoryError('Register the repository root: ' + root);
    }
    return root;
  }
  if (!gitDir.stderr.includes('not a git repository (or any') || pathEntryExists(join(realTarget, '.git'))) {
    throw new ProjectDirectoryError(
      'Cannot resolve Git directory for ' + realTarget + ': ' + gitDir.stderr.trim(),
    );
  }
  return realTarget;
}

export function assertWorktreeIntegrity(ws: Pick<Workspace, 'path' | 'gitDir' | 'gitCommonDir'>): void {
  const dotGit = join(ws.path, '.git');
  let st;
  try {
    st = lstatSync(dotGit);
  } catch {
    throw new WorkspaceStateError(ws.path, `Worktree .git file is missing at ${dotGit}`);
  }
  if (!st.isFile()) {
    throw new WorkspaceStateError(
      ws.path,
      `Worktree .git at ${dotGit} must be a regular file (found symlink or directory)`,
    );
  }
  const content = readFileSync(dotGit, 'utf8');
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(content);
  if (!match?.[1]) {
    throw new WorkspaceStateError(ws.path, `Worktree .git at ${dotGit} has an invalid gitdir pointer`);
  }
  const rawTarget = isAbsolute(match[1]) ? match[1] : resolve(ws.path, match[1]);
  let resolvedTarget: string;
  try {
    resolvedTarget = realpathSync(rawTarget);
  } catch {
    throw new WorkspaceStateError(
      ws.path,
      `Worktree .git points to a non-existent gitdir: ${rawTarget}`,
    );
  }
  if (ws.gitDir) {
    let expectedGitDir: string;
    try {
      expectedGitDir = realpathSync(ws.gitDir);
    } catch {
      expectedGitDir = resolve(ws.gitDir);
    }
    if (resolvedTarget !== expectedGitDir) {
      throw new WorkspaceStateError(
        ws.path,
        `Worktree .git pointer was modified (expected ${expectedGitDir}, found ${resolvedTarget})`,
      );
    }
  } else {
    const wsReal = realpathSync(ws.path);
    if (resolvedTarget === wsReal || resolvedTarget.startsWith(wsReal + sep)) {
      throw new WorkspaceStateError(
        ws.path,
        `Worktree .git pointer must not point inside the worktree itself: ${resolvedTarget}`,
      );
    }
  }
  if (ws.gitCommonDir) {
    const commonReal = realpathSync(ws.gitCommonDir);
    if (!resolvedTarget.startsWith(commonReal + sep)) {
      throw new WorkspaceStateError(
        ws.path,
        `Worktree .git pointer escapes repository common dir ${commonReal}: ${resolvedTarget}`,
      );
    }
  }
}

const IN_PROGRESS_GIT_SENTINELS = [
  'MERGE_HEAD',
  'REBASE_HEAD',
  'rebase-merge',
  'rebase-apply',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
];

export async function hasInProgressGitOperation(repoDir: string, opts?: GitExecOptions): Promise<boolean> {
  const args = ['rev-parse', '--git-dir'];
  const gitDirRes = expectGitExit(args, await runGitRaw(repoDir, args, undefined, opts));
  const rawGitDir = gitDirRes.stdout.trim();
  const gitDir = isAbsolute(rawGitDir) ? rawGitDir : resolve(repoDir, rawGitDir);
  return IN_PROGRESS_GIT_SENTINELS.some((name) => existsSync(join(gitDir, name)));
}

export async function registeredWorktrees(projectDir: string, opts?: GitExecOptions) {
  const listing = await runGit(projectDir, ['worktree', 'list', '--porcelain', '-z'], undefined, opts);
  return listing.split('\0\0').flatMap(record => {
    const [entry, ...fields] = record.split('\0');
    if (!entry?.startsWith('worktree ')) return [];
    const path = entry.slice(9);
    return [{
      registeredPath: path,
      path: existsSync(path) ? realpathSync(path) : path,
      detached: fields.includes('detached'),
      lockReason: fields.find(field => field.startsWith('locked '))?.slice(7),
      branch: fields.find(field => field.startsWith('branch '))?.slice(7),
    }];
  });
}
