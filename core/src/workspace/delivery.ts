import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import type { ProjectConfig } from '@ensem/shared';
import { bridgeMissingFiles, collectBridgeCandidates } from './bridge.ts';
import { runGate } from './gate.ts';
import { publishDeliveryCandidate, recoverDeliveryCheckout } from './publish-delivery.ts';
import { assertWorktreeIntegrity, defaultWorktreesRoot, expectGitExit, GitCommandError, registeredWorktrees, runGit, runGitRaw } from './git-exec.ts';
import type {
  DeliveryOptions,
  GitExecOptions,
  GitExecResult,
  WorkspaceDeliverResult,
  WorkspaceDeliveryPrep,
} from './git-exec.ts';

const ABORTED = { merged: false, conflict: false, aborted: true } as const;

function checkedGit(dir: string, args: string[], opts: GitExecOptions, ...allowedCodes: number[]) {
  return runGitRaw(dir, args, undefined, opts).then(result => expectGitExit(args, result, ...allowedCodes));
}

function hasValidGitIdent(res: GitExecResult): boolean {
  if (!res.ok) return false;
  const match = /^(.*?)\s+<([^<>]*)>\s+\d+\s+[+-]\d{4}$/.exec(res.stdout.trim());
  return Boolean(match?.[1]?.trim() && match?.[2]?.trim());
}

async function resolveDeliverIdentityEnv(projectDir: string, opts: GitExecOptions): Promise<Record<string, string>> {
  const identity = { ...opts, preserveUserIdentity: true };
  const [authorIdent, committerIdent] = await Promise.all([
    runGitRaw(projectDir, ['var', 'GIT_AUTHOR_IDENT'], undefined, identity),
    runGitRaw(projectDir, ['var', 'GIT_COMMITTER_IDENT'], undefined, identity),
  ]);
  if (authorIdent.failure) expectGitExit(['var', 'GIT_AUTHOR_IDENT'], authorIdent);
  if (committerIdent.failure) expectGitExit(['var', 'GIT_COMMITTER_IDENT'], committerIdent);

  const needAuthor = !hasValidGitIdent(authorIdent);
  const needCommitter = !hasValidGitIdent(committerIdent);
  if (!needAuthor && !needCommitter) return {};

  const readNonEmptyConfig = async (key: string): Promise<string | undefined> => {
    const res = await checkedGit(projectDir, ['config', '--get', key], identity, 1);
    const val = res.ok ? res.stdout.trim() : '';
    return val || undefined;
  };

  const [userName, userEmail] = await Promise.all([
    readNonEmptyConfig('user.name'),
    readNonEmptyConfig('user.email'),
  ]);

  const env: Record<string, string> = {};
  if (needAuthor) {
    env.GIT_AUTHOR_NAME =
      process.env.GIT_AUTHOR_NAME?.trim() ||
      (await readNonEmptyConfig('author.name')) ||
      userName ||
      'Ensem';
    env.GIT_AUTHOR_EMAIL =
      process.env.GIT_AUTHOR_EMAIL?.trim() ||
      (await readNonEmptyConfig('author.email')) ||
      userEmail ||
      'ensem@local';
  }
  if (needCommitter) {
    env.GIT_COMMITTER_NAME =
      process.env.GIT_COMMITTER_NAME?.trim() ||
      (await readNonEmptyConfig('committer.name')) ||
      userName ||
      'Ensem';
    env.GIT_COMMITTER_EMAIL =
      process.env.GIT_COMMITTER_EMAIL?.trim() ||
      (await readNonEmptyConfig('committer.email')) ||
      userEmail ||
      'ensem@local';
  }
  return env;
}

export async function readWorkBranchHead(projectDir: string): Promise<string | undefined> {
  const work = await runGitRaw(projectDir, ['rev-parse', '--verify', 'refs/heads/ensem/work']);
  return work.ok ? work.stdout.trim() : undefined;
}

