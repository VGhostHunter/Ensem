import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import {
  createRpcClient,
  createSingleFlightRefresh,
  RPC_SUBPROTOCOL,
} from '@ensem/shared';
import type { ModelProfile, Project, RpcClientCore } from '@ensem/shared';
import { FakeRunner } from '../agents/fake.ts';
import { openStore } from '../store/repos.ts';
import { GitWorkspaceManager } from '../workspace/git.ts';
import { connectExisting } from './client.ts';
import type { RpcClient } from './client.ts';
import { readEndpoint } from './lock.ts';
import { startDaemon } from './server.ts';
import type { DaemonServer } from './server.ts';

const dirs: string[] = [];
const servers: DaemonServer[] = [];
const cliClients: RpcClient[] = [];
const rawSockets: WebSocket[] = [];
const execFileAsync = promisify(execFile);
const cliEntry = fileURLToPath(new URL('../cli/main.ts', import.meta.url));

const chatProfiles: ModelProfile[] = [
  { id: 'claude-main', channel: 'claude', model: 'claude-sonnet-4-6', strengths: ['design'], costTier: 2, speedTier: 2 },
  { id: 'agy-peer', channel: 'agy', model: 'gemini-2.5-flash', strengths: ['review'], costTier: 1, speedTier: 3 },
  { id: 'codex-peer', channel: 'codex', model: 'gpt-5.3-codex', strengths: ['code'], costTier: 2, speedTier: 2 },
];

