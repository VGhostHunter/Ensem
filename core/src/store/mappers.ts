import { readdirSync, realpathSync, statSync } from 'node:fs';
import { DEFAULT_RENEWAL_POLICY } from '@ensem/shared';
import { basename, dirname, join, resolve } from 'node:path';
import type {
  AgentRole,
  CallRecord,
  CallVerdict,
  ChatMessage,
  ChatScope,
  ChatThread,
  ChatThreadStatus,
  ChatTurn,
  ChatTurnStatus,
  ConfirmedDecision,
  InboxAnswerKind,
  InboxItem,
  InboxKind,
  InboxReason,
  InboxStatus,
  IncubationOptions,
  IncubationRecord,
  IncubationStage,
  ModelId,
  Project,
  ProjectConfig,
  ProjectStatus,
  QualityEntry,
  QualityRater,
  QualityScoreValue,
  Requirement,
  RequirementPhase,
  RequirementPhasePayload,
  RequirementStatus,
  WorkbenchEvent,
} from '@ensem/shared';

export function mainForModels(
  allowed: readonly ModelId[],
  preferred: ModelId,
  explicit = false,
): ModelId {
  if (allowed.includes(preferred)) return preferred;
  if (explicit || !allowed.length) throw new Error('The main model must be in the project model list');
  return allowed[0]!;
}

const caseSensitivityByDev = new Map<number, boolean>();

function swapFirstCaseChar(text: string): string | null {
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    const lower = ch.toLowerCase();
    const upper = ch.toUpperCase();
    if (lower !== upper) {
      const toggled = ch === lower ? upper : lower;
      return text.slice(0, i) + toggled + text.slice(i + 1);
    }
  }
  return null;
}

function isCaseInsensitiveAncestor(existingRealDir: string): boolean {
  try {
    const st = statSync(existingRealDir);
    const cached = caseSensitivityByDev.get(st.dev);
    if (cached !== undefined) return cached;

    let probeStat = st;
    let toggled = swapFirstCaseChar(existingRealDir);
    if (!toggled) {
      for (const entry of readdirSync(existingRealDir)) {
        const entryToggled = swapFirstCaseChar(entry);
        if (!entryToggled) continue;
        const entryStat = statSync(join(existingRealDir, entry), { throwIfNoEntry: false });
        if (entryStat) {
          probeStat = entryStat;
          toggled = join(existingRealDir, entryToggled);
          break;
        }
      }
    }
    if (!toggled) return false;
    const altStat = statSync(toggled, { throwIfNoEntry: false });
    const insensitive = Boolean(
      altStat && altStat.dev === probeStat.dev && altStat.ino === probeStat.ino,
    );
    caseSensitivityByDev.set(st.dev, insensitive);
    return insensitive;
  } catch {
    return false;
  }
}

export function normalizeDirPath(dir: string): string {
  const resolved = resolve(dir);
  const trailing: string[] = [];
  let current = resolved;
  while (true) {
    try {
      const realAncestor = realpathSync.native(current);
      const joined =
        trailing.length > 0 ? join(realAncestor, ...trailing.reverse()) : realAncestor;
      const normalized = joined.normalize('NFC');
      return isCaseInsensitiveAncestor(realAncestor) ? normalized.toLowerCase() : normalized;
    } catch {
      const parent = dirname(current);
      if (parent === current) {
        return resolved.normalize('NFC');
      }
      trailing.push(basename(current));
      current = parent;
    }
  }
}

export function encodeScope(scope: ChatScope): string {
  if (scope === 'lobby') return 'lobby';
  if ('threadId' in scope) return `thread:${scope.threadId}`;
  return `project:${scope.projectId}`;
}

export function decodeScope(raw: string): ChatScope {
  if (raw === 'lobby') return 'lobby';
  if (raw.startsWith('thread:')) return { threadId: raw.slice('thread:'.length) };
  return { projectId: raw.slice('project:'.length) };
}

