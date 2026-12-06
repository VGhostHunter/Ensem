// 领域类型、报告类型与 RPC 基础类型（核心与界面共用）。
import type { RenewalPolicy } from './renewal.ts';
import type { ModelScope, ReasoningEffort } from './models.ts';
import type { AcceptanceCheck, Objection } from './schemas.ts';

export type ModelId = string;
export const ALL_CHANNELS = ['agy', 'codex', 'claude', 'dsh'] as const;
export type Channel = (typeof ALL_CHANNELS)[number];

export interface ModelProfile {
  id: ModelId;
  channel: Channel;
  model: string;
  provider?: string;
  reasoningEffort?: ReasoningEffort;
  strengths: string[];
  costTier: 1 | 2 | 3;
  speedTier: 1 | 2 | 3;
}

export interface DiscoveredModel {
  channel: Channel;
  model: string;
  provider?: string;
  displayName: string;
  description?: string;
  supportedEfforts: ReasoningEffort[];
  canonicalIdentity: string;
}

export type ChannelDiscoveryStatus = 'ok' | 'not_installed' | 'not_logged_in' | 'error';

export interface ChannelDiscoveryResult {
  channel: Channel;
  status: ChannelDiscoveryStatus;
  models: DiscoveredModel[];
  error?: string;
}

export interface ModelDiscoverySnapshot {
  discoveredAt: number;
  channels: ChannelDiscoveryResult[];
  models: DiscoveredModel[];
}

export type ScoreSummary = Record<ModelId, { avgQuality: number; samples: number }>;

export interface DiscussionQaEntry {
  question: string;
  answer: string;
  inboxItemId?: string;
}

export type ConfirmedDecision =
  | {
      question: string;
      answer: string;
      userMessageSeq: number;
    }
  | {
      question: string;
      answer: string;
      inboxItemId: string;
    };

export interface DiscussionStep {
  json?: unknown;
  sessionId?: string;
  skipped?: boolean;
  knownQuestions?: string[];
}

export interface PendingDelegation {
  id?: string;
  topic: string;
  strictCritic: boolean;
  plan?: string;
  effectiveMainId?: ModelId;
  qaHistory?: DiscussionQaEntry[];
  discussionSteps?: Record<string, DiscussionStep>;
  ownerId?: string;
  claimedAt?: number;
}

export interface ProjectConfig {
  modelScopes?: ModelScope[];
  roleModels?: ProjectRoleModels;
  renewalPolicy?: RenewalPolicy;
  setupCommand?: string;
  checkCommand?: string;
  /** 新需求默认从哪条分支起步（ensem/work 会先同步到它）；缺省为 main。 */
  baseBranch?: string;
  callBudget: number;
  strictCritic?: boolean;
  allowGateNetwork?: boolean;
  gateWritableDirs?: string[];
}

export type ProjectStatus = 'active' | 'paused';

export interface Project {
  id: string;
  name: string;
  dir: string;
  status: ProjectStatus;
  selected?: boolean;
  allowedModels: ModelId[];
  mainModel: ModelId;
  config: ProjectConfig;
  createdAt: number;
}

export type RequirementStatus = 'pending' | 'running' | 'blocked' | 'done';

export type RequirementPhase =
  | 'writing'
  | 'awaiting_user'
  | 'gating'
  | 'escape_check'
  | 'reviewing'
  | 'critic'
  | 'publishing'
  | 'done'
  | 'blocked';

export type DiffRiskSignalKind =
  | 'package_scripts_modified'
  | 'package_dependencies_modified'
  | 'tooling_config_modified'
  | 'test_skip_or_only_added'
  | 'type_or_lint_suppression_added'
  | 'test_file_deleted';

export interface DiffRiskSignal {
  kind: DiffRiskSignalKind;
  file: string;
  detail: string;
}

