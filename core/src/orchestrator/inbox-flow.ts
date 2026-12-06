import type { InboxItem, Project, Requirement } from '@ensem/shared';
import { isBudgetEscalation, isRefusedApproval, isWorktreeNotice } from '../answer.ts';
import { InboxWaitAbortedError } from '../inbox.ts';
import type { Inbox } from '../inbox.ts';
import { registerLiveOwner, unregisterLiveOwner } from '../store/repos.ts';
import type { Store } from '../store/repos.ts';
import { WorkspaceRetentionError } from '../workspace/git.ts';
import type { Workspace, WorkspaceApi } from '../workspace/git.ts';
import { computeBudgetResumeTransition, computeInboxReplyTransition } from './transitions.ts';
import {
  answerRecheckedNotice,
  applyWriterRedo,
  cleanupPublishedWorkspace,
  consumeWorktreeNotice,
  recordWorkspaceFailure,
  reportRetainedWorktree,
} from './workspace-protection.ts';
import type { WorktreeProtectionDeps } from './workspace-protection.ts';
import { holdUnconfirmedWriterLaunches } from './writer-recovery.ts';

export interface InboxFlowDeps {
  readonly store: Store;
  readonly inbox: Inbox;
  readonly workspace: WorkspaceApi;
  readonly ownerId: string;
  readonly isProjectActive: (projectId: string) => boolean;
  readonly notifyReq: (requirementId: string) => void;
}

/**
 * 需求级收件箱回复的唯一消费执行入口（在线审批/提问、离线 processResumeInbox、#stepAwaitingUser 恢复共用），
 * 由纯函数 computeInboxReplyTransition 统一计算状态转换，彻底消除在线/离线语义分叉。
 */
export async function consumeRequirementInboxItem(
  deps: WorktreeProtectionDeps & { ownerId: string },
  project: Project,
  req: Requirement,
  item: InboxItem,
  opts: {
    online: boolean;
    worktreeNotice?: InboxItem;
    overrideRejectCallId?: string;
    onWorkspaceReset?: (ws: Workspace) => void;
  },
): Promise<{ consumed: boolean; escalation?: InboxItem; stillBlocked?: boolean; refused: boolean }> {
  const refused = isRefusedApproval(item);

  if (refused) {
    if (!opts.worktreeNotice && deps.inbox.list(project.id).some(
      notice => notice.reason === 'worktree_reset' && notice.requirementId === req.id && notice.consumedAt === undefined,
    )) return { consumed: false, stillBlocked: true, refused };

    if (opts.online) {
      if (!deps.store.ownsRequirementClaim(req.id, deps.ownerId)) {
        return { consumed: false, refused };
      }
    } else {
      // 离线拒绝：在重置 Git worktree 期间独占锁定需求，若重置失败则释放回 blocked 且保持答复未消费以支持重试。
      if (!deps.store.claimRequirement(req.id, deps.ownerId, item.id)) {
        return { consumed: false, refused };
      }
    }
    try {
      const freshWs = await deps.workspace.createWorkspace(project.dir, req.id, {
        projectId: project.id,
        reset: true,
        draftReset: 'allow',
      });
      opts.onWorkspaceReset?.(freshWs);
      if (opts.worktreeNotice) answerRecheckedNotice(deps, opts.worktreeNotice);
    } catch (err) {
      if (err instanceof WorkspaceRetentionError && err.kind === 'bridge_files_changed') {
        reportRetainedWorktree(deps, req, err, 'worktree_reset', deps.ownerId);
        if (opts.worktreeNotice?.status === 'answered') consumeWorktreeNotice(deps, opts.worktreeNotice);
        return { consumed: false, stillBlocked: true, refused };
      }
      if (!opts.online) {
        deps.store.releaseRequirementClaim(req.id, 'blocked', deps.ownerId);
      }
      throw err;
    }
  }

  const res = deps.store.consumeInboxAndTransition({
    itemId: item.id,
    requirementId: req.id,
    ownerId: deps.ownerId,
    // A refused approval holds the requirement across the filesystem reset in both entry points.
    online: opts.online,
    computePlan: (freshReq, freshItem) => {
      const plan = computeInboxReplyTransition(freshReq, freshItem, { online: opts.online });
      const rejectCallId = opts.overrideRejectCallId ?? plan.rejectCallId;
      return {
        patch: plan.patch,
        ...(rejectCallId !== undefined
          ? { callVerdict: { callId: rejectCallId, verdict: 'reject' as const } }
          : {}),
        ...(plan.followUpEscalation !== undefined
          ? { followUpEscalation: plan.followUpEscalation }
          : {}),
      };
    },
  });
  if (res.escalation) {
    deps.inbox.notifyItem(res.escalation);
  }
  if (res.consumed && opts.worktreeNotice) consumeWorktreeNotice(deps, opts.worktreeNotice);
  return {
    consumed: res.consumed,
    ...(res.escalation ? { escalation: res.escalation } : {}),
    ...(res.stillBlocked ? { stillBlocked: true } : {}),
    refused,
  };
}

