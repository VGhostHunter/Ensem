import { z } from 'zod';
import { ModelProfileSchema, ModelScopeSchema, ProjectRoleModelsSchema, ReasoningEffortSchema } from '../models.ts';
import { RenewalPolicySchema } from '../renewal.ts';
import { AcceptanceCheckSchema, ObjectionSchema, ScoreValueSchema } from '../schemas.ts';
import { ALL_CHANNELS, CALL_OUTCOMES } from '../types.ts';
import type {
  CallRecord,
  Channel,
  ChannelDiscoveryResult,
  ChatMessage,
  ChatScope,
  ChatThread,
  ChatTurn,
  ConfirmedDecision,
  DiscoveredModel,
  InboxItem,
  ModelDiscoverySnapshot,
  PendingDelegation,
  Project,
  Requirement,
  RequirementPhasePayload,
  RequirementReport,
} from '../types.ts';
import { ExecutionSummarySchema } from './execution.ts';
import { RpcError } from './protocol.ts';

const str = z.string();
const num = z.number();
const bool = z.boolean();
const strings = z.array(str);
const optionalString = str.exactOptional();
const optionalStrings = strings.exactOptional();
const optionalNumber = num.exactOptional();
const optionalBoolean = bool.exactOptional();
const yes = z.literal(true);
const no = z.literal(false);
const project: z.ZodType<Project> = z.object({
  id: str, name: str, dir: str, status: z.enum(['active', 'paused']), selected: optionalBoolean,
  allowedModels: strings, mainModel: str, createdAt: num,
  config: z.object({ callBudget: num, setupCommand: optionalString, checkCommand: optionalString, baseBranch: optionalString,
    renewalPolicy: RenewalPolicySchema.exactOptional(),
    modelScopes: z.array(ModelScopeSchema).exactOptional(),
    roleModels: ProjectRoleModelsSchema.exactOptional(),
    strictCritic: optionalBoolean, allowGateNetwork: optionalBoolean, gateWritableDirs: optionalStrings }),
});
export const RequirementPhaseSchema = z.enum(['writing', 'awaiting_user', 'gating', 'escape_check', 'reviewing', 'critic', 'publishing', 'done', 'blocked']);
const phase = RequirementPhaseSchema;
const phasePayload: z.ZodType<RequirementPhasePayload> = z.looseObject({
  consecutiveRejections: optionalNumber, lastFailureSignature: optionalString, repeatedFailureCount: optionalNumber,
  hasSwitchedWriter: optionalBoolean, contributors: optionalStrings, failedWriters: optionalStrings,
  pendingWriterSwitch: z.object({ fromWriter: str, toWriter: str, reason: str,
    redo: z.object({ reason: str, draftDecision: z.enum(['approved', 'declined']).exactOptional() }).exactOptional(),
  }).exactOptional(),
  reviewerModel: optionalString, reviewerSessionId: optionalString, attemptedReviewers: optionalStrings, attemptedCritics: optionalStrings,
  pendingCriticObjections: z.object({ critic: str, candidateHeadSha: str, candidateBaseSha: optionalString, objections: z.array(ObjectionSchema) }).exactOptional(),
  deliveredInboxIds: optionalStrings, interruptNotes: optionalStrings,
  feedbackForWriter: optionalString, carryOverDiffContext: optionalString, writerCallId: optionalString, writerSummary: optionalString, candidateHeadSha: optionalString,
  manualDraft: optionalBoolean,
  candidateBaseSha: optionalString, escapeStage: z.enum(['pre_gate', 'post_gate']).exactOptional(), postGateApproved: optionalBoolean,
  postGateResult: z.object({ ok: bool, log: optionalString }).exactOptional(), pendingQuestions: optionalStrings, questionFrom: optionalString, pendingInboxId: optionalString,
  waitingKind: z.enum(['question', 'approval']).exactOptional(), approvalSource: z.enum(['tags', 'pre_gate_escape', 'post_gate_escape']).exactOptional(),
  approvalResumePhase: phase.exactOptional(), resumePhase: phase.exactOptional(),
});
const requirement: z.ZodType<Requirement> = z.object({
  id: str, projectId: str, title: str, detail: str, kind: str, acceptance: strings, highRisk: bool,
  targetFiles: optionalStrings, relatedTests: optionalStrings, constraints: optionalStrings,
  modelPlan: z.object({ writers: optionalStrings, reviewers: optionalStrings }).exactOptional(),
  strictCritic: optionalBoolean, approvedCommit: optionalString, approvedBase: optionalString,
  writerModel: optionalString, writerSessionId: optionalString, criticApprovedCommit: optionalString,
  delegationId: optionalString, splitIndex: optionalNumber, claimedBy: optionalString, claimedAt: optionalNumber,
  status: z.enum(['pending', 'running', 'blocked', 'done']), phase, phasePayload, ord: num, merged: bool,
  delivered: optionalBoolean, createdAt: num,
});
const delegation: z.ZodType<PendingDelegation> = z.object({
  topic: str, strictCritic: bool, id: optionalString, plan: optionalString, effectiveMainId: optionalString,
  ownerId: optionalString, claimedAt: optionalNumber,
  qaHistory: z.array(z.object({ question: str, answer: str, inboxItemId: optionalString })).exactOptional(),
  discussionSteps: z.record(str, z.object({ json: z.unknown().exactOptional(), sessionId: optionalString,
    skipped: optionalBoolean, knownQuestions: optionalStrings })).exactOptional(),
});
const item: z.ZodType<InboxItem> = z.object({
  id: str, projectId: str.nullable(), threadId: str.nullable().exactOptional(),
  incubationId: str.nullable().exactOptional(), designVersion: optionalNumber,
  requirementId: str.nullable().exactOptional(), delegationId: str.nullable().exactOptional(),
  from: str, text: str, kind: z.enum(['question', 'approval', 'escalation']),
  reason: z.enum(['budget', 'split_failed', 'design_approval', 'delivery_approval', 'delivery_blocked',
    'writer_launch_unconfirmed', 'writer_blocked', 'worktree_cleanup', 'worktree_reset',
    'writer_redo_confirmation', 'other']),
  status: z.enum(['pending', 'answered']), context: optionalString, answer: z.union([str, bool]).exactOptional(),
  answerKind: z.enum(['approve', 'deny', 'retry', 'budget_increase', 'text']).exactOptional(),
  answerDelta: optionalNumber, answerBudget: optionalNumber, answeredAt: optionalNumber,
  consumedAt: optionalNumber, createdAt: num,
});
const channelEnum: z.ZodType<Channel> = z.enum(ALL_CHANNELS);
const call: z.ZodType<CallRecord> = z.object({
  id: str, projectId: str.nullable(), threadId: str.nullable().exactOptional(), requirementId: str.nullable(), modelId: str, role: z.enum(['writer', 'reviewer', 'critic', 'main', 'discussant']),
  round: num, durationMs: num, createdAt: num, verdict: z.enum(['pass', 'reject', 'uncertain', 'interrupted']).exactOptional(),
  invocations: optionalNumber, costUsd: optionalNumber, sessionId: optionalString,
  attempts: z.array(z.object({ id: str, outcome: z.enum(CALL_OUTCOMES), startedAt: num, endedAt: optionalNumber,
    launchUnconfirmed: yes.exactOptional(),
    phase: z.union([phase, z.enum(['planning', 'discussing', 'chatting', 'incubating'])]).exactOptional(),
    firstOutputAt: num.nullable().exactOptional(), firstProgressAt: optionalNumber, lastProgressAt: optionalNumber,
    deadlineAt: optionalNumber, extensions: num, diagnostic: optionalString,
    actualModel: optionalString, reasoningEffort: ReasoningEffortSchema.exactOptional(), channel: channelEnum.exactOptional(),
    candidateHeadSha: optionalString, candidateBaseSha: optionalString,
    resumedSession: optionalBoolean, promptChars: optionalNumber, incrementalChars: optionalNumber, cumulativeHistoryChars: optionalNumber })).exactOptional(),
});
const outcomes = z.partialRecord(z.enum(CALL_OUTCOMES), z.int().nonnegative());
const latestReviewSchema = z.object({
  modelId: str,
  candidateHeadSha: optionalString,
  candidateBaseSha: optionalString,
  verdict: z.enum(['pass', 'reject', 'uncertain']),
  score: ScoreValueSchema,
  acceptanceChecks: z.array(AcceptanceCheckSchema),
  blockingIssues: strings,
  nonBlockingNotes: strings,
  questionsForUser: strings,
});
const qualityNoteGroupSchema = z.object({
  role: z.enum(['reviewer', 'critic']),
  modelId: str,
  candidateHeadSha: optionalString,
  candidateBaseSha: optionalString,
  notes: strings,
});
const report: z.ZodType<RequirementReport> = z.object({
  requirementId: str, totalCalls: num, totalRounds: num, totalRejections: num, outcomes, costUsd: optionalNumber,
  byModel: z.array(z.object({ modelId: str, calls: num, rejections: num, firstPassRate: num.nullable(), durationMs: num,
    costUsd: optionalNumber, outcomes, autoScore: num.nullable(), finalScore: num.nullable(), quality: z.array(z.object({
      score: ScoreValueSchema, reason: str, by: z.enum(['reviewer', 'main', 'user']),
    })) })),
  latestReview: latestReviewSchema.exactOptional(),
  nonBlockingNotes: z.array(qualityNoteGroupSchema).exactOptional(),
});
const model = z.object({
  profile: ModelProfileSchema,
  status: z.discriminatedUnion('up', [z.object({ up: yes }), z.object({ up: no,
    reason: z.enum(['not_installed', 'not_logged_in', 'model_unavailable', 'rate_limited', 'usage_limit']),
    untilMs: optionalNumber, resetAt: optionalNumber })]),
  cooldownRemainingSec: optionalNumber,
  chatIsolation: z.object({
    chatSandboxCapability: z.enum(['strict-no-tools', 'read-only-tools']),
    chatReadScope: z.enum(['no-tool-reads', 'thread-dir', 'broader', 'unverified']),
    readScopeLabel: str,
  }).exactOptional(),
});

