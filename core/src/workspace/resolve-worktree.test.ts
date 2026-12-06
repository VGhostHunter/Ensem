import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DAEMON_FEATURES, ENSEM_VERSION } from '@ensem/shared';
import { FakeRunner } from '../agents/fake.ts';
import { AppService } from '../app/index.ts';
import { createRouter } from '../daemon/rpc.ts';
import { Runs } from '../daemon/runs.ts';
import { Inbox } from '../inbox.ts';
import { defaultProfiles } from '../models/registry.ts';
import { openStore } from '../store/repos.ts';
import { GitWorkspaceManager } from './git.ts';

const tempDirs: string[] = [];
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('projects.changed notifications and worktrees.resolve ownership verification', () => {
  it('emits projects.changed after project registration, activation, pause, config update, and incubation commit', async () => {
    const root = makeTemp('ensem-proj-changed-');
    const repoA = join(root, 'repo-a');
    const repoB = join(root, 'repo-b');
    const incRepo = join(root, 'repo-inc');
    mkdirSync(repoA, { recursive: true });
    mkdirSync(repoB, { recursive: true });
    mkdirSync(incRepo, { recursive: true });
    writeFileSync(join(repoA, 'README.md'), '# A\n');
    writeFileSync(join(repoB, 'README.md'), '# B\n');
    writeFileSync(join(incRepo, 'README.md'), '# Inc\n');

    const store = openStore(':memory:');
    const inbox = new Inbox(store, { pollIntervalMs: 0 });
    const runner = new FakeRunner({
      'gpt-codex': [
        // 1. Incubation design
        {
          sessionId: 'inc-d',
          json: {
            designSpec: '# Design\nSpec',
            summary: 'Design summary',
            questionsForUser: [],
          },
        },
        // 2. Incubation plan after design approval
        {
          sessionId: 'inc-p',
          json: {
            implementationPlan: '# Plan\nStep 1',
            summary: 'Plan summary',
            questionsForUser: [],
          },
        },
        // 3. Incubation split requirements
        {
          sessionId: 'inc-s',
          json: {
            requirements: [
              {
                title: 'Init docs',
                detail: 'Add docs',
                kind: 'docs',
                acceptance: ['Docs added'],
                highRisk: false,
                targetFiles: [],
                relatedTests: [],
                constraints: [],
              },
            ],
          },
        },
      ],
    });
    const profiles = defaultProfiles(join(root, 'missing.json')).filter((p) =>
      ['claude-opus', 'gpt-codex'].includes(p.id),
    );
    const app = new AppService({
      store,
      inbox,
      runner,
      profiles,
      probeChannels: false,
      chatsRoot: join(root, 'chats'),
      workspace: new GitWorkspaceManager({ worktreesRoot: join(root, 'wt') }),
    });

    const events: Array<{ reason: string; projectId?: string }> = [];
    const off = app.onProjectsChange((ev) => {
      events.push(ev);
    });

    try {
      const addA = await app.addProject({
        dir: repoA,
        allowInit: true,
        allowedModels: ['claude-opus', 'gpt-codex'],
        mainModel: 'claude-opus',
      });
      if (addA.status !== 'created') throw new Error('expected A created');

      const addB = await app.addProject({
        dir: repoB,
        allowInit: true,
        allowedModels: ['claude-opus', 'gpt-codex'],
        mainModel: 'claude-opus',
      });
      if (addB.status !== 'created') throw new Error('expected B created');

      expect(app.pauseProject(addB.project.id)).toBe(true);
      expect(app.useProject(addA.project.id).ok).toBe(true);
      expect(app.updateProjectConfig(addA.project.id, { callBudget: 25 }).ok).toBe(true);

      const chatRes = app.chats.create({
        title: 'Incubate chat',
        participants: ['gpt-codex'],
        mainModel: 'gpt-codex',
        strictNoToolsOnly: false,
      });
      if (!chatRes.ok) throw new Error(chatRes.message);

      const firstInc = await app.chats.incubateToProject({
        threadId: chatRes.thread.id,
        targetDir: incRepo,
        allowInit: true,
        autoRun: false,
      });
      expect(firstInc.status).toBe('awaiting_design_approval');
      if (firstInc.status !== 'awaiting_design_approval') throw new Error('expected design approval');

      app.answerInbox({ itemId: firstInc.inboxItem.id, answer: true });
      const completedInc = await app.chats.incubateToProject({
        threadId: chatRes.thread.id,
        autoRun: false,
      });
      expect(completedInc.status).toBe('completed');
      if (completedInc.status !== 'completed') throw new Error('expected completed');

      expect(events).toEqual([
        { reason: 'added', projectId: addA.project.id },
        { reason: 'added', projectId: addB.project.id },
        { reason: 'paused', projectId: addB.project.id },
        { reason: 'activated', projectId: addA.project.id },
        { reason: 'updated', projectId: addA.project.id },
        { reason: 'incubated', projectId: completedInc.project.id },
      ]);
    } finally {
      off();
      app.close();
      inbox.close();
      store.close();
    }
  });

  it('worktrees.resolve verifies ledger ownership, default external root, legacy dataDir worktrees, git worktree move, and rejects cross-project or tampered registrations', async () => {
    const customDataDir = makeTemp('ensem-custom-datadir-');
    const externalWtRoot = makeTemp('ensem-ext-wt-');
    const migratedParent = makeTemp('ensem-migrated-wt-');
    const repoA = makeTemp('ensem-wt-repoA-');
    const repoB = makeTemp('ensem-wt-repoB-');
    writeFileSync(join(repoA, 'README.md'), '# Repo A\n');
    writeFileSync(join(repoB, 'README.md'), '# Repo B\n');

    const store = openStore(join(customDataDir, 'ensem.db'));
    const inbox = new Inbox(store, { pollIntervalMs: 0 });
    const legacyRoot = join(customDataDir, 'worktrees');
    const workspace = new GitWorkspaceManager({
      worktreesRoot: externalWtRoot,
      legacyWorktreesRoot: legacyRoot,
    });
    const profiles = defaultProfiles(join(customDataDir, 'missing.json')).filter((p) =>
      ['claude-opus', 'gpt-codex'].includes(p.id),
    );
    const app = new AppService({
      store,
      inbox,
      runner: new FakeRunner({}),
      profiles,
      probeChannels: false,
      workspace,
    });
    const runs = new Runs(store, () => {}, () => {});
    const router = createRouter(app, runs, {
      status: () => ({
        pid: process.pid,
        port: 47821,
        instanceId: 'wt-test',
        version: ENSEM_VERSION,
        features: [...DAEMON_FEATURES],
      }),
      stop: () => {},
      keepAwake: () => ({ enabled: false }),
      refreshEnvironment: undefined,
    });

    try {
      const addA = await app.addProject({
        dir: repoA,
        allowInit: true,
        allowedModels: ['claude-opus', 'gpt-codex'],
        mainModel: 'claude-opus',
      });
      const addB = await app.addProject({
        dir: repoB,
        allowInit: true,
        allowedModels: ['claude-opus', 'gpt-codex'],
        mainModel: 'claude-opus',
      });
      if (addA.status !== 'created' || addB.status !== 'created') {
        throw new Error('expected projects created');
      }

      const reqDefault = store.insertRequirement({
        id: 'req-default',
        projectId: addA.project.id,
        title: 'Default wt',
        status: 'pending',
        ord: 1,
        merged: false,
      });
      const reqMoved = store.insertRequirement({
        id: 'req-moved',
        projectId: addA.project.id,
        title: 'Moved wt',
        status: 'pending',
        ord: 2,
        merged: false,
      });
      const reqLegacy = store.insertRequirement({
        id: 'req-legacy',
        projectId: addA.project.id,
        title: 'Legacy wt',
        status: 'pending',
        ord: 3,
        merged: false,
      });
      const reqMissing = store.insertRequirement({
        id: 'req-missing',
        projectId: addA.project.id,
        title: 'Missing wt',
        status: 'pending',
        ord: 4,
        merged: false,
      });

      // 1. Missing worktree is rejected without creating anything on disk.
      const missingRes = await router('worktrees.resolve', {
        projectId: addA.project.id,
        requirementId: reqMissing!.id,
      });
      expect(missingRes).toMatchObject({ ok: false, reason: 'worktree_missing' });
      expect(existsSync(join(externalWtRoot, addA.project.id, reqMissing!.id))).toBe(false);

      // 2. Default external root worktree resolves to its realpath.
      const wsDefault = await workspace.createWorkspace(addA.project.dir, reqDefault!.id, {
        projectId: addA.project.id,
      });
      const resolvedDefault = await router('worktrees.resolve', {
        projectId: addA.project.id,
        requirementId: reqDefault!.id,
      });
      expect(resolvedDefault).toEqual({
        ok: true,
        path: realpathSync(wsDefault.path),
        branch: `ensem/${reqDefault!.id}`,
        projectDir: realpathSync(addA.project.dir),
      });

      // 3. Cross-project requirement query is rejected at the ledger boundary.
      const crossProject = await router('worktrees.resolve', {
        projectId: addB.project.id,
        requirementId: reqDefault!.id,
      });
      expect(crossProject).toMatchObject({ ok: false, reason: 'requirement_not_found' });

      // 4. Legitimately migrated worktree (`git worktree move`) resolves cleanly.
      const wsToMove = await workspace.createWorkspace(addA.project.dir, reqMoved!.id, {
        projectId: addA.project.id,
      });
      const movedDest = join(migratedParent, 'moved-req-wt');
      execFileSync('git', ['worktree', 'move', wsToMove.path, movedDest], {
        cwd: addA.project.dir,
      });
      const resolvedMoved = await router('worktrees.resolve', {
        projectId: addA.project.id,
        requirementId: reqMoved!.id,
      });
      expect(resolvedMoved).toEqual({
        ok: true,
        path: realpathSync(movedDest),
        branch: `ensem/${reqMoved!.id}`,
        projectDir: realpathSync(addA.project.dir),
      });

      // 5. Legacy `<dataDir>/worktrees/<projectId>/<reqId>` worktree resolves cleanly.
      const legacyWsMgr = new GitWorkspaceManager({ worktreesRoot: legacyRoot });
      const wsLegacy = await legacyWsMgr.createWorkspace(addA.project.dir, reqLegacy!.id, {
        projectId: addA.project.id,
      });
      const resolvedLegacy = await router('worktrees.resolve', {
        projectId: addA.project.id,
        requirementId: reqLegacy!.id,
      });
      expect(resolvedLegacy).toEqual({
        ok: true,
        path: realpathSync(wsLegacy.path),
        branch: `ensem/${reqLegacy!.id}`,
        projectDir: realpathSync(addA.project.dir),
      });

      // 6. Registration / ownership mismatch (tampered ensem-workspace.json) is rejected!
      writeFileSync(
        join(wsDefault.gitDir!, 'ensem-workspace.json'),
        JSON.stringify({ projectKey: addB.project.id, requirementId: reqDefault!.id }),
      );
      const tampered = await router('worktrees.resolve', {
        projectId: addA.project.id,
        requirementId: reqDefault!.id,
      });
      expect(tampered).toMatchObject({ ok: false, reason: 'ownership_mismatch' });
    } finally {
      app.close();
      inbox.close();
      store.close();
    }
  });
});
