import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type {
  ChatThread,
  ConfirmedDecision,
  InboxItem,
  IncubationCommitBase,
  IncubationOptions,
  IncubationRecord,
  ModelId,
  ModelProfile,
  Project,
  Requirement,
} from '@ensem/shared';
import type { AgentRunner } from '../agents/runner.ts';
import type { Inbox } from '../inbox.ts';
import type { Availability } from '../models/availability.ts';
import type { Store } from '../store/repos.ts';
import { NeedsConsentError, ProjectDirectoryError } from '../workspace/git.ts';
import type { WorkBranchFile, WorkspaceApi } from '../workspace/git.ts';
import type { ChatUpdatedEvent, MessageAddedEvent } from './chat-types.ts';

const APPROVE_TEXT_RE = /^(y|yes|ok|approve|approved|lgtm|通过|批准|同意)$/i;
const DEFAULT_PROJECT_CALL_BUDGET = 60;

export interface IncubateThreadInput {
  threadId: string;
  projectName?: string;
  targetDir?: string;
  allowInit?: boolean;
  strictCritic?: boolean;
  setupCommand?: string;
  checkCommand?: string;
  callBudget?: number;
  requestId?: string;
  autoRun?: boolean;
}

export type CancelIncubationResult =
  | { ok: true; incubation: IncubationRecord; thread: ChatThread }
  | { ok: false; reason: 'not_found' | 'no_active_incubation'; message: string };

export type IncubateToProjectResult =
  | {
      status: 'awaiting_design_approval';
      incubation: IncubationRecord;
      inboxItem: InboxItem;
      guidanceSource: 'local-skill' | 'builtin';
      installHint?: string;
    }
  | {
      status: 'completed';
      incubation: IncubationRecord;
      project: Project;
      requirements: Requirement[];
      commitSha: string;
      designPath: string;
      planPath: string;
      guidanceSource: 'local-skill' | 'builtin';
      installHint?: string;
    }
  | { status: 'needs_consent'; dir: string; message: string }
  | { status: 'target_dir_busy'; targetDir: string; activeIncubationId: string; message: string }
  | {
      status: 'thread_busy';
      threadId: string;
      activeIncubationId?: string;
      activeTurnId?: string;
      message: string;
    }
  | {
      status:
        | 'not_found'
        | 'archived'
        | 'already_converted'
        | 'invalid_directory'
        | 'budget_exhausted'
        | 'failed';
      message: string;
      incubation?: IncubationRecord;
    };

export interface IncubationEngineDeps {
  store: Store;
  runner: AgentRunner;
  workspace: WorkspaceApi;
  inbox: Inbox;
  availability: Availability;
  profiles: readonly ModelProfile[];
  skillsDir?: string;
  timeoutMs?: number;
  resolveThreadDir?: (threadId: string) => string;
  trackTask?: <T>(task: Promise<T>) => Promise<T>;
  withDirLock?: <T>(dir: string, fn: () => Promise<T>) => Promise<T>;
  onAbortOtherProjectRuns?: (activeProjectId: string) => void;
  onMessageAdded?: (ev: MessageAddedEvent) => void;
  onChatUpdated?: (ev: ChatUpdatedEvent) => void;
  onProjectsChanged?: (projectId: string) => void;
  onProjectReadyToRun?: (projectId: string) => void;
  onSyncTranscript?: (threadId: string) => Promise<boolean>;
}

export function isActiveIncubationStage(stage: IncubationRecord['stage']): boolean {
  return stage !== 'completed' && stage !== 'failed';
}

export function parseDesignGateAnswer(
  answer: string | boolean,
): { approved: true } | { approved: false; feedback: string } {
  if (answer === true) return { approved: true };
  if (answer === false) {
    return { approved: false, feedback: '用户拒绝了当前版本设计方案，请根据意见重新修订。' };
  }
  const trimmed = answer.trim();
  if (APPROVE_TEXT_RE.test(trimmed)) return { approved: true };
  return { approved: false, feedback: trimmed || '请根据用户批注修订当前设计方案。' };
}

