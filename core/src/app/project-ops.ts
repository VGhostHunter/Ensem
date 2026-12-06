import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { CallBudgetSchema, inModelScopes, MAX_CALL_BUDGET, projectSettingsKey, redactSecrets, RenewalPolicySchema } from '@ensem/shared';
import type { ModelProfile, ModelScope, PendingDelegation, Project, ProjectConfig } from '@ensem/shared';
import type { Inbox } from '../inbox.ts';
import { buildRequirementReport } from '../stats/calls.ts';
import type { Store } from '../store/repos.ts';
import { NeedsConsentError, ProjectDirectoryError, resolveProjectRoot } from '../workspace/git.ts';
import type { InitProjectResult, WorkspaceApi } from '../workspace/git.ts';
import { GitCommandError } from '../workspace/git-exec.ts';
import { buildPausedResult } from './delegation.ts';
import type {
  AddProjectInput,
  AddProjectResult,
  DeliverResult,
  ExecutionResult,
  GetReportsResult,
  PrepareDeliveryResult,
  RequestDeliveryApprovalResult,
  UpdateProjectConfigInput,
  UpdateProjectConfigResult,
} from './types.ts';

const DEFAULT_CALL_BUDGET = 60;
const staleSettings = { ok: false, reason: 'stale_settings', message: '项目设置已更新，请重新加载后保存。' } as const;
class StaleSettingsError extends Error {}
class DeliveryCanceledError extends Error {
  constructor() { super('Delivery canceled before publication.'); }
}

function applyModelPermissions(config: ProjectConfig, ids?: string[], scopes?: ModelScope[]): ProjectConfig {
  if (ids === undefined) return config;
  const { modelScopes: _oldScopes, ...rest } = config;
  return scopes ? { ...rest, modelScopes: scopes } : rest;
}

export async function executeAddProject(args: {
  input: AddProjectInput;
  store: Store;
  workspace: WorkspaceApi;
  profiles: readonly ModelProfile[];
  withDirLock: <T>(dir: string, fn: () => Promise<T>) => Promise<T>;
  abortOtherProjectRuns: (activeProjectId: string) => void;
}): Promise<AddProjectResult> {
  const { input, store, workspace, profiles, withDirLock, abortOtherProjectRuns } = args;
  if (input.callBudget !== undefined) {
    if (!CallBudgetSchema.safeParse(input.callBudget).success) {
      return {
        status: 'invalid_budget',
        message: 'Project call budget must be an integer between 1 and ' + MAX_CALL_BUDGET + '.',
      };
    }
  }

  let dir: string;
  try {
    dir = await resolveProjectRoot(input.dir);
  } catch (err) {
    if (err instanceof ProjectDirectoryError) {
      return { status: 'invalid_directory', message: err.message };
    }
    throw err;
  }

  return withDirLock(dir, async () => {
    const previous = store.findProjectByDir(dir);
    const explicitModels =
      input.allowedModels !== undefined
        ? [...new Set(input.allowedModels.map((v) => v.trim()).filter(Boolean))]
        : undefined;
    const allowedModels = explicitModels ?? previous?.allowedModels ?? profiles.map((p) => p.id);
    const mainModel =
      input.mainModel ??
      (previous && allowedModels.includes(previous.mainModel)
        ? previous.mainModel
        : allowedModels[0]);

    if (
      !mainModel ||
      !allowedModels.includes(mainModel) ||
      (explicitModels !== undefined &&
        allowedModels.some((id) => !profiles.some((p) => p.id === id)))
    ) {
      return {
        status: 'invalid_models',
        message: 'Select known project models and a main model from that list.',
      };
    }

    let init: InitProjectResult;
    try {
      init = await workspace.initProject(dir, { allowInit: Boolean(input.allowInit) });
    } catch (err) {
      if (err instanceof ProjectDirectoryError) {
        return { status: 'invalid_directory', message: err.message };
      }
      if (err instanceof NeedsConsentError) {
        return { status: 'needs_consent', dir, message: err.message };
      }
      throw err;
    }

    const name = input.name ?? basename(dir);
    const callBudget = input.callBudget ?? DEFAULT_CALL_BUDGET;

    const existingProj = store.findProjectByDir(dir);

    if (existingProj) {
      store.updateProject(existingProj.id, {
        ...(input.name !== undefined ? { name } : {}),
        status: 'active',
        selected: true,
        ...(explicitModels !== undefined ? { allowedModels } : {}),
        ...(input.mainModel !== undefined ? { mainModel: input.mainModel } : {}),
        config: (current) => ({
          ...applyModelPermissions(current, explicitModels),
          ...(input.callBudget !== undefined ? { callBudget } : {}),
          ...(input.setupCommand !== undefined ? { setupCommand: input.setupCommand } : {}),
          ...(input.checkCommand !== undefined ? { checkCommand: input.checkCommand } : {}),
        }),
      });
      abortOtherProjectRuns(existingProj.id);
      return {
        status: 'reused',
        project: store.getProject(existingProj.id)!,
        init,
      };
    }

    const created = store.insertProject({
      id: randomUUID(),
      name,
      dir,
      status: 'active',
      selected: true,
      allowedModels,
      mainModel,
      config: {
        callBudget,
        ...(input.setupCommand ? { setupCommand: input.setupCommand } : {}),
        ...(input.checkCommand ? { checkCommand: input.checkCommand } : {}),
      },
    });
    abortOtherProjectRuns(created.id);
    return { status: 'created', project: created, init };
  });
}

