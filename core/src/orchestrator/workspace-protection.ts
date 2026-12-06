import { randomUUID } from 'node:crypto';
import { redactSecrets } from '@ensem/shared';
import type { InboxItem, Project, Requirement } from '@ensem/shared';
import type { Inbox } from '../inbox.ts';
import type { Store } from '../store/repos.ts';
import { WorkspaceRetentionError } from '../workspace/git.ts';
import type { Workspace, WorkspaceApi } from '../workspace/git.ts';
import { computeWriterRedoPatch } from './transitions.ts';

export interface WorktreeProtectionDeps {
  readonly store: Store;
  readonly inbox: Inbox;
  readonly workspace: WorkspaceApi;
}

type WorktreeNoticeReason = 'worktree_cleanup' | 'worktree_reset';

export function recordWorkspaceFailure(deps: WorktreeProtectionDeps, req: Requirement, type: string, error: unknown): void {
  deps.store.insertEvent({
    id: randomUUID(), projectId: req.projectId, requirementId: req.id, type,
    payload: { error: error instanceof Error ? error.message : String(error) },
  });
}

export function reportRetainedWorktree(
  deps: WorktreeProtectionDeps,
  req: Requirement,
  error: WorkspaceRetentionError,
  reason: WorktreeNoticeReason,
  ownerId?: string,
): void {
  const pending = deps.inbox.list(req.projectId, 'pending').some(
    item => item.requirementId === req.id && item.reason === reason,
  );
  if (pending) {
    if (ownerId) deps.store.releaseRequirementClaim(req.id, 'blocked', ownerId);
    return;
  }
  const operation = reason === 'worktree_cleanup' ? '合并后的回收' : '工作树重置';
  deps.inbox.emitEscalation({
    projectId: req.projectId, requirementId: req.id, from: 'system', reason,
    text: [
      `已暂停${operation}，保留工作树 ${error.workspacePath}。`,
      '以下桥接文件有改动或无法核对：',
      ...error.relativePaths.map(path => `- ${path}`),
      '请先保留所需修改，把工作树副本恢复为原件或移出工作树，再回复 retry 重新检查。',
    ].join('\n'),
  }, ownerId);
}

/** Once the filesystem guard passes, let the original workflow transition see an answered notice. */
export function answerRecheckedNotice(deps: WorktreeProtectionDeps, notice: InboxItem): void {
  if (deps.store.getInboxItem(notice.id)?.status === 'pending') deps.inbox.answer(notice.id, '系统已重新检查工作树。');
}

export function consumeWorktreeNotice(deps: WorktreeProtectionDeps, notice: InboxItem): void {
  if (!notice.projectId) return;
  answerRecheckedNotice(deps, notice);
  deps.store.consumeAnsweredInboxItems(notice.projectId, { itemId: notice.id });
}

export async function cleanupPublishedWorkspace(
  deps: WorktreeProtectionDeps,
  project: Project,
  req: Requirement,
  approvedHead: string,
  options: { workspace?: Workspace; notice?: InboxItem } = {},
): Promise<void> {
  if (deps.store.isRequirementActivelyClaimed(req.id)) return;
  const { notice, workspace } = options;
  try {
    if (workspace) await deps.workspace.discardWorkspace(workspace, approvedHead);
    else if (deps.workspace.cleanupMergedWorkspace) {
      await deps.workspace.cleanupMergedWorkspace(project.dir, req.id, { projectId: project.id, onlyIfAtSha: approvedHead });
    } else return;
    if (notice) consumeWorktreeNotice(deps, notice);
  } catch (err) {
    if (!(err instanceof WorkspaceRetentionError) || err.kind !== 'bridge_files_changed') {
      recordWorkspaceFailure(deps, req, 'workspace.cleanup_failed', err);
      return;
    }
    reportRetainedWorktree(deps, req, err, 'worktree_cleanup');
    if (notice?.status === 'answered') consumeWorktreeNotice(deps, notice);
  }
}