export function slugifyName(raw: string): string {
  const ascii = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return (ascii || 'project').slice(0, 48);
}

function formatDateYmd(ts: number): string {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function resolveExistingRealPath(path: string): string {
  return existsSync(path) ? realpathSync.native(path) : path;
}

/**
 * 孵化项目名称的唯一推导口径（由 incubate.ts、commitIncubationDocsToWorkBranch 与 recovery.ts 共用），
 * 确保首次提交与崩溃恢复计算出的设计/计划标题及 Git Tree SHA 完全一致。
 */
export function resolveIncubationProjectName(args: {
  explicitName?: string | undefined;
  linkedProject?: Pick<Project, 'name'> | undefined;
  thread: Pick<ChatThread, 'title'>;
}): string {
  return (
    args.explicitName?.trim() ||
    args.linkedProject?.name ||
    args.thread.title.trim() ||
    'ensem-project'
  );
}

export function dedupeQuestions(groups: ReadonlyArray<readonly string[] | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const group of groups) {
    if (!group) continue;
    for (const raw of group) {
      const q = raw.trim();
      if (!q) continue;
      const key = q.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(q);
    }
  }
  return out;
}

export function formatConfirmedDecisions(decisions: readonly ConfirmedDecision[]): string {
  if (decisions.length === 0) return '';
  return [
    '## Confirmed Decisions',
    ...decisions.map((d, i) => `${i + 1}. **${d.question}**: ${d.answer}`),
  ].join('\n');
}

export function buildDesignGateContext(args: {
  designSpec: string;
  questions: readonly string[];
  dissent: readonly string[];
}): string {
  const blocks: string[] = [];
  if (args.questions.length > 0) {
    blocks.push(
      ['## Open Questions for You', ...args.questions.map((q, i) => `${i + 1}. ${q}`)].join('\n'),
    );
  }
  if (args.dissent.length > 0) {
    blocks.push(['## Unresolved Peer Dissent', ...args.dissent.map((d) => `- ${d}`)].join('\n'));
  }
  blocks.push(args.designSpec.trim());
  return blocks.join('\n\n');
}

export function buildDesignMarkdown(args: {
  title: string;
  designVersion: number;
  designSpec: string;
  decisions: readonly ConfirmedDecision[];
  dissent: readonly string[];
}): string {
  const sections: string[] = [
    `# ${args.title} — Design Spec (v${args.designVersion})`,
    args.designSpec.trim(),
  ];
  const decisionsBlock = formatConfirmedDecisions(args.decisions);
  if (decisionsBlock) sections.push(decisionsBlock);
  if (args.dissent.length > 0) {
    sections.push(['## Recorded Dissent', ...args.dissent.map((d) => `- ${d}`)].join('\n'));
  }
  return `${sections.join('\n\n')}\n`;
}

export function buildPlanMarkdown(args: {
  title: string;
  implementationPlan: string;
  dissent: readonly string[];
  questions?: readonly string[];
}): string {
  const sections: string[] = [
    `# ${args.title} — Implementation Plan`,
    args.implementationPlan.trim(),
  ];
  if (args.questions && args.questions.length > 0) {
    sections.push(
      ['## Open Questions', ...args.questions.map((q, i) => `${i + 1}. ${q}`)].join('\n'),
    );
  }
  if (args.dissent.length > 0) {
    sections.push(['## Plan Review Dissent', ...args.dissent.map((d) => `- ${d}`)].join('\n'));
  }
  return `${sections.join('\n\n')}\n`;
}

function newIncubationWorkPaths(inc: IncubationRecord) {
  const stem = `docs/plans/${formatDateYmd(inc.createdAt)}-${inc.slug}-${inc.id}`;
  return { designPath: stem + '-design.md', planPath: stem + '-plan.md' };
}