export function executeUpdateProjectConfig(
  store: Store,
  projectId: string,
  patch: UpdateProjectConfigInput,
  profiles: readonly Pick<ModelProfile, 'id' | 'channel' | 'model'>[],
  expectedSettings?: string,
): UpdateProjectConfigResult {
  const existing = store.getProject(projectId);
  if (!existing) {
    return {
      ok: false,
      reason: 'not_found',
      message: `Project not found: ${projectId}`,
    };
  }
  if (expectedSettings !== undefined && projectSettingsKey(existing) !== expectedSettings) return staleSettings;
  if (patch.callBudget !== undefined) {
    if (!CallBudgetSchema.safeParse(patch.callBudget).success) {
      return {
        ok: false,
        reason: 'invalid_budget',
        message: 'Project call budget must be an integer between 1 and ' + MAX_CALL_BUDGET + '.',
      };
    }
  }
  if (patch.renewalPolicy !== undefined) RenewalPolicySchema.parse(patch.renewalPolicy);
  if (patch.baseBranch !== undefined) {
    const branch = patch.baseBranch.trim();
    const problem = baseBranchProblem(branch);
    if (problem) return { ok: false, reason: 'invalid_config', message: problem };
    patch = { ...patch, baseBranch: branch };
  }
  const knownIds = new Set(profiles.map(p => p.id));
  let allowedModels = patch.allowedModels && [...new Set(patch.allowedModels)];
  const scopes = patch.modelScopes;
  if (scopes) {
    if (allowedModels || !scopes.length || scopes.some(s => !profiles.some(p => inModelScopes(p.channel, p.model, [s])))) {
      return { ok: false, reason: 'invalid_models', message: 'Select registered model scopes for this project.' };
    }
    allowedModels = profiles.filter(p => inModelScopes(p.channel, p.model, scopes)).map(p => p.id);
  }
  if ((allowedModels && (!allowedModels.length || allowedModels.some(id => !knownIds.has(id)))) ||
      (patch.mainModel !== undefined && (!knownIds.has(patch.mainModel) ||
        !(allowedModels ?? existing.allowedModels).includes(patch.mainModel)))) {
    return { ok: false, reason: 'invalid_models', message: 'Select known project models and a main model from that list.' };
  }
  if (allowedModels || patch.mainModel !== undefined || patch.roleModels !== undefined) {
    const permitted = new Set(allowedModels ?? existing.allowedModels);
    const main = patch.mainModel ?? (permitted.has(existing.mainModel) ? existing.mainModel : allowedModels?.[0]);
    const roleModels = patch.roleModels ?? existing.config.roleModels;
    const invalid = Object.entries(roleModels ?? {}).some(([role, { primary, backups }]) => {
      const ids = [...primary, ...backups];
      return (role === 'main' && (primary.length > 0 || (main !== undefined && backups.includes(main)))) ||
        new Set(ids).size !== ids.length || ids.some(id => !knownIds.has(id) || !permitted.has(id));
    });
    if (invalid) {
      return { ok: false, reason: 'invalid_models', message: '角色候选和备用必须使用项目许可中的不同模型档案。主控首选在主控设置中选择。' };
    }
  }
  try {
    store.updateProject(projectId, {
      ...(allowedModels !== undefined ? { allowedModels } : {}),
      ...(patch.mainModel !== undefined ? { mainModel: patch.mainModel } : {}),
      config: (current) => {
        // The updater runs inside the write transaction. Recheck the desktop's
        // snapshot here so an independent CLI process cannot overwrite it.
        if (expectedSettings !== undefined && projectSettingsKey(store.getProject(projectId)!) !== expectedSettings) {
          throw new StaleSettingsError();
        }
        return {
          ...applyModelPermissions(current, allowedModels, patch.modelScopes),
          ...(patch.roleModels !== undefined ? { roleModels: patch.roleModels } : {}),
          ...(patch.renewalPolicy !== undefined ? { renewalPolicy: patch.renewalPolicy } : {}),
          ...(patch.callBudget !== undefined ? { callBudget: patch.callBudget } : {}),
          ...(patch.setupCommand !== undefined ? { setupCommand: patch.setupCommand } : {}),
          ...(patch.checkCommand !== undefined ? { checkCommand: patch.checkCommand } : {}),
          ...(patch.strictCritic !== undefined ? { strictCritic: patch.strictCritic } : {}),
          ...(patch.allowGateNetwork !== undefined ? { allowGateNetwork: patch.allowGateNetwork } : {}),
          ...(patch.baseBranch !== undefined ? { baseBranch: patch.baseBranch } : {}),
        };
      },
    });
  } catch (error) {
    if (error instanceof StaleSettingsError) return staleSettings;
    throw error;
  }
  return { ok: true, project: store.getProject(projectId)! };
}

