import { canonicalModelIdentity, canonicalModelIdentityFromRaw } from '@ensem/shared';
import type { ModelId, ModelProfile, ReasoningEffort, RequirementModelPlan, ScoreSummary } from '@ensem/shared';
import type { Availability } from './availability.ts';

export { canonicalModelIdentity, canonicalModelIdentityFromRaw };

const NEUTRAL_PRIOR_SCORE = 4.0;
const CHRONIC_FAILURE_MIN_SAMPLES = 2;
const CHRONIC_FAILURE_SCORE_THRESHOLD = 2.5;

function effectiveAvgOf(history: ScoreSummary, id: ModelId): number {
  const entry = history[id];
  return entry && entry.samples > 0 ? entry.avgQuality : NEUTRAL_PRIOR_SCORE;
}

function isChronicallyFailing(history: ScoreSummary, id: ModelId): boolean {
  const entry = history[id];
  return (
    entry !== undefined &&
    entry.samples >= CHRONIC_FAILURE_MIN_SAMPLES &&
    entry.avgQuality < CHRONIC_FAILURE_SCORE_THRESHOLD
  );
}

function hasReviewStrength(m: ModelProfile): boolean {
  return m.strengths.includes('review') || m.strengths.includes('architecture');
}

function reviewCapabilityTier(m: ModelProfile): number {
  const reviewScore = m.strengths.includes('review') ? 2 : 0;
  const techScore = m.strengths.includes('code') || m.strengths.includes('architecture') ? 1 : 0;
  return reviewScore + techScore;
}

export function isDeepReviewModel(model: string, effort?: ReasoningEffort): boolean {
  const identity = canonicalModelIdentityFromRaw(model);
  const effectiveXhigh = effort !== undefined ? effort === 'xhigh' : /-xhigh$/i.test(model.trim());
  return effectiveXhigh || identity === 'claude-opus' ||
    /^gemini-(?:.+-)?pro(?:-|$)/.test(identity);
}

function buildExcludedSet(
  excluded: ModelId | readonly ModelId[],
  allKnown: readonly ModelProfile[],
  extraActualModels?: readonly string[],
): { ids: Set<ModelId>; identities: Set<string> } {
  const list = typeof excluded === 'string' ? [excluded] : excluded;
  const ids = new Set<ModelId>(list);
  const identities = new Set<string>();
  const matchedIds = new Set<ModelId>();
  for (const profile of allKnown) {
    if (ids.has(profile.id)) {
      matchedIds.add(profile.id);
      identities.add(canonicalModelIdentity(profile));
    }
  }
  for (const id of ids) {
    if (!matchedIds.has(id) && id.trim()) {
      identities.add(canonicalModelIdentityFromRaw(id));
    }
  }
  if (extraActualModels) {
    for (const raw of extraActualModels) {
      if (raw.trim()) {
        identities.add(canonicalModelIdentityFromRaw(raw));
      }
    }
  }
  return { ids, identities };
}

export function pickWriter(
  req: { kind: string; modelPlan?: RequirementModelPlan },
  allowed: ModelProfile[],
  history: ScoreSummary,
  avail: Availability,
  now: number = Date.now(),
  excluded?: readonly ModelId[],
  canWrite?: (profile: ModelProfile) => boolean,
  allKnownProfiles?: readonly ModelProfile[],
  extraActualModels?: readonly string[],
): ModelProfile | null {
  const catalog = allKnownProfiles ?? allowed;
  const excl =
    (excluded && excluded.length > 0) || (extraActualModels && extraActualModels.length > 0)
      ? buildExcludedSet(excluded ?? [], catalog, extraActualModels)
      : null;
  const up = allowed.filter(
    (m) =>
      avail.isUp(m.id, now) &&
      (!canWrite || canWrite(m)) &&
      (!excl || (!excl.ids.has(m.id) && !excl.identities.has(canonicalModelIdentity(m)))),
  );
  if (up.length === 0) return null;

  if (req.modelPlan?.writers !== undefined) {
    for (const id of req.modelPlan.writers) {
      const candidate = up.find((profile) => profile.id === id);
      if (candidate) return candidate;
    }
    return null;
  }

  // 若未知或冷门 kind 没有任何可用模型匹配，则回退按 'code' 特长选型，避免退化为纯比最低价。
  const effectiveKind = up.some((m) => m.strengths.includes(req.kind)) ? req.kind : 'code';

  const sorted = [...up].sort((a, b) => {
    const aMatch = a.strengths.includes(effectiveKind) ? 1 : 0;
    const bMatch = b.strengths.includes(effectiveKind) ? 1 : 0;
    if (aMatch !== bMatch) return bMatch - aMatch;

    // 多次实测低分（样本 >= 2 且均分 < 2.5）的模型降权排在稳定模型之后，防止劣质低价模型恒定抢走主写手。
    const aFailing = isChronicallyFailing(history, a.id) ? 1 : 0;
    const bFailing = isChronicallyFailing(history, b.id) ? 1 : 0;
    if (aFailing !== bFailing) return aFailing - bFailing;

    if (a.costTier !== b.costTier) return a.costTier - b.costTier;

    const aAvg = effectiveAvgOf(history, a.id);
    const bAvg = effectiveAvgOf(history, b.id);
    return bAvg - aAvg;
  });

  return sorted[0] ?? null;
}