export async function prepareDeliveryForProject(
  projectDir: string,
  explicitTarget?: string,
  signal?: AbortSignal,
): Promise<WorkspaceDeliveryPrep> {
  const opts = signal ? { signal } : {};
  signal?.throwIfAborted();
  let targetBranch = explicitTarget?.trim();
  if (!targetBranch) {
    const head = await checkedGit(projectDir, ['symbolic-ref', '--quiet', '--short', 'HEAD'], opts, 1);
    if (!head.ok) throw new Error('Cannot choose a delivery target from detached HEAD. Check out the target branch or specify it explicitly.');
    targetBranch = head.stdout.trim();
  }
  const work = await checkedGit(projectDir, ['rev-parse', '--quiet', '--verify', 'refs/heads/ensem/work'], opts, 1);
  if (!work.ok) return { status: 'no_work_branch', targetBranch };
  const workSha = work.stdout.trim();
  const targetRef = 'refs/heads/' + targetBranch;
  if (!(await checkedGit(projectDir, ['check-ref-format', targetRef], opts, 1)).ok) {
    return { status: 'target_branch_not_found', targetBranch, workSha };
  }
  const target = await checkedGit(projectDir, ['rev-parse', '--quiet', '--verify', targetRef], opts, 1);
  if (!target.ok) return { status: 'target_branch_not_found', targetBranch, workSha };
  const targetSha = target.stdout.trim();
  // ensem/work 已经是目标分支的祖先时没有任何要交付的内容；继续走审批只会生成空单。
  const contained = await checkedGit(projectDir, ['merge-base', '--is-ancestor', workSha, targetSha], opts, 1);
  if (contained.ok) return { status: 'already_integrated', targetBranch, workSha, targetSha };
  const merge = await checkedGit(projectDir, ['merge-tree', '--write-tree', targetSha, workSha], opts, 1);
  if (!merge.ok) return { status: 'conflict_or_moved', targetBranch, workSha };
  const treeSha = merge.stdout.split('\n')[0]!.trim();
  return { status: 'ready', targetBranch, workSha, targetSha, treeSha };
}

function deliveryLockReason(dataDir?: string): string {
  return 'Ensem delivery ' + (dataDir ? realpathSync(dataDir) : 'ephemeral');
}

// The daemon owns its data directory lock before startup recovery. Other
// daemon instances may operate on the same project and shared worktree root.
export async function recoverDeliveryWorktrees(projectDir: string, root: string, dataDir: string): Promise<void> {
  if (!existsSync(projectDir)) return;
  const failures: string[] = [];
  try { await recoverDeliveryCheckout(projectDir, dataDir); }
  catch (error) { failures.push(String(error)); }
  if (existsSync(root)) {
    const directory = realpathSync(root);
    const reason = deliveryLockReason(dataDir);
    for (const entry of await registeredWorktrees(projectDir)) {
      if (entry.detached && entry.lockReason === reason && dirname(entry.path) === directory &&
          /^delivery-[A-Za-z0-9]{6}$/.test(basename(entry.path))) {
        try {
          if (entry.path !== entry.registeredPath || lstatSync(entry.path, { throwIfNoEntry: false })?.isSymbolicLink()) {
            throw new Error('Delivery worktree path changed: ' + entry.registeredPath);
          }
          await runGit(projectDir, ['worktree', 'remove', '--force', '--force', entry.registeredPath]);
        } catch (error) {
          failures.push(String(error));
        }
      }
    }
  }
  if (failures.length) throw new Error(failures.join('\n'));
}

async function verifyDeliveryGate(
  projectDir: string,
  worktreesRoot: string,
  commitSha: string,
  config: ProjectConfig,
  options: DeliveryOptions,
): Promise<{ failure?: string; aborted?: true }> {
  if (!config.setupCommand?.trim() && !config.checkCommand?.trim()) return {};
  const gitOptions = options.signal ? { signal: options.signal } : {};
  const reason = deliveryLockReason(options.dataDir);
  await mkdir(worktreesRoot, { recursive: true });
  const path = await mkdtemp(join(realpathSync(worktreesRoot), 'delivery-'));
  let registered = false;
  let failure: string | undefined;
  let aborted = false;
  let cleanupError: { cause: unknown } | undefined;
  try {
    await runGit(projectDir, ['worktree', 'add', '--quiet', '--detach', '--lock', '--reason', reason, path, commitSha], undefined, gitOptions);
    registered = true;
    const ws = {
      projectDir, path,
      gitDir: await runGit(path, ['rev-parse', '--absolute-git-dir'], undefined, gitOptions),
      gitCommonDir: await runGit(projectDir, ['rev-parse', '--path-format=absolute', '--git-common-dir'], undefined, gitOptions),
    };
    const bridgedFiles = config.allowGateNetwork ? []
      : await bridgeMissingFiles(projectDir, path, collectBridgeCandidates(projectDir), undefined, gitOptions);
    const gate = await runGate({ ...ws, bridgedFiles }, config, undefined, {
      supervise: true,
      ...(options.signal && { signal: options.signal }),
      ...(options.dataDir && { dataDir: options.dataDir }),
      ...(options.registerWorkspaceProcess && { registerWorkspaceProcess: options.registerWorkspaceProcess }),
    });
    if (gate.aborted) {
      aborted = true;
    } else if (!gate.ok) {
      failure = gate.log || 'Delivery gate exited unsuccessfully.';
    } else {
      assertWorktreeIntegrity(ws);
      const clean = await checkedGit(path, ['diff', '--quiet', '--no-ext-diff', '--no-textconv', commitSha, '--'], gitOptions, 1);
      if (!clean.ok) failure = 'Delivery gate modified tracked files or their contents could not be verified.';
    }
  } catch (error) {
    if (options.signal?.aborted || (error instanceof GitCommandError && error.result.failure === 'aborted')) aborted = true;
    else failure = String(error);
  } finally {
    try {
      const entry = (await registeredWorktrees(projectDir)).find(entry => entry.registeredPath === path);
      if (entry?.detached && entry.lockReason === reason && entry.path === path) {
        await runGit(projectDir, ['worktree', 'remove', '--force', '--force', path]);
      } else if (!registered && !entry) {
        await rm(path, { recursive: true, force: true });
      } else {
        cleanupError = { cause: new Error('Delivery worktree registration changed: ' + path) };
      }
    } catch (cause) {
      cleanupError = { cause };
    }
  }
  if (cleanupError) {
    if (aborted) throw new Error('Delivery canceled, but the delivery checkout could not be removed.', cleanupError);
    failure = [failure, 'Delivery worktree cleanup failed: ' + String(cleanupError.cause)].filter(Boolean).join('\n');
  }
  return { ...(failure === undefined ? {} : { failure }), ...(aborted ? { aborted: true } : {}) };
}

