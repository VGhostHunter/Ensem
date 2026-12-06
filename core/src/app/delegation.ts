import { randomUUID } from 'node:crypto';
import { allowedProjectProfiles } from '@ensem/shared';
import type {
  DiscussionQaEntry,
  ModelProfile,
  PendingDelegation,
  Requirement,
} from '@ensem/shared';
import type { AgentRunner } from '../agents/runner.ts';
import { isBudgetEscalation } from '../answer.ts';
import {
  BudgetExhaustedError,
  DiscussionAbortedError,
  runDiscussion,
} from '../discussion/engine.ts';
import { InboxWaitAbortedError } from '../inbox.ts';
import type { Inbox } from '../inbox.ts';
import type { Availability } from '../models/availability.ts';
import { orderedProfiles, primaryRolePool, projectMainOrder, selectProjectMain } from '../orchestrator/role-selection.ts';
import type { Orchestrator } from '../orchestrator/orchestrator.ts';
import { DispatchChangedError, mergeDiscussionQa } from '../store/repos.ts';
import type { Store } from '../store/repos.ts';
import type { ExecutionMode, ExecutionResult } from './types.ts';

export interface DelegationFlowDeps {
  projectId: string;
  delegation: PendingDelegation;
  store: Store;
  runner: AgentRunner;
  inbox: Inbox;
  availability: Availability;
  profiles: readonly ModelProfile[];
  orchestrator: Orchestrator;
  signal: AbortSignal;
  emitProgress: (msg: string) => void;
}

export type DelegationFlowStepResult =
  | { earlyExit: ExecutionResult }
  | { earlyExit: null; createdRequirements: Requirement[] };

export function buildPausedResult(
  projectId: string,
  store: Store,
  inbox: Inbox,
  createdRequirements: Requirement[] = [],
): ExecutionResult {
  const project = store.getProject(projectId)!;
  const pendingInbox = inbox.list(projectId, 'pending');
  const pendingDelegation = store.getDelegation(projectId);
  return {
    status: 'paused',
    project,
    pendingInbox,
    ...(pendingDelegation !== undefined ? { pendingDelegation } : {}),
    createdRequirements,
  };
}

