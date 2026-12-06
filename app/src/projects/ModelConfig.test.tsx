import { describe, expect, it } from 'vitest';
import type { ModelProfile, RpcResult } from '@ensem/shared';
import { CALL_LABELS } from '../board/workbench-labels.ts';
import { modelStatusText } from './ModelConfig.tsx';

type ModelEntry = RpcResult<'models.status'>[number];

const profile: ModelProfile = {
  id: 'codex-std',
  channel: 'codex',
  model: 'gpt-5.3-codex',
  strengths: ['code'],
  costTier: 2,
  speedTier: 2,
};

describe('model status and call outcome copy for rate_limited vs usage_limit', () => {
  it('separates short-term rate_limited retry copy from window usage_limit resetAt copy without conflating them as generic 限流', () => {
    expect(CALL_LABELS.rate_limited).toBe('请求过快');
    expect(CALL_LABELS.usage_limit).toBe('额度用尽');

    const now = new Date('2026-12-06T10:00:00+08:00').getTime();
    const sameDayReset = new Date('2026-12-06T15:30:00+08:00').getTime();
    const nextDayReset = new Date('2026-12-07T09:15:00+08:00').getTime();

    const rateEntry: ModelEntry = {
      profile,
      status: { up: false, reason: 'rate_limited', untilMs: now + 45_000 },
      cooldownRemainingSec: 45,
    };
    expect(modelStatusText(rateEntry, now)).toBe('请求过快，45 秒后重试');

    const sameDayUsageEntry: ModelEntry = {
      profile,
      status: { up: false, reason: 'usage_limit', untilMs: sameDayReset, resetAt: sameDayReset },
    };
    expect(modelStatusText(sameDayUsageEntry, now)).toBe('额度用尽，预计 15:30 重置');

    const nextDayUsageEntry: ModelEntry = {
      profile,
      status: { up: false, reason: 'usage_limit', untilMs: nextDayReset, resetAt: nextDayReset },
    };
    const nextDayText = modelStatusText(nextDayUsageEntry, now);
    expect(nextDayText).toContain('额度用尽，预计 ');
    expect(nextDayText).toContain('09:15');
    expect(nextDayText).toContain('重置');
  });
});