function temp(prefix = 'ensem-desktop-acc-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function openBrowserRpc(port: number, token: string): Promise<{ socket: WebSocket; rpc: RpcClientCore }> {
  return new Promise((resolveConn, rejectConn) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}`, [RPC_SUBPROTOCOL, token], {
      origin: 'file://',
    });
    rawSockets.push(socket);
    const rpc = createRpcClient((frame) => socket.send(frame));
    socket.on('message', (raw) => {
      rpc.receive(raw.toString());
    });
    socket.once('error', rejectConn);
    socket.once('open', () => {
      socket.off('error', rejectConn);
      resolveConn({ socket, rpc });
    });
  });
}

afterEach(async () => {
  for (const ws of rawSockets.splice(0)) ws.close();
  for (const c of cliClients.splice(0)) c.close();
  await Promise.allSettled(servers.splice(0).map((s) => s.close()));
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('T3.1 multi-client, legacy-CLI compatibility, and custom dataDir worktree acceptance', () => {
  it('only reports offline to Electron after the daemon has released its ownership lock', async () => {
    const dataDir = temp('ensem-desktop-ownership-');
    const entry = fileURLToPath(new URL('./main.ts', import.meta.url));
    const checkOffline = () => execFileSync(process.execPath, [entry, '--check-offline', dataDir], {
      encoding: 'utf8', timeout: 5000,
    }).trim();
    const owner = await startDaemon({ dataDir, port: 0, runner: new FakeRunner({}), probeChannels: false });
    if (!owner) throw new Error('expected daemon to start');
    servers.push(owner);

    expect(checkOffline()).toBe('owned');
    await owner.close();
    expect(existsSync(join(dataDir, 'daemon.lock'))).toBe(true);
    expect(checkOffline()).toBe('offline');
  });

  it('probes a running Bearer-only CLI daemon without browser handshake, spawning, or stopping it', async () => {
    const dataDir = temp('ensem-legacy-cli-acc-');
    // Simulate pre-M3 CLI daemon: omits `version` and `features`.
    const server = await startDaemon({
      dataDir,
      port: 0,
      version: null,
      features: null,
      runner: new FakeRunner({}),
      probeChannels: false,
      workspace: new GitWorkspaceManager({
        worktreesRoot: join(dataDir, 'ext-wt'),
        legacyWorktreesRoot: join(dataDir, 'worktrees'),
      }),
    });
    if (!server) throw new Error('expected daemon to start');
    servers.push(server);

    const endpoint = readEndpoint(dataDir);
    const probeClient = await connectExisting(dataDir);
    const status = await probeClient.call('daemon.status');
    expect(status.instanceId).toBe(endpoint.instanceId);
    expect(status.features).toBeUndefined();
    const supportsBrowser = Boolean(status.features?.includes('browser-subprotocol'));
    expect(supportsBrowser).toBe(false);
    probeClient.close();

    // Original CLI daemon remains alive and owns its endpoint untouched.
    const cliCheck = await connectExisting(dataDir);
    cliClients.push(cliCheck);
    expect(await cliCheck.call('projects.list')).toEqual([]);
    expect(readEndpoint(dataDir).instanceId).toBe(endpoint.instanceId);
  });

  it('desktop browses historical project while CLI activates then pauses another project: refreshes twice and preserves browsing target', async () => {
    const dataDir = temp('ensem-two-clients-');
    const server = await startDaemon({
      dataDir,
      port: 0,
      runner: new FakeRunner({}),
      probeChannels: false,
      workspace: new GitWorkspaceManager({
        worktreesRoot: join(dataDir, 'ext-wt'),
        legacyWorktreesRoot: join(dataDir, 'worktrees'),
      }),
    });
    if (!server) throw new Error('expected daemon');
    servers.push(server);

    const cli = await connectExisting(dataDir);
    cliClients.push(cli);

    const dirFirst = temp('ensem-repo-first-');
    const dirHistory = temp('ensem-repo-history-');
    const dirOther = temp('ensem-repo-other-');
    writeFileSync(join(dirFirst, 'README.md'), '# First\n');
    writeFileSync(join(dirHistory, 'README.md'), '# History\n');
    writeFileSync(join(dirOther, 'README.md'), '# Other\n');

    const r1 = await cli.call('projects.add', {
      dir: dirFirst,
      name: 'FirstProj',
      allowInit: true,
      allowedModels: ['claude-opus', 'gpt-codex'],
    });
    const r2 = await cli.call('projects.add', {
      dir: dirHistory,
      name: 'HistoryProj',
      allowInit: true,
      allowedModels: ['claude-opus', 'gpt-codex'],
    });
    const r3 = await cli.call('projects.add', {
      dir: dirOther,
      name: 'OtherProj',
      allowInit: true,
      allowedModels: ['claude-opus', 'gpt-codex'],
    });
    if (!('project' in r1) || !('project' in r2) || !('project' in r3)) {
      throw new Error('expected projects registered');
    }
    // Start baseline with FirstProj active, HistoryProj & OtherProj paused.
    await cli.call('projects.activate', { projectId: r1.project.id });

    // Connect independent Desktop client over browser subprotocol (`['ensem-rpc', token]`).
    const token = readFileSync(join(dataDir, 'token'), 'utf8').trim();
    const { rpc: desktopRpc } = await openBrowserRpc(server.port, token);

    let desktopProjects: Project[] = [];
    let refreshDone = Promise.withResolvers<void>();
    let refreshCount = 0;
    const refresher = createSingleFlightRefresh(async () => {
      desktopProjects = await desktopRpc.call('projects.list');
      refreshCount += 1;
      refreshDone.resolve();
    });

    const off = desktopRpc.onNotification((method) => {
      if (method === 'projects.changed') {
        void refresher.trigger();
      }
    });

    try {
      await refresher.trigger();
      expect(refreshCount).toBe(1);
      // Desktop user selects historical project `HistoryProj` to browse.
      const selectedHistoryId = r2.project.id;
      expect(desktopProjects.find((p) => p.status === 'active')?.id).toBe(r1.project.id);

      // CLI step 1: activates `OtherProj` -> Desktop refreshes run badge to `OtherProj` while keeping `selectedHistoryId`.
      refreshDone = Promise.withResolvers<void>();
      await execFileAsync(process.execPath, [cliEntry, '--data-dir', dataDir, 'project', 'use', 'OtherProj']);
      await refreshDone.promise;
      expect(refreshCount).toBe(2);
      expect(desktopProjects.find((p) => p.status === 'active')?.id).toBe(r3.project.id);
      expect(desktopProjects.some((p) => p.id === selectedHistoryId)).toBe(true);

      // CLI step 2: pauses `OtherProj` -> Desktop refreshes run badge to none active while keeping `selectedHistoryId`.
      refreshDone = Promise.withResolvers<void>();
      await execFileAsync(process.execPath, [cliEntry, '--data-dir', dataDir, 'project', 'pause', 'OtherProj']);
      await refreshDone.promise;
      expect(refreshCount).toBe(3);
      expect(desktopProjects.find((p) => p.status === 'active')).toBeUndefined();
      expect(desktopProjects.some((p) => p.id === selectedHistoryId)).toBe(true);
    } finally {
      off();
      refresher.cancel();
    }
  });

  it('resolves default external root and migrated worktrees over daemon RPC with custom dataDir while rejecting cross-project and tampered worktrees', async () => {
    const customDataDir = temp('ensem-custom-dd-');
    const externalRoot = temp('ensem-ext-root-');
    const movedRoot = temp('ensem-moved-root-');
    const repoA = temp('ensem-git-a-');
    const repoB = temp('ensem-git-b-');
    writeFileSync(join(repoA, 'README.md'), '# A\n');
    writeFileSync(join(repoB, 'README.md'), '# B\n');

    const workspace = new GitWorkspaceManager({
      worktreesRoot: externalRoot,
      legacyWorktreesRoot: join(customDataDir, 'worktrees'),
    });
    const server = await startDaemon({
      dataDir: customDataDir,
      port: 0,
      runner: new FakeRunner({}),
      probeChannels: false,
      workspace,
    });
    if (!server) throw new Error('expected daemon');
    servers.push(server);

    const cli = await connectExisting(customDataDir);
    cliClients.push(cli);
    const addA = await cli.call('projects.add', {
      dir: repoA,
      allowInit: true,
      allowedModels: ['claude-opus', 'gpt-codex'],
    });
    const addB = await cli.call('projects.add', {
      dir: repoB,
      allowInit: true,
      allowedModels: ['claude-opus', 'gpt-codex'],
    });
    if (!('project' in addA) || !('project' in addB)) throw new Error('expected projects');

    // Seed two requirements in SQLite and create their Git worktrees.
    const seedDb = openStore(join(customDataDir, 'ensem.db'));
    try {
      seedDb.insertRequirement({
        id: 'req-ext',
        projectId: addA.project.id,
        title: 'External root wt',
        status: 'running',
        ord: 1,
        merged: false,
      });
      seedDb.insertRequirement({
        id: 'req-mig',
        projectId: addA.project.id,
        title: 'Migrated wt',
        status: 'running',
        ord: 2,
        merged: false,
      });
    } finally {
      seedDb.close();
    }

    const wsExt = await workspace.createWorkspace(addA.project.dir, 'req-ext', {
      projectId: addA.project.id,
    });
    const wsMig = await workspace.createWorkspace(addA.project.dir, 'req-mig', {
      projectId: addA.project.id,
    });
    const migratedTarget = join(movedRoot, 'req-mig-relocated');
    execFileSync('git', ['worktree', 'move', wsMig.path, migratedTarget], {
      cwd: addA.project.dir,
    });

    // Main-process Bearer RPC resolves both default external root and migrated worktree!
    const rExt = await cli.call('worktrees.resolve', {
      projectId: addA.project.id,
      requirementId: 'req-ext',
    });
    expect(rExt).toEqual({
      ok: true,
      path: realpathSync(wsExt.path),
      branch: 'ensem/req-ext',
      projectDir: realpathSync(addA.project.dir),
    });

    const rMig = await cli.call('worktrees.resolve', {
      projectId: addA.project.id,
      requirementId: 'req-mig',
    });
    expect(rMig).toEqual({
      ok: true,
      path: realpathSync(migratedTarget),
      branch: 'ensem/req-mig',
      projectDir: realpathSync(addA.project.dir),
    });

    // Cross-project requirement is rejected.
    expect(
      await cli.call('worktrees.resolve', {
        projectId: addB.project.id,
        requirementId: 'req-ext',
      }),
    ).toMatchObject({ ok: false, reason: 'requirement_not_found' });

    // Tampered ownership marker is rejected.
    expect(existsSync(join(wsExt.gitDir!, 'ensem-workspace.json'))).toBe(true);
    writeFileSync(
      join(wsExt.gitDir!, 'ensem-workspace.json'),
      JSON.stringify({ projectKey: addB.project.id, requirementId: 'req-ext' }),
    );
    expect(
      await cli.call('worktrees.resolve', {
        projectId: addA.project.id,
        requirementId: 'req-ext',
      }),
    ).toMatchObject({ ok: false, reason: 'ownership_mismatch' });
  });
});

describe('T3.2 desktop incubation over loopback RPC', () => {
  it('preserves member and budget settings when another client saves first', async () => {
    const dataDir = temp('ensem-t32-chat-settings-');
    const server = await startDaemon({ dataDir, port: 0, runner: new FakeRunner({}),
      profiles: chatProfiles, probeChannels: false });
    if (!server) throw new Error('expected daemon');
    servers.push(server);
    const cli = await connectExisting(dataDir);
    cliClients.push(cli);
    const token = readFileSync(join(dataDir, 'token'), 'utf8').trim();
    const desktop = await openBrowserRpc(server.port, token);
    const expectedSettings = { participants: ['claude-main'], mainModel: 'claude-main',
      strictNoToolsOnly: true, callBudget: 40 };
    const created = await desktop.rpc.call('chats.create', {
      participants: expectedSettings.participants, mainModel: expectedSettings.mainModel,
    });
    if (!created.ok) throw new Error(created.message);
    const threadId = created.thread.id;
    expect(await cli.call('chats.updateMembers', { threadId, callBudget: 45 })).toMatchObject({ ok: true });
    expect(await desktop.rpc.call('chats.updateMembers', {
      threadId, expectedSettings, callBudget: 40, strictNoToolsOnly: false,
    })).toMatchObject({ ok: false, reason: 'invalid_state', message: expect.stringContaining('updated') });
    expect((await cli.call('chats.get', { threadId }))?.thread).toMatchObject({
      callBudget: 45, strictNoToolsOnly: true,
    });
  });

  it('restores a versioned design gate and completes the project after feedback and approval', async () => {
    const dataDir = temp('ensem-t32-data-');
    const targetDir = temp('ensem-t32-target-');
    const designingStarted = Promise.withResolvers<void>();
    const releaseDesigning = Promise.withResolvers<void>();
    const planningStarted = Promise.withResolvers<void>();
    const releasePlanning = Promise.withResolvers<void>();
    const committingStarted = Promise.withResolvers<void>();
    const releaseCommitting = Promise.withResolvers<void>();
    const splittingStarted = Promise.withResolvers<void>();
    const releaseSplitting = Promise.withResolvers<void>();
    const runner = new FakeRunner({
      'claude-main': [
        { onRun: async () => { designingStarted.resolve(); await releaseDesigning.promise; }, json: { designSpec: '# Design v1', summary: 'v1', questionsForUser: [] } },
        { json: { designSpec: '# Design v2 with backup', summary: 'v2', questionsForUser: [] } },
        { onRun: async () => { planningStarted.resolve(); await releasePlanning.promise; }, json: { implementationPlan: '# Plan\nImplement backup', summary: 'plan', questionsForUser: [] } },
        { onRun: async () => { splittingStarted.resolve(); await releaseSplitting.promise; }, json: { requirements: [{ title: 'Implement backup', detail: 'Implement backup', kind: 'code', acceptance: ['Backup works'], highRisk: false, targetFiles: [], relatedTests: [], constraints: [] }] } },
      ],
      'agy-peer': [
        { text: 'Peer response' },
        { json: { verdict: 'approve', objections: [], questionsForUser: [] } },
        { json: { verdict: 'approve', objections: [], questionsForUser: [] } },
        { json: { verdict: 'approve', objections: [], questionsForUser: [] } },
      ],
    });
    const workspace = new GitWorkspaceManager({ worktreesRoot: join(dataDir, 'worktrees') });
    const commitFiles = workspace.commitFilesToWorkBranch.bind(workspace);
    vi.spyOn(workspace, 'commitFilesToWorkBranch').mockImplementation(async (...args) => {
      committingStarted.resolve();
      await releaseCommitting.promise;
      return commitFiles(...args);
    });
    const server = await startDaemon({
      dataDir, port: 0, runner, profiles: chatProfiles, probeChannels: false,
      workspace,
    });
    if (!server) throw new Error('expected daemon');
    servers.push(server);
    const token = readFileSync(join(dataDir, 'token'), 'utf8').trim();
    const first = await openBrowserRpc(server.port, token);
    const second = await openBrowserRpc(server.port, token);
    const notifications: string[] = [];
    second.rpc.onNotification((method, params) => {
      if (params.threadId) notifications.push(method);
    });

    try {
      const rejected = await first.rpc.call('chats.create', { participants: ['claude-main', 'codex-peer'], mainModel: 'claude-main' });
      expect(rejected).toMatchObject({ ok: false, reason: 'strict_channel_violation' });
      const created = await first.rpc.call('chats.create', { title: 'Desktop acceptance', participants: ['claude-main', 'agy-peer'], mainModel: 'claude-main', callBudget: 40 });
      if (!created.ok) throw new Error(created.message);
      const threadId = created.thread.id;
      expect(created.thread).toMatchObject({ projectId: null, strictNoToolsOnly: true });
      const sent = await first.rpc.call('chats.send', { threadId, requestId: 'mention-1', text: '@agy-peer 请给出建议' });
      expect(sent.status).toBe('accepted');
      if (sent.status !== 'accepted') throw new Error('expected accepted turn');
      const turn = await first.rpc.call('chats.waitTurn', { threadId, turnId: sent.turn.id });
      expect(turn).toMatchObject({ status: 'completed', turn: { queue: ['agy-peer'] } });
      expect(runner.calls[0]).toMatchObject({ sandbox: 'none', strictNoToolsOnly: true });

      const intent = { threadId, targetDir, projectName: 'Desktop project', requestId: 'incubate-1', autoRun: false };
      expect(await first.rpc.call('chats.incubateToProject', intent)).toMatchObject({ status: 'needs_consent' });
      let chatNotifications = notifications.filter((method) => method === 'chat.updated').length;
      const running = first.rpc.call('chats.incubateToProject', { ...intent, allowInit: true });
      await designingStarted.promise;
      expect(await second.rpc.call('chats.listIncubations', { threadId })).toMatchObject([{ stage: 'designing', designVersion: 1 }]);
      await vi.waitFor(() => expect(notifications.filter((method) => method === 'chat.updated').length).toBeGreaterThan(chatNotifications));
      releaseDesigning.resolve();
      const gate = await running;
      if (gate.status !== 'awaiting_design_approval') throw new Error(`expected gate, got ${gate.status}`);
      expect(gate.incubation).toMatchObject({ stage: 'awaiting_design_approval', designVersion: 1 });
      first.socket.close();
      const reconnected = await openBrowserRpc(server.port, token);
      expect(await reconnected.rpc.call('chats.listIncubations', { threadId })).toMatchObject([{ stage: 'awaiting_design_approval', designVersion: 1 }]);
      const pending = await reconnected.rpc.call('inbox.list', { threadId, status: 'pending' });
      if (!pending.ok) throw new Error('expected pending inbox');
      expect(pending.items).toMatchObject([{ id: gate.inboxItem.id, designVersion: 1 }]);
      expect(await reconnected.rpc.call('inbox.answer', { threadId, itemId: gate.inboxItem.id, answer: 'Add backup', autoResume: true })).toMatchObject({ ok: true });
      const revised = await vi.waitFor(async () => {
        const list = await second.rpc.call('inbox.list', { threadId, status: 'pending' });
        if (!list.ok || !list.items.some((item) => item.designVersion === 2)) throw new Error('waiting for v2');
        return list.items.find((item) => item.designVersion === 2)!;
      }, { timeout: 10_000 });
      expect(revised.id).not.toBe(gate.inboxItem.id);
      expect(await reconnected.rpc.call('inbox.answer', { threadId, itemId: gate.inboxItem.id, answer: 'approve', autoResume: true })).toMatchObject({ ok: false, reason: 'already_answered' });
      expect(await second.rpc.call('chats.listIncubations', { threadId })).toMatchObject([{ stage: 'awaiting_design_approval', designVersion: 2 }]);
      chatNotifications = notifications.filter((method) => method === 'chat.updated').length;
      expect(await second.rpc.call('inbox.answer', { threadId, itemId: revised.id, answer: 'approve', autoResume: true })).toMatchObject({ ok: true });
      await planningStarted.promise;
      expect(await reconnected.rpc.call('chats.listIncubations', { threadId })).toMatchObject([{ stage: 'planning', approvedDesignVersion: 2 }]);
      await vi.waitFor(() => expect(notifications.filter((method) => method === 'chat.updated').length).toBeGreaterThan(chatNotifications));
      chatNotifications = notifications.filter((method) => method === 'chat.updated').length;
      releasePlanning.resolve();
      await committingStarted.promise;
      expect(await reconnected.rpc.call('chats.listIncubations', { threadId })).toMatchObject([{ stage: 'committing', approvedDesignVersion: 2 }]);
      await vi.waitFor(() => expect(notifications.filter((method) => method === 'chat.updated').length).toBeGreaterThan(chatNotifications));
      chatNotifications = notifications.filter((method) => method === 'chat.updated').length;
      releaseCommitting.resolve();
      await splittingStarted.promise;
      expect(await reconnected.rpc.call('chats.listIncubations', { threadId })).toMatchObject([{ stage: 'splitting', approvedDesignVersion: 2 }]);
      await vi.waitFor(() => expect(notifications.filter((method) => method === 'chat.updated').length).toBeGreaterThan(chatNotifications));
      releaseSplitting.resolve();
      const completed = await vi.waitFor(async () => {
        const records = await reconnected.rpc.call('chats.listIncubations', { threadId });
        if (records[0]?.stage !== 'completed') throw new Error(`waiting for completed, stage ${records[0]?.stage}`);
        return records[0];
      }, { timeout: 10_000 });
      expect(completed.projectId).toBeTruthy();
      expect((await second.rpc.call('chats.get', { threadId }))?.thread).toMatchObject({ status: 'converted', projectId: completed.projectId });
      expect(await second.rpc.call('requirements.list', { projectId: completed.projectId })).toHaveLength(1);
      expect(notifications).toContain('inbox.changed');
      expect(notifications).toContain('chat.updated');
    } finally {
      releaseDesigning.resolve();
      releasePlanning.resolve();
      releaseCommitting.resolve();
      releaseSplitting.resolve();
    }
  }, 30_000);
});
