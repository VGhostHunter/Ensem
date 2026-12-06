import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  CallBudgetSchema,
  DraftReviewSchema,
  IncubationDesignSchema,
  IncubationPlanSchema,
  MAX_CALL_BUDGET,
} from '@ensem/shared';
import type {
  ChatMessage,
  ChatThread,
  IncubationOptions,
  IncubationRecord,
  InvocationScope,
  ModelId,
  ModelProfile,
} from '@ensem/shared';
import type { RunRequest, RunResult, Sandbox } from '../agents/runner.ts';
import { isBudgetEscalation } from '../answer.ts';
import { runReviewConvergence } from '../discussion/convergence.ts';
import { createBudgetScope } from '../orchestrator/invocation.ts';
import { splitPlanIntoRequirements } from '../orchestrator/planner.ts';
import { loadSuperpowersGuidance } from '../skills/superpowers.ts';
import { normalizeDirPath } from '../store/mappers.ts';
import {
  DispatchChangedError,
  registerLiveOwner,
  unregisterLiveOwner,
} from '../store/tx.ts';
import type { UpdateIncubationPatch } from '../store/types.ts';
import { DEFAULT_MAX_BACKFILL_CHARS, prepareMemberChatPrompt } from './chat-context.ts';
import {
  buildDesignGateContext,
  claimOrCreateIncubationRecord,
  closePendingIncubationInboxItems,
  commitIncubationDocsToWorkBranch,
  dedupeQuestions,
  ensureIncubationTargetDir,
  ensureProjectForIncubation,
  evaluateDesignGateForIncubation,
  formatConfirmedDecisions,
  incubationWorkPaths,
  isActiveIncubationStage,
  parseDesignGateAnswer,
  resolveExistingRealPath,
  resolveIncubationProjectName,
  slugifyName,
} from './incubate-helpers.ts';
import type {
  CancelIncubationResult,
  IncubateThreadInput,
  IncubateToProjectResult,
  IncubationEngineDeps,
} from './incubate-helpers.ts';

export { parseDesignGateAnswer };
export type {
  CancelIncubationResult,
  IncubateThreadInput,
  IncubateToProjectResult,
  IncubationEngineDeps,
};

const DEFAULT_INCUBATION_TIMEOUT_MS = 180_000;

class ThreadBudgetExhaustedError extends Error {
  constructor() {
    super('Chat thread call budget exhausted during incubation');
    this.name = 'ThreadBudgetExhaustedError';
  }
}

class IncubationAbortedError extends Error {
  constructor() {
    super('Incubation aborted');
    this.name = 'IncubationAbortedError';
  }
}

interface StageRunContext {
  thread: ChatThread;
  inc: IncubationRecord;
  mainProfile: ModelProfile;
  peerProfiles: readonly ModelProfile[];
  projectName: string;
  explicitProjectName?: string | undefined;
  canonicalTargetDir: string;
  workCwd: string;
  sandbox: Sandbox;
  ownerId: string;
  signal: AbortSignal;
  mergedOptions: IncubationOptions;
  guidanceMeta: { guidanceSource: 'local-skill' | 'builtin'; installHint?: string };
  brainGuidanceText: string;
  planGuidanceText: string;
  setupCommand?: string | undefined;
  checkCommand?: string | undefined;
  callBudget?: number | undefined;
  autoRun: boolean;
  runInDirLock: <T>(dir: string, fn: () => Promise<T>) => Promise<T>;
}

export class IncubationEngine {
  readonly #deps: IncubationEngineDeps;
  readonly #controllers = new Map<string, AbortController>();
  readonly #activeTasks = new Set<Promise<unknown>>();
  readonly #peerReviews = new Map<string, number>();
  #closed = false;

  constructor(deps: IncubationEngineDeps) {
    this.#deps = deps;
  }

  listIncubations(threadId?: string): IncubationRecord[] {
    return this.#deps.store.listIncubations(threadId).map((record) => this.#withActivity(record));
  }

  getIncubation(id: string): IncubationRecord | undefined {
    const record = this.#deps.store.getIncubation(id);
    return record ? this.#withActivity(record) : undefined;
  }