/** Recheck just the retained workspace. No models are dispatched and the project is not activated. */
export async function retryRetainedWorktrees(
  deps: WorktreeProtectionDeps,
  project: Project,
  options: { startup?: boolean; itemId?: string; notifyReq?: (requirementId: string) => void } = {},
): Promise<void> {
  const items = deps.inbox.list(project.id);
  const notices = items.filter(item => isWorktreeNotice(item) && item.requirementId && item.consumedAt === undefined
    && (options.itemId === undefined || item.id === options.itemId)
    && (options.startup || item.status === 'answered'));
  if (notices.length === 0) return;

  const ownerId = deps.store.createOwnerId();
  registerLiveOwner(ownerId);
  try {
    for (const notice of notices) {
      const req = deps.store.getRequirement(notice.requirementId!);
      if (!req || req.projectId !== project.id) continue;
      try {
        if (notice.reason === 'worktree_cleanup') {
          if (req.merged && req.criticApprovedCommit && req.approvedCommit === req.criticApprovedCommit) {
            await cleanupPublishedWorkspace(deps, project, req, req.criticApprovedCommit, { notice });
          }
          continue;
        }
        await retryWorktreeReset({ ...deps, ownerId }, project, req, notice, items);
        options.notifyReq?.(req.id);
      } catch (err) {
        recordWorkspaceFailure(deps, req, 'workspace.recheck_failed', err);
      } finally {
        deps.store.releaseRequirementClaim(req.id, 'blocked', ownerId);
      }
    }
  } finally {
    unregisterLiveOwner(ownerId);
  }
}

async function retryWorktreeReset(
  deps: WorktreeProtectionDeps & { ownerId: string },
  project: Project,
  req: Requirement,
  notice: InboxItem,
  items: readonly InboxItem[],
): Promise<void> {
  if (req.merged || req.phase === 'done') {
    consumeWorktreeNotice(deps, notice);
    return;
  }
  const waitingId = req.phasePayload.pendingInboxId;
  const refused = items.filter(item => item.requirementId === req.id && item.status === 'answered'
    && item.consumedAt === undefined && isRefusedApproval(item) && (!waitingId || item.id === waitingId));
  if (refused.length === 1) {
    await consumeRequirementInboxItem(deps, project, req, refused[0]!, { online: false, worktreeNotice: notice });
    return;
  }

  const redo = req.phasePayload.pendingWriterSwitch?.redo;
  if (!redo || redo.draftDecision === 'declined') {
    if (refused.length === 0) consumeWorktreeNotice(deps, notice);
    return;
  }
  const claimed = deps.store.claimRequirement(req.id, deps.ownerId, {
    itemId: notice.id,
    canClaim: (latest, item) => item.reason === 'worktree_reset' && !!latest.phasePayload.pendingWriterSwitch?.redo
      && latest.phasePayload.pendingWriterSwitch.redo.draftDecision !== 'declined'
      && !latest.phasePayload.pendingInboxId,
  });
  if (!claimed) return;
  const fresh = deps.store.getRequirement(req.id)!;
  const resolved = fresh.phasePayload.manualDraft && redo.draftDecision !== 'approved'
    ? await deps.workspace.resolveWorkspace?.(project.dir, req.id, { projectId: project.id })
    : undefined;
  await applyWriterRedo(deps, project, fresh, deps.ownerId, { online: false, notice,
    ...(resolved?.ok ? { workspacePath: resolved.path } : {}),
  });
}