export function executeGetReports(
  store: Store,
  project: Project | undefined,
  requirementId?: string,
): GetReportsResult {
  if (!project) {
    return { ok: false, reason: 'no_project' };
  }
  const reqs = requirementId
    ? [store.getRequirement(requirementId)].filter(
        (r): r is NonNullable<typeof r> => r !== undefined && r.projectId === project.id,
      )
    : store.listRequirements(project.id);

  return {
    ok: true,
    project,
    entries: reqs.map((requirement) => ({
      requirement,
      report: buildRequirementReport(store, requirement.id),
    })),
  };
}

export async function executePrepareDelivery(
  workspace: WorkspaceApi,
  project: Project | undefined,
  targetBranch?: string,
  signal?: AbortSignal,
): Promise<PrepareDeliveryResult> {
  if (!project) {
    return { status: 'no_project' };
  }
  const prep = await workspace.prepareDelivery(project.dir, targetBranch, signal);
  return { ...prep, project };
}

function parseDeliveryBinding(
  raw: string | undefined,
): { targetBranch: string; expectedWorkSha: string; expectedTargetSha: string; expectedTreeSha: string } | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const { targetBranch, expectedWorkSha, expectedTargetSha, expectedTreeSha } = parsed;
    if (
      typeof targetBranch === 'string' && typeof expectedWorkSha === 'string' &&
      typeof expectedTargetSha === 'string' && typeof expectedTreeSha === 'string'
    ) {
      return { targetBranch, expectedWorkSha, expectedTargetSha, expectedTreeSha };
    }
  } catch {}
  return undefined;
}

