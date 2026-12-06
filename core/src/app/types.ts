import type {
  CallRecord,
  Channel,
  ChannelChatIsolation,
  ChatThread,
  InboxItem,
  InboxStatus,
  ModelDiscoverySnapshot,
  ModelId,
  ModelProfile,
  ModelScope,
  PendingDelegation,
  Project,
  ProjectRoleModels,
  RenewalPolicy,
  Requirement,
  RequirementModelPlan,
  RequirementReport,
} from '@ensem/shared';
import type { AgentRunner } from '../agents/runner.ts';
import type { Inbox } from '../inbox.ts';
import type { Availability, ModelStatus } from '../models/availability.ts';
import type { DiscoverExecutor } from '../models/discover.ts';
import type { CriticHook } from '../orchestrator/orchestrator.ts';
import type { Store } from '../store/repos.ts';
import type { InitProjectResult, WorkspaceApi } from '../workspace/git.ts';

export interface ProbeCommandSpec {
  cmd: Channel;
  args: string[];
  env?: Record<string, string>;
  timeoutMs?: number;
}

export type ProbeExecutor = (spec: ProbeCommandSpec) => Promise<{ ok: boolean; out: string }>;

export interface AppServiceDeps {
  onActiveTasksChange?: () => void;
  onBackgroundError?: (event: string, error: unknown) => void;
  store: Store;
  runner: AgentRunner;
  workspace: WorkspaceApi;
  inbox?: Inbox;
  availability?: Availability;
  profiles?: ModelProfile[];
  modelsConfigPath?: string;
  probeChannels?: boolean;
  probeCacheTtlMs?: number;
  execProbe?: ProbeExecutor;
  execDiscover?: DiscoverExecutor;
  discoveryCacheTtlMs?: number;
  timeoutMs?: number;
  chatsRoot?: string;
  skillsDir?: string;
  maxChatBackfillChars?: number;
  rng?: () => number;
  critic?: CriticHook;
}

export interface AddProjectInput {
  dir: string;
  name?: string;
  allowedModels?: ModelId[];
  mainModel?: ModelId;
  setupCommand?: string;
  checkCommand?: string;
  callBudget?: number;
  allowInit?: boolean;
}

export type AddProjectResult =
  | { status: 'invalid_directory'; message: string }
  | { status: 'invalid_models'; message: string }
  | { status: 'invalid_budget'; message: string }
  | { status: 'needs_consent'; dir: string; message: string }
  | { status: 'created' | 'reused'; project: Project; init: InitProjectResult };

export type UseProjectResult =
  | { ok: true; project: Project }
  | { ok: false; reason: 'not_found'; target: string };

export type SelectProjectResult =
  | { ok: true; project: Project }
  | { ok: false; reason: 'not_found'; projectId: string };

export interface UpdateProjectConfigInput {
  modelScopes?: ModelScope[];
  roleModels?: ProjectRoleModels;
  allowedModels?: ModelId[];
  mainModel?: ModelId;
  renewalPolicy?: RenewalPolicy;
  setupCommand?: string;
  checkCommand?: string;
  callBudget?: number;
  strictCritic?: boolean;
  allowGateNetwork?: boolean;
  baseBranch?: string;
}

export type UpdateProjectConfigResult =
  | { ok: true; project: Project }
  | { ok: false; reason: 'not_found' | 'invalid_budget' | 'invalid_models' | 'invalid_config' | 'stale_settings'; message: string };

export interface ListModelsOptions {
  probe?: boolean;
  resetAuthErrors?: boolean;
  now?: number;
}

export interface ModelStatusEntry {
  profile: ModelProfile;
  status: ModelStatus;
  cooldownRemainingSec?: number;
  chatIsolation?: ChannelChatIsolation;
}

export interface DiscoverModelsOptions {
  channels?: Channel[];
  force?: boolean;
}

export type SaveProfilesResult =
  | { ok: true; profiles: ModelProfile[]; configPath: string }
  | { ok: false; reason: 'invalid_profiles'; message: string };

export type { ModelDiscoverySnapshot };

export type ListInboxResult =
  | { ok: false; reason: 'no_project' }
  | { ok: true; project: Project; items: InboxItem[] };

export type ListThreadInboxResult =
  | { ok: false; reason: 'no_thread' }
  | { ok: true; thread: ChatThread; items: InboxItem[] };

export type AnyListInboxResult = ListInboxResult | ListThreadInboxResult;

export interface AnswerInboxInput {
  itemId: string;
  answer: string | boolean;
  threadId?: string;
  expectedDesign?: { incubationId: string; version: number };
  autoResume?: boolean;
}

export type AnswerInboxResult<T = DispatchResumeResult> =
  | { ok: false; reason: 'not_found'; itemId: string }
  | { ok: false; reason: 'invalid_answer'; itemId: string; message: string }
  | { ok: false; reason: 'already_answered'; itemId: string; item?: InboxItem }
  | { ok: true; item: InboxItem; resumed?: T };

export interface RequirementReportEntry {
  requirement: Requirement;
  report: RequirementReport;
}

export type GetReportsResult =
  | { ok: false; reason: 'no_project' }
  | { ok: true; project: Project; entries: RequirementReportEntry[] };