export async function deliverWorkToBranch(
  projectDir: string,
  target: string,
  expectedWorkSha?: string,
  options?: DeliveryOptions,
  worktreesRoot = defaultWorktreesRoot(),
): Promise<WorkspaceDeliverResult> {
  if (options?.signal?.aborted) return ABORTED;
  try {
    return await deliver(resolve(projectDir), target, expectedWorkSha, options, worktreesRoot);
  } catch (error) {
    if (error instanceof GitCommandError && error.result.failure === 'aborted') return ABORTED;
    if (options?.signal?.aborted && error === options.signal.reason) return ABORTED;
    throw error;
  }
}

async function deliver(
  dir: string, target: string, expectedWorkSha: string | undefined, options: DeliveryOptions | undefined, worktreesRoot: string,
): Promise<WorkspaceDeliverResult> {
  const gitOptions = options?.signal ? { signal: options.signal } : {};
  const prep = await prepareDeliveryForProject(dir, target, options?.signal);
  if (prep.status === 'target_branch_not_found') {
    return { merged: false, conflict: false, targetNotFound: true };
  }
  const integrated = prep.status === 'already_integrated';
  if (prep.status !== 'ready' && !integrated) {
    return { merged: false, conflict: true };
  }
  // 已经包含在目标分支里时没有新的结果树，用目标分支自身的树参与绑定校验与复检。
  const treeSha = integrated
    ? (await checkedGit(dir, ['rev-parse', `${prep.targetSha}^{tree}`], gitOptions, 1)).stdout.trim()
    : prep.treeSha;
  if ((expectedWorkSha !== undefined && prep.workSha !== expectedWorkSha) ||
      (options?.expectedTargetSha !== undefined && prep.targetSha !== options.expectedTargetSha) ||
      (options?.expectedTreeSha !== undefined && treeSha !== options.expectedTreeSha)) {
    return { merged: false, conflict: true };
  }
  const { targetBranch, targetSha, workSha } = prep;
  const contained = await checkedGit(dir, ['merge-base', '--is-ancestor', workSha, targetSha], gitOptions, 1);

  let candidateSha = targetSha;
  if (!contained.ok) {
    candidateSha = await runGit(dir, [
      'commit-tree', treeSha, '-p', targetSha, '-p', workSha, '-m', `Deliver ensem/work into ${targetBranch}`,
    ], await resolveDeliverIdentityEnv(dir, gitOptions), { ...gitOptions, preserveUserIdentity: true });
  }
  if (options?.config) {
    const gate = await verifyDeliveryGate(dir, worktreesRoot, candidateSha, options.config, options);
    if (gate.aborted) return ABORTED;
    if (gate.failure !== undefined) return { merged: false, conflict: false, gateFailure: gate.failure };
  }
  return publishDeliveryCandidate(dir, targetBranch, targetSha, workSha, candidateSha, options?.signal, options?.dataDir);
}