export function mapProject(row: Record<string, unknown>, includeDefaultRenewal = true): Project {
  const rawCfg = JSON.parse(String(row.config_json)) as ProjectConfig;
  const renewalPolicy = rawCfg.renewalPolicy ?? (includeDefaultRenewal ? DEFAULT_RENEWAL_POLICY : undefined);
  const allowedModels = JSON.parse(String(row.allowed_models)) as ModelId[];
  const config: ProjectConfig = {
    callBudget: rawCfg.callBudget,
    ...(rawCfg.modelScopes ? { modelScopes: rawCfg.modelScopes } : {}),
    ...(rawCfg.roleModels ? { roleModels: rawCfg.roleModels } : {}),
    ...(renewalPolicy ? { renewalPolicy: { ...renewalPolicy } } : {}),
    ...(rawCfg.baseBranch !== undefined ? { baseBranch: rawCfg.baseBranch } : {}),
    ...(rawCfg.setupCommand !== undefined ? { setupCommand: rawCfg.setupCommand } : {}),
    ...(rawCfg.checkCommand !== undefined ? { checkCommand: rawCfg.checkCommand } : {}),
    ...(rawCfg.strictCritic !== undefined ? { strictCritic: rawCfg.strictCritic } : {}),
    ...(rawCfg.allowGateNetwork !== undefined
      ? { allowGateNetwork: rawCfg.allowGateNetwork }
      : {}),
    ...(rawCfg.gateWritableDirs !== undefined
      ? { gateWritableDirs: [...rawCfg.gateWritableDirs] }
      : {}),
  };
  return {
    id: String(row.id),
    name: String(row.name),
    dir: String(row.dir),
    status: row.status as ProjectStatus,
    selected: Number(row.selected ?? 0) !== 0,
    allowedModels,
    mainModel: allowedModels.includes(String(row.main_model))
      ? String(row.main_model)
      : (allowedModels[0] ?? ''),
    config,
    createdAt: Number(row.created_at),
  };
}

interface StoredRequirementHandoff {
  targetFiles?: string[];
  relatedTests?: string[];
  constraints?: string[];
}

export function mapRequirement(row: Record<string, unknown>): Requirement {
  const rawPhasePayload = row.phase_payload_json
    ? (JSON.parse(String(row.phase_payload_json)) as RequirementPhasePayload)
    : {};
  const handoff = row.handoff_json
    ? (JSON.parse(String(row.handoff_json)) as StoredRequirementHandoff)
    : undefined;
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    title: String(row.title),
    detail: String(row.detail),
    kind: String(row.kind),
    acceptance: row.acceptance_json ? (JSON.parse(String(row.acceptance_json)) as string[]) : [],
    ...(handoff?.targetFiles?.length ? { targetFiles: handoff.targetFiles } : {}),
    ...(handoff?.relatedTests?.length ? { relatedTests: handoff.relatedTests } : {}),
    ...(handoff?.constraints?.length ? { constraints: handoff.constraints } : {}),
    ...(row.model_plan_json ? { modelPlan: JSON.parse(String(row.model_plan_json)) as NonNullable<Requirement['modelPlan']> } : {}),
    highRisk: Number(row.high_risk ?? 0) !== 0,
    ...(Number(row.strict_critic ?? 0) !== 0 ? { strictCritic: true } : {}),
    status: row.status as RequirementStatus,
    phase: (row.phase ? String(row.phase) : 'writing') as RequirementPhase,
    phasePayload: rawPhasePayload,
    ord: Number(row.ord),
    merged: Number(row.merged) !== 0,
    createdAt: Number(row.created_at),
    ...(row.approved_commit !== null && row.approved_commit !== undefined
      ? { approvedCommit: String(row.approved_commit) }
      : {}),
    ...(row.approved_base ? { approvedBase: String(row.approved_base) } : {}),
    ...(row.writer_model ? { writerModel: String(row.writer_model) } : {}),
    ...(row.writer_session ? { writerSessionId: String(row.writer_session) } : {}),
    ...(row.critic_approved_commit !== null && row.critic_approved_commit !== undefined
      ? { criticApprovedCommit: String(row.critic_approved_commit) }
      : {}),
    ...(row.delegation_id !== null && row.delegation_id !== undefined
      ? { delegationId: String(row.delegation_id) }
      : {}),
    ...(row.split_index !== null && row.split_index !== undefined
      ? { splitIndex: Number(row.split_index) }
      : {}),
    ...(row.claimed_by !== null && row.claimed_by !== undefined
      ? { claimedBy: String(row.claimed_by) }
      : {}),
    ...(row.claimed_at !== null && row.claimed_at !== undefined
      ? { claimedAt: Number(row.claimed_at) }
      : {}),
  };
}

