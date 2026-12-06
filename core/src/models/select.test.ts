import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { invocationModel } from '@ensem/shared';
import type { ModelProfile, ScoreSummary } from '@ensem/shared';
import { Availability } from './availability.ts';
import { defaultProfiles } from './registry.ts';
import { canonicalModelIdentityFromRaw, isDeepReviewModel, pickCritic, pickReviewer, pickWriter } from './select.ts';

const SAMPLE_MODELS: ModelProfile[] = [
  {
    id: 'claude-opus',
    channel: 'agy',
    model: 'claude-opus-4-6-high',
    strengths: ['design', 'review'],
    costTier: 3,
    speedTier: 2,
  },
  {
    id: 'gpt-codex',
    channel: 'codex',
    model: 'gpt-5.3-codex',
    strengths: ['code'],
    costTier: 2,
    speedTier: 2,
  },
  {
    id: 'gemini-pro',
    channel: 'agy',
    model: 'gemini-2.5-pro-high',
    strengths: ['long-context', 'design'],
    costTier: 1,
    speedTier: 2,
  },
  {
    id: 'deepseek-flash',
    channel: 'dsh',
    model: 'gateway/deepseek/deepseek-flash',
    strengths: ['chore', 'code'],
    costTier: 1,
    speedTier: 3,
  },
];