const receipt = z.discriminatedUnion('accepted', [
  z.object({ accepted: yes, runId: str, projectId: str }),
  z.object({ accepted: no, result: ExecutionSummarySchema }),
]);
export const RunStateSchema = z.discriminatedUnion('state', [
  z.object({ state: z.enum(['running', 'interrupted']), runId: str, projectId: str }),
  z.object({ state: z.literal('failed'), runId: str, projectId: str, message: str }),
  z.object({ state: z.literal('finished'), runId: str, projectId: str, result: ExecutionSummarySchema }),
]);
export type RunReceipt = z.infer<typeof receipt>;
export type RunState = z.infer<typeof RunStateSchema>;

const confirmedDecision: z.ZodType<ConfirmedDecision> = z.union([
  z.object({ question: str, answer: str, userMessageSeq: z.int().positive() }),
  z.object({ question: str, answer: str, inboxItemId: str.min(1) }),
]);
const chatScope: z.ZodType<ChatScope> = z.union([
  z.literal('lobby'),
  z.object({ projectId: str }),
  z.object({ threadId: str }),
]);
export const ChatMessageSchema: z.ZodType<ChatMessage> = z.object({
  id: str,
  scope: chatScope,
  seq: num,
  sender: str,
  roleTag: z.enum(['main', 'critic']).exactOptional(),
  text: str,
  createdAt: num,
});
const chatThread: z.ZodType<ChatThread> = z.object({
  id: str,
  title: str,
  participants: strings,
  mainModel: str,
  callBudget: num,
  strictNoToolsOnly: optionalBoolean,
  sessions: z.record(str, str),
  lastSeenSeq: z.record(str, num),
  summaryText: optionalString,
  summaryUpToSeq: optionalNumber,
  confirmedDecisions: z.array(confirmedDecision).exactOptional(),
  exportedUpToSeq: optionalNumber,
  projectId: str.nullable().exactOptional(),
  status: z.enum(['chatting', 'incubating', 'converted', 'archived']),
  createdAt: num,
  updatedAt: num,
});
const chatTurn: z.ZodType<ChatTurn> = z.object({
  id: str,
  threadId: str,
  requestId: str,
  userMessageId: str,
  queue: strings,
  nextIndex: num,
  status: z.enum(['running', 'stopped', 'completed']),
  ownerId: optionalString,
  claimedAt: optionalNumber,
  createdAt: num,
  updatedAt: num,
});
const chatThreadDetail = z.object({
  incubationAdmissionId: optionalString,
  thread: chatThread,
  messages: z.array(ChatMessageSchema),
  turns: z.array(chatTurn),
  activeTurn: chatTurn.nullable(),
  budgetUsed: optionalNumber,
});
const createChatResult = z.union([
  z.object({ ok: yes, thread: chatThread }),
  z.object({
    ok: no,
    reason: z.enum(['invalid_models', 'strict_channel_violation', 'invalid_budget', 'project_not_found']),
    message: str,
    modelId: optionalString,
    channel: channelEnum.exactOptional(),
  }),
]);
const updateChatResult = z.union([
  z.object({ ok: yes, thread: chatThread }),
  z.object({
    ok: no,
    reason: z.enum([
      'not_found',
      'archived',
      'invalid_state',
      'invalid_models',
      'strict_channel_violation',
      'invalid_budget',
      'invalid_decision_provenance',
    ]),
    message: str,
    modelId: optionalString,
    channel: channelEnum.exactOptional(),
  }),
]);
const chatSendReceipt = z.union([
  z.object({
    status: z.literal('accepted'),
    thread: chatThread,
    turn: chatTurn,
    userMessage: ChatMessageSchema,
  }),
  z.object({
    status: z.literal('deduplicated'),
    thread: chatThread,
    turn: chatTurn,
    userMessage: ChatMessageSchema,
  }),
  z.object({ status: z.literal('busy'), activeTurnId: str }),
  z.object({ status: z.literal('request_id_conflict'), existingTurn: chatTurn }),
  z.object({
    status: z.literal('invalid_queue'),
    reason: z.enum(['empty', 'duplicate_member', 'not_participant']),
    modelId: optionalString,
  }),
  z.object({ status: z.enum(['empty_message', 'invalid_request_id', 'not_found', 'archived']) }),
  z.object({
    status: z.enum([
      'project_not_found',
      'strict_channel_violation',
      'invalid_models',
      'invalid_budget',
    ]),
    message: str,
    modelId: optionalString,
    channel: channelEnum.exactOptional(),
  }),
]);
const chatTurnOutcome = z.union([
  z.object({
    status: z.enum(['completed', 'stopped', 'budget_exhausted', 'running']),
    thread: chatThread,
    turn: chatTurn,
    messages: z.array(ChatMessageSchema),
  }),
  z.object({
    status: z.literal('failed'),
    thread: chatThread,
    turn: chatTurn,
    messages: z.array(ChatMessageSchema),
    error: str,
  }),
]);
const stopChatTurnResult = z.object({
  stopped: bool,
  turn: chatTurn.exactOptional(),
});
const archiveChatResult = z.union([
  z.object({ ok: yes, thread: chatThread }),
  z.object({ ok: no, reason: z.enum(['not_found', 'incubating']), message: str }),
]);
const incubationOptions = z.object({
  projectName: optionalString,
  setupCommand: optionalString,
  checkCommand: optionalString,
  callBudget: optionalNumber,
  autoRun: optionalBoolean,
  initialRepoMode: z.enum(['new-empty', 'existing-repo']).exactOptional(),
  initialized: optionalBoolean,
  designDissent: optionalStrings,
  planDissent: optionalStrings,
  pendingQuestions: optionalStrings,
  commitBase: z
    .object({
      expectedWorkSha: str,
      designPath: str,
      planPath: str,
      commitMessage: str,
    })
    .exactOptional(),
});
const incubationRecord = z.object({
  id: str,
  threadId: str,
  requestId: optionalString,
  projectId: str.nullable().exactOptional(),
  targetDir: str,
  slug: str,
  stage: z.enum([
    'designing',
    'awaiting_design_approval',
    'planning',
    'committing',
    'splitting',
    'completed',
    'failed',
  ]),
  activity: z.literal('peer_review').exactOptional(),
  strictCritic: optionalBoolean,
  allowInit: optionalBoolean,
  designVersion: num,
  approvedDesignVersion: optionalNumber,
  pendingInboxId: str.nullable().exactOptional(),
  designPath: optionalString,
  planPath: optionalString,
  designSpec: optionalString,
  implementationPlan: optionalString,
  dissent: strings,
  commitSha: optionalString,
  options: incubationOptions.exactOptional(),
  ownerId: optionalString,
  claimedAt: optionalNumber,
  createdAt: num,
  updatedAt: num,
});
const cancelIncubationResult = z.union([
  z.object({ ok: yes, incubation: incubationRecord, thread: chatThread }),
  z.object({ ok: no, reason: z.enum(['not_found', 'no_active_incubation']), message: str }),
]);
const incubateToProjectResult = z.union([
  z.object({
    status: z.literal('awaiting_design_approval'),
    incubation: incubationRecord,
    inboxItem: item,
    guidanceSource: z.enum(['local-skill', 'builtin']),
    installHint: optionalString,
  }),
  z.object({
    status: z.literal('completed'),
    incubation: incubationRecord,
    project,
    requirements: z.array(requirement),
    commitSha: str,
    designPath: str,
    planPath: str,
    guidanceSource: z.enum(['local-skill', 'builtin']),
    installHint: optionalString,
  }),
  z.object({ status: z.literal('needs_consent'), dir: str, message: str }),
  z.object({
    status: z.literal('target_dir_busy'),
    targetDir: str,
    activeIncubationId: str,
    message: str,
  }),
  z.object({
    status: z.literal('thread_busy'),
    threadId: str,
    activeIncubationId: optionalString,
    activeTurnId: optionalString,
    message: str,
  }),
  z.object({
    status: z.enum([
      'not_found',
      'archived',
      'already_converted',
      'invalid_directory',
      'budget_exhausted',
      'failed',
    ]),
    message: str,
    incubation: incubationRecord.exactOptional(),
  }),
]);
const requestDeliveryApprovalResult = z.union([
  z.object({ status: z.literal('no_project') }),
  z.object({ status: z.literal('no_work_branch'), project, targetBranch: str }),
  z.object({ status: z.literal('target_branch_not_found'), project, targetBranch: str, workSha: str }),
  z.object({ status: z.literal('conflict_or_moved'), project, targetBranch: str, workSha: str }),
  z.object({ status: z.literal('already_integrated'), project, targetBranch: str, workSha: str, targetSha: str }),
  z.object({
    status: z.literal('approval_requested'),
    project,
    targetBranch: str,
    workSha: str,
    targetSha: str,
    treeSha: str,
    inboxItem: item,
  }),
]);
const deliverResult = z.union([
  z.object({ status: z.literal('already_integrated'), project, targetBranch: str, workSha: str, targetSha: str }),
  z.object({ status: z.literal('gate_failed'), project, targetBranch: str, workSha: str, message: str }),
  z.object({ status: z.literal('no_project') }),
  z.object({ status: z.literal('no_work_branch'), project, targetBranch: str }),
  z.object({ status: z.literal('target_branch_not_found'), project, targetBranch: str, workSha: str }),
  z.object({
    status: z.literal('approval_required'),
    project,
    targetBranch: str,
    workSha: str,
    message: str,
  }),
  z.object({
    status: z.literal('checked_out_elsewhere'),
    project,
    targetBranch: str,
    workSha: str,
    checkedOutAt: str,
  }),
  z.object({
    status: z.enum(['delivered', 'conflict_or_moved']),
    project,
    targetBranch: str,
    workSha: str,
  }),
]);
const discoveredModel: z.ZodType<DiscoveredModel> = z.object({
  channel: channelEnum,
  model: str,
  provider: optionalString,
  displayName: str,
  description: optionalString,
  supportedEfforts: z.array(ReasoningEffortSchema),
  canonicalIdentity: str,
});
const channelDiscovery: z.ZodType<ChannelDiscoveryResult> = z.object({
  channel: channelEnum,
  status: z.enum(['ok', 'not_installed', 'not_logged_in', 'error']),
  models: z.array(discoveredModel),
  error: optionalString,
});
const modelDiscoverySnapshot: z.ZodType<ModelDiscoverySnapshot> = z.object({
  discoveredAt: num,
  channels: z.array(channelDiscovery),
  models: z.array(discoveredModel),
});
const saveProfilesResult = z.union([
  z.object({ ok: yes, profiles: z.array(ModelProfileSchema), configPath: str }),
  z.object({ ok: no, reason: z.literal('invalid_profiles'), message: str }),
]);
const resolveWorktreeResult = z.discriminatedUnion('ok', [
  z.object({ ok: yes, path: str, branch: str, projectDir: str }),
  z.object({
    ok: no,
    reason: z.enum([
      'project_not_found',
      'requirement_not_found',
      'worktree_missing',
      'ownership_mismatch',
    ]),
    message: str,
  }),
]);

