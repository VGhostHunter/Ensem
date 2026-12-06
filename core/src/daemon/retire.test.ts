import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DAEMON_FEATURES, parseRpcResult, ENSEM_VERSION } from '@ensem/shared';
import { FakeRunner } from '../agents/fake.ts';
import { AppService } from '../app/index.ts';
import { Inbox } from '../inbox.ts';
import { defaultProfiles } from '../models/registry.ts';
import { openStore } from '../store/repos.ts';
import { GitWorkspaceManager } from '../workspace/git.ts';
import { createRouter } from './rpc.ts';
import { Runs } from './runs.ts';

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

describe('daemon.status negotiation, hasLiveWork vs needsKeepAwake, and atomic retire', () => {
  it('accepts legacy daemon.status payloads without version/features and modern payloads with them', () => {
    expect(
      parseRpcResult('daemon.status', { pid: 100, port: 47821, instanceId: 'legacy-m2' }),
    ).toEqual({ pid: 100, port: 47821, instanceId: 'legacy-m2' });

    expect(
      parseRpcResult('daemon.status', {
        pid: 101,
        port: 47821,
        instanceId: 'm3',
        version: ENSEM_VERSION,
        features: [...DAEMON_FEATURES],
      }),
    ).toEqual({
      pid: 101,
      port: 47821,
      instanceId: 'm3',
      version: ENSEM_VERSION,
      features: [...DAEMON_FEATURES],
    });
  });

  it('distinguishes needsKeepAwake from hasLiveWork across inbox waiter, chat turn, incubation, and runs', async () => {
    const root = makeTemp('ensem-retire-unit-');
    const store = openStore(':memory:');
    const inbox = new Inbox(store, { pollIntervalMs: 0 });

    const chatGate = Promise.withResolvers<void>();
    const chatStarted = Promise.withResolvers<void>();
    const incGate = Promise.withResolvers<void>();
    const incStarted = Promise.withResolvers<void>();

    const runner = new FakeRunner({
      'gpt-codex': [
        // 1. Fast writer asks user a question -> blocks on in-memory inbox waiter
        {
          sessionId: 'w1',
          json: { summary: 'Need answer', filesTouched: [], questionsForUser: ['Which note?'] },
        },
        // 2. Fast writer writes NOTE.md after answer
        {
          sessionId: 'w1',
          onRun: (req) => {
            writeFileSync(join(req.cwd, 'NOTE.md'), '# Note\n');
          },
          json: { summary: 'Wrote NOTE.md', filesTouched: ['NOTE.md'], questionsForUser: [] },
        },
        // 3. Group chat turn (held by chatGate)
        {
          sessionId: 'chat-1',
          text: 'Chat reply',
          onRun: async () => {
            chatStarted.resolve();
            await chatGate.promise;
          },
        },
        // 4. Incubation designing step (held by incGate)
        {
          sessionId: 'inc-1',
          onRun: async () => {
            incStarted.resolve();
            await incGate.promise;
          },
          json: {
            designSpec: '# Design\nDemo',
            summary: 'Demo design',
            questionsForUser: [],
          },
        },
      ],
      'claude-opus': [
        // Reviewer passes NOTE.md
        {
          sessionId: 'rev-1',
          json: {
            verdict: 'pass',
            score: 5,
            acceptanceChecks: [{ criterionIndex: 0, met: true, evidence: 'NOTE.md' }],
            blockingIssues: [],
            nonBlockingNotes: [],
            questionsForUser: [],
          },
        },
      ],
    });

    const profiles = defaultProfiles(join(root, 'missing-models.json')).filter((p) =>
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
    const runs = new Runs(store, () => {}, () => {});

    let shuttingDown = false;
    const inFlightRpcs = new Set<symbol>();
    const router = createRouter(app, runs, {
      status: () => ({
        pid: process.pid,
        port: 47821,
        instanceId: 'inst-unit',
        version: ENSEM_VERSION,
        features: [...DAEMON_FEATURES],
      }),
      stop: () => {
        shuttingDown = true;
      },
      retire: (reqToken) => {
        const reasons: string[] = [];
        if (shuttingDown) reasons.push('closing');
        for (const tok of inFlightRpcs) {
          if (tok !== reqToken) {
            reasons.push('in_flight_rpc');
            break;
          }
        }
        if (app.hasLiveWork()) reasons.push('live_work');
        if (runs.hasActive()) reasons.push('active_runs');
        if (reasons.length > 0) return { retired: false, reasons };
        shuttingDown = true;
        return { retired: true };
      },
      keepAwake: () => ({ enabled: false }),
      refreshEnvironment: undefined,
    });

    const callRpc = async (method: string, params: unknown = {}) => {
      const tok = Symbol(method);
      inFlightRpcs.add(tok);
      try {
        return await router(method, params, tok);
      } finally {
        inFlightRpcs.delete(tok);
      }
    };

    try {
      expect(app.needsKeepAwake).toBe(false);
      expect(app.hasLiveWork()).toBe(false);

      // 1. Another in-flight RPC blocks retire even when app is completely idle.
      const otherTok = Symbol('other-rpc');
      inFlightRpcs.add(otherTok);
      expect(await callRpc('daemon.retire')).toEqual({
        retired: false,
        reasons: ['in_flight_rpc'],
      });
      inFlightRpcs.delete(otherTok);

      // 2. Active run paused at in-memory inbox waiter: needsKeepAwake === false, but hasLiveWork() === true!
      const repo = makeTemp('ensem-retire-repo-');
      writeFileSync(join(repo, 'README.md'), '# Repo\n');
      const added = await app.addProject({
        dir: repo,
        allowInit: true,
        allowedModels: ['claude-opus', 'gpt-codex'],
        mainModel: 'claude-opus',
      });
      if (added.status !== 'created') throw new Error('expected created');

      const inboxReady = Promise.withResolvers<string>();
      const offInbox = app.onInboxChange((item) => {
        if (item.status === 'pending') inboxReady.resolve(item.id);
      });
      const receipt = (await callRpc('project.submitRequest', {
        projectId: added.project.id,
        requestId: 'req-retire-1',
        text: 'Add documentation note',
        fast: true,
        acceptance: ['NOTE.md exists'],
      })) as { accepted: boolean; runId?: string };
      expect(receipt.accepted).toBe(true);
      const pendingItemId = await inboxReady.promise;
      offInbox();

      expect(app.needsKeepAwake).toBe(false);
      expect(app.hasLiveWork()).toBe(true);
      expect(runs.hasActive()).toBe(true);
      expect(await callRpc('daemon.retire')).toEqual({
        retired: false,
        reasons: ['live_work', 'active_runs'],
      });

      await callRpc('inbox.answer', { itemId: pendingItemId, answer: 'Yes, proceed' });
      await app.waitForIdle();
      await runs.drain();
      expect(app.hasLiveWork()).toBe(false);
      expect(runs.hasActive()).toBe(false);

      // 3. Active group chat turn blocks retire.
      const createdChat = app.chats.create({
        title: 'Design sync',
        participants: ['gpt-codex'],
        mainModel: 'gpt-codex',
        strictNoToolsOnly: false,
      });
      if (!createdChat.ok) throw new Error(createdChat.message);
      const sendRes = app.chats.dispatchReceipt({
        threadId: createdChat.thread.id,
        requestId: 'chat-turn-1',
        text: 'Hello',
      });
      expect(sendRes.status).toBe('accepted');
      await chatStarted.promise;
      expect(app.hasLiveWork()).toBe(true);
      expect(await callRpc('daemon.retire')).toEqual({
        retired: false,
        reasons: ['live_work'],
      });
      chatGate.resolve();
      await app.waitForIdle();
      expect(app.hasLiveWork()).toBe(false);

      // 4. Active incubation blocks retire.
      const incTarget = makeTemp('ensem-retire-inc-');
      const incPromise = app.chats.incubateToProject({
        threadId: createdChat.thread.id,
        targetDir: incTarget,
        allowInit: true,
      });
      await incStarted.promise;
      expect(app.hasLiveWork()).toBe(true);
      expect(await callRpc('daemon.retire')).toEqual({
        retired: false,
        reasons: ['live_work'],
      });
      incGate.resolve();
      const incOut = await incPromise;
      expect(incOut.status).toBe('awaiting_design_approval');
      await app.waitForIdle();
      expect(app.hasLiveWork()).toBe(false);

      // 5. Idle: retire succeeds when only itself is in flight, and latches shuttingDown!
      expect(await callRpc('daemon.retire')).toEqual({ retired: true });
      expect(shuttingDown).toBe(true);
      expect(await callRpc('daemon.retire')).toEqual({
        retired: false,
        reasons: ['closing'],
      });
    } finally {
      chatGate.resolve();
      incGate.resolve();
      app.close();
      inbox.close();
      store.close();
    }
  });
});
