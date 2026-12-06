import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import {
  ALL_CHANNELS, CallBudgetSchema, ModelScopeSchema, ProjectRoleModelsSchema, ReasoningEffortSchema, RenewalPolicySchema,
  ProjectActivityRangeSchema, RequirementKindSchema, ScoreValueSchema,
} from '@ensem/shared';
import { fastPlanJson, MAX_EXPLICIT_TITLE_CHARS } from '../store/fast-plan.ts';
import type { AppService } from '../app/index.ts';
import type { Runs } from './runs.ts';
import { RpcError } from './protocol.ts';
import { suggestConfig } from './config-suggestions.ts';
import { parseRpcResult } from './results.ts';
import type { RpcMethod, RpcResult } from './results.ts';

const id = z.string().trim().min(1).max(256);
const requestId = z.string().regex(/^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,127}$/);
const none = z.strictObject({});
const project = z.strictObject({ projectId: id });
const target = project.partial();
const requirement = z.strictObject({ requirementId: id });
const scopedRequirement = z.strictObject({ projectId: id, requirementId: id });
const gitSha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const recoverInbox = z.strictObject({
  projectId: id,
  itemId: id,
  action: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('submit_draft') }),
    z.strictObject({ kind: z.literal('assign_writer'), modelId: id }),
  ]),
});
const delivery = z.strictObject({ projectId: id, targetBranch: id.optional() });
const submit = z.strictObject({
  projectId: id, requestId, text: z.string().trim().min(1), fast: z.boolean().default(false), strictCritic: z.boolean().default(false),
  title: z.string().trim().min(1).max(MAX_EXPLICIT_TITLE_CHARS).optional(),
  kind: RequirementKindSchema.optional(), acceptance: z.array(id).min(1).optional(),
  modelPlan: z.strictObject({ writers: z.array(id).min(1).optional(), reviewers: z.array(id).min(1).optional() }).optional(),
}).refine(p => p.fast || (p.title === undefined && p.kind === undefined && p.acceptance === undefined && p.modelPlan === undefined),
  'Requirement options require fast mode');
const resume = z.strictObject({ projectId: id, requestId: requestId.optional(), strictCritic: z.boolean().default(false) });
const config = z.strictObject({
  modelScopes: z.array(ModelScopeSchema).min(1).optional(),
  roleModels: ProjectRoleModelsSchema.optional(),
  allowedModels: z.array(id).min(1).optional(), mainModel: id.optional(),
  renewalPolicy: RenewalPolicySchema.optional(),
  setupCommand: z.string().optional(), checkCommand: z.string().optional(), baseBranch: z.string().min(1).optional(), callBudget: CallBudgetSchema.optional(),
  strictCritic: z.boolean().optional(), allowGateNetwork: z.boolean().optional(),
});
const registration = z.strictObject({
  dir: z.string().refine(isAbsolute, 'Expected an absolute project directory'), name: id.optional(),
  allowedModels: z.array(id).min(1).optional(), mainModel: id.optional(), allowInit: z.boolean().optional(),
  setupCommand: z.string().optional(), checkCommand: z.string().optional(), callBudget: CallBudgetSchema.optional(),
});
const confirmedDecision = z.union([
  z.strictObject({ question: z.string().trim().min(1), answer: z.string().trim().min(1), userMessageSeq: z.int().positive() }),
  z.strictObject({ question: z.string().trim().min(1), answer: z.string().trim().min(1), inboxItemId: id }),
]);
const chatCreate = z.strictObject({
  title: z.string().optional(),
  participants: z.array(id).min(1).optional(),
  mainModel: id.optional(),
  callBudget: CallBudgetSchema.optional(),
  strictNoToolsOnly: z.boolean().optional(),
  projectId: id.optional(),
});
const chatUpdate = z.strictObject({
  threadId: id,
  expectedSettings: z.strictObject({
    participants: z.array(id).min(1),
    mainModel: id,
    callBudget: z.int().positive(),
    strictNoToolsOnly: z.boolean(),
  }).optional(),
  title: z.string().optional(),
  participants: z.array(id).min(1).optional(),
  mainModel: id.optional(),
  callBudget: CallBudgetSchema.optional(),
  strictNoToolsOnly: z.boolean().optional(),
  resetSessions: z.array(id).optional(),
  confirmedDecisions: z.array(confirmedDecision).optional(),
});
const chatSend = z.strictObject({
  threadId: id.optional(),
  projectId: id.optional(),
  requestId,
  text: z.string().trim().min(1),
}).refine(p => p.threadId !== undefined || p.projectId !== undefined, 'Expected threadId or projectId');

const chatIncubate = z.strictObject({
  threadId: id,
  projectName: id.optional(),
  targetDir: z.string().refine(isAbsolute, 'Expected an absolute target directory').optional(),
  allowInit: z.boolean().optional(),
  strictCritic: z.boolean().optional(),
  setupCommand: z.string().optional(),
  checkCommand: z.string().optional(),
  callBudget: CallBudgetSchema.optional(),
  requestId: requestId.optional(),
  autoRun: z.boolean().optional(),
});