/**
 * 基线分支在每次新需求开始前用来同步 ensem/work，写错会让需求从错误的分叉点起步，
 * 因此在这里就拒绝明显不合法的写法（空值、remote 前缀、引用了不存在的远程分支等）。
 */
function baseBranchProblem(branch: string): string | undefined {
  if (!branch) return '基线分支不能为空；留空即使用 main。';
  if (/^(?:origin|upstream)\//.test(branch)) {
    return `基线分支要填本地分支名（如 main），不要带 "${branch.split('/')[0]}/" 前缀。`;
  }
  if (branch.startsWith('-')) return '基线分支名不能以 "-" 开头。';
  if (/[\s~^:?*[\\]/.test(branch) || branch.includes('..') || branch.endsWith('/') || branch.endsWith('.lock')) {
    return `"${branch}" 不是合法的分支名。`;
  }
  return undefined;
}

function deliveryBlockedText(
  status: 'no_work_branch' | 'target_branch_not_found' | 'conflict_or_moved',
  targetBranch: string,
): string {
  switch (status) {
    case 'no_work_branch':
      return '交付准备失败：还没有 ensem/work 工作分支，先完成至少一个需求。';
    case 'target_branch_not_found':
      return `交付准备失败：目标分支 "${targetBranch}" 不存在或不可用。`;
    case 'conflict_or_moved':
      return `交付准备失败：ensem/work 与 "${targetBranch}" 无法自动合并（合并冲突或分支已移动）。请在项目目录里解决冲突并合并后，再重新发起交付。`;
  }
}

export async function executeRequestDeliveryApproval(args: {
  workspace: WorkspaceApi;
  store: Store;
  inbox: Inbox;
  project: Project | undefined;
  targetBranch?: string;
}): Promise<RequestDeliveryApprovalResult> {
  const prep = await executePrepareDelivery(args.workspace, args.project, args.targetBranch);
  if (prep.status === 'already_integrated') {
    args.store.insertEvent({
      id: randomUUID(),
      projectId: prep.project.id,
      type: 'delivery.already_integrated',
      payload: { targetBranch: prep.targetBranch, workSha: prep.workSha, targetSha: prep.targetSha },
    });
    return prep;
  }
  if (prep.status !== 'ready') {
    // 准备阶段失败过去只在界面上闪一条错误，用户以为「没反应」；落一张升级单让它出现在待你决策。
    if (prep.status !== 'no_project') {
      args.store.insertEvent({
        id: randomUUID(),
        projectId: prep.project.id,
        type: 'delivery.blocked',
        payload: {
          status: prep.status,
          targetBranch: prep.targetBranch,
          ...('workSha' in prep ? { workSha: prep.workSha } : {}),
        },
      });
      args.inbox.emitEscalation({
        projectId: prep.project.id,
        reason: 'delivery_blocked',
        from: prep.project.mainModel,
        text: deliveryBlockedText(prep.status, prep.targetBranch),
      });
    }
    return prep;
  }
  const binding = JSON.stringify({
    targetBranch: prep.targetBranch,
    expectedWorkSha: prep.workSha,
    expectedTargetSha: prep.targetSha,
    expectedTreeSha: prep.treeSha,
  });
  const existing = args.store
    .listInboxItems(prep.project.id, 'pending')
    .find(
      (it) =>
        it.kind === 'approval' &&
        it.reason === 'delivery_approval' &&
        it.context === binding,
    );
  const inboxItem =
    existing ??
    args.inbox.createApproval({
      projectId: prep.project.id,
      reason: 'delivery_approval',
      from: prep.project.mainModel,
      text: `批准将 ensem/work (${prep.workSha.slice(0, 8)}) 交付合并到分支 "${prep.targetBranch}" (${prep.targetSha.slice(0, 8)})，结果树 ${prep.treeSha.slice(0, 8)}？`,
      context: binding,
    });
  return {
    status: 'approval_requested',
    project: prep.project,
    targetBranch: prep.targetBranch,
    workSha: prep.workSha,
    targetSha: prep.targetSha,
    treeSha: prep.treeSha,
    inboxItem,
  };
}

export async function executeDeliver(
  workspace: WorkspaceApi,
  project: Project | undefined,
  opts?: {
    targetBranch?: string;
    expectedWorkSha?: string;
    expectedTargetSha?: string;
    expectedTreeSha?: string;
    approvalItemId?: string;
    signal?: AbortSignal;
    requireApproval?: boolean;
    store?: Store;
    inbox?: Inbox;
  },
): Promise<DeliverResult> {
  if (opts?.signal?.aborted) throw new DeliveryCanceledError();
  const prep = await executePrepareDelivery(workspace, project, opts?.targetBranch, opts?.signal).catch(error => {
    if (opts?.signal?.aborted && (error === opts.signal.reason ||
        (error instanceof GitCommandError && error.result.failure === 'aborted'))) throw new DeliveryCanceledError();
    throw error;
  });
  if (prep.status !== 'ready') {
    return prep;
  }
  const workSha = opts?.expectedWorkSha ?? prep.workSha;
  const targetSha = opts?.expectedTargetSha ?? prep.targetSha;
  const treeSha = opts?.expectedTreeSha ?? prep.treeSha;
  const needsApproval = Boolean(opts?.requireApproval || opts?.approvalItemId !== undefined);
  let approvedItemId: string | undefined;
  if (needsApproval) {
    const itemId = opts?.approvalItemId?.trim();
    const item = itemId && opts?.store ? opts.store.getInboxItem(itemId) : undefined;
    const binding = parseDeliveryBinding(item?.context);
    const valid = Boolean(
      item &&
        item.projectId === prep.project.id &&
        !item.threadId &&
        item.kind === 'approval' &&
        item.reason === 'delivery_approval' &&
        item.status === 'answered' &&
        item.answerKind === 'approve' &&
        item.consumedAt === undefined &&
        binding &&
        binding.targetBranch === prep.targetBranch &&
        binding.expectedWorkSha === workSha && workSha === prep.workSha &&
        binding.expectedTargetSha === targetSha && targetSha === prep.targetSha &&
        binding.expectedTreeSha === treeSha && treeSha === prep.treeSha,
    );
    if (!valid) {
      return {
        status: 'approval_required',
        project: prep.project,
        targetBranch: prep.targetBranch,
        workSha,
        message: `Delivery requires a current approved, unconsumed inbox item bound to the branch, work, target and tree SHAs. Request a new approval.`,
      };
    }
    approvedItemId = item!.id;
  }

  const res = await workspace.deliver(prep.project.dir, prep.targetBranch, workSha, {
    expectedTargetSha: targetSha,
    expectedTreeSha: treeSha,
    config: prep.project.config,
    ...(opts?.signal ? { signal: opts.signal } : {}),
    ...(opts?.store?.dataDir !== undefined ? { dataDir: opts.store.dataDir } : {}),
  });
  if (res.aborted) throw new DeliveryCanceledError();
  if (!res.merged) {
    if (res.gateFailure !== undefined) {
      const message = redactSecrets(res.gateFailure);
      opts?.store?.insertEvent({ id: randomUUID(), projectId: prep.project.id, type: 'delivery.gate_failed',
        payload: { targetBranch: prep.targetBranch, workSha, targetSha, treeSha, message },
      });
      if (needsApproval) {
        opts?.inbox?.emitEscalation({ projectId: prep.project.id, from: prep.project.mainModel,
          reason: 'delivery_blocked',
          text: `交付到 "${prep.targetBranch}" 的检查失败（${workSha.slice(0, 8)}），已保留现场。\n${message}\n\n处理完检查问题后，回到项目页重新点「交付到主分支」；这张单只需标记已读。`,
        });
      }
      return {
        status: 'gate_failed',
        project: prep.project,
        targetBranch: prep.targetBranch,
        workSha,
        message,
      };
    }
    if (res.targetNotFound) {
      return {
        status: 'target_branch_not_found',
        project: prep.project,
        targetBranch: prep.targetBranch,
        workSha,
      };
    }
    if (res.checkedOutAt) {
      if (needsApproval && opts?.inbox) {
        opts.inbox.emitEscalation({
          projectId: prep.project.id,
          from: prep.project.mainModel,
          reason: 'delivery_blocked',
          text: `目标分支 "${prep.targetBranch}" 已在其他 worktree 检出（${res.checkedOutAt}），交付已中止并保留现场。\n\n先切回该分支所属的工作区或关闭占用它的编辑器，再重新点「交付到主分支」。`,
        });
      }
      return {
        status: 'checked_out_elsewhere',
        project: prep.project,
        targetBranch: prep.targetBranch,
        workSha,
        checkedOutAt: res.checkedOutAt,
      };
    }
    if (needsApproval && opts?.inbox) {
      opts.inbox.emitEscalation({
        projectId: prep.project.id,
        from: prep.project.mainModel,
        reason: 'delivery_blocked',
        text: `交付 ensem/work (${workSha.slice(0, 8)}) 到 "${prep.targetBranch}" 失败（合并冲突或分支已移动），已保留现场。\n\n在项目目录里解决冲突、把 "${prep.targetBranch}" 合入 ensem/work 后，重新点「交付到主分支」。`,
      });
    }
    return {
      status: 'conflict_or_moved',
      project: prep.project,
      targetBranch: prep.targetBranch,
      workSha,
    };
  }
  if (approvedItemId && opts?.store) {
    opts.store.updateInboxItem(approvedItemId, { consumedAt: Date.now() });
  }
  if (opts?.store) {
    const deliveredIds = opts.store
      .listRequirements(prep.project.id)
      .filter((requirement) => requirement.merged && requirement.status === 'done')
      .map((requirement) => requirement.id);
    opts.store.insertEvent({
      id: randomUUID(),
      projectId: prep.project.id,
      type: 'delivery.delivered',
      payload: {
        targetBranch: prep.targetBranch,
        workSha,
        targetSha,
        requirementIds: deliveredIds,
      },
    });
  }
  return {
    status: 'delivered',
    project: prep.project,
    targetBranch: prep.targetBranch,
    workSha,
  };
}

export function getProjectBusyReason(
  store: Store,
  projectId: string,
  hasInProcessRun: boolean,
): 'active_delegation' | 'active_requirement' | null {
  if (store.isDelegationActivelyClaimed(projectId)) {
    return 'active_delegation';
  }
  for (const r of store.listRequirements(projectId)) {
    if (!r.merged && store.isRequirementActivelyClaimed(r.id)) {
      return 'active_requirement';
    }
  }
  if (hasInProcessRun) {
    return store.getDelegation(projectId) ? 'active_delegation' : 'active_requirement';
  }
  return null;
}

export function mapRejectedClaimResult(
  store: Store,
  inbox: Inbox,
  projectId: string,
  res: {
    reason:
      | 'active_delegation'
      | 'pending_delegation'
      | 'active_requirement'
      | 'request_id_conflict'
      | 'invalid_request_id'
      | 'project_paused';
    existing?: PendingDelegation;
    sameRequest?: boolean;
  },
  mode: 'fast' | 'discussion',
  requestId?: string,
): ExecutionResult {
  const project = store.getProject(projectId)!;
  switch (res.reason) {
    case 'invalid_request_id':
      return { status: 'invalid_request_id' };
    case 'request_id_conflict':
      return {
        status: 'request_id_conflict',
        project,
        requestId: requestId ?? '',
      };
    case 'project_paused':
      return buildPausedResult(projectId, store, inbox);
    case 'pending_delegation':
      return {
        status: 'pending_delegation_exists',
        project,
        delegation: res.existing!,
        mode,
        ...(res.sameRequest ? { sameRequest: true } : {}),
      };
    case 'active_delegation':
    case 'active_requirement':
      return {
        status: 'busy',
        project,
        reason: res.reason,
        ...(res.sameRequest ? { sameRequest: true } : {}),
      };
  }
}