  #withActivity(record: IncubationRecord): IncubationRecord {
    return this.#peerReviews.has(record.id) && (record.stage === 'designing' || record.stage === 'planning')
      ? { ...record, activity: 'peer_review' }
      : record;
  }

  abortAll(): void {
    this.#closed = true;
    for (const controller of this.#controllers.values()) {
      controller.abort();
    }
    this.#controllers.clear();
  }

  async waitForIdle(): Promise<void> {
    while (this.#activeTasks.size > 0) {
      await Promise.allSettled([...this.#activeTasks]);
    }
  }

  hasLiveWork(): boolean {
    return this.#activeTasks.size > 0 || this.#controllers.size > 0;
  }

  cancelIncubation(threadId: string): CancelIncubationResult {
    const store = this.#deps.store;
    const thread = store.getChatThread(threadId);
    if (!thread) {
      return { ok: false, reason: 'not_found', message: `Chat thread not found: ${threadId}` };
    }
    const activeInc = store
      .listIncubations(threadId)
      .find((inc) => isActiveIncubationStage(inc.stage));
    if (!activeInc) {
      return {
        ok: false,
        reason: 'no_active_incubation',
        message: `No active incubation found for chat thread: ${threadId}`,
      };
    }
    this.#controllers.get(threadId)?.abort();
    const updatedInc = store.updateIncubation(activeInc.id, {
      stage: 'failed',
      pendingInboxId: null,
      ownerId: null,
      claimedAt: null,
    });
    closePendingIncubationInboxItems(store, this.#deps.inbox, updatedInc);
    const updatedThread = this.#restoreThreadAfterAbortOrFailure(threadId);
    if (updatedThread.status !== 'chatting') this.#deps.onChatUpdated?.({ threadId, thread: updatedThread });
    return { ok: true, incubation: updatedInc, thread: updatedThread };
  }

  incubateToProject(input: IncubateThreadInput): Promise<IncubateToProjectResult> {
    if (this.#closed) {
      return Promise.resolve({ status: 'failed', message: 'Incubation engine is closing.' });
    }
    const task = this.#runIncubateToProject(input);
    this.#activeTasks.add(task);
    const tracked = this.#deps.trackTask ? this.#deps.trackTask(task) : task;
    const cleanup = () => {
      this.#activeTasks.delete(task);
    };
    void task.then(cleanup, cleanup);
    return tracked;
  }

  async #runIncubateToProject(input: IncubateThreadInput): Promise<IncubateToProjectResult> {
    const store = this.#deps.store;
    if (input.callBudget !== undefined && !CallBudgetSchema.safeParse(input.callBudget).success) {
      return { status: 'failed', message: 'Project call budget must be an integer between 1 and ' + MAX_CALL_BUDGET + '.' };
    }
    const thread = store.getChatThread(input.threadId);
    if (!thread) {
      return { status: 'not_found', message: `Chat thread not found: ${input.threadId}` };
    }
    if (thread.status === 'archived') {
      return { status: 'archived', message: `Chat thread is archived: ${thread.id}` };
    }

    const brainGuidance = loadSuperpowersGuidance('brainstorming', {
      ...(this.#deps.skillsDir !== undefined ? { skillsDir: this.#deps.skillsDir } : {}),
    });
    const planGuidance = loadSuperpowersGuidance('writing-plans', {
      ...(this.#deps.skillsDir !== undefined ? { skillsDir: this.#deps.skillsDir } : {}),
    });
    const guidanceMeta = {
      guidanceSource: brainGuidance.source,
      ...(brainGuidance.installHint ? { installHint: brainGuidance.installHint } : {}),
    };

    const threadIncubations = store.listIncubations(thread.id);
    const trimmedReqId = input.requestId?.trim();
    const matchedByReqId = trimmedReqId
      ? threadIncubations.find((inc) => inc.requestId === trimmedReqId)
      : undefined;
    if (matchedByReqId) {
      if (matchedByReqId.stage === 'completed') {
        const linkedProj = matchedByReqId.projectId
          ? store.getProject(matchedByReqId.projectId)
          : store.findProjectByDir(resolveExistingRealPath(matchedByReqId.targetDir));
        if (linkedProj) {
          const reqs = store
            .listRequirements(linkedProj.id)
            .filter((r) => r.delegationId === matchedByReqId.id);
          return {
            status: 'completed',
            incubation: matchedByReqId,
            project: linkedProj,
            requirements: reqs,
            commitSha: matchedByReqId.commitSha ?? '',
            designPath: matchedByReqId.designPath ?? '',
            planPath: matchedByReqId.planPath ?? '',
            ...guidanceMeta,
          };
        }
      }
      if (matchedByReqId.stage === 'failed') {
        return {
          status: 'failed',
          incubation: matchedByReqId,
          message: `Previous incubation for requestId "${trimmedReqId}" already ended in failed state.`,
        };
      }
    }

    const existingForThread =
      (matchedByReqId && isActiveIncubationStage(matchedByReqId.stage)
        ? matchedByReqId
        : undefined) ?? threadIncubations.find((inc) => isActiveIncubationStage(inc.stage));

    // Only allow a converted thread to start a fresh incubation if it is a project-linked chat
    // that has never completed an incubation before and targets its bound project directory.
    const hasCompletedIncubation = threadIncubations.some((it) => it.stage === 'completed');
    const linkedProject = thread.projectId ? store.getProject(thread.projectId) : undefined;
    if (thread.status === 'converted' && !existingForThread) {
      if (hasCompletedIncubation || !linkedProject) {
        return {
          status: 'already_converted',
          message: `Chat thread ${thread.id} is already converted to a project.`,
        };
      }
      if (
        input.targetDir?.trim() &&
        normalizeDirPath(resolve(input.targetDir.trim())) !== normalizeDirPath(linkedProject.dir)
      ) {
        return {
          status: 'already_converted',
          message: `Chat thread ${thread.id} is already bound to project "${linkedProject.name}" (${linkedProject.dir}).`,
        };
      }
    }

    const persistedOpts = existingForThread?.options ?? {};
    const explicitProjectName = input.projectName?.trim() || persistedOpts.projectName;
    const projectName = resolveIncubationProjectName({
      explicitName: explicitProjectName,
      linkedProject,
      thread,
    });
    const setupCommand = input.setupCommand ?? persistedOpts.setupCommand;
    const checkCommand = input.checkCommand ?? persistedOpts.checkCommand;
    const callBudget = input.callBudget ?? persistedOpts.callBudget;
    const autoRun = input.autoRun ?? persistedOpts.autoRun ?? true;

    const slug = existingForThread?.slug ?? slugifyName(projectName);
    const defaultTargetDir = linkedProject
      ? linkedProject.dir
      : join(homedir(), 'Projects', projectName);
    const candidateTargetDir = input.targetDir?.trim()
      ? resolve(input.targetDir.trim())
      : defaultTargetDir;
    const chosenTargetDir = existingForThread
      ? input.targetDir?.trim() &&
        normalizeDirPath(candidateTargetDir) === existingForThread.targetDir
        ? candidateTargetDir
        : existingForThread.targetDir
      : candidateTargetDir;
    const rawTargetDir = resolveExistingRealPath(chosenTargetDir);
    const normalizedDir = normalizeDirPath(rawTargetDir);

    const runOwnerId = store.createOwnerId();
    // Hold the thread and target across all asynchronous workspace preparation.
    const admission = store.claimIncubationAdmission({
      threadId: thread.id,
      targetDir: rawTargetDir,
      ownerId: runOwnerId,
      ...(existingForThread ? { expectedIncubationId: existingForThread.id } : {}),
    });
    switch (admission.status) {
      case 'not_found':
        return { status: 'not_found', message: `Chat thread not found: ${thread.id}` };
      case 'archived':
        return { status: 'archived', message: `Chat thread is archived: ${thread.id}` };
      case 'turn_busy':
        return {
          status: 'thread_busy',
          threadId: thread.id,
          activeTurnId: admission.turnId,
          message: `Chat thread ${thread.id} has an active turn (${admission.turnId}).`,
        };
      case 'thread_busy':
        return {
          status: 'thread_busy',
          threadId: thread.id,
          activeIncubationId: admission.incubationId,
          message: `Incubation is already running for chat thread ${thread.id}.`,
        };
      case 'target_dir_busy':
        return {
          status: 'target_dir_busy',
          targetDir: rawTargetDir,
          activeIncubationId: admission.incubationId,
          message: `Another incubation is already active for target directory: ${rawTargetDir}`,
        };
    }
    // Cover the held admission with in-process retirement protection before yielding or notifying.
    const controller = new AbortController();
    registerLiveOwner(runOwnerId);
    this.#controllers.set(thread.id, controller);

    const runInDirLock = <T>(dir: string, fn: () => Promise<T>): Promise<T> =>
      this.#deps.withDirLock ? this.#deps.withDirLock(dir, fn) : fn();

    let activeIncId: string | undefined = existingForThread?.id;

    try {
      this.#deps.onChatUpdated?.({ threadId: thread.id, thread });
      this.#consumeAnsweredBudgetEscalations({ threadId: thread.id }, runOwnerId);

      const dirInit = await ensureIncubationTargetDir({
        workspace: this.#deps.workspace,
        rawTargetDir,
        existingForThread,
        persistedOpts,
        allowInit: input.allowInit,
        runInDirLock,
      });
      if (!dirInit.ok) return dirInit.result;
      if (controller.signal.aborted) throw new IncubationAbortedError();

      const canonicalTargetDir = resolveExistingRealPath(rawTargetDir);
      const sandbox: Sandbox = dirInit.initialRepoMode === 'existing-repo' ? 'read-only' : 'none';
      const workCwd =
        sandbox === 'read-only'
          ? canonicalTargetDir
          : this.#deps.resolveThreadDir
            ? this.#deps.resolveThreadDir(thread.id)
            : canonicalTargetDir;
      if (workCwd !== canonicalTargetDir) mkdirSync(workCwd, { recursive: true });

      const mergedOptions: IncubationOptions = {
        ...persistedOpts,
        ...(explicitProjectName !== undefined ? { projectName: explicitProjectName } : {}),
        ...(setupCommand !== undefined ? { setupCommand } : {}),
        ...(checkCommand !== undefined ? { checkCommand } : {}),
        ...(callBudget !== undefined ? { callBudget } : {}),
        autoRun,
        initialRepoMode: dirInit.initialRepoMode,
        initialized: true,
      };

      const claimed = claimOrCreateIncubationRecord({
        store,
        thread,
        existingForThread,
        linkedProject,
        incubationId: admission.incubationId,
        trimmedReqId,
        canonicalTargetDir,
        normalizedDir,
        slug,
        strictCritic: input.strictCritic,
        allowInit: dirInit.initialRepoMode === 'new-empty' || Boolean(input.allowInit),
        mergedOptions,
        runOwnerId,
        brainGuidance,
        onChatUpdated: this.#deps.onChatUpdated,
      });
      if (!claimed.ok) return claimed.result;
      let inc = claimed.inc;
      activeIncId = inc.id;

      const mainProfile = this.#findProfile(thread.mainModel);
      if (!mainProfile) {
        return this.#failAndRelease(inc, runOwnerId, `Main model profile not found: ${thread.mainModel}`);
      }
      const peerProfiles = thread.participants
        .filter((id) => id !== mainProfile.id)
        .map((id) => this.#findProfile(id))
        .filter((p): p is ModelProfile => p !== undefined);

      let revisionFeedback: string | undefined;
      if (inc.stage === 'awaiting_design_approval') {
        const gateRes = evaluateDesignGateForIncubation(store, this.#deps.inbox, inc, runOwnerId);
        if (gateRes.action === 'wait') {
          inc = this.#ownedUpdate(inc.id, runOwnerId, controller.signal, {
            ownerId: null,
            claimedAt: null,
          });
          return {
            status: 'awaiting_design_approval',
            incubation: inc,
            inboxItem: gateRes.inboxItem,
            ...guidanceMeta,
          };
        }
        store.updateInboxItem(gateRes.inboxItem.id, { consumedAt: Date.now() });
        if (gateRes.action === 'revise') {
          revisionFeedback = gateRes.feedback;
          inc = this.#ownedUpdate(inc.id, runOwnerId, controller.signal, {
            stage: 'designing',
            designVersion: inc.designVersion + 1,
            approvedDesignVersion: null,
            pendingInboxId: null,
          });
        } else {
          inc = this.#ownedUpdate(inc.id, runOwnerId, controller.signal, {
            stage: 'planning',
            approvedDesignVersion: inc.designVersion,
            pendingInboxId: null,
          });
        }
      }

      const ctx: StageRunContext = {
        thread,
        inc,
        mainProfile,
        peerProfiles,
        projectName,
        explicitProjectName,
        canonicalTargetDir,
        workCwd,
        sandbox,
        ownerId: runOwnerId,
        signal: controller.signal,
        mergedOptions,
        guidanceMeta,
        brainGuidanceText: brainGuidance.text,
        planGuidanceText: planGuidance.text,
        setupCommand,
        checkCommand,
        callBudget,
        autoRun,
        runInDirLock,
      };

      if (ctx.inc.stage === 'designing') {
        return await this.#stepDesigning(ctx, revisionFeedback);
      }
      if (ctx.inc.stage === 'planning') {
        const planErr = await this.#stepPlanning(ctx);
        if (planErr) return planErr;
      }
      if (ctx.inc.stage === 'committing') {
        const commitErr = await this.#stepCommitting(ctx);
        if (commitErr) return commitErr;
      }
      if (ctx.inc.stage === 'splitting') {
        return await this.#stepSplitting(ctx);
      }

      return this.#failAndRelease(ctx.inc, runOwnerId, `Unexpected incubation stage: ${ctx.inc.stage}`);
    } catch (err) {
      if (err instanceof IncubationAbortedError || err instanceof DispatchChangedError) {
        const cur = activeIncId ? store.getIncubation(activeIncId) : undefined;
        if (cur && isActiveIncubationStage(cur.stage) && cur.ownerId === runOwnerId) {
          try {
            store.updateIncubation(cur.id, {
              expectedOwnerId: runOwnerId,
              ownerId: null,
              claimedAt: null,
            });
          } catch {}
        }
        return {
          status: 'failed',
          ...(cur ? { incubation: store.getIncubation(cur.id) ?? cur } : {}),
          message: 'Incubation aborted',
        };
      }
      if (err instanceof ThreadBudgetExhaustedError) {
        const latestInc = activeIncId ? store.getIncubation(activeIncId) : undefined;
        if (latestInc && isActiveIncubationStage(latestInc.stage) && latestInc.ownerId === runOwnerId) {
          try {
            store.updateIncubation(latestInc.id, {
              expectedOwnerId: runOwnerId,
              ownerId: null,
              claimedAt: null,
            });
          } catch {}
        }
        const latestThread = store.getChatThread(thread.id) ?? thread;
        this.#deps.inbox.emitEscalation({
          threadId: thread.id,
          ...(latestInc ? { incubationId: latestInc.id } : {}),
          reason: 'budget',
          from: latestThread.mainModel,
          text: `群聊「${latestThread.title}」在孵化期间达到调用预算上限（${latestThread.callBudget}）。请回复 +10 增加额度后重试孵化。`,
        });
        return {
          status: 'budget_exhausted',
          ...(latestInc ? { incubation: store.getIncubation(latestInc.id) ?? latestInc } : {}),
          message: err.message,
        };
      }
      throw err;
    } finally {
      try {
        store.releaseIncubationAdmission(thread.id, runOwnerId);
      } finally {
        this.#controllers.delete(thread.id);
        unregisterLiveOwner(runOwnerId);
      }
      const latestThread = store.getChatThread(thread.id);
      if (latestThread) this.#deps.onChatUpdated?.({ threadId: thread.id, thread: latestThread });
    }
  }

  async #runStageDraftAndReview<T>(args: {
    ctx: StageRunContext;
    schema: NonNullable<RunRequest<T>['schema']>;
    initialRound: number;
    initialPrompt: string;
    approveMessage: string;
    objectPrefix: string;
    buildPeerPrompt: (peer: ModelProfile, draft: string, round: number) => string;
    buildRevisePrompt: (draft: string, objectionsText: string) => string;
    extractDraft: (json: T) => string;
    extractQuestions: (json: T) => readonly string[];
  }): Promise<
    | { ok: true; draft: string; dissent: string[]; questions: string[] }
    | { ok: false; errorMessage: string }
  > {
    const { ctx } = args;
    const store = this.#deps.store;
    const draftRes = await this.#runThreadCall({
      thread: store.getChatThread(ctx.thread.id)!,
      profile: ctx.mainProfile,
      role: 'main',
      round: args.initialRound,
      cwd: ctx.workCwd,
      sandbox: ctx.sandbox,
      schema: args.schema,
      ownerId: ctx.ownerId,
      signal: ctx.signal,
      prompt: args.initialPrompt,
    });
    this.#assertOwned(ctx.inc.id, ctx.ownerId, ctx.signal);
    if (!draftRes.ok || !draftRes.json) {
      return { ok: false, errorMessage: draftRes.diagnostic ?? draftRes.text };
    }

    const collectedQuestions = [...args.extractQuestions(draftRes.json)];
    const conv = await runReviewConvergence({
      initialDraft: args.extractDraft(draftRes.json),
      maxRounds: 2,
      getPeers: () => ctx.peerProfiles.filter((p) => this.#deps.availability.isUp(p.id)),
      expectedVoterCount: () => ctx.peerProfiles.length,
      reviewPeer: async (peer, draft, round) => {
        const thread = store.getChatThread(ctx.thread.id)!;
        const count = this.#peerReviews.get(ctx.inc.id) ?? 0;
        this.#peerReviews.set(ctx.inc.id, count + 1);
        try {
          if (count === 0) this.#deps.onChatUpdated?.({ threadId: thread.id, thread });
          return await this.#runThreadCall({
            thread,
            profile: peer,
            role: 'discussant',
            round,
            cwd: ctx.workCwd,
            sandbox: ctx.sandbox,
            schema: DraftReviewSchema,
            ownerId: ctx.ownerId,
            signal: ctx.signal,
            prompt: args.buildPeerPrompt(peer, draft, round),
          });
        } finally {
          const remaining = this.#peerReviews.get(ctx.inc.id)! - 1;
          if (remaining > 0) {
            this.#peerReviews.set(ctx.inc.id, remaining);
          } else {
            this.#peerReviews.delete(ctx.inc.id);
            this.#deps.onChatUpdated?.({ threadId: ctx.thread.id, thread: store.getChatThread(ctx.thread.id)! });
          }
        }
      },
      onPeerReview: ({ peer, result }) => {
        if (!result.ok || !result.json) {
          this.#deps.availability.recordError(peer.id, result.error, result.retryAfterMs, result.resetAt);
          return;
        }
        this.#assertOwned(ctx.inc.id, ctx.ownerId, ctx.signal);
        const text =
          result.json.verdict === 'approve'
            ? args.approveMessage
            : `${args.objectPrefix}\n${result.json.objections.map((o) => `- ${o}`).join('\n')}`;
        this.#appendThreadMessage(
          ctx.thread.id,
          peer.id,
          text,
          result.json.verdict === 'object' ? 'critic' : undefined,
        );
      },
      onQuestions: async (qs) => {
        collectedQuestions.push(...qs);
      },
      reviseDraft: async ({ draft, round, objections }) => {
        this.#assertOwned(ctx.inc.id, ctx.ownerId, ctx.signal);
        const objectionsText = objections.map((o) => `- [${o.from}] ${o.text}`).join('\n');
        const revRes = await this.#runThreadCall({
          thread: store.getChatThread(ctx.thread.id)!,
          profile: ctx.mainProfile,
          role: 'main',
          round: round + 1,
          cwd: ctx.workCwd,
          sandbox: ctx.sandbox,
          schema: args.schema,
          ownerId: ctx.ownerId,
          signal: ctx.signal,
          prompt: args.buildRevisePrompt(draft, objectionsText),
        });
        this.#assertOwned(ctx.inc.id, ctx.ownerId, ctx.signal);
        if (!revRes.ok || !revRes.json) return draft;
        collectedQuestions.push(...args.extractQuestions(revRes.json));
        return args.extractDraft(revRes.json);
      },
    });
    this.#assertOwned(ctx.inc.id, ctx.ownerId, ctx.signal);
    return {
      ok: true,
      draft: conv.draft,
      dissent: conv.objections.map((o) => `[${o.from}] ${o.text}`),
      questions: dedupeQuestions([collectedQuestions]),
    };
  }

  async #stepDesigning(
    ctx: StageRunContext,
    revisionFeedback?: string,
  ): Promise<IncubateToProjectResult> {
    const store = this.#deps.store;
    const freshThread = store.getChatThread(ctx.thread.id)!;
    const chatContext = prepareMemberChatPrompt({
      thread: freshThread,
      memberId: ctx.mainProfile.id,
      allMessages: store.listMessages({ threadId: ctx.thread.id }),
      maxBackfillChars: DEFAULT_MAX_BACKFILL_CHARS,
      forceBackfill: true,
    }).prompt;

    const stageRes = await this.#runStageDraftAndReview({
      ctx,
      schema: IncubationDesignSchema,
      initialRound: ctx.inc.designVersion,
      initialPrompt: [
        ctx.brainGuidanceText,
        `目标项目：${ctx.projectName}（目录：${ctx.canonicalTargetDir}，模式：${ctx.sandbox === 'read-only' ? '已有仓库只读调研' : '新项目零读盘设计'}）`,
        `群聊上下文与已确认决策：\n${chatContext}`,
        ...(ctx.inc.designSpec && revisionFeedback
          ? [
              `上一版设计稿（v${ctx.inc.designVersion - 1}）：\n${ctx.inc.designSpec}`,
              `用户针对上一版设计稿的批注修订要求：\n${revisionFeedback}`,
              '请完整吸收用户批注，产出修订后的新版设计稿（designSpec）。',
            ]
          : ['请结合群聊上下文与已确认决策，产出清晰可落地的项目设计文档（designSpec）。']),
      ].join('\n\n'),
      approveMessage: `赞成（设计稿 v${ctx.inc.designVersion}）`,
      objectPrefix: `对设计稿 v${ctx.inc.designVersion} 提出异议：`,
      buildPeerPrompt: (peer, draft, round) =>
        [
          `你是群内审阅成员（${peer.id}），正在审阅项目「${ctx.projectName}」的设计稿（v${ctx.inc.designVersion} · 第 ${round} 轮）。`,
          '若设计合理且无实质缺陷，请简洁返回 verdict="approve"、objections=[]；若有具体架构/边界/实现异议，返回 verdict="object" 并列出 objections。',
          `当前设计稿：\n${draft}`,
        ].join('\n\n'),
      buildRevisePrompt: (draft, objectionsText) =>
        [
          ctx.brainGuidanceText,
          `当前设计稿（v${ctx.inc.designVersion}）：\n${draft}`,
          `群内成员提出以下异议：\n${objectionsText}`,
          '请吸收合理异议修订设计稿并输出更新后的 designSpec。',
        ].join('\n\n'),
      extractDraft: (j) => j.designSpec,
      extractQuestions: (j) => j.questionsForUser,
    });

    if (!stageRes.ok) {
      ctx.inc = this.#ownedUpdate(ctx.inc.id, ctx.ownerId, ctx.signal, {
        ownerId: null,
        claimedAt: null,
      });
      return {
        status: 'failed',
        incubation: ctx.inc,
        message: `Design drafting failed: ${stageRes.errorMessage}`,
      };
    }

    const gateItem = this.#deps.inbox.createQuestion({
      threadId: ctx.thread.id,
      incubationId: ctx.inc.id,
      designVersion: ctx.inc.designVersion,
      reason: 'design_approval',
      from: ctx.mainProfile.id,
      text: `请审阅项目「${ctx.projectName}」设计方案（v${ctx.inc.designVersion}）：回复 approve / yes 批准进入实施计划，或直接回复修改批注触发 v${ctx.inc.designVersion + 1} 修订。`,
      context: buildDesignGateContext({
        designSpec: stageRes.draft,
        questions: stageRes.questions,
        dissent: stageRes.dissent,
      }),
    });

    try {
      ctx.inc = this.#ownedUpdate(ctx.inc.id, ctx.ownerId, ctx.signal, {
        stage: 'awaiting_design_approval',
        designSpec: stageRes.draft,
        dissent: stageRes.dissent,
        pendingInboxId: gateItem.id,
        ownerId: null,
        claimedAt: null,
        options: {
          ...(ctx.inc.options ?? ctx.mergedOptions),
          designDissent: stageRes.dissent,
          pendingQuestions: stageRes.questions,
        },
      });
    } catch (err) {
      closePendingIncubationInboxItems(store, this.#deps.inbox, ctx.inc);
      throw err;
    }
    await this.#deps.onSyncTranscript?.(ctx.thread.id);
    return {
      status: 'awaiting_design_approval',
      incubation: ctx.inc,
      inboxItem: gateItem,
      ...ctx.guidanceMeta,
    };
  }

  async #stepPlanning(ctx: StageRunContext): Promise<IncubateToProjectResult | null> {
    if (ctx.inc.approvedDesignVersion !== ctx.inc.designVersion || !ctx.inc.designSpec) {
      return this.#failAndRelease(
        ctx.inc,
        ctx.ownerId,
        `Cannot enter planning without approved design version ${ctx.inc.designVersion}.`,
      );
    }
    const freshThread = this.#deps.store.getChatThread(ctx.thread.id)!;
    const stageRes = await this.#runStageDraftAndReview({
      ctx,
      schema: IncubationPlanSchema,
      initialRound: 1,
      initialPrompt: [
        ctx.planGuidanceText,
        `项目名称：${ctx.projectName}（目录：${ctx.canonicalTargetDir}）`,
        `已批准的设计方案（v${ctx.inc.designVersion}）：\n${ctx.inc.designSpec}`,
        ...(freshThread.confirmedDecisions?.length
          ? [formatConfirmedDecisions(freshThread.confirmedDecisions)]
          : []),
        '请编写清晰的实施计划（implementationPlan），明确每一步涉及的目标文件、关联测试、验收标准与约束，并自检跨步骤路径和符号命名一致。',
      ].join('\n\n'),
      approveMessage: '赞成（实施计划）',
      objectPrefix: '对实施计划提出异议：',
      buildPeerPrompt: (peer, draft, round) =>
        [
          `你是群内审阅成员（${peer.id}），正在快速复核项目「${ctx.projectName}」的实施计划（第 ${round} 轮）。`,
          '若计划拆分合理、测试可验证且无硬伤，简洁返回 verdict="approve"；若有具体遗漏或风险，返回 verdict="object" 并列出 objections。',
          `已批准设计：\n${ctx.inc.designSpec}`,
          `实施计划：\n${draft}`,
        ].join('\n\n'),
      buildRevisePrompt: (draft, objectionsText) =>
        [
          ctx.planGuidanceText,
          `当前实施计划：\n${draft}`,
          `群内复核异议：\n${objectionsText}`,
          '请吸收合理异议更新 implementationPlan。',
        ].join('\n\n'),
      extractDraft: (j) => j.implementationPlan,
      extractQuestions: (j) => j.questionsForUser,
    });

    if (!stageRes.ok) {
      ctx.inc = this.#ownedUpdate(ctx.inc.id, ctx.ownerId, ctx.signal, {
        ownerId: null,
        claimedAt: null,
      });
      return {
        status: 'failed',
        incubation: ctx.inc,
        message: `Implementation planning failed: ${stageRes.errorMessage}`,
      };
    }

    const designDissent = ctx.inc.options?.designDissent ?? ctx.inc.dissent;
    const planDissent = stageRes.dissent;
    ctx.inc = this.#ownedUpdate(ctx.inc.id, ctx.ownerId, ctx.signal, {
      stage: 'committing',
      implementationPlan: stageRes.draft,
      ...incubationWorkPaths(ctx.inc),
      dissent: [...designDissent, ...planDissent.map((d) => `[plan] ${d}`)],
      options: {
        ...(ctx.inc.options ?? ctx.mergedOptions),
        designDissent,
        planDissent,
        pendingQuestions: stageRes.questions,
      },
    });
    return null;
  }

  async #stepCommitting(ctx: StageRunContext): Promise<IncubateToProjectResult | null> {
    const freshThread = this.#deps.store.getChatThread(ctx.thread.id)!;
    const commitOutcome = await ctx.runInDirLock(ctx.canonicalTargetDir, () =>
      commitIncubationDocsToWorkBranch({
        store: this.#deps.store,
        workspace: this.#deps.workspace,
        inc: ctx.inc,
        thread: freshThread,
        projectName: ctx.projectName,
        targetDir: ctx.canonicalTargetDir,
        expectedOwnerId: ctx.ownerId,
        signal: ctx.signal,
        assertOwned: () => this.#assertOwned(ctx.inc.id, ctx.ownerId, ctx.signal),
      }),
    );
    if (!commitOutcome.ok) {
      return this.#failAndRelease(ctx.inc, ctx.ownerId, commitOutcome.reason);
    }
    ctx.inc = this.#ownedUpdate(commitOutcome.inc.id, ctx.ownerId, ctx.signal, {
      stage: 'splitting',
      commitSha: commitOutcome.commitSha,
      designPath: commitOutcome.designPath,
      planPath: commitOutcome.planPath,
    });
    return null;
  }

  async #stepSplitting(ctx: StageRunContext): Promise<IncubateToProjectResult> {
    const store = this.#deps.store;
    this.#assertOwned(ctx.inc.id, ctx.ownerId, ctx.signal);
    const freshThread = store.getChatThread(ctx.thread.id)!;
    const project = ensureProjectForIncubation(store, {
      thread: freshThread,
      explicitProjectName: ctx.explicitProjectName,
      defaultProjectName: ctx.projectName,
      targetDir: ctx.canonicalTargetDir,
      ...(ctx.inc.strictCritic !== undefined ? { strictCritic: ctx.inc.strictCritic } : {}),
      ...(ctx.setupCommand !== undefined ? { setupCommand: ctx.setupCommand } : {}),
      ...(ctx.checkCommand !== undefined ? { checkCommand: ctx.checkCommand } : {}),
      ...(ctx.callBudget !== undefined ? { callBudget: ctx.callBudget } : {}),
    });
    this.#deps.onAbortOtherProjectRuns?.(project.id);
    const convertedThread = store.convertChatThreadToProject(freshThread.id, project.id);
    this.#deps.onChatUpdated?.({ threadId: ctx.thread.id, thread: convertedThread });
    this.#deps.onProjectsChanged?.(project.id);

    this.#consumeAnsweredBudgetEscalations({ projectId: project.id }, ctx.ownerId);

    let requirements = store
      .listRequirements(project.id)
      .filter((r) => r.delegationId === ctx.inc.id);

    if (requirements.length === 0) {
      const allowedProfiles = project.allowedModels
        .map((id) => this.#findProfile(id))
        .filter((p): p is ModelProfile => p !== undefined);
      const splitMain =
        allowedProfiles.find((p) => p.id === ctx.mainProfile.id) ??
        allowedProfiles.find((p) => p.id === project.mainModel) ??
        ctx.mainProfile;
      const splitScope = createBudgetScope(
        store,
        { projectId: project.id },
        ctx.ownerId,
        { phase: 'planning', role: 'main', round: 1, modelId: splitMain.id },
        { fixedTimeout: this.#deps.timeoutMs !== undefined },
      );
      try {
        const splitRes = await splitPlanIntoRequirements({
          projectId: project.id,
          projectDir: project.dir,
          plan: `${ctx.inc.designSpec ?? ''}\n\n${ctx.inc.implementationPlan ?? ''}`.trim(),
          qaHistory: (freshThread.confirmedDecisions ?? []).map((d) => ({
            question: d.question,
            answer: d.answer,
          })),
          delegationId: ctx.inc.id,
          keepStrictCritic: Boolean(ctx.inc.strictCritic),
          main: splitMain,
          allowedProfiles,
          runner: this.#deps.runner,
          store,
          availability: this.#deps.availability,
          signal: ctx.signal,
          ...(this.#deps.timeoutMs !== undefined ? { timeoutMs: this.#deps.timeoutMs } : {}),
          reserveInvocation: (meta) => splitScope.reserve(meta),
          takeReservedIds: () => splitScope.takeReservedIds(),
        });
        if (splitRes.callResult.error === 'aborted') throw new IncubationAbortedError();
        this.#assertOwned(ctx.inc.id, ctx.ownerId, ctx.signal);
        if (!splitRes.ok || splitRes.requirements.length === 0) {
          const isBudget = splitRes.callResult.error === 'budget_exhausted';
          if (isBudget) {
            const latestProj = store.getProject(project.id) ?? project;
            this.#deps.inbox.emitEscalation({
              projectId: project.id,
              incubationId: ctx.inc.id,
              reason: 'budget',
              from: splitMain.id,
              text: `项目「${latestProj.name}」在孵化拆单阶段达到调用预算上限（${latestProj.config.callBudget}）。请回复 +10 增加额度后重试孵化。`,
            });
          }
          ctx.inc = this.#ownedUpdate(ctx.inc.id, ctx.ownerId, ctx.signal, {
            projectId: project.id,
            ownerId: null,
            claimedAt: null,
          });
          return {
            status: isBudget ? 'budget_exhausted' : 'failed',
            incubation: ctx.inc,
            message: `Requirement split failed: ${splitRes.callResult.diagnostic ?? splitRes.callResult.text}`,
          };
        }
        requirements = splitRes.requirements;
      } finally {
        splitScope.release();
      }
    }

    ctx.inc = this.#ownedUpdate(ctx.inc.id, ctx.ownerId, ctx.signal, {
      stage: 'completed',
      projectId: project.id,
      pendingInboxId: null,
      ownerId: null,
      claimedAt: null,
    });
    await this.#deps.onSyncTranscript?.(ctx.thread.id);
    if (ctx.autoRun) this.#deps.onProjectReadyToRun?.(project.id);
    return {
      status: 'completed',
      incubation: ctx.inc,
      project: store.getProject(project.id)!,
      requirements,
      commitSha: ctx.inc.commitSha ?? '',
      designPath: ctx.inc.designPath ?? '',
      planPath: ctx.inc.planPath ?? '',
      ...ctx.guidanceMeta,
    };
  }

  #assertOwned(incId: string, ownerId: string, signal: AbortSignal): void {
    if (signal.aborted) throw new IncubationAbortedError();
    const cur = this.#deps.store.getIncubation(incId);
    if (!cur || !isActiveIncubationStage(cur.stage) || cur.ownerId !== ownerId) {
      throw new IncubationAbortedError();
    }
  }

  #ownedUpdate(
    incId: string,
    ownerId: string,
    signal: AbortSignal,
    patch: Omit<UpdateIncubationPatch, 'expectedOwnerId'>,
  ): IncubationRecord {
    if (signal.aborted) throw new IncubationAbortedError();
    const updated = this.#deps.store.updateIncubation(incId, { ...patch, expectedOwnerId: ownerId });
    if (patch.stage !== undefined || patch.ownerId === null) {
      const thread = this.#deps.store.getChatThread(updated.threadId);
      if (thread) this.#deps.onChatUpdated?.({ threadId: thread.id, thread });
    }
    return updated;
  }

  #failAndRelease(
    inc: IncubationRecord,
    ownerId: string,
    message: string,
  ): IncubateToProjectResult {
    const failed = this.#deps.store.updateIncubation(inc.id, {
      expectedOwnerId: ownerId,
      stage: 'failed',
      pendingInboxId: null,
      ownerId: null,
      claimedAt: null,
    });
    closePendingIncubationInboxItems(this.#deps.store, this.#deps.inbox, failed);
    const thread = this.#restoreThreadAfterAbortOrFailure(inc.threadId);
    if (thread.status !== 'chatting') this.#deps.onChatUpdated?.({ threadId: thread.id, thread });
    return { status: 'failed', incubation: failed, message };
  }

  #restoreThreadAfterAbortOrFailure(threadId: string): ChatThread {
    const store = this.#deps.store;
    const cur = store.getChatThread(threadId)!;
    if (cur.status === 'incubating') {
      const restored = store.updateChatThread(threadId, { status: 'chatting' });
      this.#deps.onChatUpdated?.({ threadId, thread: restored });
      return restored;
    }
    return cur;
  }

  #consumeAnsweredBudgetEscalations(scope: InvocationScope, ownerId: string): void {
    const store = this.#deps.store;
    const answered = store
      .listInboxItems(scope, 'answered')
      .filter((it) => it.consumedAt === undefined && isBudgetEscalation(it));
    for (const item of answered) {
      store.consumeBudgetEscalationAnswer(scope, item.id, ownerId);
    }
  }

  #findProfile(id: ModelId): ModelProfile | undefined {
    return this.#deps.profiles.find((p) => p.id === id);
  }

  #appendThreadMessage(threadId: string, sender: ModelId, text: string, roleTag?: 'critic'): ChatMessage {
    const msg = this.#deps.store.insertMessage({
      id: randomUUID(),
      scope: { threadId },
      sender,
      text,
      ...(roleTag ? { roleTag } : {}),
    });
    this.#deps.onMessageAdded?.({ threadId, message: msg });
    return msg;
  }

  async #runThreadCall<T>(args: {
    thread: ChatThread;
    profile: ModelProfile;
    role: 'main' | 'discussant';
    round: number;
    cwd: string;
    sandbox: Sandbox;
    schema: NonNullable<RunRequest<T>['schema']>;
    ownerId: string;
    signal: AbortSignal;
    prompt: string;
  }): Promise<RunResult<T>> {
    if (args.signal.aborted) throw new IncubationAbortedError();
    const store = this.#deps.store;
    const budgetScope = createBudgetScope(
      store,
      { threadId: args.thread.id },
      args.ownerId,
      {
        phase: 'incubating',
        modelId: args.profile.id,
        role: args.role,
        round: args.round,
        ...(args.profile.reasoningEffort !== undefined
          ? { reasoningEffort: args.profile.reasoningEffort }
          : {}),
      },
      { fixedTimeout: this.#deps.timeoutMs !== undefined },
    );
    try {
      const res = await this.#deps.runner.run({
        profile: args.profile,
        cwd: args.cwd,
        sandbox: args.sandbox,
        timeoutMs: this.#deps.timeoutMs ?? DEFAULT_INCUBATION_TIMEOUT_MS,
        schema: args.schema,
        prompt: args.prompt,
        signal: args.signal,
        reserveInvocation: (meta) => budgetScope.reserve(meta),
      });
      if (res.error === 'aborted') throw new IncubationAbortedError();
      if (res.error === 'budget_exhausted' && (res.invocations ?? 0) === 0) {
        throw new ThreadBudgetExhaustedError();
      }
      store.insertCall(
        {
          id: randomUUID(),
          projectId: args.thread.projectId ?? null,
          threadId: args.thread.id,
          requirementId: null,
          modelId: args.profile.id,
          role: args.role,
          round: args.round,
          durationMs: res.durationMs,
          invocations: res.invocations ?? 1,
          ...(res.costUsd !== undefined ? { costUsd: res.costUsd } : {}),
          ...(res.sessionId !== undefined ? { sessionId: res.sessionId } : {}),
        },
        { releaseReservationIds: budgetScope.takeReservedIds() },
      );
      return res;
    } finally {
      budgetScope.release();
    }
  }
}