export function incubationWorkPaths(inc: IncubationRecord): { designPath: string; planPath: string } {
  const next = newIncubationWorkPaths(inc);
  return {
    designPath: inc.options?.commitBase?.designPath ?? inc.designPath ?? next.designPath,
    planPath: inc.options?.commitBase?.planPath ?? inc.planPath ?? next.planPath,
  };
}

export function buildIncubationWorkFiles(args: {
  inc: IncubationRecord;
  thread: ChatThread;
  projectName: string;
  paths?: ReturnType<typeof incubationWorkPaths>;
}): { designPath: string; planPath: string; files: WorkBranchFile[] } {
  const { inc, thread, projectName } = args;
  const { designPath, planPath } = args.paths ?? incubationWorkPaths(inc);
  const designContent = buildDesignMarkdown({
    title: projectName,
    designVersion: inc.designVersion,
    designSpec: inc.designSpec ?? '',
    decisions: thread.confirmedDecisions ?? [],
    dissent: inc.options?.designDissent ?? inc.dissent,
  });
  const planContent = buildPlanMarkdown({
    title: projectName,
    implementationPlan: inc.implementationPlan ?? '',
    dissent: inc.options?.planDissent ?? [],
    questions: inc.options?.pendingQuestions ?? [],
  });
  return {
    designPath,
    planPath,
    files: [
      { path: designPath, content: designContent },
      { path: planPath, content: planContent },
    ],
  };
}

export function closePendingIncubationInboxItems(
  store: Store,
  inbox: Inbox,
  inc: Pick<IncubationRecord, 'id' | 'threadId' | 'projectId'>,
): void {
  const now = Date.now();
  const seen = new Set<string>();
  const scopes = [
    { threadId: inc.threadId },
    ...(inc.projectId ? [{ projectId: inc.projectId }] : []),
  ];
  for (const scope of scopes) {
    for (const item of store.listInboxItems(scope, 'pending')) {
      if (item.incubationId !== inc.id || seen.has(item.id)) continue;
      seen.add(item.id);
      store.updateInboxItem(item.id, {
        status: 'answered',
        answer: item.kind === 'approval' ? false : 'cancelled',
        answeredAt: now,
        consumedAt: now,
      });
      const fresh = store.getInboxItem(item.id);
      if (fresh) inbox.notifyItem(fresh);
    }
  }
}

export function evaluateDesignGateForIncubation(
  store: Store,
  inbox: Inbox,
  inc: IncubationRecord,
  expectedOwnerId: string,
):
  | { action: 'wait'; inboxItem: InboxItem }
  | { action: 'approve'; inboxItem: InboxItem }
  | { action: 'revise'; inboxItem: InboxItem; feedback: string } {
  let gateItem = inc.pendingInboxId ? store.getInboxItem(inc.pendingInboxId) : undefined;
  if (
    !gateItem ||
    gateItem.incubationId !== inc.id ||
    gateItem.designVersion !== inc.designVersion ||
    gateItem.reason !== 'design_approval'
  ) {
    gateItem = store
      .listInboxItems({ threadId: inc.threadId })
      .filter(
        (it) =>
          it.incubationId === inc.id &&
          it.designVersion === inc.designVersion &&
          it.reason === 'design_approval' &&
          it.consumedAt === undefined,
      )
      .at(-1);
  }
  if (!gateItem) {
    gateItem = inbox.createQuestion({
      threadId: inc.threadId,
      incubationId: inc.id,
      designVersion: inc.designVersion,
      reason: 'design_approval',
      from: store.getChatThread(inc.threadId)?.mainModel ?? 'main',
      text: `请审阅设计方案（v${inc.designVersion}）：回复 approve 批准，或回复批注触发修订。`,
      ...(inc.designSpec
        ? {
            context: buildDesignGateContext({
              designSpec: inc.designSpec,
              questions: inc.options?.pendingQuestions ?? [],
              dissent: inc.options?.designDissent ?? inc.dissent,
            }),
          }
        : {}),
    });
    store.updateIncubation(inc.id, { expectedOwnerId, pendingInboxId: gateItem.id });
    return { action: 'wait', inboxItem: gateItem };
  }
  if (gateItem.status !== 'answered' || gateItem.answer === undefined) {
    return { action: 'wait', inboxItem: gateItem };
  }
  const parsed = parseDesignGateAnswer(gateItem.answer);
  return parsed.approved
    ? { action: 'approve', inboxItem: gateItem }
    : { action: 'revise', inboxItem: gateItem, feedback: parsed.feedback };
}