// Zod represents an optional field as T | undefined. Omit absent fields for
// application interfaces compiled with exactOptionalPropertyTypes.
function present<T extends object>(value: T) {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as {
    [K in keyof T]: Exclude<T[K], undefined>;
  };
}

const launchingMethods = new Set<RpcMethod>(['projects.add', 'project.submitRequest', 'project.resume',
  'inbox.answer', 'project.prepareDelivery', 'project.requestDeliveryApproval', 'project.deliver',
  'chats.send', 'chats.incubateToProject']);

export function createRouter(app: AppService, runs: Runs, daemon: {
  status: () => RpcResult<'daemon.status'>;
  stop: () => void;
  retire?: (reqToken?: symbol) => RpcResult<'daemon.retire'>;
  keepAwake: (enabled?: boolean) => RpcResult<'daemon.keepAwake'>;
  refreshEnvironment: ((force?: boolean) => Promise<void>) | undefined;
}) {
  const { refreshEnvironment } = daemon;
  const handlers = new Map<string, (raw: unknown, reqToken?: symbol) => unknown>();
  function method<M extends RpcMethod, T>(name: M, schema: z.ZodType<T>, handle: (params: T, reqToken?: symbol) => RpcResult<M> | Promise<RpcResult<M>>) {
    handlers.set(name, async (raw, reqToken) => {
      const result = schema.safeParse(raw);
      if (!result.success) throw new RpcError(-32602, 'Invalid parameters for ' + name + ': ' + result.error.issues[0]?.message);
      if (refreshEnvironment && launchingMethods.has(name)) await refreshEnvironment();
      return parseRpcResult(name, await handle(result.data, reqToken));
    });
  }

  method('daemon.status', none, daemon.status);
  method('daemon.stop', none, () => { daemon.stop(); return true as const; });
  if (daemon.retire) {
    const retire = daemon.retire;
    method('daemon.retire', none, (_params, reqToken) => retire(reqToken));
  }
  method('daemon.keepAwake', z.strictObject({ enabled: z.boolean().optional() }), p => daemon.keepAwake(p.enabled));
  method('projects.list', none, () => app.listProjects());
  method('projects.get', target, ({ projectId }) => app.getTargetProject(projectId) ?? null);
  method('projects.activity', project.extend({ range: ProjectActivityRangeSchema.optional() }),
    p => app.getProjectActivity(p.projectId, p.range));
  method('projects.suggestConfig', z.strictObject({ dir: z.string().refine(isAbsolute) }), ({ dir }) => suggestConfig(dir));
  method('projects.add', registration, p => app.addProject(present(p)));
  method('projects.activate', z.union([project, z.strictObject({ nameOrId: id })]),
    p => app.useProject('projectId' in p ? p.projectId : p.nameOrId));
  method('projects.select', project, p => app.selectProject(p.projectId));
  method('project.pause', project, p => app.pauseProject(p.projectId));
  method('project.updateConfig', z.strictObject({ projectId: id, patch: config, expectedSettings: z.string().optional() }),
    p => app.updateProjectConfig(p.projectId, present(p.patch), p.expectedSettings));
  method('project.prepareDelivery', delivery, p => app.prepareDelivery(present(p)));
  method('project.requestDeliveryApproval', delivery, p => app.requestDeliveryApproval(present(p)));
  method(
    'project.deliver',
    z.strictObject({
      projectId: id,
      targetBranch: id,
      expectedWorkSha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
      expectedTargetSha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).optional(),
      expectedTreeSha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).optional(),
      approvalItemId: id.optional(),
      requireApproval: z.boolean().optional(),
    }).refine(p => (p.expectedTargetSha === undefined) === (p.expectedTreeSha === undefined)),
    p => app.deliver(present(p)),
  );
  method('project.submitRequest', submit, p => {
    const { modelPlan, ...rest } = p;
    const input = { ...present(rest), ...(modelPlan === undefined ? {} : { modelPlan: present(modelPlan) }) };
    const plan = fastPlanJson(input);
    const intent: unknown[] = ['submit', p.text, p.fast, p.strictCritic];
    if (p.fast && plan !== fastPlanJson({})) intent.push(plan);
    return runs.start(p.requestId, p.projectId, intent, event => app.dispatchRequest(input, event));
  });
  method('project.resume', resume, p => runs.start(p.requestId ?? randomUUID(), p.projectId,
    ['resume', p.strictCritic], event => app.dispatchResume({ projectId: p.projectId, strictCritic: p.strictCritic }, event)));
  method('runs.get', z.strictObject({ runId: requestId }), p => runs.get(p.runId));
  method('requirements.list', target, p => app.listRequirements(p.projectId));
  method('requirements.get', requirement, p => app.getRequirement(p.requirementId) ?? null);
  method('requirements.calls', requirement, p => app.listRequirementCalls(p.requirementId));
  method('requirements.evidence', scopedRequirement, p => app.getRequirementEvidence(p));
  method('requirements.diff', scopedRequirement.extend({
    headSha: gitSha, baseSha: gitSha, path: z.string().min(1).max(4096).refine(path => !path.includes('\0')),
  }), p => app.getCandidateDiff(p));
  method('requirement.rate', scopedRequirement.extend({
    modelId: id, score: ScoreValueSchema, reason: z.string().trim().min(1).max(2000),
  }), p => app.rateRequirement(p));
  method('requirement.interrupt', z.strictObject({ requirementId: id, note: z.string().trim().min(1) }),
    p => app.interruptRequirement(p.requirementId, p.note));
  method('delegation.get', target, p => app.getDelegation(p.projectId) ?? null);
  method('reports.get', z.strictObject({ projectId: id.optional(), requirementId: id.optional() }), p => app.getReports(present(p)));
  method('inbox.list', z.strictObject({ projectId: id.optional(), threadId: id.optional(), status: z.enum(['pending','answered']).optional() }),
    p => app.listInbox(present(p)));
  method('inbox.pendingCount', none, () => app.countPendingInbox());
  method('inbox.get', z.strictObject({ itemId: id }), p => app.getInboxItem(p.itemId) ?? null);
  method('inbox.recover', recoverInbox, p => app.recoverInbox(p));
  method('inbox.answer', z.strictObject({
    itemId: id, answer: z.union([z.string(), z.boolean()]), threadId: id.optional(),
    expectedDesign: z.strictObject({ incubationId: id, version: z.int().positive() }).optional(),
    autoResume: z.boolean().default(false),
  }), async p => {
    const answer = app.answerInbox(present(p), (projectId, dispatch) =>
      runs.start(randomUUID(), projectId, ['inbox', p.itemId], dispatch));
    if (!answer.ok) return answer;
    const { resumed, item } = answer;
    return resumed ? { ok: true, item, resumed: await resumed } : { ok: true, item };
  });
  method('models.status', z.strictObject({ probe: z.boolean().optional(), resetAuthErrors: z.boolean().optional() }), async p => {
    if (p.probe) await refreshEnvironment?.(true);
    return app.listModels(present(p));
  });
  method(
    'models.discover',
    z.strictObject({
      channels: z.array(z.enum(ALL_CHANNELS)).min(1).optional(),
      force: z.boolean().optional(),
    }),
    async (p) => {
      await refreshEnvironment?.(Boolean(p.force));
      return app.discoverModels(present(p));
    },
  );
  method(
    'models.saveProfiles',
    z.strictObject({
      mode: z.literal('enable').optional(),
      profiles: z.array(
        z.strictObject({
          id: z.string(),
          channel: z.enum(ALL_CHANNELS),
          model: z.string(),
          provider: z.string().exactOptional(),
          reasoningEffort: ReasoningEffortSchema.exactOptional(),
          strengths: z.array(z.string()),
          costTier: z.union([z.literal(1), z.literal(2), z.literal(3)]),
          speedTier: z.union([z.literal(1), z.literal(2), z.literal(3)]),
        }),
      ),
    }),
    (p) => app.saveProfiles(p.profiles, p.mode),
  );
  method('chats.create', chatCreate, p => app.chats.create(present(p)));
  method('chats.list', z.strictObject({ includeArchived: z.boolean().optional() }), p => app.chats.list(present(p)));
  method('chats.listIncubations', z.strictObject({ threadId: id }), ({ threadId }) => app.chats.listIncubations(threadId));
  method('chats.get', z.strictObject({ threadId: id, afterSeq: z.int().nonnegative().optional() }),
    p => app.chats.get(p.threadId, p.afterSeq !== undefined ? { afterSeq: p.afterSeq } : undefined) ?? null);
  method('chats.updateMembers', chatUpdate, ({ threadId, ...rest }) => app.chats.updateMembers(threadId, present(rest)));
  method('chats.send', chatSend, p => app.chats.dispatchReceipt(present(p)));
  method('chats.waitTurn', z.strictObject({ threadId: id, turnId: id }), p => app.chats.waitTurn(p.threadId, p.turnId));
  method('chats.stop', z.strictObject({ threadId: id, turnId: id }), p => app.chats.stop(p.threadId, p.turnId));
  method('chats.archive', z.strictObject({ threadId: id }), p => app.chats.archive(p.threadId));
  method('chats.incubateToProject', chatIncubate, p => app.chats.incubateToProject(present(p)));
  method('chats.cancelIncubation', z.strictObject({ threadId: id }), p => app.chats.cancelIncubation(p.threadId));
  method('worktrees.resolve', z.strictObject({ projectId: id, requirementId: id }), p => app.resolveWorktree(p));
  return (name: string, params: unknown, reqToken?: symbol) => {
    const handler = handlers.get(name);
    if (!handler) throw new RpcError(-32601, 'Method not found: ' + name);
    return handler(params, reqToken);
  };
}
