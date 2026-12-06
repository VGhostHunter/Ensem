import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import type { ModelProfile, RpcResult } from '@ensem/shared';
import { FakeRunner } from '../agents/fake.ts';
import { AppService } from '../app/index.ts';
import { openStore, registerLiveOwner, unregisterLiveOwner } from '../store/repos.ts';
import { GitWorkspaceManager, NeedsConsentError } from '../workspace/git.ts';
import { connectExisting } from './client.ts';
import { startDaemon } from './server.ts';

const profiles: ModelProfile[] = [
  { id: 'lead', channel: 'claude', model: 'fixture-lead', strengths: ['design'], costTier: 1, speedTier: 1 },
];
const members = { mainModel: 'lead', participants: ['lead'] };
const draft = { json: { designSpec: '# Fixture', summary: 'Design', questionsForUser: [] } };
const dirs: string[] = [];

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'ensem-incubation-admission-'));
  dirs.push(dir);
  const dbPath = join(dir, 'data', 'ensem.db');
  const targetDir = join(dir, 'project');
  const workspace = new GitWorkspaceManager({ worktreesRoot: join(dir, 'worktrees') });
  return { dir, dbPath, targetDir, workspace, dataDir: join(dir, 'data') };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it('excludes chat turns throughout incubation initialization over two RPC connections', async () => {
  const { dataDir, targetDir, workspace } = fixture();
  const initEntered = Promise.withResolvers<void>();
  const releaseInit = Promise.withResolvers<void>();
  const peerEntered = Promise.withResolvers<void>();
  const releasePeer = Promise.withResolvers<void>();
  const initialize = workspace.initProject.bind(workspace);
  vi.spyOn(workspace, 'initProject').mockImplementation(async (...args) => {
    initEntered.resolve();
    await releaseInit.promise;
    return initialize(...args);
  });
  const roster: ModelProfile[] = [...profiles, {
    id: 'peer', channel: 'agy', model: 'fixture-peer', strengths: ['review'], costTier: 1, speedTier: 1,
  }];
  const runner = new FakeRunner({
    lead: [draft],
    peer: [{
      json: { verdict: 'approve', objections: [], questionsForUser: [] },
      onRun: async () => { peerEntered.resolve(); await releasePeer.promise; },
    }],
  });
  const daemon = await startDaemon({ dataDir, port: 0, workspace, profiles: roster, runner, probeChannels: false });
  if (!daemon) throw new Error('Expected daemon');
  let first: Awaited<ReturnType<typeof connectExisting>> | undefined;
  let second: Awaited<ReturnType<typeof connectExisting>> | undefined;
  let incubation: Promise<RpcResult<'chats.incubateToProject'>> | undefined;
  try {
    first = await connectExisting(dataDir);
    second = await connectExisting(dataDir);
    const created = await first.call('chats.create', { ...members, participants: ['lead', 'peer'] });
    if (!created.ok) throw new Error(created.message);
    const threadId = created.thread.id;
    const intent = { threadId, targetDir, requestId: 'incubation', autoRun: false };
    incubation = first.call('chats.incubateToProject', intent);
    void incubation.catch(() => {});
    await Promise.race([
      initEntered.promise,
      incubation.then(() => { throw new Error('Incubation returned before directory initialization'); }),
    ]);

    const rejected = await second.call('chats.send', { threadId, requestId: 'during-init', text: 'Too late' });
    if (rejected.status !== 'busy') throw new Error(`Expected busy, got ${rejected.status}`);
    expect(await second.call('chats.incubateToProject', intent)).toMatchObject({
      status: 'thread_busy', activeIncubationId: rejected.activeTurnId.replace(/^incubation:/, ''),
    });
    expect(await second.call('chats.get', { threadId })).toMatchObject({
      activeTurn: null, messages: [],
      incubationAdmissionId: rejected.activeTurnId.replace(/^incubation:/, ''),
    });
    expect(await second.call('chats.archive', { threadId })).toMatchObject({ ok: false, reason: 'incubating' });
    expect(await second.call('daemon.retire', {})).toMatchObject({ retired: false });
    expect(runner.calls).toHaveLength(0);

    releaseInit.resolve();
    await Promise.race([
      peerEntered.promise,
      incubation.then(() => { throw new Error('Incubation returned before peer review'); }),
    ]);
    expect(await second.call('chats.listIncubations', { threadId })).toMatchObject([
      { stage: 'designing', activity: 'peer_review' },
    ]);
    releasePeer.resolve();
    const result = await incubation;
    if (result.status !== 'awaiting_design_approval') throw new Error(`Expected approval, got ${result.status}`);
    expect(rejected.activeTurnId).toBe(`incubation:${result.incubation.id}`);
    const [checkpoint] = await second.call('chats.listIncubations', { threadId });
    expect(checkpoint).toMatchObject({ stage: 'awaiting_design_approval' });
    expect(checkpoint?.activity).toBeUndefined();
    expect(await second.call('chats.get', { threadId })).not.toHaveProperty('incubationAdmissionId');
    expect(runner.calls).toHaveLength(2);
  } finally {
    releaseInit.resolve();
    releasePeer.resolve();
    await incubation?.catch(() => {});
    first?.close();
    second?.close();
    await daemon.close();
  }
}, 15_000);