export function ensureProjectForIncubation(
  store: Store,
  args: {
    thread: ChatThread;
    explicitProjectName?: string | undefined;
    defaultProjectName: string;
    targetDir: string;
    strictCritic?: boolean;
    setupCommand?: string;
    checkCommand?: string;
    callBudget?: number;
  },
): Project {
  const existing = store.findProjectByDir(args.targetDir);
  if (existing) {
    store.updateProject(existing.id, {
      ...(args.explicitProjectName !== undefined ? { name: args.explicitProjectName } : {}),
      status: 'active',
      selected: true,
      config: (cur) => ({
        ...cur,
        ...(args.callBudget !== undefined
          ? { callBudget: Math.max(1, Math.floor(args.callBudget)) }
          : {}),
        ...(args.setupCommand !== undefined ? { setupCommand: args.setupCommand } : {}),
        ...(args.checkCommand !== undefined ? { checkCommand: args.checkCommand } : {}),
        ...(args.strictCritic !== undefined ? { strictCritic: args.strictCritic } : {}),
      }),
    });
    return store.getProject(existing.id)!;
  }
  const allowedModels: ModelId[] = [...args.thread.participants];
  const mainModel = allowedModels.includes(args.thread.mainModel)
    ? args.thread.mainModel
    : allowedModels[0]!;
  return store.insertProject({
    id: randomUUID(),
    name: args.defaultProjectName,
    dir: args.targetDir,
    status: 'active',
    selected: true,
    allowedModels,
    mainModel,
    config: {
      callBudget:
        args.callBudget !== undefined
          ? Math.max(1, Math.floor(args.callBudget))
          : DEFAULT_PROJECT_CALL_BUDGET,
      ...(args.setupCommand !== undefined ? { setupCommand: args.setupCommand } : {}),
      ...(args.checkCommand !== undefined ? { checkCommand: args.checkCommand } : {}),
      ...(args.strictCritic ? { strictCritic: true } : {}),
    },
  });
}

export async function commitIncubationDocsToWorkBranch(args: {
  store: Store;
  workspace: WorkspaceApi;
  inc: IncubationRecord;
  thread: ChatThread;
  projectName: string;
  targetDir: string;
  expectedOwnerId: string;
  signal: AbortSignal;
  assertOwned: () => void;
}): Promise<
  | { ok: true; commitSha: string; designPath: string; planPath: string; inc: IncubationRecord }
  | { ok: false; reason: string }
