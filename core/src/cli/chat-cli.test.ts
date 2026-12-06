import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ModelProfile } from '@ensem/shared';
import { FakeRunner } from '../agents/fake.ts';
import { AppService } from '../app/index.ts';
import { runCli } from './cli.ts';
import { createRemoteCli } from './remote.ts';
import type { DaemonConnection } from '../daemon/client.ts';
import { createRouter } from '../daemon/rpc.ts';
import { Runs } from '../daemon/runs.ts';
import { Inbox } from '../inbox.ts';
import { openStore } from '../store/repos.ts';
import { GitWorkspaceManager } from '../workspace/git.ts';

const PROFILES: ModelProfile[] = [
  {
    id: 'claude-main',
    channel: 'claude',
    model: 'claude-sonnet-4-6',
    strengths: ['design'],
    costTier: 2,
    speedTier: 2,
  },
  {
    id: 'gemini-peer',
    channel: 'agy',
    model: 'gemini-2.5-pro-high',
    strengths: ['research'],
    costTier: 1,
    speedTier: 2,
  },
  {
    id: 'codex-ro',
    channel: 'codex',
    model: 'gpt-5.3-codex',
    strengths: ['code'],
    costTier: 2,
    speedTier: 2,
  },
];

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('T2.4 AppService.chats, chats.* RPC router, and ensem chat CLI', () => {
  it('supports ensem chat create/list/show/send/members/archive and folderless ensem inbox --thread/--answer', async () => {
    const dataDir = makeTempDir('ensem-chat-cli-');
    const store = openStore(join(dataDir, 'ensem.db'));
    const inbox = new Inbox(store, { pollIntervalMs: 0 });
    const runner = new FakeRunner({
      'gemini-peer': [
        { sessionId: 'gp-1', text: 'Peer brainstorm reply' },
        { sessionId: 'gp-1', text: 'Peer reply on turn 2' },
      ],
      'claude-main': [
        { sessionId: 'cm-1', text: 'Main roundtable synthesis' },
        { sessionId: 'cm-1', text: 'Main synthesis after budget top-up' },
      ],
      'codex-ro': [{ sessionId: 'cx-1', text: 'Codex direct answer' }],
    });
    const app = new AppService({
      store,
      inbox,
      runner,
      workspace: new GitWorkspaceManager({ worktreesRoot: join(dataDir, 'wt') }),
      profiles: PROFILES,
    });

    const lines: string[] = [];
    const errors: string[] = [];
    const run = async (...argv: string[]) => {
      lines.length = 0;
      errors.length = 0;
      const code = await runCli(argv, {
        app,
        stdout: (s) => lines.push(s),
        stderr: (s) => errors.push(s),
      });
      return { code, out: lines.join('\n'), err: errors.join('\n') };
    };

    try {
      // 1. Rejects non-strict channel without --allow-read-tools
      const badCreate = await run(
        'chat',
        'create',
        '--title',
        'Blocked Room',
        '--models',
        'claude-main,codex-ro',
      );
      expect(badCreate.code).toBe(1);
      expect(badCreate.err).toContain('strict-no-tools');

      // 2. Create folderless strict chat with budget=3
      const created = await run(
        'chat',
        'create',
        '--title',
        'Product Brainstorm',
        '--models',
        'claude-main,gemini-peer',
        '--main',
        'claude-main',
        '--budget',
        '3',
      );
      expect(created.code).toBe(0);
      const idMatch = /\(([0-9a-f-]{36})\)/.exec(created.out);
      expect(idMatch?.[1]).toBeTruthy();
      const threadId = idMatch![1]!;

      // 3. List & send roundtable turn (uses 2/3 budget)
      const listed = await run('chat', 'list');
      expect(listed.code).toBe(0);
      expect(listed.out).toContain('Product Brainstorm');
      expect(listed.out).toContain('strict-no-tools');

      const sent1 = await run(
        'chat',
        'send',
        threadId,
        '--request-id',
        'cli-turn-1',
        'How should we structure local sync?',
      );
      expect(sent1.code).toBe(0);
      expect(sent1.out).toContain('Peer brainstorm reply');
      expect(sent1.out).toContain('Main roundtable synthesis');

      // 4. Turn 2 hits thread budget=3 after gemini-peer (exit code 2), creates thread inbox item;
      //    ensem inbox --thread & ensem inbox --answer work with ZERO registered projects!
      const sent2 = await run(
        'chat',
        'send',
        threadId,
        '--request-id',
        'cli-turn-2',
        'Next round of trade-offs',
      );
      expect(sent2.code).toBe(2);

      const threadInbox = await run('inbox', '--thread', threadId);
      expect(threadInbox.code).toBe(0);
      expect(threadInbox.out).toContain('[ESCALATION]');
      const itemIdMatch = /id=([0-9a-f-]{36})/.exec(threadInbox.out);
      expect(itemIdMatch?.[1]).toBeTruthy();

      // Answer with autoResume via AppService/CLI and verify turn finishes
      const answered = app.answerInbox({
        itemId: itemIdMatch![1]!,
        answer: '+5',
        autoResume: true,
      });
      expect(answered.ok).toBe(true);
      await app.waitForIdle();

      const shown = await run('chat', 'show', threadId);
      expect(shown.code).toBe(0);
      expect(shown.out).toContain('Main synthesis after budget top-up');

      // 5. Update members with --allow-read-tools, mention @codex-ro, then archive
      const updated = await run(
        'chat',
        'members',
        threadId,
        '--allow-read-tools',
        '--models',
        'claude-main,gemini-peer,codex-ro',
      );
      expect(updated.code).toBe(0);

      const sent3 = await run('chat', 'send', threadId, '@codex-ro verify API types');
      expect(sent3.code).toBe(0);
      expect(sent3.out).toContain('Codex direct answer');
      // High #3: Must NOT re-print historical replies from Turn 1 or Turn 2!
      expect(sent3.out).not.toContain('Peer brainstorm reply');
      expect(sent3.out).not.toContain('Main roundtable synthesis');
      expect(sent3.out).not.toContain('Main synthesis after budget top-up');

      // Deduplicated replay of Turn 1 (--request-id cli-turn-1) must ONLY print Turn 1's replies, not Turn 2/3!
      const replay1 = await run(
        'chat',
        'send',
        threadId,
        '--request-id',
        'cli-turn-1',
        'How should we structure local sync?',
      );
      expect(replay1.code).toBe(0);
      expect(replay1.out).toContain('Peer brainstorm reply');
      expect(replay1.out).toContain('Main roundtable synthesis');
      expect(replay1.out).not.toContain('Codex direct answer');

      const archived = await run('chat', 'archive', threadId);
      expect(archived.code).toBe(0);
      expect((await run('chat', 'list')).out).not.toContain(threadId);
      expect((await run('chat', 'list', '--all')).out).toContain(threadId);
    } finally {
      app.close();
      await app.waitForIdle();
      inbox.close();
      store.close();
    }
  });

  it('isolates project-scoped chat streaming from other threads, surfaces strict_channel_violation over RPC/CLI, validates --budget, and drains explicit --auto-resume locally', async () => {
    const dataDir = makeTempDir('ensem-chat-proj-iso-');
    const projDirA = makeTempDir('ensem-proj-a-');
    const projDirCodex = makeTempDir('ensem-proj-cx-');
    const store = openStore(join(dataDir, 'ensem.db'));
    const inbox = new Inbox(store, { pollIntervalMs: 0 });
    const workspace = new GitWorkspaceManager({ worktreesRoot: join(dataDir, 'wt') });

    const projSlotEntered = Promise.withResolvers<void>();
    const releaseProjSlot = Promise.withResolvers<void>();

    const runner = new FakeRunner({
      'claude-main': [
        {
          sessionId: 'cm-proj',
          text: 'Project A exclusive reply',
          onRun: async () => {
            projSlotEntered.resolve();
            await releaseProjSlot.promise;
          },
        },
        { sessionId: 'cm-other', text: 'NOISE_FROM_UNRELATED_THREAD' },
        { sessionId: 'cm-local-resume', text: 'Resumed after explicit --auto-resume' },
      ],
      'gemini-peer': [{ sessionId: 'gp-local', text: 'First slot before budget pause' }],
    });

    const app = new AppService({
      store,
      inbox,
      runner,
      workspace,
      profiles: PROFILES,
    });
    const runs = new Runs(store, () => {}, () => {});
    const route = createRouter(app, runs, {
      status: () => ({ pid: process.pid, port: 47821, instanceId: 'test-inst-2' }),
      stop: () => {},
      keepAwake: () => ({ enabled: false }),
      refreshEnvironment: undefined,
    });

    try {
      const projA = store.insertProject({
        id: 'proj-strict-a',
        name: 'ProjA',
        dir: projDirA,
        status: 'active',
        allowedModels: ['claude-main'],
        mainModel: 'claude-main',
        config: { callBudget: 10 },
      });
      const projCodex = store.insertProject({
        id: 'proj-codex-only',
        name: 'ProjCodex',
        dir: projDirCodex,
        status: 'paused',
        allowedModels: ['codex-ro'],
        mainModel: 'codex-ro',
        config: { callBudget: 10 },
      });

      // Medium #6a: Concurrent unrelated thread messages must NOT leak into { projectId } send stream
      const unrelated = app.chats.create({
        title: 'Unrelated Room',
        participants: ['claude-main'],
        mainModel: 'claude-main',
      });
      if (!unrelated.ok) throw new Error('expected unrelated thread');

      const projStreamed: string[] = [];
      const projSendPromise = app.chats.send({
        projectId: projA.id,
        text: 'Hello Project A',
        onMessage: (m) => projStreamed.push(m.text),
      });

      await projSlotEntered.promise;
      await app.chats.send({
        threadId: unrelated.thread.id,
        text: 'Trigger noise on unrelated room',
      });
      releaseProjSlot.resolve();

      const projOut = await projSendPromise;
      expect(projOut.status).toBe('completed');
      expect(projStreamed).toEqual(['Project A exclusive reply']);

      // Medium #6b: Sending by { projectId } on a codex-only project reports strict_channel_violation (not project_not_found)
      const rpcStrictErr = (await route('chats.send', {
        projectId: projCodex.id,
        requestId: 'cx-proj-send-1',
        text: 'Should reject non-strict project chat',
      })) as { status: string; channel?: string };
      expect(rpcStrictErr.status).toBe('strict_channel_violation');
      expect(rpcStrictErr.channel).toBe('codex');

      // Low #5: CLI --budget validation rejects non-positive/non-numeric values cleanly before RPC
      const cliErrs: string[] = [];
      const badBudgetCreate = await runCli(['chat', 'create', '--budget', 'abc'], {
        app,
        stdout: () => {},
        stderr: (s) => cliErrs.push(s),
      });
      expect(badBudgetCreate).toBe(1);
      expect(cliErrs.join('\n').toLowerCase()).toContain('budget');

      const badBudgetMembers = await runCli(
        ['chat', 'members', unrelated.thread.id, '--budget', '0'],
        {
          app,
          stdout: () => {},
          stderr: (s) => cliErrs.push(s),
        },
      );
      expect(badBudgetMembers).toBe(1);

      const badBudgetProj = await runCli(['project', 'add', projDirA, '--budget', 'abc'], {
        app,
        stdout: () => {},
        stderr: (s) => cliErrs.push(s),
      });
      expect(badBudgetProj).toBe(1);

      // High #1: Local CLI inbox --answer defaults to NO autoResume, while explicit --auto-resume drains waitForIdle()
      const localRoom = app.chats.create({
        title: 'Local Budget Drain Room',
        participants: ['gemini-peer', 'claude-main'],
        mainModel: 'claude-main',
        callBudget: 1,
      });
      if (!localRoom.ok) throw new Error('expected localRoom');
      const paused = await app.chats.send({
        threadId: localRoom.thread.id,
        text: 'Pause after slot 1',
      });
      expect(paused.status).toBe('budget_exhausted');
      const esc = store.listInboxItems({ threadId: localRoom.thread.id }, 'pending')[0]!;

      const ansCode = await runCli(
        ['inbox', '--answer', esc.id, '+3', '--auto-resume'],
        {
          store,
          workspace,
          runner,
          profiles: PROFILES,
          stdout: () => {},
          stderr: () => {},
        },
      );
      expect(ansCode).toBe(0);
      expect(
        store.listMessages({ threadId: localRoom.thread.id }).map((m) => m.text),
      ).toContain('Resumed after explicit --auto-resume');
    } finally {
      releaseProjSlot.resolve();
      app.close();
      await app.waitForIdle();
      inbox.close();
      store.close();
    }
  });

  it('validates chats.* and thread-scoped inbox.list contracts through the JSON-RPC router', async () => {
    const dataDir = makeTempDir('ensem-chat-rpc-');
    const store = openStore(join(dataDir, 'ensem.db'));
    const inbox = new Inbox(store, { pollIntervalMs: 0 });
    const runner = new FakeRunner({
      'claude-main': [{ sessionId: 'rpc-cm-1', text: 'RPC reply from Claude' }],
    });
    const app = new AppService({
      store,
      inbox,
      runner,
      workspace: new GitWorkspaceManager({ worktreesRoot: join(dataDir, 'wt') }),
      profiles: PROFILES,
    });
    const runs = new Runs(store, () => {}, () => {});
    const route = createRouter(app, runs, {
      status: () => ({ pid: process.pid, port: 47821, instanceId: 'test-inst' }),
      stop: () => {},
      keepAwake: () => ({ enabled: false }),
      refreshEnvironment: undefined,
    });

    try {
      const created = (await route('chats.create', {
        title: 'RPC Room',
        participants: ['claude-main'],
        mainModel: 'claude-main',
      })) as { ok: boolean; thread?: { id: string } };
      expect(created.ok).toBe(true);
      const threadId = created.thread!.id;

      const sent = (await route('chats.send', {
        threadId,
        requestId: 'rpc-req-1',
        text: 'Ping over JSON-RPC',
      })) as { status: string; turn?: { id: string } };
      expect(sent.status).toBe('accepted');

      const finished = (await route('chats.waitTurn', {
        threadId,
        turnId: sent.turn!.id,
      })) as { status: string; messages: Array<{ text: string }> };
      expect(finished.status).toBe('completed');
      expect(finished.messages.map((m) => m.text)).toEqual([
        'Ping over JSON-RPC',
        'RPC reply from Claude',
      ]);

      // Save confirmedDecision via chats.updateMembers and verify result schema validation passes
      const updated = (await route('chats.updateMembers', {
        threadId,
        confirmedDecisions: [
          {
            question: 'Transport?',
            answer: 'WebSocket JSON-RPC',
            userMessageSeq: 1,
          },
        ],
      })) as { ok: boolean };
      expect(updated.ok).toBe(true);

      const detail = (await route('chats.get', { threadId })) as {
        thread: { confirmedDecisions?: unknown[] };
      };
      expect(detail.thread.confirmedDecisions).toHaveLength(1);

      const qItem = inbox.createQuestion({
        threadId,
        from: 'claude-main',
        text: 'Confirm timeout?',
      });
      const rpcInbox = (await route('inbox.list', { threadId, status: 'pending' })) as {
        ok: boolean;
        items?: Array<{ id: string }>;
      };
      expect(rpcInbox.ok).toBe(true);
      expect(rpcInbox.items?.map((i) => i.id)).toEqual([qItem.id]);
    } finally {
      app.close();
      await app.waitForIdle();
      inbox.close();
      store.close();
    }
  });

  it('preserves --auto-resume token inside --answer text, forwards autoResume on interactive project inbox, and filters remote chat stream by minSeq', async () => {
    const dataDir = makeTempDir('ensem-cli-audit-');
    const projDir = makeTempDir('ensem-cli-audit-proj-');
    const store = openStore(join(dataDir, 'ensem.db'));
    const inbox = new Inbox(store, { pollIntervalMs: 0 });
    const runner = new FakeRunner({
      'claude-main': [{ sessionId: 'cm-remote-1', text: 'Fresh remote reply' }],
    });
    const app = new AppService({
      store,
      inbox,
      runner,
      workspace: new GitWorkspaceManager({ worktreesRoot: join(dataDir, 'wt') }),
      profiles: PROFILES,
    });

    try {
      const proj = store.insertProject({
        id: 'audit-proj-1',
        name: 'AuditProj',
        dir: projDir,
        status: 'active',
        allowedModels: ['claude-main', 'gemini-peer'],
        mainModel: 'claude-main',
        config: { callBudget: 10 },
      });
      const projId = proj.id;

      // 1) --answer value containing literal "--auto-resume" must NOT strip it or trigger autoResume
      const q1 = inbox.createQuestion({
        projectId: projId,
        from: 'claude-main',
        text: 'What flag name should we document?',
      });
      const answerCalls: Array<{ itemId: string; answer: string | boolean; autoResume?: boolean }> =
        [];
      const origAnswer = app.answerInbox.bind(app);
      const spyApp = new Proxy(app, {
        get(target, prop, receiver) {
          if (prop === 'answerInbox') {
            return (input: { itemId: string; answer: string | boolean; autoResume?: boolean }) => {
              answerCalls.push(input);
              return origAnswer(input);
            };
          }
          const val = Reflect.get(target, prop, receiver);
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });

      const code1 = await runCli(
        ['inbox', '--answer', q1.id, 'document', '--auto-resume', 'behavior'],
        {
          app: spyApp,
          stdout: () => {},
          stderr: () => {},
        },
      );
      expect(code1).toBe(0);
      expect(answerCalls[0]).toEqual({
        itemId: q1.id,
        answer: 'document --auto-resume behavior',
      });

      // 2) Interactive project inbox with --auto-resume passes autoResume: true
      const q2 = inbox.createQuestion({
        projectId: projId,
        from: 'claude-main',
        text: 'Confirm schema migration?',
      });
      const code2 = await runCli(['inbox', '--auto-resume'], {
        app: spyApp,
        promptLine: async () => 'Proceed with v3',
        stdout: () => {},
        stderr: () => {},
      });
      expect(code2).toBe(0);
      expect(answerCalls[1]).toEqual({
        itemId: q2.id,
        answer: 'Proceed with v3',
        autoResume: true,
      });

      // 3) Remote CLI executeChatSend ignores notifications with seq <= receipt.userMessage.seq
      const listeners = new Set<(method: string, params: Record<string, unknown>) => void>();
      const emitNotify = (method: string, params: Record<string, unknown>) => {
        for (const fn of listeners) fn(method, params);
      };

      const fakeConn = {
        instanceId: 'inst-1',
        onNotification(fn: (method: string, params: Record<string, unknown>) => void) {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        close() {},
        async waitForRun() {
          throw new Error('unused');
        },
        async call(method: string, params?: Record<string, unknown>) {
          if (method === 'chats.send') {
            // Emit a stale prior-turn agent message (seq=2) BEFORE returning receipt with userMessage.seq=3!
            emitNotify('message.added', {
              threadId: 'th-rem-1',
              message: {
                id: 'm-stale-2',
                scope: { threadId: 'th-rem-1' },
                seq: 2,
                sender: 'gemini-peer',
                text: 'STALE_EARLIER_TURN_MSG',
                createdAt: 1000,
              },
            });
            return {
              status: 'accepted',
              thread: {
                id: 'th-rem-1',
                title: 'Remote Room',
                participants: ['claude-main'],
                mainModel: 'claude-main',
                callBudget: 20,
                strictNoToolsOnly: true,
                sessions: {},
                lastSeenSeq: {},
                status: 'chatting',
                createdAt: 1000,
                updatedAt: 2000,
              },
              turn: {
                id: 'turn-rem-1',
                threadId: 'th-rem-1',
                requestId: String(params?.requestId ?? 'r1'),
                userMessageId: 'm-user-3',
                userMessageSeq: 3,
                status: 'running',
                queue: ['claude-main'],
                nextIndex: 0,
                createdAt: 2000,
                updatedAt: 2000,
              },
              userMessage: {
                id: 'm-user-3',
                scope: { threadId: 'th-rem-1' },
                seq: 3,
                sender: 'user',
                text: 'New question',
                createdAt: 2000,
              },
            };
          }
          if (method === 'chats.waitTurn') {
            emitNotify('message.added', {
              threadId: 'th-rem-1',
              message: {
                id: 'm-stale-late-1',
                scope: { threadId: 'th-rem-1' },
                seq: 1,
                sender: 'gemini-peer',
                text: 'STALE_REORDERED_PUSH',
                createdAt: 900,
              },
            });
            emitNotify('message.added', {
              threadId: 'th-rem-1',
              message: {
                id: 'm-fresh-4',
                scope: { threadId: 'th-rem-1' },
                seq: 4,
                sender: 'claude-main',
                roleTag: 'main',
                text: 'FRESH_TURN_REPLY',
                createdAt: 2100,
              },
            });
            return {
              status: 'completed',
              thread: {
                id: 'th-rem-1',
                title: 'Remote Room',
                participants: ['claude-main'],
                mainModel: 'claude-main',
                callBudget: 20,
                strictNoToolsOnly: true,
                sessions: {},
                lastSeenSeq: {},
                status: 'chatting',
                createdAt: 1000,
                updatedAt: 2100,
              },
              turn: {
                id: 'turn-rem-1',
                threadId: 'th-rem-1',
                requestId: 'r1',
                userMessageId: 'm-user-3',
                userMessageSeq: 3,
                status: 'completed',
                queue: ['claude-main'],
                nextIndex: 1,
                createdAt: 2000,
                updatedAt: 2100,
              },
              messages: [
                {
                  id: 'm-user-3',
                  scope: { threadId: 'th-rem-1' },
                  seq: 3,
                  sender: 'user',
                  text: 'New question',
                  createdAt: 2000,
                },
                {
                  id: 'm-fresh-4',
                  scope: { threadId: 'th-rem-1' },
                  seq: 4,
                  sender: 'claude-main',
                  roleTag: 'main',
                  text: 'FRESH_TURN_REPLY',
                  createdAt: 2100,
                },
              ],
            };
          }
          throw new Error(`Unexpected RPC method: ${method}`);
        },
      } as unknown as DaemonConnection;

      const remote = createRemoteCli(fakeConn, dataDir);
      const streamedTexts: string[] = [];
      try {
        const res = await remote.app.chats!.send({
          threadId: 'th-rem-1',
          text: 'New question',
          onMessage: (m) => streamedTexts.push(m.text),
        });
        expect(res.status).toBe('completed');
        expect(streamedTexts).toEqual(['FRESH_TURN_REPLY']);
      } finally {
        remote.close();
      }
    } finally {
      app.close();
      await app.waitForIdle();
      inbox.close();
      store.close();
    }
  });
});
