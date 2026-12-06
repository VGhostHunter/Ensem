import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { projectSettingsKey } from '@ensem/shared';
import type { ModelProfile } from '@ensem/shared';
import { openStore } from '../store/repos.ts';
import { executeUpdateProjectConfig } from './project-ops.ts';
import { readCandidateDiff, readProjectActivity, readRequirementEvidence } from './workbench.ts';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })));

const profiles: ModelProfile[] = ['a', 'b', 'c'].map(id => ({
  id, model: id, channel: 'codex', strengths: ['code'], costTier: 1, speedTier: 2,
}));

function projectFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'ensem-workbench-'));
  roots.push(dir);
  const store = openStore(':memory:');
  const project = store.insertProject({
    id: 'p', name: 'P', dir, status: 'active', allowedModels: ['a', 'b'], mainModel: 'a',
    config: { callBudget: 20 },
  });
  return { store, project, dir };
}

it('rebuckets real calls for the selected period while keeping today and last-hour counts independent', () => {
  const { store, project } = projectFixture();
  const now = new Date(2026, 11, 5, 14, 19).getTime();
  try {
    for (const [hoursAgo, id] of [[0.5, 'recent'], [3, 'morning'], [30, 'previous-day'], [240, 'previous-week']] as const) {
      store.insertCall({
        id, projectId: project.id, requirementId: null, modelId: 'a', role: 'reviewer',
        round: 1, durationMs: 10, invocations: 1, createdAt: now - hoursAgo * 3_600_000,
      });
    }
    const totals = { todayCalls: 2, lastHourCalls: 1 };
    expect(readProjectActivity(store, project.id, now, 'hour')).toMatchObject({
      ...totals, range: 'hour', heatmap: [{ modelId: 'a', counts: [0, 0, 0, 1, 0, 0, 0] }],
    });
    const week = readProjectActivity(store, project.id, now, 'week');
    expect(week).toMatchObject({ ...totals, heatmap: [{ modelId: 'a', counts: [0, 0, 0, 0, 0, 1, 2] }] });
    const month = readProjectActivity(store, project.id, now, 'month');
    expect(month?.bucketTimes).toHaveLength(30);
    expect(month?.heatmap[0]?.counts.reduce((sum, count) => sum + count, 0)).toBe(4);
  } finally { store.close(); }
});

it('reads an immutable candidate and rejects revisions and paths outside the selected requirement', async () => {
  const { store, project, dir } = projectFixture();
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Ensem', '-c', 'user.email=ensem@local',
    '-c', 'core.hooksPath=/dev/null', ...args], { cwd: dir, encoding: 'utf8' }).trim();
  try {
    git('init', '-q', '-b', 'main');
    const file = 'file with spaces.txt';
    writeFileSync(join(dir, file), 'before\n');
    git('add', '--', file);
    git('commit', '-qm', 'base');
    const baseSha = git('rev-parse', 'HEAD');
    writeFileSync(join(dir, file), 'candidate\n');
    git('commit', '-qam', 'candidate');
    const headSha = git('rev-parse', 'HEAD');
    writeFileSync(join(dir, file), 'uncommitted draft\n');
    const req = store.insertRequirement({
      id: 'r', projectId: project.id, title: 'R', detail: 'D', kind: 'code', acceptance: ['check'],
      highRisk: false, status: 'pending', merged: false,
      phasePayload: { candidateBaseSha: baseSha, candidateHeadSha: headSha }, ord: 0,
    });
    const params = { projectId: project.id, requirementId: req.id };
    const evidence = await readRequirementEvidence(store, params);
    expect(evidence).toMatchObject({ ok: true, candidate: {
      baseSha, headSha, files: [{ path: file, added: 1, deleted: 1 }],
    } });
    const revision = { ...params, baseSha, headSha };
    const result = await readCandidateDiff(store, { ...revision, path: file });
    expect(result).toMatchObject({ ok: true, patch: expect.stringContaining('+candidate') });
    expect(JSON.stringify(result)).not.toContain('+uncommitted draft');
    await expect(readCandidateDiff(store, { ...revision, projectId: 'other', path: file }))
      .resolves.toEqual({ ok: false, reason: 'not_found' });
    await expect(readCandidateDiff(store, { ...revision, headSha: baseSha, path: file }))
      .resolves.toEqual({ ok: false, reason: 'candidate_changed' });
    await expect(readCandidateDiff(store, { ...revision, path: '../unrelated' }))
      .resolves.toEqual({ ok: false, reason: 'file_not_found' });
  } finally {
    store.close();
  }
});

it('stores ordered role backups in the project and rejects removing their permission without an updated policy', () => {
  const { store, project } = projectFixture();
  try {
    const roleModels = { reviewer: { primary: ['b'], backups: ['a'] } };
    expect(executeUpdateProjectConfig(store, project.id, { roleModels }, profiles))
      .toMatchObject({ ok: true, project: { config: { roleModels } } });
    expect(executeUpdateProjectConfig(store, project.id, { allowedModels: ['a'] }, profiles))
      .toMatchObject({ ok: false, reason: 'invalid_models' });
    expect(executeUpdateProjectConfig(store, project.id, {
      roleModels: { writer: { primary: [], backups: ['c'] } },
    }, profiles)).toMatchObject({ ok: false, reason: 'invalid_models' });
    expect(store.getProject(project.id)?.config.roleModels).toEqual(roleModels);
  } finally {
    store.close();
  }
});

it('does not authorize a reserved call after another client changes the project role', () => {
  const { store, project } = projectFixture();
  try {
    const reservation = store.reserveInvocation({ projectId: project.id }, store.createOwnerId(), {
      modelId: 'a', role: 'reviewer', channel: 'codex', actualModel: 'a', state: 'reserved',
    });
    expect(reservation).not.toBeNull();
    expect(executeUpdateProjectConfig(store, project.id, {
      roleModels: { reviewer: { primary: ['b'], backups: [] } },
    }, profiles).ok).toBe(true);
    expect(store.beginInvocationLaunch(reservation!)).toBe(false);
    store.releaseUnstartedInvocation(reservation!);
    expect(store.countProjectBudgetUsage(project.id)).toBe(0);
    expect(() => store.reserveInvocation({ projectId: project.id }, store.createOwnerId(), {
      modelId: 'a', role: 'reviewer', channel: 'codex', actualModel: 'a', state: 'reserved',
    })).toThrow(/project role/);
  } finally {
    store.close();
  }
});

it('rejects an old settings snapshot after another window saves without overwriting the newer commands', () => {
  const { store, project } = projectFixture();
  try {
    const key = projectSettingsKey(project);
    expect(executeUpdateProjectConfig(store, project.id, { setupCommand: 'pnpm install' }, profiles, key).ok).toBe(true);
    expect(executeUpdateProjectConfig(store, project.id, { setupCommand: 'npm install' }, profiles, key))
      .toMatchObject({ ok: false, reason: 'stale_settings' });
    expect(store.getProject(project.id)?.config.setupCommand).toBe('pnpm install');
  } finally { store.close(); }
});