export function pickReviewer(
  writerOrContributors: ModelId | readonly ModelId[],
  allowed: ModelProfile[],
  history: ScoreSummary,
  avail: Availability,
  now: number = Date.now(),
  allKnownProfiles?: readonly ModelProfile[],
  extraActualModels?: readonly string[],
  preferStandard = false,
): ModelProfile | null {
  const excl = buildExcludedSet(
    writerOrContributors,
    allKnownProfiles ?? allowed,
    extraActualModels,
  );
  const candidates = allowed.filter(
    (m) =>
      !excl.ids.has(m.id) &&
      !excl.identities.has(canonicalModelIdentity(m)) &&
      avail.isUp(m.id, now),
  );
  if (candidates.length === 0) return null;

  const standard = preferStandard ? candidates.filter(m =>
    (m.strengths.includes('review') || (m.strengths.includes('code') && m.strengths.includes('architecture'))) &&
    !isChronicallyFailing(history, m.id) && !isDeepReviewModel(m.model, m.reasoningEffort)) : [];
  const sorted = (standard.length > 0 ? standard : candidates).sort((a, b) => {
    const aTier = reviewCapabilityTier(a);
    const bTier = reviewCapabilityTier(b);
    if (aTier !== bTier) return bTier - aTier;

    const aAvg = effectiveAvgOf(history, a.id);
    const bAvg = effectiveAvgOf(history, b.id);
    if (aAvg !== bAvg) return bAvg - aAvg;

    return standard.length
      ? b.speedTier - a.speedTier || a.costTier - b.costTier
      : a.costTier - b.costTier;
  });

  return sorted[0] ?? null;
}

export interface PickCriticOptions {
  /** 优先避开的角色（如本需求审阅员），保证“写-审-挑三方独立”。 */
  preferExclude?: readonly ModelId[];
  /** 对应 preferExclude 的持久化 actualModel（跨别名防重）。 */
  preferExcludeActualModels?: readonly string[];
  /** 无独立第三方时是否允许回退到 preferExclude（首次挑刺兼容 2 模型项目默认 true；同候选自动换刺传 false，不降级回原审阅员）。 */
  allowPreferExcludeFallback?: boolean;
  /** 历史质量统计：优先在非长期低分的候选中盲抽。 */
  history?: ScoreSummary;
}

function pickTieredRandom(
  pool: readonly ModelProfile[],
  history: ScoreSummary | undefined,
  rng: () => number,
): ModelProfile | null {
  if (pool.length === 0) return null;
  const reviewCapable = pool.filter(hasReviewStrength);
  const healthyReview = history
    ? reviewCapable.filter((m) => !isChronicallyFailing(history, m.id))
    : reviewCapable;
  const healthyAny = history ? pool.filter((m) => !isChronicallyFailing(history, m.id)) : pool;
  const tier =
    healthyReview.length > 0
      ? healthyReview
      : reviewCapable.length > 0
        ? reviewCapable
        : healthyAny.length > 0
          ? healthyAny
          : pool;
  const r = Math.min(Math.max(rng(), 0), 0.999999999999);
  const idx = Math.floor(r * tier.length);
  return tier[idx] ?? null;
}

export function pickCritic(
  authorOrContributors: ModelId | readonly ModelId[],
  allowed: ModelProfile[],
  rng: () => number,
  avail: Availability,
  now: number = Date.now(),
  allKnownProfiles?: readonly ModelProfile[],
  extraActualModels?: readonly string[],
  options?: PickCriticOptions,
): ModelProfile | null {
  const catalog = allKnownProfiles ?? allowed;
  const hardExcl = buildExcludedSet(authorOrContributors, catalog, extraActualModels);
  const hardCandidates = allowed.filter(
    (m) =>
      !hardExcl.ids.has(m.id) &&
      !hardExcl.identities.has(canonicalModelIdentity(m)) &&
      avail.isUp(m.id, now),
  );
  if (hardCandidates.length === 0) return null;

  const hasSoftExcl =
    (options?.preferExclude && options.preferExclude.length > 0) ||
    (options?.preferExcludeActualModels && options.preferExcludeActualModels.length > 0);
  if (hasSoftExcl) {
    const softExcl = buildExcludedSet(
      options?.preferExclude ?? [],
      catalog,
      options?.preferExcludeActualModels,
    );
    const independent = hardCandidates.filter(
      (m) => !softExcl.ids.has(m.id) && !softExcl.identities.has(canonicalModelIdentity(m)),
    );
    if (independent.length > 0) {
      return pickTieredRandom(independent, options?.history, rng);
    }
    if (options?.allowPreferExcludeFallback === false) {
      return null;
    }
  }

  return pickTieredRandom(hardCandidates, options?.history, rng);
}

/**
 * 解析项目主控模型（支持故障转移）：
 * 优先返回配置的 `mainModelId`（若未被排除且可用），否则返回首个可用候选，最后回退未排除的配置项。
 */
export function resolveMainProfile(
  allowed: readonly ModelProfile[],
  mainModelId: ModelId,
  availability?: Availability,
  exclude?: ReadonlySet<ModelId>,
  now: number = Date.now(),
): ModelProfile | undefined {
  const preferred = allowed.find((p) => p.id === mainModelId);
  if (preferred && !exclude?.has(preferred.id) && (!availability || availability.isUp(preferred.id, now))) {
    return preferred;
  }
  return (
    allowed.find((p) => !exclude?.has(p.id) && (!availability || availability.isUp(p.id, now))) ??
    (preferred && !exclude?.has(preferred.id) ? preferred : undefined)
  );
}