> {
  const { store, workspace, thread, projectName, targetDir, expectedOwnerId } = args;
  let inc = args.inc;
  if (!workspace.commitFilesToWorkBranch) {
    return { ok: false, reason: 'Workspace manager does not support commitFilesToWorkBranch.' };
  }
  args.assertOwned();

  let built = buildIncubationWorkFiles({ inc, thread, projectName });
  const saveCommitBase = (expectedWorkSha: string, commitMessage: string): IncubationCommitBase => {
    const commitBase: IncubationCommitBase = {
      expectedWorkSha,
      designPath: built.designPath,
      planPath: built.planPath,
      commitMessage,
    };
    inc = store.updateIncubation(inc.id, {
      expectedOwnerId,
      designPath: built.designPath,
      planPath: built.planPath,
      options: { ...(inc.options ?? {}), commitBase },
    });
    return commitBase;
  };

  let meta = inc.options?.commitBase;
  if (!meta) {
    const workSha = await workspace.readWorkHead(targetDir);
    args.assertOwned();
    if (!workSha) {
      return { ok: false, reason: 'ensem/work branch is missing.' };
    }
    meta = saveCommitBase(workSha, `docs(plans): incubate ${projectName} design and plan`);
  }

  const publish = async (checkpoint: IncubationCommitBase) => {
    args.assertOwned();
    const result = await workspace.commitFilesToWorkBranch!(targetDir, built.files, checkpoint.commitMessage, {
      expectedWorkSha: checkpoint.expectedWorkSha, incubationId: inc.id, createOnly: true,
    });
    args.assertOwned();
    return result;
  };
  let res = await publish(meta);

  if (!res.committed && res.reason === 'work_moved') {
    const latestWorkSha =
      res.currentWorkSha ??
      (await workspace.readWorkHead(targetDir));
    args.assertOwned();
    if (latestWorkSha && latestWorkSha !== meta.expectedWorkSha) {
      meta = saveCommitBase(latestWorkSha, meta.commitMessage);
      res = await publish(meta);
    }
  }
  if (!res.committed && res.reason === 'path_exists') {
    const paths = newIncubationWorkPaths(inc);
    if (paths.designPath !== built.designPath || paths.planPath !== built.planPath) {
      built = buildIncubationWorkFiles({ inc, thread, projectName, paths });
      meta = saveCommitBase(meta.expectedWorkSha, meta.commitMessage);
      res = await publish(meta);
    }
  }
  if (!res.committed) {
    return { ok: false, reason: `Failed to commit incubation docs to ensem/work (${res.reason}).` };
  }
  return {
    ok: true,
    commitSha: res.commitSha,
    designPath: meta.designPath,
    planPath: meta.planPath,
    inc,
  };
}

export async function ensureIncubationTargetDir(args: {
  workspace: WorkspaceApi;
  rawTargetDir: string;
  existingForThread: IncubationRecord | undefined;
  persistedOpts: IncubationOptions;
  allowInit: boolean | undefined;
  runInDirLock: <T>(dir: string, fn: () => Promise<T>) => Promise<T>;
}): Promise<
  | { ok: true; initialRepoMode: 'new-empty' | 'existing-repo' }
  | { ok: false; result: IncubateToProjectResult }
> {
  if (args.persistedOpts.initialized) {
    return { ok: true, initialRepoMode: args.persistedOpts.initialRepoMode ?? 'existing-repo' };
  }
  const { rawTargetDir } = args;
  const dirExistedBefore = existsSync(rawTargetDir);
  if (dirExistedBefore && !statSync(rawTargetDir).isDirectory()) {
    return {
      ok: false,
      result: {
        status: 'invalid_directory',
        message: `Target path exists and is not a directory: ${rawTargetDir}`,
      },
    };
  }
  const hadGitBefore = dirExistedBefore && existsSync(join(rawTargetDir, '.git'));
  if (dirExistedBefore && !hadGitBefore && !args.allowInit && !args.existingForThread?.allowInit) {
    return {
      ok: false,
      result: {
        status: 'needs_consent',
        dir: rawTargetDir,
        message: `Directory "${rawTargetDir}" is not a Git repository. Pass allowInit=true to initialize it.`,
      },
    };
  }
  const initOutcome = await args.runInDirLock(rawTargetDir, async () => {
    if (!dirExistedBefore) mkdirSync(rawTargetDir, { recursive: true });
    try {
      await args.workspace.initProject(rawTargetDir, {
        allowInit: !dirExistedBefore || Boolean(args.allowInit || args.existingForThread?.allowInit),
      });
      return { ok: true as const };
    } catch (err) {
      if (err instanceof NeedsConsentError) {
        return { ok: false as const, status: 'needs_consent' as const, message: err.message };
      }
      if (err instanceof ProjectDirectoryError) {
        return { ok: false as const, status: 'invalid_directory' as const, message: err.message };
      }
      throw err;
    }
  });
  if (!initOutcome.ok) {
    return {
      ok: false,
      result:
        initOutcome.status === 'needs_consent'
          ? { status: 'needs_consent', dir: rawTargetDir, message: initOutcome.message }
          : { status: 'invalid_directory', message: initOutcome.message },
    };
  }
  return { ok: true, initialRepoMode: dirExistedBefore ? 'existing-repo' : 'new-empty' };
}