export async function waitForRequirementInboxReply(
  deps: InboxFlowDeps,
  args: {
    project: Project;
    reqId: string;
    itemId: string;
    runSignal: AbortSignal;
    stillOwns: () => boolean;
    overrideRejectCallId?: string;
    onWorkspaceReset?: (ws: Workspace) => void;
  },
): Promise<{ ok: true; rawAnswer: string | boolean } | { ok: false }> {
  const releaseOnAbort = () => {
    deps.store.releaseRequirementClaim(args.reqId, 'blocked', deps.ownerId);
  };
  args.runSignal.addEventListener('abort', releaseOnAbort, { once: true });
  if (args.runSignal.aborted) {
    releaseOnAbort();
  }

  let rawAnswer: string | boolean;
  try {
    rawAnswer = await deps.inbox.waitFor(args.itemId, { signal: args.runSignal });
  } catch (err) {
    if (err instanceof InboxWaitAbortedError) {
      deps.store.releaseRequirementClaim(args.reqId, 'blocked', deps.ownerId);
      return { ok: false };
    }
    throw err;
  } finally {
    args.runSignal.removeEventListener('abort', releaseOnAbort);
  }

  // 唤醒后在触碰任何 worktree 前强制校验租约、项目 active 状态与取消信号。
  if (!args.stillOwns() || !deps.isProjectActive(args.project.id) || args.runSignal.aborted) {
    deps.store.releaseRequirementClaim(args.reqId, 'blocked', deps.ownerId);
    return { ok: false };
  }

  const latestReq = deps.store.getRequirement(args.reqId);
  const freshItem = deps.store.getInboxItem(args.itemId);
  if (!latestReq || !freshItem) {
    return { ok: false };
  }

  const applied = await consumeRequirementInboxItem(deps, args.project, latestReq, freshItem, {
    online: true,
    ...(args.overrideRejectCallId !== undefined
      ? { overrideRejectCallId: args.overrideRejectCallId }
      : {}),
    ...(args.onWorkspaceReset !== undefined ? { onWorkspaceReset: args.onWorkspaceReset } : {}),
  });
  if (!applied.consumed || applied.escalation || applied.stillBlocked) {
    return { ok: false };
  }
  return { ok: true, rawAnswer };
}

export async function processProjectResumeInbox(
  deps: InboxFlowDeps,
  projectId: string,
  activate = true,
): Promise<void> {
  const proj = deps.store.getProject(projectId);
  if (!proj) throw new Error(`Project not found: ${projectId}`);
  if (proj.status !== 'active') {
    if (!activate) return;
    deps.store.setActiveProject(projectId);
  }

  deps.store.reconcileProjectInvocations(projectId);
  const recovery = await holdUnconfirmedWriterLaunches(deps.store, deps.workspace, proj);
  for (const item of recovery.inserted) {
    deps.inbox.notifyItem(item);
    if (item.requirementId) deps.notifyReq(item.requirementId);
  }

  await retryRetainedWorktrees(deps, proj, { notifyReq: deps.notifyReq });

  const candidates = deps.store
    .listInboxItems(projectId, 'answered')
    .filter((it) => it.consumedAt === undefined && !isWorktreeNotice(it));

  for (const candidate of candidates) {
    if (!deps.isProjectActive(projectId)) {
      return;
    }
    if (
      candidate.requirementId &&
      deps.store.isRequirementActivelyClaimed(candidate.requirementId, deps.ownerId)
    ) {
      continue;
    }
    if (
      !candidate.requirementId &&
      candidate.kind === 'question' &&
      deps.store.isDelegationActivelyClaimed(projectId, deps.ownerId)
    ) {
      continue;
    }

    if (
      !candidate.requirementId &&
      (candidate.kind === 'question' ||
        (candidate.delegationId &&
          candidate.kind === 'escalation' &&
          !isBudgetEscalation(candidate)))
    ) {
      deps.store.consumeInboxAnswerIntoDelegation(projectId, candidate.id);
      continue;
    }

    const rawCandidateAns =
      candidate.answer !== undefined ? String(candidate.answer).trim() : '';

    if (isBudgetEscalation(candidate)) {
      const outcome = deps.store.consumeBudgetEscalationAnswer(
        projectId,
        candidate.id,
        deps.ownerId,
        computeBudgetResumeTransition,
      );
      if (outcome.status === 'unauthorized') {
        deps.inbox.emitEscalation({
          projectId,
          requirementId: outcome.item.requirementId ?? null,
          from: outcome.item.from,
          reason: 'budget',
          text: `Call budget remains ${outcome.currentBudget} (budget increase not authorized by reply "${rawCandidateAns || '(empty)'}"). Reply "+<N>" (e.g. "+5") when ready to continue.`,
          ...(outcome.item.context !== undefined ? { context: outcome.item.context } : {}),
        });
      } else if (outcome.status === 'applied' && candidate.requirementId) {
        deps.notifyReq(candidate.requirementId);
      }
      continue;
    }

    const req = candidate.requirementId
      ? deps.store.getRequirement(candidate.requirementId)
      : undefined;
    if (!req || req.merged || req.status === 'done') {
      deps.store.consumeAnsweredInboxItems(projectId, { itemId: candidate.id });
      continue;
    }

    await consumeRequirementInboxItem(deps, proj, req, candidate, { online: false });
    deps.notifyReq(req.id);
  }
}
