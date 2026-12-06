import { z } from 'zod';
import { AGENT_ROLES, ALL_CHANNELS } from './types.ts';
import type { AgentRole, Channel, ChatReadScope, ModelProfile, Project } from './types.ts';

export const ModelScopeSchema = z.strictObject({
  channel: z.enum(ALL_CHANNELS),
  model: z.string().trim().min(1),
});
export type ModelScope = z.infer<typeof ModelScopeSchema>;
export const ReasoningEffortSchema = z.enum(['low', 'medium', 'high', 'xhigh']);
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;
const profileIds = z.array(z.string().trim().min(1).max(256));
export const ProjectRoleModelsSchema = z.partialRecord(z.enum(AGENT_ROLES), z.strictObject({
  primary: profileIds,
  backups: profileIds,
}));

export function stripAgyEffortSuffix(model: string): string {
  return model.trim().replace(/-(?:low|medium|high|xhigh|max)$/i, '');
}

export const ModelProfileSchema = z
  .object({
    id: z.string().min(1),
    channel: z.enum(ALL_CHANNELS),
    model: z.string().min(1),
    provider: z.string().min(1).exactOptional(),
    reasoningEffort: ReasoningEffortSchema.exactOptional(),
    strengths: z.array(z.string()),
    costTier: z.union([z.literal(1), z.literal(2), z.literal(3)]),
    speedTier: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  })
  .superRefine((p, ctx) => {
    if (p.reasoningEffort === undefined) return;
    if (p.channel === 'dsh') {
      ctx.addIssue({
        code: 'custom',
        path: ['reasoningEffort'],
        message: 'Independent reasoningEffort is supported on codex, claude, and agy channels',
      });
      return;
    }
    if (p.channel === 'agy' && /orchestrator/i.test(stripAgyEffortSuffix(p.model))) {
      ctx.addIssue({
        code: 'custom',
        path: ['reasoningEffort'],
        message: `Effort is not adjustable for Orchestrator model "${p.model}" on agy channel`,
      });
    }
  });

/** Antigravity maps effort variants to suffixed IDs; normalize to family base slug for scope & --effort dispatch. */
export function modelScopeFor(channel: Channel, model: string): ModelScope {
  return { channel, model: channel === 'agy' ? stripAgyEffortSuffix(model) : model };
}

export function inModelScopes(channel: Channel, model: string, scopes: readonly ModelScope[]): boolean {
  const current = modelScopeFor(channel, model);
  return scopes.some(s => s.channel === current.channel && s.model === current.model);
}

export function allowedProjectProfiles(project: Project, profiles: readonly ModelProfile[]): ModelProfile[] {
  const ids = new Set(project.allowedModels);
  const scopes = project.config.modelScopes;
  return profiles.filter(p => ids.has(p.id) && (!scopes || inModelScopes(p.channel, p.model, scopes)));
}

export function projectRoleAllows(project: Project, role: AgentRole, profileId: string): boolean {
  const policy = project.config.roleModels?.[role];
  if (!policy) return true;
  if (role === 'main') return profileId === project.mainModel || policy.backups.includes(profileId);
  return !policy.primary.length || policy.primary.includes(profileId) || policy.backups.includes(profileId);
}

export function projectSettingsKey(project: Project): string {
  const { config } = project;
  const policy = config.renewalPolicy;
  return JSON.stringify([
    project.allowedModels, project.mainModel, config.callBudget, config.setupCommand ?? '',
    config.checkCommand ?? '', config.baseBranch ?? '', config.strictCritic ?? false,
    policy && [policy.initialSeconds, policy.extensionSeconds, policy.maxSeconds],
    config.modelScopes?.map(scope => [scope.channel, scope.model]),
    AGENT_ROLES.map(role => {
      const selection = config.roleModels?.[role];
      return selection && [selection.primary, selection.backups];
    }),
  ]);
}

export function invocationModel(profile: ModelProfile) {
  const actualModel =
    profile.channel === 'agy' && profile.reasoningEffort
      ? stripAgyEffortSuffix(profile.model)
      : profile.model;
  return {
    modelId: profile.id,
    actualModel,
    channel: profile.channel,
    ...(profile.reasoningEffort ? { reasoningEffort: profile.reasoningEffort } : {}),
  };
}

export function formatModelAttributes(
  profile: Pick<ModelProfile, 'provider' | 'reasoningEffort'>,
): string {
  const parts: string[] = [];
  if (profile.provider) parts.push(`provider=${profile.provider}`);
  if (profile.reasoningEffort) parts.push(`effort=${profile.reasoningEffort}`);
  return parts.join(' ');
}

export function formatModelSpec(
  profile: Pick<ModelProfile, 'channel' | 'model' | 'provider' | 'reasoningEffort'>,
): string {
  const attrs = formatModelAttributes(profile);
  return attrs ? `${profile.channel}:${profile.model} ${attrs}` : `${profile.channel}:${profile.model}`;
}

export function formatChatReadScope(scope: ChatReadScope): string {
  switch (scope) {
    case 'no-tool-reads':
      return '无工具读取（严格禁工具）';
    case 'thread-dir':
      return '仅可读群聊目录';
    case 'broader':
      return '可读群聊目录外（宿主只读）';
    case 'unverified':
      return '读取范围未验证';
  }
}

/** 归一化底层模型名字符串（用于已从档案目录移除但仍保留在 CallAttempt.actualModel 中的历史模型）。 */
export function canonicalModelIdentityFromRaw(rawModel: string): string {
  const leaf = (rawModel.split('/').pop() ?? rawModel)
    .trim()
    .toLowerCase()
    .replace(/\[\d+[km]\]$/i, '')
    .replace(/-(?:xhigh|high|medium|low|max)$/, '');
  if (leaf === 'opus' || leaf.startsWith('claude-opus')) return 'claude-opus';
  if (leaf === 'sonnet' || leaf.startsWith('claude-sonnet')) return 'claude-sonnet';
  if (leaf === 'haiku' || leaf.startsWith('claude-haiku')) return 'claude-haiku';
  return leaf;
}

/** 归一化底层模型身份，防止同一模型经不同通道或思考档位别名“自己审自己”。 */
export function canonicalModelIdentity(profile: ModelProfile): string {
  return canonicalModelIdentityFromRaw(profile.model);
}