export function claimOrCreateIncubationRecord(args: {
  store: Store;
  thread: ChatThread;
  existingForThread: IncubationRecord | undefined;
  linkedProject: Project | undefined;
  incubationId: string;
  trimmedReqId: string | undefined;
  canonicalTargetDir: string;
  normalizedDir: string;
  slug: string;
  strictCritic: boolean | undefined;
  allowInit: boolean;
  mergedOptions: IncubationOptions;
  runOwnerId: string;
  brainGuidance: { source: 'local-skill' | 'builtin'; installHint?: string };
  onChatUpdated?: ((ev: ChatUpdatedEvent) => void) | undefined;
}): { ok: true; inc: IncubationRecord } | { ok: false; result: IncubateToProjectResult } {
  const { store } = args;
  if (args.existingForThread) {
    const inc = store.updateIncubation(args.existingForThread.id, {
      expectedOwnerId: args.existingForThread.ownerId ?? null,
      options: args.mergedOptions,
      ownerId: args.runOwnerId,
      claimedAt: Date.now(),
    });
    return { ok: true, inc };
  }
  try {
    const inc = store.insertIncubation({
      id: args.incubationId,
      threadId: args.thread.id,
      ...(args.trimmedReqId !== undefined ? { requestId: args.trimmedReqId } : {}),
      ...(args.linkedProject ? { projectId: args.linkedProject.id } : {}),
      targetDir: args.canonicalTargetDir,
      slug: args.slug,
      stage: 'designing',
      strictCritic: Boolean(args.strictCritic),
      allowInit: args.allowInit,
      designVersion: 1,
      options: args.mergedOptions,
      ownerId: args.runOwnerId,
      claimedAt: Date.now(),
    });
    if (args.thread.status === 'chatting') {
      const updatedThread = store.updateChatThread(args.thread.id, { status: 'incubating' });
      args.onChatUpdated?.({ threadId: args.thread.id, thread: updatedThread });
    }
    if (args.brainGuidance.source === 'builtin') {
      store.insertEvent({
        id: randomUUID(),
        projectId: args.linkedProject?.id ?? null,
        requirementId: null,
        type: 'incubation.guidance_fallback',
        payload: {
          incubationId: inc.id,
          threadId: args.thread.id,
          installHint: args.brainGuidance.installHint,
        },
      });
    }
    return { ok: true, inc };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/UNIQUE constraint failed/i.test(msg)) {
      const conflicting = store
        .listIncubations()
        .find((it) => isActiveIncubationStage(it.stage) && it.targetDir === args.normalizedDir);
      if (conflicting && conflicting.threadId !== args.thread.id) {
        return {
          ok: false,
          result: {
            status: 'target_dir_busy',
            targetDir: args.canonicalTargetDir,
            activeIncubationId: conflicting.id,
            message: `Another incubation (${conflicting.id}) is already active for ${args.canonicalTargetDir}`,
          },
        };
      }
      return {
        ok: false,
        result: {
          status: 'thread_busy',
          threadId: args.thread.id,
          message: `Incubation already active for thread ${args.thread.id}`,
        },
      };
    }
    throw err;
  }
}