export function mapCall(row: Record<string, unknown>): CallRecord {
  return {
    attempts: JSON.parse(String(row.attempts_json ?? '[]')),
    id: String(row.id),
    projectId:
      row.project_id === null || row.project_id === undefined ? null : String(row.project_id),
    ...(row.thread_id !== null && row.thread_id !== undefined
      ? { threadId: String(row.thread_id) }
      : {}),
    requirementId: row.requirement_id === null ? null : String(row.requirement_id),
    modelId: String(row.model_id),
    role: row.role as AgentRole,
    round: Number(row.round),
    durationMs: Number(row.duration_ms),
    invocations: Number(row.invocations ?? 1),
    createdAt: Number(row.created_at),
    ...(row.verdict !== null ? { verdict: row.verdict as CallVerdict } : {}),
    ...(row.cost_usd !== null ? { costUsd: Number(row.cost_usd) } : {}),
    ...(row.session_id !== null ? { sessionId: String(row.session_id) } : {}),
  };
}

export function mapMessage(row: Record<string, unknown>): ChatMessage {
  return {
    id: String(row.id),
    scope: decodeScope(String(row.scope_key)),
    seq: Number(row.seq ?? 0),
    sender: String(row.sender),
    text: String(row.text),
    createdAt: Number(row.created_at),
    ...(row.role_tag !== null ? { roleTag: row.role_tag as 'main' | 'critic' } : {}),
  };
}