export interface RequirementPhasePayload {
  /** 连续打回计数（跨恢复持久化）。 */
  consecutiveRejections?: number;
  /** 最近一次确定性失败（如 gate.failed / Seatbelt 权限拦截 / 工具链缺失）的归一化签名。 */
  lastFailureSignature?: string;
  /** 连续命中同一确定性失败签名的次数（达 2 次直升收件箱，跳过冗余重试与换写手）。 */
  repeatedFailureCount?: number;
  /** 是否已换过写手（跨恢复持久化）。 */
  hasSwitchedWriter?: boolean;
  /** 历史参与写手列表（当前工作区代码作者，供审阅/挑刺异构避嫌；REDO 重置工作区时清空）。 */
  contributors?: ModelId[];
  /** 在本需求上已被连续打回淘汰的写手（REDO 重置工作区时不清空，避免限流回退重选原淘汰写手）。 */
  failedWriters?: ModelId[];
  /** 达到连续打回上限后已决定的换写手任务（在拒审同事务落库，交由 writing 阶段前置完成 CONTINUE/REDO 裁决）。 */
  pendingWriterSwitch?: {
    fromWriter: ModelId;
    toWriter: ModelId;
    reason: string;
    /** REDO is decided once. A later reply can authorize the reset or keep the draft. */
    redo?: { reason: string; draftDecision?: 'approved' | 'declined' };
  };
  /** 当前审阅者模型与会话（跨恢复复用）。 */
  reviewerModel?: ModelId;
  reviewerSessionId?: string;
  /** 已在此候选上派发过的审阅员，随候选检查点一起清除。 */
  attemptedReviewers?: ModelId[];
  /** 已在此候选上派发过的挑刺员，随候选检查点一起清除。 */
  attemptedCritics?: ModelId[];
  /** 挑刺员已在当前候选上产出的待主控裁决异议（防主控裁决前预算触顶或进程中断重跑挑刺）。 */
  pendingCriticObjections?: {
    critic: ModelId;
    candidateHeadSha: string;
    candidateBaseSha?: string;
    objections: Objection[];
  };
  /** 已投递给当前续跑写手会话的收件箱项 ID 列表（增量去重，换写手或重建会话时重置）。 */
  deliveredInboxIds?: string[];
  /** 持久化打断指令（orchestrator.interrupt 写入，写手成功执行后消费）。 */
  interruptNotes?: string[];
  /** 下一轮给写手的反馈（打回原因、闸门日志、critic amend、基线更新等）。 */
  feedbackForWriter?: string;
  /** CONTINUE 换写手时的工作区 diff 交接上下文。 */
  carryOverDiffContext?: string;
  /** 当前轮写手调用 ID（用于在 escape_check / gating / reviewing 回填 verdict）。 */
  writerCallId?: string;
  /** 当前轮写手输出摘要（供首次送审 prompt 使用）。 */
  writerSummary?: string;
  /** 用户已提交现有草稿，等待常规验证和异构审阅。 */
  manualDraft?: boolean;
  /** 当前锁定的候选提交 SHA 与 ensem/work 基线 SHA。 */
  candidateHeadSha?: string;
  candidateBaseSha?: string;
  /** escape_check 子阶段：闸门前或闸门后。 */
  escapeStage?: 'pre_gate' | 'post_gate';
  /** 闸门后发现的越界软链已被批准（离线恢复继续完成刷新/送审）。 */
  postGateApproved?: boolean;
  /** 闸门执行结果（仅当 post_gate 软链审批暂停时跨恢复保留）。 */
  postGateResult?: { ok: boolean; log?: string };
  /** 写手或审阅员（uncertain）本轮尚未弹出的剩余问题列表。 */
  pendingQuestions?: string[];
  /** 当前挂起问题列表的提问角色模型 ID（如审阅员 uncertain 提问；缺省按当前写手归因）。 */
  questionFrom?: ModelId;
  /** awaiting_user 关联的收件箱项元数据。 */
  pendingInboxId?: string;
  waitingKind?: 'question' | 'approval';
  approvalSource?: 'tags' | 'pre_gate_escape' | 'post_gate_escape';
  /** 仅当 pendingInboxId 对应的审批项被显式批准时恢复的目标阶段（绝不与 escalation 的 resumePhase 混用）。 */
  approvalResumePhase?: RequirementPhase;
  /** blocked（escalation）或非审批 awaiting_user 解除阻塞后恢复的目标阶段。 */
  resumePhase?: RequirementPhase;
}

export interface RequirementModelPlan {
  writers?: string[];
  reviewers?: string[];
}

export interface Requirement {
  id: string;
  projectId: string;
  title: string;
  detail: string;
  kind: string;
  acceptance: string[];
  targetFiles?: string[];
  relatedTests?: string[];
  constraints?: string[];
  modelPlan?: RequirementModelPlan;
  highRisk: boolean;
  strictCritic?: boolean;
  approvedCommit?: string;
  approvedBase?: string;
  writerModel?: ModelId;
  writerSessionId?: string;
  criticApprovedCommit?: string;
  delegationId?: string;
  splitIndex?: number;
  claimedBy?: string;
  claimedAt?: number;
  status: RequirementStatus;
  phase: RequirementPhase;
  phasePayload: RequirementPhasePayload;
  ord: number;
  merged: boolean;
  /** 该需求的改动是否已随 ensem/work 交付进目标分支。 */
  delivered?: boolean;
  createdAt: number;
}

