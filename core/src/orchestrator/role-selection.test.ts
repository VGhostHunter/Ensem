import { expect, it } from 'vitest';
import type { ModelProfile, RoleModelPolicy } from '@ensem/shared';
import { chooseRoleModel } from './role-selection.ts';

const profiles: ModelProfile[] = ['ordinary', 'second', 'first', 'primary'].map(id => ({
  id, model: id, channel: 'codex', strengths: [], costTier: 1, speedTier: 1,
}));
const policy: RoleModelPolicy = { primary: ['primary'], backups: ['first', 'second'] };

it('gives selection to the primary pool, then tries backups in declared order through the same eligibility check', () => {
  const choose = (denied: string[]) => (pool: ModelProfile[]) => pool.find(p => !denied.includes(p.id)) ?? null;
  expect(chooseRoleModel(profiles, policy, choose([]))?.id).toBe('primary');
  expect(chooseRoleModel(profiles, policy, choose(['primary']))?.id).toBe('first');
  expect(chooseRoleModel(profiles, policy, choose(['primary', 'first']))?.id).toBe('second');
  expect(chooseRoleModel(profiles, policy, choose(['primary', 'first', 'second']))).toBeNull();
  expect(chooseRoleModel(profiles, { ...policy, primary: [] }, choose([]))?.id).toBe('ordinary');
});