/** Recover the gap between recording a successful publication and starting worktree cleanup. */
export async function recoverPublishedWorktrees(deps: WorktreeProtectionDeps, project: Project): Promise<void> {
  if (!deps.workspace.listWorkBranchNames || !deps.workspace.cleanupMergedWorkspace) return;
  let branches: Set<string>;
  try {
    branches = new Set(await deps.workspace.listWorkBranchNames(project.dir));
  } catch (error) {
    deps.store.insertEvent({
      id: randomUUID(), projectId: project.id, type: 'workspace.cleanup_scan_failed',
      payload: { message: redactSecrets(String(error)) },
    });
    return;
  }
  if (branches.size === 0) return;

  const alreadyRechecked = new Set(deps.inbox.list(project.id)
    .filter(item => item.reason === 'worktree_cleanup' && item.consumedAt === undefined)
    .map(item => item.requirementId));
  for (const req of deps.store.listRequirements(project.id)) {
    if (req.merged && req.criticApprovedCommit && req.approvedCommit === req.criticApprovedCommit
        && branches.has(`ensem/${req.id}`) && !alreadyRechecked.has(req.id)) {
      await cleanupPublishedWorkspace(deps, project, req, req.criticApprovedCommit);
    }
  }
}

function requestWriterRedoApproval(
  deps: WorktreeProtectionDeps,
  req: Requirement,
  ownerId: string,
  path: string,
  notice?: InboxItem,
): void {
  if (!deps.store.ownsRequirementClaim(req.id, ownerId)) return;
  deps.inbox.createApproval({
    projectId: req.projectId, requirementId: req.id, from: 'system',
    reason: 'writer_redo_confirmation', expectedOwnerId: ownerId,
    text: `换手重做会丢弃「${req.title}」工作树中的现有草稿。是否批准重置？拒绝后接手写手会沿用当前工作树。`,
    context: `工作树：${path}`,
  });
  deps.store.releaseRequirementClaim(req.id, 'blocked', ownerId);
  if (notice) consumeWorktreeNotice(deps, notice);
}

export async function applyWriterRedo(
  deps: WorktreeProtectionDeps,
  project: Project,
  req: Requirement,
  ownerId: string,
  options: { online: boolean; workspacePath?: string; notice?: InboxItem },
): Promise<Workspace | undefined> {
  const redo = req.phasePayload.pendingWriterSwitch?.redo;
  if (!redo || redo.draftDecision === 'declined' || !deps.store.ownsRequirementClaim(req.id, ownerId)) return undefined;
  const approved = redo.draftDecision === 'approved';
  if (req.phasePayload.manualDraft && !approved) {
    if (!options.workspacePath) throw new Error('Manual draft confirmation requires a verified worktree path');
    requestWriterRedoApproval(deps, req, ownerId, options.workspacePath, options.notice);
    return undefined;
  }

  let ws: Workspace;
  try {
    ws = await deps.workspace.createWorkspace(project.dir, req.id, {
      projectId: project.id, reset: true, draftReset: approved ? 'allow' : 'require_clean',
    });
  } catch (err) {
    if (!(err instanceof WorkspaceRetentionError)) throw err;
    if (err.kind === 'draft_changes') {
      requestWriterRedoApproval(deps, req, ownerId, err.workspacePath, options.notice);
    } else {
      reportRetainedWorktree(deps, req, err, 'worktree_reset', ownerId);
      if (options.notice?.status === 'answered') consumeWorktreeNotice(deps, options.notice);
    }
    return undefined;
  }

  const latest = deps.store.getRequirement(req.id);
  const patch = latest && computeWriterRedoPatch(latest, options.online);
  if (!patch || !deps.store.transitionRequirement(req.id, ownerId, patch)) return undefined;
  if (options.notice) consumeWorktreeNotice(deps, options.notice);
  return ws;
}