export async function executeDelegationFlow(
  deps: DelegationFlowDeps,
): Promise<DelegationFlowStepResult> {
  const {
    projectId,
    delegation,
    store,
    runner,
    inbox,
    availability,
    profiles,
    orchestrator,
    signal,
  } = deps;
  const curProj = store.getProject(projectId)!;
  const isStopped = (): boolean =>
    signal.aborted || store.getProject(projectId)?.status !== 'active';

  const allowedProfiles = allowedProjectProfiles(curProj, profiles);
  const mainProfile = selectProjectMain(curProj, allowedProfiles, availability);
  const discussants = curProj.config.roleModels?.discussant;

  if (!mainProfile) {
    store.updatePendingDelegation(projectId, orchestrator.ownerId, (cur) => {
      const { ownerId: _owner, claimedAt: _time, ...pending } = cur;
      return pending;
    });
    return { earlyExit: { status: 'no_main_model', project: curProj } };
  }

  let planToSplit = delegation.plan;
  let effectiveMainId = delegation.effectiveMainId ?? mainProfile.id;
  let qaHistory: DiscussionQaEntry[] = mergeDiscussionQa([], delegation.qaHistory ?? []);

  const releaseDelegationOwner = (extra?: { plan?: string; effectiveMainId?: string }) => {
    store.updatePendingDelegation(projectId, orchestrator.ownerId, (cur) => {
      const { ownerId: _o, claimedAt: _c, ...restPd } = cur;
      return {
        ...restPd,
        topic: delegation.topic,
        strictCritic: Boolean(cur.strictCritic || delegation.strictCritic),
        qaHistory: mergeDiscussionQa(cur.qaHistory, qaHistory),
        ...(extra?.plan !== undefined ? { plan: extra.plan } : {}),
        ...(extra?.effectiveMainId !== undefined
          ? { effectiveMainId: extra.effectiveMainId }
          : {}),
      };
    });
  };

  try {
    if (planToSplit === undefined) {
      if (isStopped()) {
        releaseDelegationOwner();
        return { earlyExit: buildPausedResult(projectId, store, inbox) };
      }

      deps.emitProgress(
        `[discussion] Starting read-only team meeting in ${curProj.dir} (lead=${mainProfile.id})...`,
      );
      const discBudget = orchestrator.createBudgetScope(projectId, {
        phase: 'discussing',
        requirementId: null,
        role: 'discussant',
      });
      try {
        const disc = await runDiscussion({
          topic: delegation.topic,
          projectDir: curProj.dir,
          main: mainProfile,
          participants: discussants ? primaryRolePool(allowedProfiles, discussants) : allowedProfiles,
          ...(discussants ? { participantBackups: orderedProfiles(allowedProfiles, discussants.backups) } : {}),
          mainCandidates: projectMainOrder(curProj, allowedProfiles),
          runner,
          availability,
          canInvoke: discBudget.canInvoke,
          reserveInvocation: discBudget.reserve,
          createCallBudget: (meta) => discBudget.fork(meta),
          initialQa: qaHistory,
          signal,
          shouldStop: isStopped,
          ...(delegation.discussionSteps ? { completedSteps: delegation.discussionSteps } : {}),
          ask: async (q, from) => {
            if (isStopped()) {
              throw new DiscussionAbortedError();
            }
            const questionItem = inbox.createQuestion({
              projectId,
              requirementId: null,
              ...(delegation.id !== undefined ? { delegationId: delegation.id } : {}),
              from,
              text: q,
            });
            const releaseOnAbort = () => {
              releaseDelegationOwner();
            };
            signal.addEventListener('abort', releaseOnAbort, { once: true });
            if (signal.aborted) {
              releaseOnAbort();
            }
            let rawAns: string | boolean;
            try {
              rawAns = await inbox.waitFor(questionItem.id, { signal });
            } finally {
              signal.removeEventListener('abort', releaseOnAbort);
            }
            if (isStopped()) {
              throw new DiscussionAbortedError();
            }
            const answerText = String(rawAns);
            // 单事务原子标记消费并合并写入当前委托的 qaHistory，彻底消除两步崩溃丢失答复窗口。
            const applied = store.consumeInboxAnswerIntoDelegation(projectId, questionItem.id, {
              expectedOwnerId: orchestrator.ownerId,
              ...(delegation.id !== undefined ? { delegationId: delegation.id } : {}),
            });
            if (!applied.consumed) {
              throw new DispatchChangedError(
                'Delegation ownership changed before consuming discussion answer',
              );
            }
            qaHistory = applied.qaHistory ?? mergeDiscussionQa(qaHistory, [
              { question: q, answer: answerText, inboxItemId: questionItem.id },
            ]);
            return answerText;
          },
          onCall: (ev) => {
            store.insertCall(
              {
                id: randomUUID(),
                projectId,
                requirementId: null,
                modelId: ev.modelId,
                role: ev.role,
                round: ev.round,
                durationMs: ev.result.durationMs,
                invocations: ev.result.invocations ?? 1,
                ...(ev.result.costUsd !== undefined ? { costUsd: ev.result.costUsd } : {}),
                ...(ev.result.sessionId !== undefined ? { sessionId: ev.result.sessionId } : {}),
              },
              {
                releaseReservationIds: ev.reservationIds ?? discBudget.takeReservedIds(),
                ...(ev.checkpoint && delegation.id
                  ? {
                      discussion: {
                        ...ev.checkpoint,
                        delegationId: delegation.id,
                        ownerId: orchestrator.ownerId,
                      },
                    }
                  : {}),
              },
            );
            deps.emitProgress(
              `[discussion] ${ev.role}=${ev.modelId} (${ev.result.ok ? 'ok' : (ev.result.error ?? 'failed')}, ${ev.result.durationMs}ms)`,
            );
          },
        });
        planToSplit = disc.plan;
        effectiveMainId = disc.effectiveMainId;
        deps.emitProgress(
          `[discussion] Plan finalized in ${disc.rounds} round(s) (lead=${disc.effectiveMainId}, consensus=${disc.consensus}). Splitting requirements...`,
        );
        if (disc.effectiveMainId !== curProj.mainModel) {
          deps.emitProgress(
            `[failover] Configured main model "${curProj.mainModel}" unavailable; using "${disc.effectiveMainId}" as acting lead.`,
          );
        }
      } catch (err) {
        if (err instanceof BudgetExhaustedError) {
          releaseDelegationOwner();
          const pAfter = store.getProject(projectId)!;
          inbox.emitEscalation({
            projectId,
            requirementId: null,
            ...(delegation.id !== undefined ? { delegationId: delegation.id } : {}),
            from: mainProfile.id,
            reason: 'budget',
            text: `Project call budget (${pAfter.config.callBudget}) reached during discussion for "${delegation.topic.slice(0, 80)}"`,
          });
          return { earlyExit: null, createdRequirements: [] };
        }
        throw err;
      } finally {
        discBudget.release();
      }

      if (isStopped()) {
        releaseDelegationOwner({ plan: planToSplit, effectiveMainId });
        return { earlyExit: buildPausedResult(projectId, store, inbox) };
      }

      // 保存已定稿方案与问答恢复点，防止拆分阶段耗尽预算后丢失讨论成果；若已失锁则立即终止。
      const savedOk = store.updatePendingDelegation(projectId, orchestrator.ownerId, (cur) => ({
        ...cur,
        plan: planToSplit!,
        effectiveMainId,
        qaHistory: mergeDiscussionQa(cur.qaHistory, qaHistory),
      }));
      if (!savedOk) {
        throw new DispatchChangedError(
          'Delegation ownership changed before persisting finalized discussion plan',
        );
      }
    }

    if (isStopped()) {
      releaseDelegationOwner({ plan: planToSplit, effectiveMainId });
      return { earlyExit: buildPausedResult(projectId, store, inbox) };
    }

    const splitRes = await orchestrator.planRequirementsWithOutcome(
      projectId,
      planToSplit,
      qaHistory,
      {
        ...(delegation.id !== undefined ? { delegationId: delegation.id } : {}),
        keepStrictCritic: delegation.strictCritic,
      },
    );

    if (splitRes.status === 'paused') {
      releaseDelegationOwner({ plan: planToSplit, effectiveMainId });
      return { earlyExit: buildPausedResult(projectId, store, inbox) };
    }
    if (splitRes.status === 'budget_exhausted') {
      releaseDelegationOwner({ plan: planToSplit, effectiveMainId });
      return { earlyExit: null, createdRequirements: [] };
    }
    if (splitRes.status === 'split_failed') {
      const pAfterSplit = store.getProject(projectId)!;
      releaseDelegationOwner({ plan: planToSplit, effectiveMainId });
      const pendingInbox = inbox.list(projectId, 'pending');
      const savedAfter = store.getDelegation(projectId);
      return {
        earlyExit: {
          status: 'waiting_inbox',
          project: pAfterSplit,
          reason: 'split_failed',
          pendingInbox,
          ...(savedAfter !== undefined ? { pendingDelegation: savedAfter } : {}),
          createdRequirements: [],
        },
      };
    }

    const created = splitRes.requirements;
    // 若无 delegationId 的兼容旧委托尚未在 commitRequirementSplit 中清除，此处安全兜底清除。
    if (store.getDelegation(projectId) !== undefined) {
      store.updatePendingDelegation(projectId, orchestrator.ownerId, () => null);
    }

    deps.emitProgress(`[plan] Split into ${created.length} requirement(s):`);
    for (const r of created) {
      deps.emitProgress(`  ${r.ord}. [${r.kind}${r.highRisk ? '/high-risk' : ''}] ${r.title}`);
    }

    await orchestrator.runProject(projectId);
    return { earlyExit: null, createdRequirements: created };
  } catch (err) {
    releaseDelegationOwner(
      planToSplit !== undefined ? { plan: planToSplit, effectiveMainId } : undefined,
    );
    if (err instanceof DiscussionAbortedError || err instanceof InboxWaitAbortedError) {
      return { earlyExit: buildPausedResult(projectId, store, inbox) };
    }
    if (err instanceof DispatchChangedError) {
      if (isStopped()) {
        return { earlyExit: buildPausedResult(projectId, store, inbox) };
      }
      return {
        earlyExit: {
          status: 'busy',
          project: store.getProject(projectId) ?? curProj,
          reason: 'dispatch_changed',
          detail: err.message,
        },
      };
    }
    throw err;
  }
}