export type PrepareDeliveryResult =
  | { status: 'no_project' }
  | { status: 'no_work_branch'; project: Project; targetBranch: string }
  | {
      status: 'target_branch_not_found';
      project: Project;
      targetBranch: string;
      workSha: string;
    }
  | { status: 'conflict_or_moved'; project: Project; targetBranch: string; workSha: string }
  | { status: 'already_integrated'; project: Project; targetBranch: string; workSha: string; targetSha: string }
  | { status: 'ready'; project: Project; targetBranch: string; workSha: string; targetSha: string; treeSha: string };

export type RequestDeliveryApprovalResult =
  | { status: 'conflict_or_moved'; project: Project; targetBranch: string; workSha: string }
  | { status: 'no_project' }
  | { status: 'no_work_branch'; project: Project; targetBranch: string }
  | {
      status: 'target_branch_not_found';
      project: Project;
      targetBranch: string;
      workSha: string;
    }
  | { status: 'already_integrated'; project: Project; targetBranch: string; workSha: string; targetSha: string }
  | {
      status: 'approval_requested';
      project: Project;
      targetBranch: string;
      workSha: string;
      targetSha: string;
      treeSha: string;
      inboxItem: InboxItem;
    };

export type DeliverResult =
  | { status: 'already_integrated'; project: Project; targetBranch: string; workSha: string; targetSha: string }
  | { status: 'gate_failed'; project: Project; targetBranch: string; workSha: string; message: string }
  | { status: 'no_project' }
  | { status: 'no_work_branch'; project: Project; targetBranch: string }
  | {
      status: 'target_branch_not_found';
      project: Project;
      targetBranch: string;
      workSha: string;
    }
  | {
      status: 'approval_required';
      project: Project;
      targetBranch: string;
      workSha: string;
      message: string;
    }
  | {
      status: 'checked_out_elsewhere';
      project: Project;
      targetBranch: string;
      workSha: string;
      checkedOutAt: string;
    }
  | { status: 'conflict_or_moved'; project: Project; targetBranch: string; workSha: string }
  | { status: 'delivered'; project: Project; targetBranch: string; workSha: string };

export interface ProjectsChangedEvent {
  reason: 'added' | 'activated' | 'paused' | 'updated' | 'incubated';
  projectId?: string;
}

export type ResolveWorktreeResult =
  | { ok: true; path: string; branch: string; projectDir: string }
  | {
      ok: false;
      reason:
        | 'project_not_found'
        | 'requirement_not_found'
        | 'worktree_missing'
        | 'ownership_mismatch';
      message: string;
    };

export interface SubmitRequestInput {
  projectId?: string;
  text: string;
  title?: string;
  fast?: boolean;
  kind?: string;
  acceptance?: string[];
  modelPlan?: RequirementModelPlan;
  strictCritic?: boolean;
  requestId?: string;
  probeChannels?: boolean;
  onProgress?: (msg: string) => void;
}

export interface ResumeProjectInput {
  projectId?: string;
  strictCritic?: boolean;
  probeChannels?: boolean;
  onProgress?: (msg: string) => void;
}

export type ExecutionMode = 'discussion' | 'fast' | 'resume';

export type ExecutionResult =
  | { status: 'no_project' }
  | { status: 'empty_request' }
  | { status: 'invalid_request_id' }
  | { status: 'request_id_conflict'; project: Project; requestId: string }
  | { status: 'no_main_model'; project: Project }
  | { status: 'idle'; project: Project }
  | {
      status: 'paused';
      project: Project;
      pendingInbox: InboxItem[];
      pendingDelegation?: PendingDelegation;
      createdRequirements: Requirement[];
    }
  | {
      status: 'busy';
      project: Project;
      reason: 'active_delegation' | 'active_requirement' | 'dispatch_changed';
      sameRequest?: boolean;
      detail?: string;
    }
  | {
      status: 'pending_delegation_exists';
      project: Project;
      delegation: PendingDelegation;
      mode: 'fast' | 'discussion';
      sameRequest?: boolean;
    }
  | {
      status: 'waiting_inbox';
      project: Project;
      reason: 'delegation_inbox' | 'split_failed' | 'blocked';
      pendingInbox: InboxItem[];
      blockingItem?: InboxItem;
      pendingDelegation?: PendingDelegation;
      createdRequirements: Requirement[];
    }
  | {
      status: 'completed';
      mode: ExecutionMode;
      project: Project;
      requirements: Requirement[];
      createdRequirements: Requirement[];
    };

export interface ProgressEvent {
  projectId: string;
  message: string;
}

export interface ListInboxOptions {
  projectId?: string;
  threadId?: string;
  status?: InboxStatus;
}

export type RequirementCallsResult =
  | { ok: false; reason: 'not_found'; requirementId: string }
  | { ok: true; requirement: Requirement; calls: CallRecord[] };

export type DispatchRequestResult =
  | { accepted: false; result: ExecutionResult }
  | {
      accepted: true;
      mode: 'fast' | 'discussion';
      project: Project;
      delegation?: PendingDelegation;
      createdRequirements: Requirement[];
      completion: Promise<ExecutionResult>;
    };

export type DispatchResumeResult =
  | { accepted: false; result: ExecutionResult }
  | {
      accepted: true;
      project: Project;
      delegation?: PendingDelegation;
      completion: Promise<ExecutionResult>;
    };
