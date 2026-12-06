import { expect, it } from 'vitest';
import type { ModelProfile } from '@ensem/shared';
import { FakeRunner } from '../agents/fake.ts';
import { Availability } from '../models/availability.ts';
import { openStore } from '../store/repos.ts';
import { splitPlanIntoRequirements } from './planner.ts';

it('persists ordered assignments across a batch and rejects a whole batch with an unapproved model', async () => {
  const store = openStore(':memory:');
  const main: ModelProfile = { id: 'main', channel: 'agy', model: 'planner', strengths: [], costTier: 1, speedTier: 1 };
  const modelPlan = { writers: ['first', 'second'], reviewers: ['review'] };
  const item = {
    title: 'implement',
    detail: 'add rule',
    kind: 'code',
    acceptance: ['rule passes'],
    highRisk: false,
    targetFiles: ['src/rule.ts'],
    relatedTests: ['src/rule.test.ts'],
    constraints: ['No external deps'],
  };
  const runner = new FakeRunner({ main: [
    { json: { requirements: [item, { ...item, title: 'invalid', modelPlan: { writers: ['unapproved'], reviewers: ['review'] } }] } },
    { json: { requirements: [{ ...item, modelPlan }, { ...item, title: 'compatibility' }] } },
  ] });
  try {
    store.insertProject({ id: 'p', name: 'P', dir: '/unused', status: 'active',
      allowedModels: ['main', 'first', 'second', 'review'], mainModel: 'main', config: { callBudget: 4 } });
    const args = { projectId: 'p', projectDir: '/unused', plan: 'implement and test', main, runner, store, availability: new Availability() };
    expect((await splitPlanIntoRequirements(args)).ok).toBe(false);
    expect(store.listRequirements('p')).toHaveLength(0);
    expect(store.countProjectCalls('p')).toBe(1);
    expect((await splitPlanIntoRequirements(args)).ok).toBe(true);
    const batch = store.listRequirements('p');
    expect(batch.map(r => r.title)).toEqual(['implement', 'compatibility']);
    expect(batch[0]?.modelPlan).toEqual(modelPlan);
    expect(batch[0]?.targetFiles).toEqual(['src/rule.ts']);
    expect(batch[0]?.relatedTests).toEqual(['src/rule.test.ts']);
    expect(batch[0]?.constraints).toEqual(['No external deps']);
    expect(batch[1]?.modelPlan).toBeUndefined();
    expect(runner.calls[1]?.prompt).toContain('first');
  } finally { store.close(); }
});
