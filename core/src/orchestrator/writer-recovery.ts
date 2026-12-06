import type { InboxItem, Project } from '@ensem/shared';
import { DispatchChangedError } from '../store/repos.ts';
import type { Store } from '../store/repos.ts';
import type { WorkspaceApi } from '../workspace/git.ts';
import { buildTakeoverContext } from './prompts.ts';

const WORKTREE_MESSAGES = {
  draft: 'The worktree has a draft. Review it and use submit-draft to send it through validation if it is ready.',
  clean: 'The verified worktree has no draft.',
  missing: 'The registered worktree is missing.',
  unverified: 'The worktree state could not be verified.',
};

/** Reconciliation records a lost confirmation once, even if a crash occurs before the inbox write. */
export async function holdUnconfirmedWriterLaunches(
  store: Store,
  workspace: WorkspaceApi,
  project: Project,
  requirementId?: string,
): Promise<{ inserted: InboxItem[]; outstanding: boolean }> {
  const inserted: InboxItem[] = [];
  let outstanding = false;
  const inspected = new Set<string>();
  for (const call of store.listUnconfirmedCalls({ projectId: project.id }, requirementId)) {
    const id = call.requirementId;
    if (call.role !== 'writer' || !id || inspected.has(id)) continue;
    inspected.add(id);

    const itemId = `writer-launch-${call.id}`;
    const req = store.getRequirement(id);
    if (
      !req || req.merged ||
      (req.phase !== 'writing' && !(req.phase === 'blocked' && req.phasePayload.resumePhase === 'writing'))
    ) continue;

    const existing = store.getInboxItem(itemId);
    outstanding ||= existing?.status !== 'answered';
    if (existing || store.isRequirementActivelyClaimed(id)) continue;

    const inspection = await workspace.inspectWorkspaceDraft?.(project.dir, id, { projectId: project.id })
      .catch(() => undefined);
    const evidence = WORKTREE_MESSAGES[inspection?.state ?? 'unverified'];
    const context = inspection?.path ? buildTakeoverContext(inspection.path) : undefined;
    try {
      if (store.getInboxItem(itemId)) continue;
      inserted.push(store.insertInboxItem({
        id: itemId, projectId: project.id, requirementId: id, kind: 'escalation', status: 'pending',
        reason: 'writer_launch_unconfirmed', from: call.modelId,
        text: `The writer's CLI launch could not be confirmed. One budget slot was retained. ${evidence} Reply "retry" to authorize another call, or use draft recovery.`,
        ...(context ? { context } : {}),
      }, { blockAbandonedRequirement: req }));
    } catch (error) {
      if (!(error instanceof DispatchChangedError)) throw error;
      // A live claim or newer phase took over while Git was being inspected.
    }
  }
  return { inserted, outstanding };
}