export async function resumeSavedDelegation(
  deps: DelegationFlowDeps,
): Promise<DelegationFlowStepResult> {
  const { projectId, delegation: savedDelegation, store, inbox, orchestrator } = deps;
  const refreshedProj = store.getProject(projectId)!;
  const pendingItems = inbox.list(projectId, 'pending');
  const waiting = pendingItems.find(
    (item) =>
      !item.requirementId &&
      (!item.delegationId || item.delegationId === savedDelegation.id) &&
      !isBudgetEscalation(item),
  );
  if (waiting) {
    return {
      earlyExit: {
        status: 'waiting_inbox',
        project: refreshedProj,
        reason: 'delegation_inbox',
        pendingInbox: pendingItems,
        blockingItem: waiting,
        pendingDelegation: savedDelegation,
        createdRequirements: [],
      },
    };
  }

  const hasBudgetNow =
    store.countProjectBudgetUsage(projectId) < refreshedProj.config.callBudget;
  if (hasBudgetNow) {
    const claimed = store.claimExistingDelegation(projectId, orchestrator.ownerId, {
      requireActive: true,
    });
    if (claimed.ok) {
      return executeDelegationFlow({ ...deps, delegation: claimed.delegation });
    }
    if (claimed.reason === 'project_paused') {
      return { earlyExit: buildPausedResult(projectId, store, inbox) };
    }
    return { earlyExit: null, createdRequirements: [] };
  }

  if (!store.isDelegationActivelyClaimed(projectId, orchestrator.ownerId)) {
    if (savedDelegation.ownerId) {
      store.updatePendingDelegation(projectId, savedDelegation.ownerId, (cur) => {
        const { ownerId: _o, claimedAt: _c, ...restPd } = cur;
        return restPd;
      });
    }
    const hasBudgetEsc = inbox.list(projectId, 'pending').some(isBudgetEscalation);
    if (!hasBudgetEsc) {
      inbox.emitEscalation({
        projectId,
        requirementId: null,
        ...(savedDelegation.id !== undefined ? { delegationId: savedDelegation.id } : {}),
        from: savedDelegation.effectiveMainId ?? refreshedProj.mainModel,
        reason: 'budget',
        text: `Project call budget (${refreshedProj.config.callBudget}) reached (including interrupted call attempt) during discussion for "${savedDelegation.topic.slice(0, 80)}"`,
      });
    }
  }
  return { earlyExit: null, createdRequirements: [] };
}

