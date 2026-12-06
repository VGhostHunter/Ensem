import { randomUUID } from 'node:crypto';
import { redactSecrets } from '@ensem/shared';
import { Inbox } from '../inbox.ts';
import { retryRetainedWorktrees } from '../orchestrator/inbox-flow.ts';
import { holdUnconfirmedWriterLaunches } from '../orchestrator/writer-recovery.ts';
import { recoverPublishedWorktrees } from '../orchestrator/workspace-protection.ts';
import type { Store } from '../store/repos.ts';
import type { WorkspaceApi } from '../workspace/git.ts';
import {
  buildIncubationWorkFiles,
  isActiveIncubationStage,
  resolveExistingRealPath,
  resolveIncubationProjectName,
} from './incubate-helpers.ts';

/**
 * 旧版本交付成功时不写审计事件，「已合入 / 已交付」无从区分。
 * 启动时对没有 delivery.delivered 记录、但 ensem/work 已整条进目标分支的项目补一条。
 */
async function backfillDelivered(
  store: Store,
  workspace: WorkspaceApi,
  project: ReturnType<Store['listProjects']>[number],
): Promise<void> {
  try {
    if (store.deliveredRequirementIds(project.id).length > 0) return;
    const targetBranch = project.config.baseBranch ?? 'main';
    const prep = await workspace.prepareDelivery(project.dir, targetBranch);
    if (prep.status !== 'already_integrated') return;
    const requirementIds = store
      .listRequirements(project.id)
      .filter((requirement) => requirement.merged && requirement.status === 'done')
      .map((requirement) => requirement.id);
    if (requirementIds.length === 0) return;
    store.insertEvent({
      id: randomUUID(),
      projectId: project.id,
      type: 'delivery.delivered',
      payload: {
        targetBranch,
        workSha: prep.workSha,
        targetSha: prep.targetSha,
        requirementIds,
        backfilled: true,
      },
    });
  } catch {
    // 补登记只是展示用，启动恢复不应因此失败。
  }
}

/** Called after acquiring the daemon lock and before accepting requests. */
export async function recoverInterrupted(store: Store, workspace: WorkspaceApi): Promise<void> {
  store.reapIncubationAdmissions();
  let reconciled = 0;
  let published = 0;
  let requeued = 0;
  let unconfirmedWriters = 0;
  let incubationsRecovered = 0;
  const protection = { store, workspace, inbox: new Inbox(store, { pollIntervalMs: 0 }) };
  for (const thread of store.listChatThreads()) {
    reconciled += store.reconcileInvocations({ threadId: thread.id });
  }
  for (const project of store.listProjects()) {
    if (store.dataDir && workspace.recoverDeliveryWorktrees) {
      try {
        await workspace.recoverDeliveryWorktrees(project.dir, store.dataDir);
      } catch (error) {
        store.insertEvent({ id: randomUUID(), projectId: project.id, type: 'delivery.cleanup_failed',
          payload: { message: redactSecrets(String(error)) },
        });
      }
    }
    reconciled += store.reconcileProjectInvocations(project.id);
    for (const { id, commitSha } of store.listUnrecordedPublications(project.id)) {
      if (store.isRequirementActivelyClaimed(id)) continue;
      if (await workspace.isMergedIntoWork(project.dir, commitSha, id) && store.recordRecoveredPublication(id, commitSha)) published++;
    }
    unconfirmedWriters += (await holdUnconfirmedWriterLaunches(store, workspace, project)).inserted.length;
    requeued += store.requeueInterruptedRequirements(project.id);
    await retryRetainedWorktrees(protection, project, { startup: true });
    await recoverPublishedWorktrees(protection, project);
    await backfillDelivered(store, workspace, project);
  }
  protection.inbox.close();
  for (const inc of store.listIncubations()) {
    if (!isActiveIncubationStage(inc.stage)) continue;
    let recoveredCommit = false;
    if (inc.stage === 'committing' && !inc.commitSha && workspace.commitFilesToWorkBranch) {
      const base = inc.options?.commitBase;
      const thread = store.getChatThread(inc.threadId);
      const repoDir = resolveExistingRealPath(inc.targetDir);
      if (base && thread) {
        const linkedProjectId = inc.projectId ?? thread.projectId ?? undefined;
        const linkedProject = linkedProjectId ? store.getProject(linkedProjectId) : undefined;
        const projectName = resolveIncubationProjectName({
          explicitName: inc.options?.projectName,
          linkedProject,
          thread,
        });
        const built = buildIncubationWorkFiles({ inc, thread, projectName });
        try {
          // Only reconcile already-committed refs/ensem/incubations/<id> without creating new commits during startup recovery.
          const workSha = await workspace.readWorkHead(repoDir);
          if (workSha && workSha !== base.expectedWorkSha) {
            const commitRes = await workspace.commitFilesToWorkBranch(
              repoDir,
              built.files,
              base.commitMessage,
              { expectedWorkSha: base.expectedWorkSha, incubationId: inc.id, createOnly: true },
            );
            if (commitRes.committed && commitRes.deduplicated) {
              store.updateIncubation(inc.id, {
                stage: 'splitting',
                commitSha: commitRes.commitSha,
                designPath: built.designPath,
                planPath: built.planPath,
                ownerId: null,
                claimedAt: null,
              });
              incubationsRecovered += 1;
              recoveredCommit = true;
            }
          }
        } catch {
          // Non-fatal during startup recovery; explicit incubation resume will handle remaining errors.
        }
      }
    }
    if (!recoveredCommit && inc.ownerId) {
      store.updateIncubation(inc.id, { ownerId: null, claimedAt: null });
    }
  }
  store.insertEvent({
    id: randomUUID(),
    projectId: null,
    type: 'daemon.recovered',
    payload: {
      requeued,
      reconciled,
      published,
      ...(unconfirmedWriters > 0 ? { unconfirmedWriters } : {}),
      ...(incubationsRecovered > 0 ? { incubationsRecovered } : {}),
    },
  });
}
