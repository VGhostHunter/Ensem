import { validateReviewVerdictContract } from '@ensem/shared';
import type {
  AcceptanceCheck,
  InboxItem,
  ModelId,
  Requirement,
  RequirementPhase,
  RequirementPhasePayload,
  ReviewVerdict,
} from '@ensem/shared';
import { isRefusedApproval, resolveBudgetOutcome } from '../answer.ts';
import type { BudgetResolution } from '../answer.ts';
import type { InboxRecoveryAction, UpdateRequirementPatch } from '../store/repos.ts';

export { resolveBudgetOutcome, validateReviewVerdictContract };
export type { BudgetResolution };
export const MAX_REJECTIONS = 3;
export const MAX_REPEATED_FAILURES = 2;

// oxlint-disable-next-line no-control-regex -- ANSI formatting starts with ESC.
const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*[A-Za-z]/g;

export type FailureSignatureSource = 'gate' | 'writer_exec';

/**
 * 提取剥离时间戳、PID、耗时与临时目录随机后缀后的确定性失败签名，
 * 识别 Seatbelt 权限拦截与工具链缺失，供连续 2 次同错止损判定。
 */
export function normalizeFailureSignature(
  source: FailureSignatureSource,
  rawText: string,
): string | undefined {
  if (!rawText.trim()) return undefined;

  const stripped = rawText
    .replace(ANSI_ESCAPE_RE, '')
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, '<ts>')
    .replace(/\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, '<time>')
    .replace(/\[?\bpid[\s:=#]*\d+\]?/gi, '<pid>')
    .replace(/\(\s*\d+(?:\.\d+)?\s*(?:ms|s)\s*\)/gi, '(<dur>)')
    .replace(/\b\d+(?:\.\d+)?\s*ms\b/gi, '<dur>')
    .replace(
      /(?:\/private)?\/var\/folders\/[^/\s]+\/[^/\s]+\/T\/ensem-[A-Za-z0-9_-]+(?:\/[^\s:]*)?/g,
      '<tmpdir>',
    )
    .replace(/(?:\/private)?\/tmp\/ensem-[A-Za-z0-9_-]+(?:\/[^\s:]*)?/g, '<tmpdir>')
    .replace(/\/worktrees\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+/g, '/worktrees/<proj>/<req>')
    .trim();
  if (!stripped) return undefined;

  const cmdAfterColon = /command not found:\s*([A-Za-z0-9._-]+)/i.exec(stripped);
  if (cmdAfterColon?.[1]) {
    return `${source}:command_not_found:${cmdAfterColon[1].toLowerCase()}`;
  }
  const cmdBeforeColon = /([A-Za-z0-9._-]+):\s*command not found/i.exec(stripped);
  if (cmdBeforeColon?.[1]) {
    return `${source}:command_not_found:${cmdBeforeColon[1].toLowerCase()}`;
  }

  if (/operation not permitted/i.test(stripped)) {
    const seatbeltMatch = /([^\s:]+):\s*operation not permitted/i.exec(stripped);
    const target = seatbeltMatch?.[1]?.toLowerCase() ?? 'permission';
    return `${source}:seatbelt_denied:${target}`;
  }

  const collapsed = stripped.replace(/\s+/g, ' ').toLowerCase();
  const bounded =
    collapsed.length <= 360
      ? collapsed
      : `${collapsed.slice(0, 220)}...${collapsed.slice(-120)}`;
  return `${source}:${bounded}`;
}

/** 跨轮持久化的字段集合；每当回到 writing 或清理瞬态检查点时都从此集合派生，避免旧阶段字段泄漏。 */
export function carryOverPayload(payload: RequirementPhasePayload): RequirementPhasePayload {
  return {
    ...(payload.consecutiveRejections !== undefined
      ? { consecutiveRejections: payload.consecutiveRejections }
      : {}),
    ...(payload.lastFailureSignature !== undefined
      ? { lastFailureSignature: payload.lastFailureSignature }
      : {}),
    ...(payload.repeatedFailureCount !== undefined
      ? { repeatedFailureCount: payload.repeatedFailureCount }
      : {}),
    ...(payload.hasSwitchedWriter !== undefined
      ? { hasSwitchedWriter: payload.hasSwitchedWriter }
      : {}),
    ...(payload.contributors !== undefined ? { contributors: payload.contributors } : {}),
    ...(payload.failedWriters !== undefined && payload.failedWriters.length > 0
      ? { failedWriters: payload.failedWriters }
      : {}),
    ...(payload.reviewerModel !== undefined ? { reviewerModel: payload.reviewerModel } : {}),
    ...(payload.reviewerSessionId !== undefined
      ? { reviewerSessionId: payload.reviewerSessionId }
      : {}),
    ...(payload.manualDraft === true ? { manualDraft: true } : {}),
    ...(payload.deliveredInboxIds !== undefined && payload.deliveredInboxIds.length > 0
      ? { deliveredInboxIds: payload.deliveredInboxIds }
      : {}),
    ...(payload.interruptNotes !== undefined && payload.interruptNotes.length > 0
      ? { interruptNotes: payload.interruptNotes }
      : {}),
  };
}

export function computeInboxRecoveryPatch(
  req: Requirement,
  action: InboxRecoveryAction,
  previousWriters: readonly ModelId[],
): UpdateRequirementPatch {
  const {
    reviewerModel: _reviewerModel,
    reviewerSessionId: _reviewerSessionId,
    deliveredInboxIds: _deliveredInboxIds,
    manualDraft: _manualDraft,
    interruptNotes,
    lastFailureSignature: _lfs,
    repeatedFailureCount: _rfc,
    ...carried
  } = carryOverPayload(req.phasePayload);
  const patch: UpdateRequirementPatch = {
    status: 'pending',
    claimedBy: null,
    claimedAt: null,
    writerModel: null,
    writerSessionId: null,
    approvedCommit: null,
    criticApprovedCommit: null,
  };
  const payload: RequirementPhasePayload = {
    ...carried,
    consecutiveRejections: 0,
    // An invocation can change the worktree before returning a writer report.
    contributors: [...new Set([...(carried.contributors ?? []), ...previousWriters])],
  };
  if (action.kind === 'submit_draft') {
    return {
      ...patch,
      phase: 'escape_check',
      phasePayload: {
        ...payload,
        escapeStage: 'pre_gate',
        manualDraft: true,
        writerSummary: '已提交当前工作区草稿，请对照原需求和验收条件复核。',
      },
    };
  }
  return {
    ...patch,
    modelPlan: {
      ...req.modelPlan,
      writers: [action.modelId, ...(req.modelPlan?.writers ?? []).filter(id => id !== action.modelId)],
    },
    phase: 'writing',
    phasePayload: {
      ...payload,
      ...(interruptNotes ? { interruptNotes } : {}),
      ...(req.phasePayload.feedbackForWriter !== undefined
        ? { feedbackForWriter: req.phasePayload.feedbackForWriter }
        : {}),
      carryOverDiffContext: '请检查当前工作区已有的改动，在这份草稿上继续完成需求。',
    },
  };
}

export interface InboxReplyPlan {
  /** 消费前是否需要先在锁保护下重置 Git worktree。 */
  needsWorktreeReset: boolean;
  /** 若拒绝审批且原写手调用仍在，同事务回填其 verdict='reject'。 */
  rejectCallId?: string;
  /** 同事务写入 requirements 表的列补丁。 */
  patch: UpdateRequirementPatch;
  /** 若为标签拒审，同事务补发保留标签升级单并保持 blocked。 */
  followUpEscalation?: { from: ModelId; text: string; context?: string };
}

function extractSharedGitChanges(approvalText: string): string[] {
  return approvalText
    .split('\n')
    .map((line) => line.trim().replace(/^-\s*/, ''))
    .filter((line) => /^(?:git-tag|git-ref|git-file):/.test(line));
}

/**
 * 收件箱答复对需求状态机的唯一领域转换函数（在线等待、离线 resume、#stepAwaitingUser 恢复共用，绝无分叉）。
 */
export function computeInboxReplyTransition(
  req: Requirement,
  item: InboxItem,
  opts: { online: boolean },
): InboxReplyPlan {
  const ownsPendingSlot =
    !req.phasePayload.pendingInboxId || req.phasePayload.pendingInboxId === item.id;
  const {
    pendingInboxId,
    waitingKind,
    approvalSource,
    approvalResumePhase,
    resumePhase,
    ...withoutSlot
  } = req.phasePayload;

  // 仅当当前消费的收件箱项就是 pendingInboxId 对应的等待项时才剥离审批/提问上下文；
  // 若需求上同时存在另一张未消费的审批/提问单（例如 escalation 先被答复），必须完整保留原等待槽位。
  const restPayload: RequirementPhasePayload = ownsPendingSlot
    ? withoutSlot
    : {
        ...withoutSlot,
        ...(pendingInboxId !== undefined ? { pendingInboxId } : {}),
        ...(waitingKind !== undefined ? { waitingKind } : {}),
        ...(approvalSource !== undefined ? { approvalSource } : {}),
        ...(approvalResumePhase !== undefined ? { approvalResumePhase } : {}),
        ...(resumePhase !== undefined ? { resumePhase } : {}),
      };

  const basePatch: UpdateRequirementPatch = opts.online
    ? { status: 'running' }
    : { status: 'pending', claimedBy: null, claimedAt: null };

  if (item.reason === 'writer_redo_confirmation') {
    const sw = restPayload.pendingWriterSwitch;
    if (!ownsPendingSlot || !sw?.redo) return { needsWorktreeReset: false, patch: {} };
    return {
      needsWorktreeReset: false,
      patch: {
        ...basePatch,
        phase: 'writing',
        phasePayload: {
          ...restPayload,
          pendingWriterSwitch: {
            ...sw,
            redo: { ...sw.redo, draftDecision: item.answerKind === 'approve' ? 'approved' : 'declined' },
          },
        },
      },
    };
  }

  if (isRefusedApproval(item)) {
    const keptPayload: RequirementPhasePayload = {
      ...(withoutSlot.consecutiveRejections !== undefined
        ? { consecutiveRejections: withoutSlot.consecutiveRejections }
        : {}),
      ...(withoutSlot.hasSwitchedWriter !== undefined
        ? { hasSwitchedWriter: withoutSlot.hasSwitchedWriter }
        : {}),
      ...(withoutSlot.contributors !== undefined ? { contributors: withoutSlot.contributors } : {}),
      ...(withoutSlot.failedWriters !== undefined && withoutSlot.failedWriters.length > 0
        ? { failedWriters: withoutSlot.failedWriters }
        : {}),
      ...(withoutSlot.interruptNotes !== undefined && withoutSlot.interruptNotes.length > 0
        ? { interruptNotes: withoutSlot.interruptNotes }
        : {}),
    };

    const gitLines = extractSharedGitChanges(item.text);
    const isGitApproval = (ownsPendingSlot && approvalSource === 'tags') || gitLines.length > 0;
    const rejectCallId = withoutSlot.writerCallId;

    if (isGitApproval) {
      return {
        needsWorktreeReset: true,
        ...(rejectCallId !== undefined ? { rejectCallId } : {}),
        patch: {
          status: 'blocked',
          phase: 'blocked',
          phasePayload: { ...keptPayload, resumePhase: 'writing' },
          claimedBy: null,
          claimedAt: null,
          writerSessionId: null,
          approvedCommit: null,
          criticApprovedCommit: null,
        },
        followUpEscalation: {
          from: item.from,
          text:
            (gitLines.every(line => line.startsWith('git-tag:'))
              ? 'Repository tags preserved for your inspection.\n'
              : 'Shared Git changes preserved for your inspection.\n') +
            (gitLines.length > 0 ? gitLines.join('\n') : item.text),
          ...(item.context !== undefined ? { context: item.context } : {}),
        },
      };
    }

    return {
      needsWorktreeReset: true,
      ...(rejectCallId !== undefined ? { rejectCallId } : {}),
      patch: {
        ...basePatch,
        writerSessionId: null,
        approvedCommit: null,
        criticApprovedCommit: null,
        phase: 'writing',
        phasePayload: keptPayload,
      },
    };
  }

  if (item.kind === 'question') {
    const hasMoreQuestions = (restPayload.pendingQuestions?.length ?? 0) > 0;
    const { pendingQuestions, questionFrom, ...withoutPending } = restPayload;
    if (hasMoreQuestions) {
      return {
        needsWorktreeReset: false,
        patch: {
          ...basePatch,
          phase: 'awaiting_user',
          phasePayload: {
            ...withoutPending,
            pendingQuestions: pendingQuestions!,
            ...(questionFrom !== undefined ? { questionFrom } : {}),
            ...(resumePhase !== undefined ? { resumePhase } : {}),
          },
        },
      };
    }

    const isManualDraft = restPayload.manualDraft === true;
    const targetAfterQuestion: RequirementPhase = isManualDraft
      ? resumePhase &&
        resumePhase !== 'awaiting_user' &&
        resumePhase !== 'blocked' &&
        resumePhase !== 'done' &&
        resumePhase !== 'writing'
        ? resumePhase
        : 'reviewing'
      : 'writing';
    const nextPayload: RequirementPhasePayload = isManualDraft
      ? withoutPending
      : {
          ...withoutPending,
          feedbackForWriter: '用户已回答问题，请根据已确认的答复完成实现。',
        };
    return {
      needsWorktreeReset: false,
      patch: {
        ...basePatch,
        phase: ownsPendingSlot ? targetAfterQuestion : 'awaiting_user',
        phasePayload: nextPayload,
      },
    };
  }

  if (item.kind === 'approval') {
    if (ownsPendingSlot && approvalSource === 'pre_gate_escape') {
      const { escapeStage: _es, postGateApproved: _pga, ...clean } = restPayload;
      return {
        needsWorktreeReset: false,
        patch: { ...basePatch, phase: 'gating', phasePayload: clean },
      };
    }
    if (ownsPendingSlot && approvalSource === 'post_gate_escape') {
      return {
        needsWorktreeReset: false,
        patch: {
          ...basePatch,
          phase: 'escape_check',
          phasePayload: { ...restPayload, escapeStage: 'post_gate', postGateApproved: true },
        },
      };
    }
    if (ownsPendingSlot && approvalSource === 'tags') {
      // 在线与离线语义完全一致：按审批专用恢复阶段（兼容旧库 resumePhase）继续。
      const tagTarget = approvalResumePhase ?? resumePhase;
      const nextPhase: RequirementPhase =
        tagTarget && tagTarget !== 'blocked' && tagTarget !== 'done'
          ? tagTarget
          : 'writing';
      return {
        needsWorktreeReset: false,
        patch: { ...basePatch, phase: nextPhase, phasePayload: restPayload },
      };
    }
    return {
      needsWorktreeReset: false,
      patch: { ...basePatch, phase: ownsPendingSlot ? 'writing' : 'awaiting_user', phasePayload: restPayload },
    };
  }

  if (item.kind === 'escalation') {
    if (item.reason === 'writer_launch_unconfirmed' && item.answerKind !== 'retry') {
      return { needsWorktreeReset: false, patch: { status: 'blocked', claimedBy: null, claimedAt: null } };
    }
    const {
      lastFailureSignature: _escSig,
      repeatedFailureCount: _escCount,
      ...restWithoutFailureStreak
    } = restPayload;
    // 非预算升级经人工介入答复后清零连续打回计数与连续同错签名（保留 hasSwitchedWriter 与 failedWriters），避免首次重试小瑕疵立刻再次升级。
    if (item.answerKind === 'retry') {
      // 若需求仍挂着其他未消费的审批/提问项，绝不读取其审批阶段跳往 gating，保持 awaiting_user 等原项消费。
      if (!ownsPendingSlot) {
        return {
          needsWorktreeReset: false,
          patch: {
            ...basePatch,
            phase: 'awaiting_user',
            phasePayload: { ...restWithoutFailureStreak, consecutiveRejections: 0 },
          },
        };
      }
      // 防御性 Fail-Closed：若残留 waitingKind === 'approval'（未获显式批准），绝不跳往 gating。
      const safeResume = waitingKind === 'approval' ? undefined : resumePhase;
      const nextPhase: RequirementPhase =
        safeResume && safeResume !== 'blocked' && safeResume !== 'done'
          ? safeResume
          : 'writing';
      if (item.reason !== 'budget') {
        if (nextPhase === 'reviewing') {
          delete restWithoutFailureStreak.attemptedReviewers;
        } else if (nextPhase === 'critic' && !restWithoutFailureStreak.pendingCriticObjections) {
          delete restWithoutFailureStreak.attemptedCritics;
        }
      }
      return {
        needsWorktreeReset: false,
        patch: {
          ...basePatch,
          phase: nextPhase,
          phasePayload: { ...restWithoutFailureStreak, consecutiveRejections: 0 },
        },
      };
    }
    const {
      candidateHeadSha: _ch,
      candidateBaseSha: _cb,
      attemptedReviewers: _ar,
      attemptedCritics: _ac,
      pendingCriticObjections: _pco,
      escapeStage: _es,
      postGateApproved: _pga,
      postGateResult: _pgr,
      writerCallId: _wc,
      writerSummary: _ws,
      manualDraft: _md,
      pendingWriterSwitch: _pws,
      questionFrom: _qf,
      ...clean
    } = restWithoutFailureStreak;
    return {
      needsWorktreeReset: false,
      patch: {
        ...basePatch,
        approvedCommit: null,
        criticApprovedCommit: null,
        phase: ownsPendingSlot ? 'writing' : 'awaiting_user',
        phasePayload: { ...clean, consecutiveRejections: 0 },
      },
    };
  }

  return {
    needsWorktreeReset: false,
    patch: { ...basePatch, phasePayload: restPayload },
  };
}

export function computeWriterRedoPatch(req: Requirement, online: boolean): UpdateRequirementPatch | null {
  const sw = req.phasePayload.pendingWriterSwitch;
  if (!sw?.redo || sw.redo.draftDecision === 'declined') return null;
  return {
    ...(!online ? { status: 'pending', claimedBy: null, claimedAt: null } as const : {}),
    writerModel: sw.toWriter,
    writerSessionId: null,
    approvedCommit: null,
    approvedBase: null,
    criticApprovedCommit: null,
    phase: 'writing',
    phasePayload: {
      consecutiveRejections: 0,
      hasSwitchedWriter: true,
      contributors: [],
      failedWriters: [...new Set([...(req.phasePayload.failedWriters ?? []), sw.fromWriter])],
      ...(req.phasePayload.interruptNotes?.length ? { interruptNotes: req.phasePayload.interruptNotes } : {}),
      feedbackForWriter: `前任模型的工作树已重置（REDO：${sw.redo.reason}）。最近打回原因：\n${sw.reason}`,
    },
  };
}

export type RejectionPlan =
  | { kind: 'retry_same_writer'; patch: UpdateRequirementPatch }
  | { kind: 'switch_writer'; patch: UpdateRequirementPatch }
  | { kind: 'escalate_repeated_failure'; patch: UpdateRequirementPatch; escalationText: string }
  | { kind: 'escalate_exhausted'; patch: UpdateRequirementPatch; escalationText: string }
  | { kind: 'escalate_no_alternative'; patch: UpdateRequirementPatch; escalationText: string };

/**
 * 预算升级单获批消费后，计算子需求解除阻塞或维持等待的纯状态迁移补丁。
 */
export function computeBudgetResumeTransition(
  req: Requirement,
  ctx: {
    remainingPending: Pick<InboxItem, 'id' | 'kind'> | undefined;
    hasUnconsumedSlotAnswer: boolean;
  },
): UpdateRequirementPatch {
  if (ctx.remainingPending) {
    if (ctx.remainingPending.kind === 'approval' || ctx.remainingPending.kind === 'question') {
      return {
        status: 'blocked',
        phase: 'awaiting_user',
        phasePayload: {
          ...req.phasePayload,
          pendingInboxId: ctx.remainingPending.id,
          waitingKind: ctx.remainingPending.kind,
        },
        claimedBy: null,
        claimedAt: null,
      };
    }
    return {
      status: 'blocked',
      claimedBy: null,
      claimedAt: null,
    };
  }

  if (req.phase === 'blocked') {
    if (ctx.hasUnconsumedSlotAnswer) {
      return {
        status: 'pending',
        phase: 'awaiting_user',
        claimedBy: null,
        claimedAt: null,
      };
    }
    const { resumePhase, ...restPayload } = req.phasePayload;
    const nextPhase: RequirementPhase =
      resumePhase && resumePhase !== 'blocked' && resumePhase !== 'done'
        ? resumePhase
        : 'writing';
    return {
      status: 'pending',
      phase: nextPhase,
      phasePayload: restPayload,
      claimedBy: null,
      claimedAt: null,
    };
  }

  return {
    status: 'pending',
    claimedBy: null,
    claimedAt: null,
  };
}

/**
 * 写手失败 / 闸门失败 / 闸门脏树污染 / 审阅拒审的统一领域转换函数：
 * 始终在单次事务内立即迁离原阶段（绝不残留 reviewing），达上限需换人时写入 pendingWriterSwitch 由 writing 阶段前置完成。
 */
export function computeRejectionPlan(args: {
  req: Requirement;
  currentWriterId: ModelId;
  reason: string;
  nextWriterId: ModelId | null;
  contributors: ReadonlySet<ModelId>;
  reviewerUpdate?: { model: ModelId; sessionId?: string };
  failureSignature?: string;
}): RejectionPlan {
  const {
    lastFailureSignature: prevSignature,
    repeatedFailureCount: prevRepeatedCount,
    ...baseWithoutStreak
  } = carryOverPayload(args.req.phasePayload);
  const withReviewer: RequirementPhasePayload = args.reviewerUpdate
    ? {
        ...baseWithoutStreak,
        reviewerModel: args.reviewerUpdate.model,
        ...(args.reviewerUpdate.sessionId !== undefined
          ? { reviewerSessionId: args.reviewerUpdate.sessionId }
          : {}),
      }
    : baseWithoutStreak;
  const nextRejections = (args.req.phasePayload.consecutiveRejections ?? 0) + 1;
  const hasSwitchedWriter = Boolean(args.req.phasePayload.hasSwitchedWriter);
  const contributors = new Set<ModelId>(args.contributors);
  const failedWriters = new Set<ModelId>(args.req.phasePayload.failedWriters ?? []);

  const repeatedCount =
    args.failureSignature !== undefined
      ? prevSignature === args.failureSignature
        ? (prevRepeatedCount ?? 0) + 1
        : 1
      : undefined;
  const streakPatch: Partial<RequirementPhasePayload> =
    args.failureSignature !== undefined && repeatedCount !== undefined
      ? {
          lastFailureSignature: args.failureSignature,
          repeatedFailureCount: repeatedCount,
        }
      : {};

  if (repeatedCount !== undefined && repeatedCount >= MAX_REPEATED_FAILURES) {
    return {
      kind: 'escalate_repeated_failure',
      patch: {
        approvedCommit: null,
        criticApprovedCommit: null,
        phase: 'writing',
        phasePayload: {
          ...withReviewer,
          ...streakPatch,
          consecutiveRejections: nextRejections,
          hasSwitchedWriter,
          contributors: [...contributors],
          ...(failedWriters.size > 0 ? { failedWriters: [...failedWriters] } : {}),
          feedbackForWriter: args.reason,
        },
      },
      escalationText: `Deterministic failure repeated ${repeatedCount} consecutive times on "${args.req.title}" (skipping redundant retry and writer switch):\n${args.reason}`,
    };
  }

  if (nextRejections < MAX_REJECTIONS) {
    return {
      kind: 'retry_same_writer',
      patch: {
        approvedCommit: null,
        criticApprovedCommit: null,
        phase: 'writing',
        phasePayload: {
          ...withReviewer,
          ...streakPatch,
          consecutiveRejections: nextRejections,
          hasSwitchedWriter,
          contributors: [...contributors],
          ...(failedWriters.size > 0 ? { failedWriters: [...failedWriters] } : {}),
          feedbackForWriter: args.reason,
        },
      },
    };
  }

  // 铁律：failedWriters 仅记录因换写手而被真正淘汰的前任模型；
  // 未发生换人的升级分支绝不能将现役写手打入黑名单，否则用户答复指导或 retry 后会永久死锁在 "No eligible writer"。
  if (hasSwitchedWriter) {
    return {
      kind: 'escalate_exhausted',
      patch: {
        approvedCommit: null,
        criticApprovedCommit: null,
        phase: 'writing',
        phasePayload: {
          ...withReviewer,
          ...streakPatch,
          consecutiveRejections: nextRejections,
          hasSwitchedWriter: true,
          contributors: [...contributors],
          ...(failedWriters.size > 0 ? { failedWriters: [...failedWriters] } : {}),
          feedbackForWriter: args.reason,
        },
      },
      escalationText: `Switched writer "${args.currentWriterId}" was also rejected ${MAX_REJECTIONS} consecutive times on "${args.req.title}".\nLatest reason:\n${args.reason}`,
    };
  }

  contributors.add(args.currentWriterId);

  if (!args.nextWriterId) {
    return {
      kind: 'escalate_no_alternative',
      patch: {
        approvedCommit: null,
        criticApprovedCommit: null,
        phase: 'writing',
        phasePayload: {
          ...withReviewer,
          ...streakPatch,
          consecutiveRejections: nextRejections,
          hasSwitchedWriter: false,
          contributors: [...contributors],
          ...(failedWriters.size > 0 ? { failedWriters: [...failedWriters] } : {}),
          feedbackForWriter: args.reason,
        },
      },
      escalationText: `Writer "${args.currentWriterId}" was rejected ${MAX_REJECTIONS} times and no alternative writer model is available.`,
    };
  }

  failedWriters.add(args.currentWriterId);

  return {
    kind: 'switch_writer',
    patch: {
      approvedCommit: null,
      criticApprovedCommit: null,
      phase: 'writing',
      phasePayload: {
        ...withReviewer,
        consecutiveRejections: nextRejections,
        hasSwitchedWriter: false,
        contributors: [...contributors],
        failedWriters: [...failedWriters],
        feedbackForWriter: args.reason,
        pendingWriterSwitch: {
          fromWriter: args.currentWriterId,
          toWriter: args.nextWriterId,
          reason: args.reason,
        },
      },
    },
  };
}

export interface ExpectedDispatchState {
  readonly ownerId: string;
  readonly phase: RequirementPhase;
  readonly candidateHeadSha?: string;
}

/**
 * 阶段无关的纯派发状态核验原语：
 * 判断当前数据库中的子需求是否仍处于本次调用派发时绑定的 (ownerId, phase, candidateHeadSha)。
 */
export function isDispatchStateCurrent(
  req: Requirement | undefined,
  expected: ExpectedDispatchState,
): boolean {
  if (!req || req.merged || req.phase === 'done') return false;
  if (req.claimedBy !== expected.ownerId) return false;
  if (req.phase !== expected.phase) return false;
  if (expected.candidateHeadSha !== undefined) {
    const activeHead =
      expected.phase === 'critic'
        ? (req.approvedCommit ?? req.phasePayload.candidateHeadSha)
        : req.phasePayload.candidateHeadSha;
    if (activeHead !== expected.candidateHeadSha) return false;
  }
  return true;
}

export function formatBlockingReviewFeedback(args: {
  reviewerId: ModelId;
  acceptance: readonly string[];
  normalizedChecks: readonly AcceptanceCheck[];
  blockingIssues: readonly string[];
}): string {
  const lines: string[] = [];
  for (const issue of args.blockingIssues) {
    const trimmed = issue.trim();
    if (trimmed) lines.push(`- [阻塞问题] ${trimmed}`);
  }
  for (const check of args.normalizedChecks) {
    if (check.met) continue;
    const criterion = args.acceptance[check.criterionIndex];
    const label = criterion
      ? `验收项 #${check.criterionIndex + 1}（${criterion}）`
      : `验收项 #${check.criterionIndex + 1}`;
    lines.push(`- [未满足 ${label}] ${check.evidence.trim()}`);
  }
  if (lines.length === 0) {
    lines.push('- [阻塞问题] 审阅未通过，请对照验收条件修复。');
  }
  return `审阅未通过（${args.reviewerId}）：\n${lines.join('\n')}`;
}

export type ReviewTransitionPlan =
  | {
      kind: 'pass';
      patch: UpdateRequirementPatch;
      writerCallVerdict: 'pass';
      recordQualityScore: true;
      scoreReason: string;
      nonBlockingNotes: string[];
    }
  | {
      kind: 'reject';
      patch: UpdateRequirementPatch;
      writerCallVerdict: 'reject';
      recordQualityScore: true;
      scoreReason: string;
      nonBlockingNotes: string[];
      rejectionKind?: RejectionPlan['kind'];
      escalationText?: string;
    }
  | {
      kind: 'uncertain';
      patch: UpdateRequirementPatch;
      writerCallVerdict: undefined;
      recordQualityScore: false;
      nonBlockingNotes: string[];
    };

/**
 * 审阅结构化结论（pass | reject | uncertain）的唯一纯函数下一跳路由（零 I/O）。
 */
export function computeReviewTransition(args: {
  req: Requirement;
  verdict: ReviewVerdict;
  normalizedChecks: readonly AcceptanceCheck[];
  candidateHeadSha: string;
  candidateBaseSha: string;
  reviewerId: ModelId;
  reviewerSessionId?: string;
  currentWriterId: ModelId;
  nextWriterId: ModelId | null;
  contributors: ReadonlySet<ModelId>;
}): ReviewTransitionPlan {
  const nonBlockingNotes = args.verdict.nonBlockingNotes.map((s) => s.trim()).filter(Boolean);
  const blockingIssues = args.verdict.blockingIssues.map((s) => s.trim()).filter(Boolean);

  if (args.verdict.verdict === 'pass') {
    const {
      lastFailureSignature: _lfs,
      repeatedFailureCount: _rfc,
      ...basePayload
    } = carryOverPayload(args.req.phasePayload);
    const evidenceSummary = args.normalizedChecks
      .map((c) => `#${c.criterionIndex + 1}: ${c.evidence}`)
      .join('; ');
    return {
      kind: 'pass',
      writerCallVerdict: 'pass',
      recordQualityScore: true,
      scoreReason: evidenceSummary || 'pass',
      nonBlockingNotes,
      patch: {
        approvedCommit: args.candidateHeadSha,
        approvedBase: args.candidateBaseSha,
        criticApprovedCommit: null,
        phase: 'critic',
        phasePayload: {
          ...basePayload,
          consecutiveRejections: 0,
          reviewerModel: args.reviewerId,
          ...(args.reviewerSessionId !== undefined
            ? { reviewerSessionId: args.reviewerSessionId }
            : {}),
          candidateHeadSha: args.candidateHeadSha,
          candidateBaseSha: args.candidateBaseSha,
        },
      },
    };
  }

  if (args.verdict.verdict === 'uncertain') {
    const questions = args.verdict.questionsForUser.map((q) => q.trim()).filter(Boolean);
    const carried = carryOverPayload(args.req.phasePayload);
    return {
      kind: 'uncertain',
      writerCallVerdict: undefined,
      recordQualityScore: false,
      nonBlockingNotes,
      patch: {
        approvedCommit: null,
        criticApprovedCommit: null,
        phase: 'awaiting_user',
        phasePayload: {
          ...carried,
          reviewerModel: args.reviewerId,
          ...(args.reviewerSessionId !== undefined
            ? { reviewerSessionId: args.reviewerSessionId }
            : {}),
          ...(args.req.phasePayload.writerCallId !== undefined
            ? { writerCallId: args.req.phasePayload.writerCallId }
            : {}),
          ...(args.req.phasePayload.writerSummary !== undefined
            ? { writerSummary: args.req.phasePayload.writerSummary }
            : {}),
          candidateHeadSha: args.candidateHeadSha,
          candidateBaseSha: args.candidateBaseSha,
          pendingQuestions: questions,
          questionFrom: args.reviewerId,
          resumePhase: args.req.phasePayload.manualDraft ? 'reviewing' : 'writing',
        },
      },
    };
  }

  // verdict === 'reject'
  const rejectReason = formatBlockingReviewFeedback({
    reviewerId: args.reviewerId,
    acceptance: args.req.acceptance,
    normalizedChecks: args.normalizedChecks,
    blockingIssues,
  });
  const scoreReason =
    [
      ...blockingIssues,
      ...args.normalizedChecks.filter((c) => !c.met).map((c) => `#${c.criterionIndex + 1}: ${c.evidence}`),
    ].join('; ') || 'reject';

  if (args.req.phasePayload.manualDraft) {
    return {
      kind: 'reject',
      writerCallVerdict: 'reject',
      recordQualityScore: true,
      scoreReason,
      nonBlockingNotes,
      patch: {
        approvedCommit: null,
        criticApprovedCommit: null,
        phasePayload: { ...args.req.phasePayload, feedbackForWriter: rejectReason },
      },
    };
  }

  const rejPlan = computeRejectionPlan({
    req: args.req,
    currentWriterId: args.currentWriterId,
    reason: rejectReason,
    nextWriterId: args.nextWriterId,
    contributors: args.contributors,
    reviewerUpdate: {
      model: args.reviewerId,
      ...(args.reviewerSessionId !== undefined ? { sessionId: args.reviewerSessionId } : {}),
    },
  });

  return {
    kind: 'reject',
    writerCallVerdict: 'reject',
    recordQualityScore: true,
    scoreReason,
    nonBlockingNotes,
    rejectionKind: rejPlan.kind,
    ...(rejPlan.kind === 'escalate_repeated_failure' ||
    rejPlan.kind === 'escalate_exhausted' ||
    rejPlan.kind === 'escalate_no_alternative'
      ? { escalationText: rejPlan.escalationText }
      : {}),
    patch: rejPlan.patch,
  };
}

/**
 * 写手携带 resumeSessionId 失败（error === 'failed'）时的纯状态自愈补丁：
 * 清空死会话 ID 与已投递收件箱增量游标，保留原写手模型、既有连续计数与最新反馈，并注入有界工作区草稿上下文。
 */
export function computeWriterSessionHealPatch(args: {
  req: Requirement;
  writerId: ModelId;
  carryOverDiffContext: string;
}): UpdateRequirementPatch {
  const {
    manualDraft: _manualDraft,
    deliveredInboxIds: _deliveredInboxIds,
    ...carried
  } = carryOverPayload(args.req.phasePayload);
  return {
    writerModel: args.writerId,
    writerSessionId: null,
    approvedCommit: null,
    criticApprovedCommit: null,
    phase: 'writing',
    phasePayload: {
      ...carried,
      ...(args.req.phasePayload.feedbackForWriter !== undefined
        ? { feedbackForWriter: args.req.phasePayload.feedbackForWriter }
        : {}),
      carryOverDiffContext: args.carryOverDiffContext,
    },
  };
}

/**
 * 审阅员携带 resumeSessionId 失败（error === 'failed'）时的纯状态自愈补丁：
 * 清空死 reviewerSessionId 并将该审阅员移出当前候选的 attemptedReviewers，允许对同一候选执行一次全量新会话重审。
 */
export function computeReviewerSessionHealPatch(args: {
  req: Requirement;
  reviewerId: ModelId;
}): UpdateRequirementPatch {
  const {
    reviewerSessionId: _staleSessionId,
    attemptedReviewers,
    ...restPayload
  } = args.req.phasePayload;
  const remainingAttempted = (attemptedReviewers ?? []).filter((id) => id !== args.reviewerId);
  return {
    phase: 'reviewing',
    phasePayload: {
      ...restPayload,
      reviewerModel: args.reviewerId,
      ...(remainingAttempted.length > 0 ? { attemptedReviewers: remainingAttempted } : {}),
    },
  };
}