const noProject = z.object({ ok: no, reason: z.literal('no_project') });
const noThread = z.object({ ok: no, reason: z.literal('no_thread') });
const foundProject = z.object({ ok: yes, project });
const notFound = z.literal('not_found');
const noDelivery = z.object({ status: z.literal('no_project') });
const noWork = z.object({ status: z.literal('no_work_branch'), project, targetBranch: str });
const revision = { project, targetBranch: str, workSha: str };
const missingTarget = z.object({ status: z.literal('target_branch_not_found'), ...revision });
const candidate = z.object({
  headSha: str, baseSha: str, unavailable: bool, truncated: bool,
  files: z.array(z.object({ path: str, added: num.nullable(), deleted: num.nullable() })),
});
const candidateError = z.object({ ok: no, reason: z.enum(['not_found', 'candidate_changed']) });
const evidenceResult = z.union([candidateError, z.object({
  ok: yes, candidate: candidate.nullable(),
  checkout: z.object({
    path: str, branch: str, headSha: str.nullable(), state: z.enum(['clean', 'draft', 'unverified']),
  }).nullable(),
  events: z.array(z.object({
    id: str, projectId: str.nullable(), requirementId: str.nullable().exactOptional(),
    type: str, payload: z.unknown(), createdAt: num,
  })),
})]);
const candidateDiffResult = z.union([candidateError,
  z.object({ ok: no, reason: z.enum(['file_not_found', 'unavailable']) }),
  z.object({ ok: yes, headSha: str, baseSha: str, path: str, patch: str, truncated: bool }),
]);
export const ProjectActivityRangeSchema = z.enum(['hour', 'today', 'week', 'month']);
export type ProjectActivityRange = z.infer<typeof ProjectActivityRangeSchema>;

