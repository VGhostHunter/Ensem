import { z } from 'zod';

const seconds = z.int().positive().max(Math.floor(2_147_483_647 / 1000));

export const RenewalPolicySchema = z.strictObject({
  initialSeconds: seconds,
  extensionSeconds: seconds,
  maxSeconds: seconds,
}).refine(policy => policy.maxSeconds >= policy.initialSeconds, {
  message: 'Maximum duration must be at least the initial duration',
  path: ['maxSeconds'],
});

export type RenewalPolicy = z.infer<typeof RenewalPolicySchema>;

export const DEFAULT_RENEWAL_POLICY: RenewalPolicy = {
  initialSeconds: 240,
  extensionSeconds: 60,
  maxSeconds: 600,
};
