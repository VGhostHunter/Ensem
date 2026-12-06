import { expect, it } from 'vitest';
import type { ModelProfile } from '@ensem/shared';
import { FakeRunner } from '../agents/fake.ts';
import { codexAdapter } from '../agents/channels/codex.ts';
import { openStore } from '../store/repos.ts';
import { GitWorkspaceManager } from '../workspace/git.ts';
import { AppService } from './service.ts';
import { executeUpdateProjectConfig } from './project-ops.ts';

it('updates project model permissions with configuration in one operation', () => {
  const store = openStore(':memory:');
  try {
    store.insertProject({ id: 'p', name: 'P', dir: '/tmp/p', status: 'active',
      allowedModels: ['one', 'two'], mainModel: 'one', config: { callBudget: 5 } });
    const profiles = ['one', 'two'].map(id => ({ id, model: id, channel: 'agy' as const }));
    expect(executeUpdateProjectConfig(store, 'p', { allowedModels: ['two'], callBudget: 7 }, profiles))
      .toMatchObject({ ok: true, project: { allowedModels: ['two'], mainModel: 'two', config: { callBudget: 7 } } });
    expect(executeUpdateProjectConfig(store, 'p', { allowedModels: ['unknown'] }, profiles))
      .toMatchObject({ ok: false, reason: 'invalid_models' });
    expect(store.getProject('p')?.allowedModels).toEqual(['two']);
  } finally {
    store.close();
  }
});

it('grants only the selected channel and model versions and records the dispatched effort', async () => {
  const store = openStore(':memory:');
  const profile = (id: string, channel: ModelProfile['channel'], model: string): ModelProfile =>
    ({ id, channel, model, strengths: ['code'], costTier: 1, speedTier: 2 });
  const sol = { ...profile('sol-high', 'codex', 'gpt-5.3-codex'), reasoningEffort: 'high' as const };
  const profiles = [
    profile('sonnet-low', 'agy', 'claude-sonnet-4-6-low'),
    profile('sonnet-high', 'agy', 'claude-sonnet-4-6-high'), sol,
    profile('other-version', 'agy', 'claude-sonnet-5-6-high'),
    profile('other-channel', 'claude', 'claude-sonnet-4-6'),
    profile('codex-std', 'codex', 'gpt-5.2-codex'),
  ];
  const runner = new FakeRunner({});
  const app = new AppService({ store, profiles, runner, workspace: new GitWorkspaceManager(), probeChannels: false });
  try {
    store.insertProject({ id: 'p', name: 'P', dir: '/unused', status: 'active', allowedModels: ['codex-std'], mainModel: 'codex-std', config: { callBudget: 5 } });
    const modelScopes = [{ channel: 'agy' as const, model: 'claude-sonnet-4-6' }, { channel: 'codex' as const, model: 'gpt-5.3-codex' }];
    expect(app.updateProjectConfig('p', { modelScopes, mainModel: sol.id })).toMatchObject({
      ok: true, project: { allowedModels: ['sonnet-low', 'sonnet-high', sol.id], config: { modelScopes } },
    });
    expect(app.updateProjectConfig('p', { modelScopes: [{ channel: 'agy', model: 'missing' }], callBudget: 99 })).toMatchObject({ ok: false, reason: 'invalid_models' });
    expect(store.getProject('p')?.config.callBudget).toBe(5);
    const owner = store.createOwnerId();
    expect(() => store.reserveProjectInvocation('p', owner, { modelId: sol.id, channel: 'codex', actualModel: 'gpt-5.2-codex' })).toThrow();
    for (const resumeSessionId of [undefined, 'session']) {
      const built = codexAdapter.build({ profile: sol, cwd: '/unused', prompt: 'test', timeoutMs: 1, sandbox: 'read-only',
        ...(resumeSessionId ? { resumeSessionId } : {}) });
      expect(built.args).toContain('model_reasoning_effort="high"');
    }
    runner.enqueue(sol.id, 'ok');
    const reservationIds: string[] = [];
    await runner.run({ profile: sol, cwd: '/unused', prompt: 'test', timeoutMs: 1, sandbox: 'read-only',
      reserveInvocation: meta => { reservationIds.push(store.reserveProjectInvocation('p', owner, meta)!); return true; } });
    store.insertCall({ id: 'call', projectId: 'p', requirementId: null, modelId: sol.id, role: 'main', round: 1, durationMs: 1 },
      { releaseReservationIds: reservationIds });
    expect(store.listProjectCalls('p')[0]?.attempts?.[0]).toMatchObject({ actualModel: 'gpt-5.3-codex', reasoningEffort: 'high' });
  } finally {
    app.close();
    store.close();
  }
});