describe('model registry, availability & selection (T1.4)', () => {
  it('uses the ordered writer plan and never selects outside it', () => {
    const avail = new Availability();
    const plan = { kind: 'code', modelPlan: { writers: ['gpt-codex', 'deepseek-flash'] } };
    expect(pickWriter(plan, SAMPLE_MODELS, {}, avail)?.id).toBe('gpt-codex');
    avail.markDown('gpt-codex', 'not_installed');
    expect(pickWriter(plan, SAMPLE_MODELS, {}, avail)?.id).toBe('deepseek-flash');
    expect(pickWriter(plan, [SAMPLE_MODELS[0]!], {}, avail)).toBeNull();
    expect(pickWriter(plan, SAMPLE_MODELS, {}, avail, Date.now(), ['deepseek-flash'])).toBeNull();
  });
  it('reviewer is never the writer and prefers highest avgQuality', () => {
    const avail = new Availability();
    const history: ScoreSummary = {
      'claude-opus': { avgQuality: 4.8, samples: 5 },
      'gemini-pro': { avgQuality: 4.2, samples: 5 },
      'gpt-codex': { avgQuality: 4.9, samples: 5 },
    };
    const reviewer = pickReviewer('gpt-codex', SAMPLE_MODELS, history, avail);
    expect(reviewer?.id).toBe('claude-opus');
    expect(reviewer?.id).not.toBe('gpt-codex');
  });

  it('reviewer is null when only the writer is allowed', () => {
    const avail = new Availability();
    const onlyWriter = [SAMPLE_MODELS[1]!];
    expect(pickReviewer('gpt-codex', onlyWriter, {}, avail)).toBeNull();
  });

  it('unavailable models are skipped', () => {
    const avail = new Availability();
    avail.markDown('gemini-pro', 'not_logged_in');
    avail.markDown('deepseek-flash', 'not_installed');

    const writer = pickWriter({ kind: 'code' }, SAMPLE_MODELS, {}, avail);
    expect(writer?.id).toBe('gpt-codex');

    const reviewer = pickReviewer('gpt-codex', SAMPLE_MODELS, {}, avail);
    expect(reviewer?.id).toBe('claude-opus');
  });

  it('a rate-limited model comes back after its cooldown', () => {
    const avail = new Availability();
    avail.markDown('deepseek-flash', 'rate_limited', 1_000 + 30_000);

    expect(avail.isUp('deepseek-flash', 10_000)).toBe(false);
    expect(avail.statusOf('deepseek-flash', 10_000)).toEqual({
      up: false,
      reason: 'rate_limited',
      untilMs: 31_000,
    });

    // 冷却到期后自动恢复可用。
    expect(avail.isUp('deepseek-flash', 31_000)).toBe(true);
    expect(avail.statusOf('deepseek-flash', 31_000)).toEqual({ up: true });
  });

  it('skips usage_limit models until resetAt and automatically recovers them once resetAt arrives', () => {
    const avail = new Availability();
    const now = 1_700_000_000_000;
    const resetAt = now + 4 * 3600_000;

    expect(avail.recordError('deepseek-flash', 'usage_limit', undefined, resetAt, now)).toBe(true);
    expect(avail.isUp('deepseek-flash', now + 60_000)).toBe(false);
    expect(avail.statusOf('deepseek-flash', now + 60_000)).toEqual({
      up: false,
      reason: 'usage_limit',
      untilMs: resetAt,
      resetAt,
    });

    // Before resetAt: skipped by writer, reviewer, and critic selection
    expect(pickWriter({ kind: 'code' }, SAMPLE_MODELS, {}, avail, now + 60_000)?.id).toBe('gpt-codex');
    expect(
      pickReviewer(['claude-opus', 'gpt-codex', 'gemini-pro'], SAMPLE_MODELS, {}, avail, now + 60_000),
    ).toBeNull();
    expect(
      pickCritic(['claude-opus', 'gpt-codex', 'gemini-pro'], SAMPLE_MODELS, () => 0.5, avail, now + 60_000),
    ).toBeNull();

    // At resetAt: automatically recovers without manual intervention
    expect(avail.isUp('deepseek-flash', resetAt)).toBe(true);
    expect(avail.statusOf('deepseek-flash', resetAt)).toEqual({ up: true });
    expect(pickWriter({ kind: 'code' }, SAMPLE_MODELS, {}, avail, resetAt)?.id).toBe('deepseek-flash');
  });

  it('critic excludes the author and is deterministic for a seeded rng', () => {
    const avail = new Availability();
    let seed = 42;
    const seededRng = () => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed / 4294967296;
    };
    const firstSeq = Array.from({ length: 5 }, () =>
      pickCritic('claude-opus', SAMPLE_MODELS, seededRng, avail)?.id,
    );
    expect(firstSeq.every((id) => id !== undefined && id !== 'claude-opus')).toBe(true);

    seed = 42;
    const secondSeq = Array.from({ length: 5 }, () =>
      pickCritic('claude-opus', SAMPLE_MODELS, seededRng, avail)?.id,
    );
    expect(secondSeq).toEqual(firstSeq);

    expect(pickCritic('claude-opus', [SAMPLE_MODELS[0]!], () => 0.5, avail)).toBeNull();
  });

  it('writer for kind design prefers a design-strength model', () => {
    const avail = new Availability();
    // claude-opus 与 gemini-pro 都有 design，gemini-pro costTier=1 更低，应优先选中。
    const picked = pickWriter({ kind: 'design' }, SAMPLE_MODELS, {}, avail);
    expect(picked?.id).toBe('gemini-pro');

    // 若只有 claude-opus 有 design（过滤掉 gemini-pro），即使 deepseek-flash 更便宜也优先选匹配的 claude-opus。
    const withoutGemini = SAMPLE_MODELS.filter((m) => m.id !== 'gemini-pro');
    expect(pickWriter({ kind: 'design' }, withoutGemini, {}, avail)?.id).toBe('claude-opus');
  });

  it('ties break by lower costTier, then higher avgQuality', () => {
    const avail = new Availability();
    const tied: ModelProfile[] = [
      { id: 'm-expensive', channel: 'codex', model: 'x', strengths: ['code'], costTier: 2, speedTier: 2 },
      { id: 'm-cheap-low', channel: 'agy', model: 'y', strengths: ['code'], costTier: 1, speedTier: 2 },
      { id: 'm-cheap-high', channel: 'dsh', model: 'z', strengths: ['code'], costTier: 1, speedTier: 3 },
    ];
    const history: ScoreSummary = {
      'm-expensive': { avgQuality: 5.0, samples: 10 },
      'm-cheap-low': { avgQuality: 3.5, samples: 10 },
      'm-cheap-high': { avgQuality: 4.6, samples: 10 },
    };
    expect(pickWriter({ kind: 'code' }, tied, history, avail)?.id).toBe('m-cheap-high');
  });

  it('splits legacy provider-qualified dsh routes into separate provider and model fields', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ensem-models-legacy-'));
    try {
      const legacyPath = join(dir, 'models.json');
      writeFileSync(
        legacyPath,
        JSON.stringify([
          { id: 'deepseek-flash', channel: 'dsh', model: 'gateway/deepseek/deepseek-flash', strengths: ['fast'], costTier: 1, speedTier: 3 },
          { id: 'alt-pro', channel: 'dsh', model: 'gateway/alt-pro', strengths: ['code'], costTier: 2, speedTier: 2 },
        ]),
      );
      expect(defaultProfiles(legacyPath).map((p) => [p.id, p.provider, p.model])).toEqual([
        ['deepseek-flash', 'gateway', 'deepseek/deepseek-flash'],
        ['alt-pro', 'gateway', 'alt-pro'],
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('defaultProfiles returns built-in profiles and loads overrides from models.json when present', () => {
    const builtin = defaultProfiles('/nonexistent/models.json');
    expect(builtin.map((m) => m.id)).toEqual([
      'claude-opus',
      'gpt-codex',
      'gemini-pro',
      'deepseek-flash',
    ]);

    const dir = mkdtempSync(join(tmpdir(), 'ensem-models-'));
    try {
      const customPath = join(dir, 'models.json');
      const custom: ModelProfile[] = [
        {
          id: 'claude-native',
          channel: 'claude',
          model: 'opus',
          strengths: ['design'],
          costTier: 3,
          speedTier: 2,
        },
      ];
      writeFileSync(customPath, JSON.stringify(custom));
      expect(defaultProfiles(customPath)).toEqual(custom);

      writeFileSync(customPath, JSON.stringify([{ broken: true }]));
      expect(() => defaultProfiles(customPath)).toThrow(/models\.json/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('excludes aliases of the same underlying model and falls back to code strength on unknown kind', () => {
    const avail = new Availability();
    const withAliases: ModelProfile[] = [
      { id: 'claude-agy', channel: 'agy', model: 'claude-opus-4-6-high', strengths: ['design', 'review'], costTier: 3, speedTier: 2 },
      { id: 'claude-cli', channel: 'claude', model: 'claude-opus-4-6', strengths: ['design', 'review'], costTier: 3, speedTier: 2 },
      { id: 'gpt-codex', channel: 'codex', model: 'gpt-5.3-codex', strengths: ['code'], costTier: 2, speedTier: 2 },
      { id: 'deepseek-flash', channel: 'dsh', model: 'gateway/deepseek/deepseek-flash', strengths: ['chore'], costTier: 1, speedTier: 3 },
    ];

    // claude-agy 写完后，同属 claude-opus 家族的 claude-cli 不能当审阅或挑刺。
    expect(pickReviewer('claude-agy', withAliases, {}, avail)?.id).toBe('gpt-codex');
    for (let i = 0; i < 10; i++) {
      expect(pickCritic('claude-agy', withAliases, () => i / 10, avail)?.id).not.toBe('claude-cli');
    }

    // 传入多贡献者数组时，全部历史写作者都被排除。
    expect(pickReviewer(['claude-agy', 'gpt-codex'], withAliases, {}, avail)?.id).toBe('deepseek-flash');

    // 未知 kind 回退按 'code' 特长选型，不会被仅擅长 chore 的最低价模型抢走。
    expect(pickWriter({ kind: 'unknown-feature' }, withAliases, {}, avail)?.id).toBe('gpt-codex');
  });

  it('T2.0a: pickWriter skips models whose channel is marked read-only via canWrite predicate', () => {
    const avail = new Availability();
    const models: ModelProfile[] = [
      { id: 'claude-native', channel: 'claude', model: 'opus', strengths: ['design', 'code'], costTier: 1, speedTier: 2 },
      { id: 'gpt-codex', channel: 'codex', model: 'gpt-5.3-codex', strengths: ['code'], costTier: 2, speedTier: 2 },
    ];
    const picked = pickWriter(
      { kind: 'design' },
      models,
      {},
      avail,
      Date.now(),
      undefined,
      (p) => p.channel !== 'claude',
    );
    expect(picked?.id).toBe('gpt-codex');
    expect(
      pickWriter({ kind: 'design' }, [models[0]!], {}, avail, Date.now(), undefined, (p) => p.channel !== 'claude'),
    ).toBeNull();
  });

  it('T2.0c-1: pickReviewer prevents cold-start starvation and chore-model hijacking, and pickWriter demotes chronically failing cheap models', () => {
    const avail = new Availability();
    // 1. Even if chore-only deepseek-flash got 5.0 on a chore task and claude-opus has 0 samples,
    //    pickReviewer MUST pick review-capable claude-opus rather than chore-only deepseek-flash!
    const modelsForReview: ModelProfile[] = [
      { id: 'claude-opus', channel: 'agy', model: 'claude-opus-4-6-high', strengths: ['design', 'review'], costTier: 3, speedTier: 2 },
      { id: 'gpt-codex', channel: 'codex', model: 'gpt-5.3-codex', strengths: ['code'], costTier: 2, speedTier: 2 },
      { id: 'deepseek-flash', channel: 'dsh', model: 'gateway/deepseek/deepseek-flash', strengths: ['chore'], costTier: 1, speedTier: 3 },
    ];
    const skewedHistory: ScoreSummary = {
      'deepseek-flash': { avgQuality: 5.0, samples: 3 },
    };
    expect(pickReviewer('gpt-codex', modelsForReview, skewedHistory, avail)?.id).toBe('claude-opus');

    // Within the same review capability tier, a low-performing model (avg 2.8) loses to an unrated peer (neutral prior 4.0)
    const twoReviewers: ModelProfile[] = [
      { id: 'claude-opus', channel: 'agy', model: 'claude-opus-4-6-high', strengths: ['review'], costTier: 3, speedTier: 2 },
      { id: 'gemini-pro', channel: 'agy', model: 'gemini-2.5-pro-medium', strengths: ['review'], costTier: 1, speedTier: 2 },
    ];
    expect(
      pickReviewer('gpt-codex', twoReviewers, { 'gemini-pro': { avgQuality: 2.8, samples: 3 } }, avail)?.id,
    ).toBe('claude-opus');

    // 2. pickWriter demotes a cheap model that repeatedly failed (samples >= 2, avgQuality < 2.5) behind a reliable higher-tier model
    const codeModels: ModelProfile[] = [
      { id: 'flaky-cheap', channel: 'dsh', model: 'cheap-coder', strengths: ['code'], costTier: 1, speedTier: 3 },
      { id: 'solid-mid', channel: 'codex', model: 'gpt-5.3-codex', strengths: ['code'], costTier: 2, speedTier: 2 },
    ];
    expect(
      pickWriter({ kind: 'code' }, codeModels, { 'flaky-cheap': { avgQuality: 1.8, samples: 3 } }, avail)?.id,
    ).toBe('solid-mid');

    // 3. Excluded contributor removed from allowedModels still excludes its underlying canonical alias via allKnownProfiles
    const fullCatalog: ModelProfile[] = [
      { id: 'claude-agy', channel: 'agy', model: 'claude-opus-4-6-high', strengths: ['code', 'review'], costTier: 3, speedTier: 2 },
      { id: 'claude-cli', channel: 'claude', model: 'claude-opus-4-6', strengths: ['code', 'review'], costTier: 3, speedTier: 2 },
      { id: 'gpt-codex', channel: 'codex', model: 'gpt-5.3-codex', strengths: ['code'], costTier: 2, speedTier: 2 },
    ];
    const narrowedAllowed = fullCatalog.filter((m) => m.id !== 'claude-agy');
    expect(pickReviewer(['claude-agy'], narrowedAllowed, {}, avail, Date.now(), fullCatalog)?.id).toBe(
      'gpt-codex',
    );

    // 4. Even when a prior custom writer profile was completely deleted from models.json (not in allKnownProfiles),
    //    passing its persisted actualModel from CallAttempt still blocks same-underlying-model self-review!
    const currentCatalogWithoutOldWriter: ModelProfile[] = [
      { id: 'agy-sonnet-rev', channel: 'agy', model: 'claude-sonnet-4-6-medium', strengths: ['code', 'review'], costTier: 1, speedTier: 3 },
      { id: 'gpt-codex', channel: 'codex', model: 'gpt-5.3-codex', strengths: ['code'], costTier: 2, speedTier: 2 },
    ];
    expect(
      pickReviewer(
        ['deleted-custom-sonnet-profile'],
        currentCatalogWithoutOldWriter,
        {},
        avail,
        Date.now(),
        currentCatalogWithoutOldWriter,
        ['claude-sonnet-4-6-high'],
      )?.id,
    ).toBe('gpt-codex');
  });

  it('aligns agy effort normalization across invocationModel, isDeepReviewModel, and canonicalModelIdentityFromRaw', () => {
    expect(
      invocationModel({
        id: 'pro-hi',
        channel: 'agy',
        model: 'gemini-2.5-pro-medium',
        reasoningEffort: 'high',
        strengths: ['review'],
        costTier: 1,
        speedTier: 2,
      }),
    ).toEqual({
      modelId: 'pro-hi',
      actualModel: 'gemini-2.5-pro',
      channel: 'agy',
      reasoningEffort: 'high',
    });

    expect(
      invocationModel({
        id: 'pro-med',
        channel: 'agy',
        model: 'gemini-2.5-pro-medium',
        strengths: ['review'],
        costTier: 1,
        speedTier: 2,
      }),
    ).toEqual({
      modelId: 'pro-med',
      actualModel: 'gemini-2.5-pro-medium',
      channel: 'agy',
    });

    // Explicit reasoningEffort overrides any stripped suffix when classifying deep review models
    expect(isDeepReviewModel('gemini-2.5-flash-xhigh', 'low')).toBe(false);
    expect(isDeepReviewModel('gemini-2.5-flash-xhigh')).toBe(true);
    expect(isDeepReviewModel('gemini-2.5-flash-low', 'xhigh')).toBe(true);
    expect(canonicalModelIdentityFromRaw('gemini-2.5-flash-max')).toBe('gemini-2.5-flash');
    expect(canonicalModelIdentityFromRaw('gateway/alt-pro[1m]')).toBe('alt-pro');
    expect(canonicalModelIdentityFromRaw('gateway/deepseek/deepseek-flash[1m]')).toBe('deepseek-flash');
  });

  it('pickCritic prefers review/architecture-capable independent candidates, falls back cleanly, and never returns attempted critics or reviewers during backup failover', () => {
    const avail = new Availability();
    const trial6Pool: ModelProfile[] = [
      { id: 'gemini-flash', channel: 'agy', model: 'gemini-2.5-flash', reasoningEffort: 'medium', strengths: ['architecture', 'review', 'design'], costTier: 2, speedTier: 2 },
      { id: 'gemini-lite', channel: 'agy', model: 'gemini-2.5-flash-lite', reasoningEffort: 'medium', strengths: ['code', 'review', 'fast'], costTier: 1, speedTier: 3 },
      { id: 'gpt-fast', channel: 'codex', model: 'gpt-5.3-codex-mini', reasoningEffort: 'medium', strengths: ['code', 'test', 'refactor'], costTier: 1, speedTier: 3 },
      { id: 'deepseek-v4-flash', channel: 'dsh', model: 'gateway/deepseek/deepseek-flash', provider: 'gateway', strengths: ['code', 'test', 'fast', 'chore'], costTier: 1, speedTier: 3 },
      { id: 'alt-claude', channel: 'claude', model: 'gateway/alt-pro[1m]', reasoningEffort: 'low', strengths: ['review', 'design', 'code'], costTier: 2, speedTier: 2 },
    ];

    // Writer=gpt-fast, reviewer=gemini-lite -> must only blind-pick among review/architecture independent critics (gemini-flash / alt-claude), never deepseek-v4-flash!
    const pickedIds = new Set<string>();
    for (let i = 0; i < 20; i += 1) {
      const p = pickCritic('gpt-fast', trial6Pool, () => i / 20, avail, Date.now(), trial6Pool, undefined, {
        preferExclude: ['gemini-lite'],
      });
      expect(p).not.toBeNull();
      pickedIds.add(p!.id);
    }
    expect([...pickedIds].sort()).toEqual(['alt-claude', 'gemini-flash']);

    // Backup failover after gemini-flash timed out: excludes gemini-flash permanently and picks alt-claude
    const backup = pickCritic(
      ['gpt-fast', 'gemini-flash'],
      trial6Pool,
      () => 0.99,
      avail,
      Date.now(),
      trial6Pool,
      undefined,
      { preferExclude: ['gemini-lite'], allowPreferExcludeFallback: false },
    );
    expect(backup?.id).toBe('alt-claude');

    // When all review-capable independent critics are excluded/down, falls back to remaining independent candidate (deepseek-v4-flash)
    const fallbackIndependent = pickCritic(
      ['gpt-fast', 'gemini-flash', 'alt-claude'],
      trial6Pool,
      () => 0.5,
      avail,
      Date.now(),
      trial6Pool,
      undefined,
      { preferExclude: ['gemini-lite'], allowPreferExcludeFallback: false },
    );
    expect(fallbackIndependent?.id).toBe('deepseek-v4-flash');

    // In a 3-model pool (writer, reviewer, single third-party critic), backup failover (allowPreferExcludeFallback=false)
    // must NOT silently downgrade back to the reviewer who just signed off!
    const threePool = trial6Pool.slice(0, 3); // gemini-flash, gemini-lite, gpt-fast
    expect(
      pickCritic(
        ['gpt-fast', 'gemini-flash'],
        threePool,
        () => 0.5,
        avail,
        Date.now(),
        threePool,
        undefined,
        { preferExclude: ['gemini-lite'], allowPreferExcludeFallback: false },
      ),
    ).toBeNull();

    // Reviewer alias exclusion via preferExcludeActualModels prevents picking an alias of the deleted reviewer profile
    const aliasPool: ModelProfile[] = [
      { id: 'writer', channel: 'codex', model: 'gpt-5.3-codex-mini', strengths: ['code'], costTier: 1, speedTier: 3 },
      { id: 'rev-alias', channel: 'claude', model: 'claude-sonnet-4-6', strengths: ['review'], costTier: 2, speedTier: 2 },
      { id: 'third-party', channel: 'agy', model: 'gemini-2.5-flash', strengths: ['architecture'], costTier: 2, speedTier: 2 },
    ];
    expect(
      pickCritic('writer', aliasPool, () => 0.0, avail, Date.now(), aliasPool, undefined, {
        preferExclude: ['deleted-reviewer-id'],
        preferExcludeActualModels: ['claude-sonnet-4-6-high'],
      })?.id,
    ).toBe('third-party');
  });
});