export const AGENT_ROLES = ['main', 'writer', 'reviewer', 'critic', 'discussant'] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];

export interface RoleModelPolicy {
  primary: ModelId[];
  backups: ModelId[];
}

export type ProjectRoleModels = Partial<Record<AgentRole, RoleModelPolicy>>;
export type CallVerdict = 'pass' | 'reject' | 'uncertain' | 'interrupted';

export const CALL_OUTCOMES = ['running', 'succeeded', 'timeout', 'aborted', 'interrupted',
  'not_installed', 'not_logged_in', 'model_unavailable', 'rate_limited', 'usage_limit', 'schema_invalid', 'budget_exhausted', 'failed', 'unknown'] as const;
export type CallOutcome = typeof CALL_OUTCOMES[number];
export type OutcomeCounts = Partial<Record<CallOutcome, number>>;

export interface CallAttempt {
  phase?: RequirementPhase | 'planning' | 'discussing' | 'chatting' | 'incubating';
  id: string;
  outcome: CallOutcome;
  /** A launch was authorized, but the daemon did not receive the OS confirmation. */
  launchUnconfirmed?: true;
  startedAt: number;
  endedAt?: number;
  diagnostic?: string;
  /** null 表示已观察输出流但未收到字节，旧记录可以缺失。 */
  firstOutputAt?: number | null;
  firstProgressAt?: number;
  lastProgressAt?: number;
  deadlineAt?: number;
  extensions: number;
  actualModel?: string;
  reasoningEffort?: ReasoningEffort;
  channel?: Channel;
  candidateHeadSha?: string;
  candidateBaseSha?: string;
  resumedSession?: boolean;
  promptChars?: number;
  incrementalChars?: number;
  cumulativeHistoryChars?: number;
}

export interface CallRecord {
  attempts?: CallAttempt[];
  id: string;
  projectId: string | null;
  threadId?: string | null;
  requirementId: string | null;
  modelId: ModelId;
  role: AgentRole;
  round: number;
  verdict?: CallVerdict;
  durationMs: number;
  invocations?: number;
  costUsd?: number;
  sessionId?: string;
  createdAt: number;
}

export type InvocationScope = { projectId: string } | { threadId: string };

export type ChatScope = 'lobby' | { projectId: string } | { threadId: string };

export type ChatThreadStatus = 'chatting' | 'incubating' | 'converted' | 'archived';
export type ChatSandboxCapability = 'strict-no-tools' | 'read-only-tools';
export type ChatReadScope = 'no-tool-reads' | 'thread-dir' | 'broader' | 'unverified';
export type ChatTurnStatus = 'running' | 'stopped' | 'completed';
export type IncubationStage =
  | 'designing'
  | 'awaiting_design_approval'
  | 'planning'
  | 'committing'
  | 'splitting'
  | 'completed'
  | 'failed';

export interface ChannelChatIsolation {
  chatSandboxCapability: ChatSandboxCapability;
  chatReadScope: ChatReadScope;
  readScopeLabel: string;
}

export interface ChatThread {
  id: string;
  title: string;
  participants: ModelId[];
  mainModel: ModelId;
  callBudget: number;
  strictNoToolsOnly?: boolean;
  sessions: Record<ModelId, string>;
  lastSeenSeq: Record<ModelId, number>;
  summaryText?: string;
  summaryUpToSeq?: number;
  confirmedDecisions?: ConfirmedDecision[];
  exportedUpToSeq?: number;
  projectId?: string | null;
  status: ChatThreadStatus;
  createdAt: number;
  updatedAt: number;
}