it('blocks directory initialization while a chat turn owns the thread', async () => {
  const { dbPath, targetDir, workspace } = fixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const runner = new FakeRunner({
    lead: [{ text: 'Reply', onRun: async () => { entered.resolve(); await release.promise; } }, draft],
  });
  const store = openStore(dbPath);
  const app = new AppService({ store, workspace, runner, profiles, probeChannels: false });
  let turn: Promise<unknown> | undefined;
  try {
    const chat = app.chats.create(members);
    if (!chat.ok) throw new Error(chat.message);
    const threadId = chat.thread.id;
    const sent = app.chats.dispatch({ threadId, requestId: 'held-turn', text: 'Keep the turn open' });
    if (sent.status !== 'accepted') throw new Error(sent.status);
    turn = sent.completion;
    await Promise.race([
      entered.promise,
      turn.then(() => { throw new Error('Chat returned before its turn was held'); }),
    ]);
    const intent = { threadId, targetDir, requestId: 'retry-incubation', autoRun: false };
    expect(await app.chats.incubateToProject(intent)).toMatchObject({
      status: 'thread_busy', activeTurnId: sent.turn.id,
    });
    expect(existsSync(targetDir)).toBe(false);
    expect(app.chats.listIncubations(threadId)).toEqual([]);
    expect(runner.calls).toHaveLength(1);

    release.resolve();
    await turn;
    expect(await app.chats.incubateToProject(intent)).toMatchObject({ status: 'awaiting_design_approval' });
  } finally {
    release.resolve();
    await turn?.catch(() => {});
    app.close();
    store.close();
  }
});

it('keeps a target exclusive across SQLite connections and releases it when consent is needed', async () => {
  const { dir, dbPath, targetDir, workspace } = fixture();
  mkdirSync(targetDir);
  writeFileSync(join(targetDir, 'README.md'), '# Fixture');
  const aliasDir = join(dir, 'alias');
  symlinkSync(targetDir, aliasDir, 'dir');
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const initialize = workspace.initProject.bind(workspace);
  const init = vi.spyOn(workspace, 'initProject')
    .mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      throw new NeedsConsentError('Fixture approval required');
    })
    .mockImplementation(initialize);
  const storeA = openStore(dbPath);
  const storeB = openStore(dbPath);
  const runner = new FakeRunner({ lead: [draft] });
  const deps = { workspace, runner, profiles, probeChannels: false };
  const appA = new AppService({ ...deps, store: storeA });
  const appB = new AppService({ ...deps, store: storeB });
  let first: Promise<unknown> | undefined;
  try {
    const a = appA.chats.create(members);
    const b = appB.chats.create(members);
    if (!a.ok || !b.ok) throw new Error('Could not create chat fixtures');
    const intent = { threadId: a.thread.id, targetDir, requestId: 'same-intent', allowInit: true, autoRun: false };
    first = appA.chats.incubateToProject(intent);
    void first.catch(() => {});
    await Promise.race([
      entered.promise,
      first.then(() => { throw new Error('Incubation returned before the test can assert contention'); }),
    ]);
    expect(appA.hasLiveWork()).toBe(true);
    expect(appB.chats.get(a.thread.id)?.incubationAdmissionId).toBeTruthy();
    expect(await appB.chats.incubateToProject({ ...intent, threadId: b.thread.id, targetDir: aliasDir }))
      .toMatchObject({ status: 'target_dir_busy' });
    expect(init).toHaveBeenCalledTimes(1);
    expect(runner.calls).toHaveLength(0);

    release.resolve();
    expect(await first).toMatchObject({ status: 'needs_consent' });
    expect(appA.hasLiveWork()).toBe(false);
    expect(appB.chats.get(a.thread.id)?.incubationAdmissionId).toBeUndefined();
    expect(appB.chats.listIncubations(a.thread.id)).toEqual([]);
    expect(appB.chats.get(a.thread.id)?.thread.status).toBe('chatting');
    expect(await appB.chats.incubateToProject(intent)).toMatchObject({ status: 'awaiting_design_approval' });
    expect(init).toHaveBeenCalledTimes(2);
    expect(runner.calls).toHaveLength(1);
  } finally {
    release.resolve();
    await first?.catch(() => {});
    appA.close();
    appB.close();
    storeA.close();
    storeB.close();
  }
});

it('reaps a retired daemon admission on startup and keeps the original chat usable', async () => {
  const { dbPath, dataDir, targetDir, workspace } = fixture();
  const retired = openStore(dbPath, { daemonInstance: 'retired-fixture' });
  const ownerId = retired.createOwnerId();
  registerLiveOwner(ownerId);
  try {
    let threadId: string;
    try {
      threadId = retired.insertChatThread({ ...members, title: 'Interrupted during initialization' }).id;
      expect(retired.claimIncubationAdmission({ threadId, targetDir, ownerId })).toMatchObject({ status: 'claimed' });
    } finally {
      retired.close();
    }

    const runner = new FakeRunner({ lead: [draft] });
    const daemon = await startDaemon({ dataDir, port: 0, workspace, profiles, runner, probeChannels: false });
    if (!daemon) throw new Error('Expected daemon');
    try {
      const raw = new DatabaseSync(dbPath, { readOnly: true });
      try {
        expect(raw.prepare('SELECT thread_id FROM incubation_admissions').all()).toEqual([]);
      } finally {
        raw.close();
      }
      const client = await connectExisting(dataDir);
      try {
        expect(await client.call('chats.get', { threadId })).toMatchObject({
          thread: { status: 'chatting' }, activeTurn: null, messages: [],
        });
        expect(await client.call('chats.listIncubations', { threadId })).toEqual([]);
        expect(await client.call('chats.incubateToProject', { threadId, targetDir, autoRun: false }))
          .toMatchObject({ status: 'awaiting_design_approval' });
        expect(runner.calls).toHaveLength(1);
      } finally {
        client.close();
      }
    } finally {
      await daemon.close();
    }
  } finally {
    unregisterLiveOwner(ownerId);
  }
});