export function evaluateExecutionOutcome(args: {
  mode: ExecutionMode;
  projectId: string;
  ownerId: string;
  signal: AbortSignal;
  store: Store;
  inbox: Inbox;
  createdRequirements: Requirement[];
}): ExecutionResult {
  const { mode, projectId, ownerId, signal, store, inbox, createdRequirements } = args;
  const finalProj = store.getProject(projectId)!;
  const allReqs = store.listRequirements(projectId);
  const pendingInbox = inbox.list(projectId, 'pending');
  const pendingDelegationAfter = store.getDelegation(projectId);

  if (signal.aborted || finalProj.status !== 'active') {
    return {
      status: 'paused',
      project: finalProj,
      pendingInbox,
      ...(pendingDelegationAfter !== undefined ? { pendingDelegation: pendingDelegationAfter } : {}),
      createdRequirements,
    };
  }

  const activelyRunningElsewhere = allReqs.some((r) =>
    store.isRequirementActivelyClaimed(r.id, ownerId),
  );
  const delegationRunningElsewhere = store.isDelegationActivelyClaimed(projectId, ownerId);

  if (activelyRunningElsewhere || delegationRunningElsewhere) {
    return {
      status: 'busy',
      project: finalProj,
      reason: delegationRunningElsewhere ? 'active_delegation' : 'active_requirement',
    };
  }

  if (
    mode === 'resume' &&
    allReqs.length === 0 &&
    pendingDelegationAfter === undefined &&
    pendingInbox.length === 0
  ) {
    return { status: 'idle', project: finalProj };
  }

  const hasIncompleteReq = allReqs.some((r) => r.status !== 'done' || !r.merged);
  if (
    pendingInbox.length > 0 ||
    pendingDelegationAfter !== undefined ||
    hasIncompleteReq ||
    allReqs.length === 0
  ) {
    return {
      status: 'waiting_inbox',
      project: finalProj,
      reason: 'blocked',
      pendingInbox,
      ...(pendingDelegationAfter !== undefined ? { pendingDelegation: pendingDelegationAfter } : {}),
      createdRequirements,
    };
  }

  return {
    status: 'completed',
    mode,
    project: finalProj,
    requirements: allReqs,
    createdRequirements,
  };
}