const projectActivity = z.object({
  todayCalls: num, budgetUsed: num, reviewP95Ms: num.nullable(),
  range: ProjectActivityRangeSchema.optional(), lastHourCalls: num.optional(), todayRejections: num.optional(),
  bucketTimes: z.array(num), heatmap: z.array(z.object({ modelId: str, counts: z.array(num) })),
  handoff: z.object({ requirementId: str, from: str, to: str, reason: z.enum(CALL_OUTCOMES), at: num.optional() }).nullable(),
  origin: z.object({
    threadId: str, designSpec: str.nullable(), implementationPlan: str.nullable(),
    designPath: str.nullable(), planPath: str.nullable(),
  }).nullable(),
});

export const RpcResultSchemas = {
  'daemon.status': z.object({
    pid: z.int().positive(),
    port: z.int().min(1).max(65535),
    instanceId: str.min(1),
    version: optionalString,
    features: optionalStrings,
  }),
  'daemon.stop': yes,
  'daemon.retire': z.discriminatedUnion('retired', [
    z.object({ retired: yes }),
    z.object({ retired: no, reasons: strings }),
  ]),
  'daemon.keepAwake': z.object({ enabled: bool }),
  'projects.list': z.array(project),
  'projects.get': project.nullable(),
  'projects.activity': projectActivity.nullable(),
  'projects.suggestConfig': z.object({ setupCommand: str, checkCommand: str, scripts: z.array(z.object({ name: str, command: str, source: str })) }),
  'projects.add': z.discriminatedUnion('status', [
    z.object({ status: z.enum(['invalid_directory', 'invalid_models', 'invalid_budget']), message: str }),
    z.object({ status: z.literal('needs_consent'), message: str, dir: str }),
    z.object({ status: z.enum(['created', 'reused']), project, init: z.object({
      createdRepo: bool, snapshotCommit: optionalString, snapshotConflict: optionalBoolean }) }),
  ]),
  'projects.activate': z.union([foundProject, z.object({ ok: no, reason: notFound, target: str })]),
  'projects.select': z.union([foundProject, z.object({ ok: no, reason: notFound, projectId: str })]),
  'project.pause': bool,
  'project.updateConfig': z.union([foundProject, z.object({
    ok: no, reason: z.enum(['not_found', 'invalid_budget', 'invalid_models', 'invalid_config', 'stale_settings']), message: str,
  })]),
  'project.prepareDelivery': z.union([noDelivery, noWork, missingTarget,
    z.object({ status: z.literal('conflict_or_moved'), ...revision }),
    z.object({ status: z.literal('already_integrated'), ...revision, targetSha: str }),
    z.object({ status: z.literal('ready'), ...revision, targetSha: str, treeSha: str })]),
  'project.requestDeliveryApproval': requestDeliveryApprovalResult,
  'project.deliver': deliverResult,
  'project.submitRequest': receipt,
  'project.resume': receipt,
  'runs.get': RunStateSchema.nullable(),
  'requirements.list': z.array(requirement),
  'requirements.get': requirement.nullable(),
  'requirements.calls': z.union([z.object({ ok: no, reason: notFound, requirementId: str }),
    z.object({ ok: yes, requirement, calls: z.array(call) })]),
  'requirements.evidence': evidenceResult,
  'requirements.diff': candidateDiffResult,
  'requirement.rate': bool,
  'requirement.interrupt': bool,
  'delegation.get': delegation.nullable(),
  'reports.get': z.union([noProject, z.object({ ok: yes, project, entries: z.array(z.object({ requirement, report })) })]),
  'inbox.pendingCount': z.int().nonnegative(),
  'inbox.list': z.union([
    noProject,
    noThread,
    z.object({ ok: yes, project, items: z.array(item) }),
    z.object({ ok: yes, thread: chatThread, items: z.array(item) }),
  ]),
  'inbox.get': item.nullable(),
  'inbox.recover': z.discriminatedUnion('ok', [
    z.object({ ok: yes, item, requirement }),
    z.object({ ok: no, reason: z.enum(['not_found', 'not_recoverable', 'busy', 'invalid_writer']), message: str }),
  ]),
  'inbox.answer': z.union([z.object({ ok: yes, item, resumed: receipt.exactOptional() }),
    z.object({ ok: no, reason: notFound, itemId: str }),
    z.object({ ok: no, reason: z.literal('invalid_answer'), itemId: str, message: str }),
    z.object({ ok: no, reason: z.literal('already_answered'), itemId: str, item: item.exactOptional() })]),
  'models.status': z.array(model),
  'models.discover': modelDiscoverySnapshot,
  'models.saveProfiles': saveProfilesResult,
  'chats.create': createChatResult,
  'chats.list': z.array(chatThread),
  'chats.listIncubations': z.array(incubationRecord),
  'chats.get': chatThreadDetail.nullable(),
  'chats.updateMembers': updateChatResult,
  'chats.send': chatSendReceipt,
  'chats.waitTurn': chatTurnOutcome.nullable(),
  'chats.stop': stopChatTurnResult,
  'chats.archive': archiveChatResult,
  'chats.incubateToProject': incubateToProjectResult,
  'chats.cancelIncubation': cancelIncubationResult,
  'worktrees.resolve': resolveWorktreeResult,
};


// Schemas for app-layer results whose TypeScript types live in @ensem/core.
// core/src/daemon/results.ts pins each one to its core type at compile time.
export const RpcEntitySchemas = {
  archiveChatResult,
  cancelIncubationResult,
  chatSendReceipt,
  chatThreadDetail,
  chatTurnOutcome,
  createChatResult,
  deliverResult,
  incubateToProjectResult,
  incubationOptions,
  incubationRecord,
  modelStatus: model,
  requestDeliveryApprovalResult,
  resolveWorktreeResult,
  saveProfilesResult,
  stopChatTurnResult,
  updateChatResult,
};

export type RpcMethod = keyof typeof RpcResultSchemas;
export type RpcResult<M extends RpcMethod> = z.infer<(typeof RpcResultSchemas)[M]>;
export function parseRpcResult<M extends RpcMethod>(method: M, value: unknown): RpcResult<M> {
  const parsed = RpcResultSchemas[method].safeParse(value);
  if (!parsed.success) {
    const path = parsed.error.issues[0]?.path.join('.');
    throw new RpcError(-32603, 'Invalid result for ' + method + (path ? ' at ' + path : ''));
  }
  return parsed.data as RpcResult<M>;
}