export interface ChatTurn {
  id: string;
  threadId: string;
  requestId: string;
  userMessageId: string;
  queue: ModelId[];
  nextIndex: number;
  status: ChatTurnStatus;
  ownerId?: string;
  claimedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface IncubationCommitBase {
  expectedWorkSha: string;
  designPath: string;
  planPath: string;
  commitMessage: string;
}

export interface IncubationOptions {
  projectName?: string;
  setupCommand?: string;
  checkCommand?: string;
  callBudget?: number;
  autoRun?: boolean;
  initialRepoMode?: 'new-empty' | 'existing-repo';
  initialized?: boolean;
  designDissent?: string[];
  planDissent?: string[];
  pendingQuestions?: string[];
  commitBase?: IncubationCommitBase;
}

export interface IncubationRecord {
  id: string;
  threadId: string;
  requestId?: string;
  projectId?: string | null;
  targetDir: string;
  slug: string;
  stage: IncubationStage;
  activity?: 'peer_review';
  strictCritic?: boolean;
  allowInit?: boolean;
  designVersion: number;
  approvedDesignVersion?: number;
  pendingInboxId?: string | null;
  designPath?: string;
  planPath?: string;
  designSpec?: string;
  implementationPlan?: string;
  dissent: string[];
  commitSha?: string;
  options?: IncubationOptions;
  ownerId?: string;
  claimedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface ChatMessage {
  id: string;
  scope: ChatScope;
  seq: number;
  sender: 'user' | ModelId;
  roleTag?: 'main' | 'critic';
  text: string;
  createdAt: number;
}

export interface WorkbenchEvent {
  id: string;
  projectId: string | null;
  requirementId?: string | null;
  type: string;
  payload: unknown;
  createdAt: number;
}

export type InboxKind = 'question' | 'approval' | 'escalation';
export type InboxStatus = 'pending' | 'answered';

/** 收件箱条目产生的原因；核心只按该字段分流，不再匹配展示文本。 */
export type InboxReason =
  | 'budget' | 'split_failed' | 'design_approval' | 'delivery_approval' | 'delivery_blocked'
  | 'writer_launch_unconfirmed' | 'writer_blocked' | 'worktree_cleanup' | 'worktree_reset' | 'writer_redo_confirmation' | 'other';

/** 答复在入口处被归类一次后的结构化结果；核心只按该字段分流，不再匹配答复文本。 */
export type InboxAnswerKind = 'approve' | 'deny' | 'retry' | 'budget_increase' | 'text';

export interface InboxItem {
  id: string;
  projectId: string | null;
  threadId?: string | null;
  incubationId?: string | null;
  designVersion?: number;
  requirementId?: string | null;
  delegationId?: string | null;
  kind: InboxKind;
  reason: InboxReason;
  from: ModelId;
  text: string;
  context?: string;
  status: InboxStatus;
  answer?: string | boolean;
  answerKind?: InboxAnswerKind;
  /** 仅 `answerKind === 'budget_increase'`：相对增量（如 `+5` -> 5、`yes` -> 10），在消费事务内基于实时预算累加。 */
  answerDelta?: number;
  /** 仅 `answerKind === 'budget_increase'`：绝对目标额度（如 `budget=20` -> 20），在消费事务内单调提升不降额。 */
  answerBudget?: number;
  createdAt: number;
  answeredAt?: number;
  consumedAt?: number;
}

export type QualityRater = 'reviewer' | 'main' | 'user';
export type QualityScoreValue = 1 | 2 | 3 | 4 | 5;

export interface QualityEntry {
  id: string;
  requirementId: string;
  modelId: ModelId;
  score: QualityScoreValue;
  reason: string;
  by: QualityRater;
  createdAt: number;
}

export type RequestLedgerMode = 'fast' | 'discussion';

export interface RequestLedgerEntry {
  requestId: string;
  projectId: string;
  mode: RequestLedgerMode;
  requestText: string;
  strictCritic: boolean;
  planJson?: string;
  createdAt: number;
}

export interface ModelReport {
  modelId: ModelId;
  calls: number;
  rejections: number;
  firstPassRate: number | null;
  durationMs: number;
  costUsd?: number;
  autoScore: number | null;
  outcomes: OutcomeCounts;
  quality: Array<{ score: QualityScoreValue; reason: string; by: QualityRater }>;
  finalScore: number | null;
}

export interface LatestReviewSummary {
  modelId: ModelId;
  candidateHeadSha?: string;
  candidateBaseSha?: string;
  verdict: 'pass' | 'reject' | 'uncertain';
  score: QualityScoreValue;
  acceptanceChecks: AcceptanceCheck[];
  blockingIssues: string[];
  nonBlockingNotes: string[];
  questionsForUser: string[];
}

export interface QualityNoteGroup {
  role: 'reviewer' | 'critic';
  modelId: ModelId;
  candidateHeadSha?: string;
  candidateBaseSha?: string;
  notes: string[];
}

export interface RequirementReport {
  outcomes: OutcomeCounts;
  requirementId: string;
  totalCalls: number;
  totalRounds: number;
  totalRejections: number;
  costUsd?: number;
  byModel: ModelReport[];
  latestReview?: LatestReviewSummary;
  nonBlockingNotes?: QualityNoteGroup[];
}