export function mapChatThread(row: Record<string, unknown>): ChatThread {
  const confirmed = row.confirmed_decisions_json
    ? (JSON.parse(String(row.confirmed_decisions_json)) as ConfirmedDecision[])
    : [];
  const exportedUpToSeq = Number(row.exported_up_to_seq ?? 0);
  return {
    id: String(row.id),
    title: String(row.title),
    participants: JSON.parse(String(row.participants_json)) as ModelId[],
    mainModel: String(row.main_model),
    callBudget: Number(row.call_budget),
    strictNoToolsOnly: Number(row.strict_no_tools_only ?? 1) !== 0,
    sessions: JSON.parse(String(row.sessions_json ?? '{}')) as Record<ModelId, string>,
    lastSeenSeq: JSON.parse(String(row.last_seen_seq_json ?? '{}')) as Record<ModelId, number>,
    ...(row.summary_text !== null && row.summary_text !== undefined
      ? { summaryText: String(row.summary_text) }
      : {}),
    ...(row.summary_up_to_seq !== null && row.summary_up_to_seq !== undefined
      ? { summaryUpToSeq: Number(row.summary_up_to_seq) }
      : {}),
    ...(confirmed.length > 0 ? { confirmedDecisions: confirmed } : {}),
    ...(exportedUpToSeq > 0 ? { exportedUpToSeq } : {}),
    projectId:
      row.project_id === null || row.project_id === undefined ? null : String(row.project_id),
    status: row.status as ChatThreadStatus,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function mapChatTurn(row: Record<string, unknown>): ChatTurn {
  return {
    id: String(row.id),
    threadId: String(row.thread_id),
    requestId: String(row.request_id),
    userMessageId: String(row.user_message_id),
    queue: JSON.parse(String(row.queue_json)) as ModelId[],
    nextIndex: Number(row.next_index),
    status: row.status as ChatTurnStatus,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    ...(row.owner_id !== null && row.owner_id !== undefined
      ? { ownerId: String(row.owner_id) }
      : {}),
    ...(row.claimed_at !== null && row.claimed_at !== undefined
      ? { claimedAt: Number(row.claimed_at) }
      : {}),
  };
}

export function mapIncubation(row: Record<string, unknown>): IncubationRecord {
  return {
    id: String(row.id),
    threadId: String(row.thread_id),
    ...(row.request_id !== null && row.request_id !== undefined
      ? { requestId: String(row.request_id) }
      : {}),
    projectId:
      row.project_id === null || row.project_id === undefined ? null : String(row.project_id),
    targetDir: String(row.target_dir),
    slug: String(row.slug),
    stage: row.stage as IncubationStage,
    ...(Number(row.strict_critic ?? 0) !== 0 ? { strictCritic: true } : {}),
    ...(Number(row.allow_init ?? 0) !== 0 ? { allowInit: true } : {}),
    designVersion: Number(row.design_version),
    ...(row.approved_design_version !== null && row.approved_design_version !== undefined
      ? { approvedDesignVersion: Number(row.approved_design_version) }
      : {}),
    pendingInboxId:
      row.pending_inbox_id === null || row.pending_inbox_id === undefined
        ? null
        : String(row.pending_inbox_id),
    ...(row.design_path !== null && row.design_path !== undefined
      ? { designPath: String(row.design_path) }
      : {}),
    ...(row.plan_path !== null && row.plan_path !== undefined
      ? { planPath: String(row.plan_path) }
      : {}),
    ...(row.design_spec !== null && row.design_spec !== undefined
      ? { designSpec: String(row.design_spec) }
      : {}),
    ...(row.implementation_plan !== null && row.implementation_plan !== undefined
      ? { implementationPlan: String(row.implementation_plan) }
      : {}),
    dissent: JSON.parse(String(row.dissent_json ?? '[]')) as string[],
    ...(row.commit_sha !== null && row.commit_sha !== undefined
      ? { commitSha: String(row.commit_sha) }
      : {}),
    ...(row.options_json !== null && row.options_json !== undefined
      ? { options: JSON.parse(String(row.options_json)) as IncubationOptions }
      : {}),
    ...(row.owner_id !== null && row.owner_id !== undefined
      ? { ownerId: String(row.owner_id) }
      : {}),
    ...(row.claimed_at !== null && row.claimed_at !== undefined
      ? { claimedAt: Number(row.claimed_at) }
      : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function mapEvent(row: Record<string, unknown>): WorkbenchEvent {
  return {
    id: String(row.id),
    projectId: row.project_id === null ? null : String(row.project_id),
    type: String(row.type),
    payload: JSON.parse(String(row.payload_json)) as unknown,
    createdAt: Number(row.created_at),
    ...(row.requirement_id !== null ? { requirementId: String(row.requirement_id) } : {}),
  };
}

export function mapInboxItem(row: Record<string, unknown>): InboxItem {
  return {
    id: String(row.id),
    projectId:
      row.project_id === null || row.project_id === undefined ? null : String(row.project_id),
    ...(row.thread_id !== null && row.thread_id !== undefined
      ? { threadId: String(row.thread_id) }
      : {}),
    ...(row.incubation_id !== null && row.incubation_id !== undefined
      ? { incubationId: String(row.incubation_id) }
      : {}),
    ...(row.design_version !== null && row.design_version !== undefined
      ? { designVersion: Number(row.design_version) }
      : {}),
    kind: row.kind as InboxKind,
    reason: (row.reason ?? 'other') as InboxReason,
    from: String(row.from_model),
    text: String(row.text),
    status: row.status as InboxStatus,
    createdAt: Number(row.created_at),
    ...(row.requirement_id !== null ? { requirementId: String(row.requirement_id) } : {}),
    ...(row.delegation_id !== null && row.delegation_id !== undefined
      ? { delegationId: String(row.delegation_id) }
      : {}),
    ...(row.context !== null ? { context: String(row.context) } : {}),
    ...(row.answer_json !== null
      ? { answer: JSON.parse(String(row.answer_json)) as string | boolean }
      : {}),
    ...(row.answer_kind !== null && row.answer_kind !== undefined
      ? { answerKind: String(row.answer_kind) as InboxAnswerKind }
      : {}),
    ...(row.answer_delta !== null && row.answer_delta !== undefined
      ? { answerDelta: Number(row.answer_delta) }
      : {}),
    ...(row.answer_budget !== null && row.answer_budget !== undefined
      ? { answerBudget: Number(row.answer_budget) }
      : {}),
    ...(row.answered_at !== null ? { answeredAt: Number(row.answered_at) } : {}),
    ...(row.consumed_at !== null && row.consumed_at !== undefined
      ? { consumedAt: Number(row.consumed_at) }
      : {}),
  };
}

export function mapScore(row: Record<string, unknown>): QualityEntry {
  return {
    id: String(row.id),
    requirementId: String(row.requirement_id),
    modelId: String(row.model_id),
    score: Number(row.score) as QualityScoreValue,
    reason: String(row.reason),
    by: row.rated_by as QualityRater,
    createdAt: Number(row.created_at),
  };
}
