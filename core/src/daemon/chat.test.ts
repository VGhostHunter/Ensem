import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatMessage, ChatTurn, ModelProfile } from '@ensem/shared';
import { FakeRunner } from '../agents/fake.ts';
import { Inbox } from '../inbox.ts';
import { Availability } from '../models/availability.ts';
import { ChatDecisionProvenanceError, openStore } from '../store/repos.ts';
import { ChatEngine } from './chat.ts';

const CHAT_PROFILES: ModelProfile[] = [
  {
    id: 'claude-main',
    channel: 'claude',
    model: 'claude-sonnet-4-6',
    strengths: ['design', 'architecture'],
    costTier: 2,
    speedTier: 2,
  },
  {
    id: 'gemini-a',
    channel: 'agy',
    model: 'gemini-2.5-pro-high',
    strengths: ['research', 'long-context'],
    costTier: 1,
    speedTier: 2,
  },
  {
    id: 'gemini-b',
    channel: 'agy',
    model: 'gemini-2.5-flash-high',
    strengths: ['review'],
    costTier: 2,
    speedTier: 2,
  },
  {
    id: 'codex-code',
    channel: 'codex',
    model: 'gpt-5.3-codex',
    strengths: ['code'],
    costTier: 2,
    speedTier: 2,
  },
  {
    id: 'dsh-helper',
    channel: 'dsh',
    model: 'gateway/deepseek/deepseek-flash',
    strengths: ['chore'],
    costTier: 1,
    speedTier: 3,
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

describe('T2.4 multi-agent roundtable group chat & resumable sessions', () => {
  it('stops a failed turn, notifies the UI, and accepts a new turn without a daemon restart', async () => {
    const dir = makeTempDir('ensem-chat-failed-');
    const chatsRoot = join(dir, 'chats');
    writeFileSync(chatsRoot, 'directory temporarily unavailable');
    const store = openStore(':memory:');
    const inbox = new Inbox(store, { pollIntervalMs: 0 });
    const engine = new ChatEngine({
      store, inbox, chatsRoot, profiles: CHAT_PROFILES, availability: new Availability(),
      runner: new FakeRunner({ 'claude-main': ['second turn reply'] }),
    });
    const statuses: string[] = [];
    engine.onChatUpdated(({ turn }) => { if (turn) statuses.push(turn.status); });
    try {
      const created = engine.createThread({ participants: ['claude-main'], mainModel: 'claude-main' });
      if (!created.ok) throw new Error('expected a thread');
      const threadId = created.thread.id;
      const first = engine.dispatchMessage(threadId, { text: 'first turn' });
      if (first.status !== 'accepted') throw new Error('expected admission');
      await expect(first.completion).resolves.toMatchObject({ status: 'failed', turn: { status: 'stopped' } });
      expect(store.getChatTurn(first.turn.id)).toMatchObject({ status: 'stopped' });
      expect(statuses).toEqual(['running', 'stopped']);
      expect(inbox.list({ threadId }, 'pending')).toMatchObject([{ kind: 'escalation', reason: 'other' }]);
      expect(engine.hasLiveWork()).toBe(false);

      unlinkSync(chatsRoot);
      await expect(engine.sendMessage(threadId, { text: 'second turn' })).resolves.toMatchObject({ status: 'completed' });
    } finally {
      await engine.close();
      inbox.close();
      store.close();
    }
  });

  it('reclaims the same turn if budget is approved while the exhausted turn is still exporting', async () => {
    const store = openStore(':memory:');
    const inbox = new Inbox(store, { pollIntervalMs: 0 });
    const exporting = Promise.withResolvers<void>();
    const finishExport = Promise.withResolvers<void>();
    const runner = new FakeRunner({ 'gemini-a': ['peer'], 'claude-main': ['synthesis'] });
    const engine = new ChatEngine({
      store, inbox, runner, profiles: CHAT_PROFILES, availability: new Availability(),
      chatsRoot: makeTempDir('ensem-chat-budget-overlap-'),
      exportHooks: {
        async beforeTempWrite() {
          exporting.resolve();
          await finishExport.promise;
        },
      },
    });
    try {
      const created = engine.createThread({ participants: ['gemini-a', 'claude-main'], mainModel: 'claude-main', callBudget: 1 });
      if (!created.ok) throw new Error('expected thread creation');
      const threadId = created.thread.id;
      const first = engine.dispatchMessage(threadId, { text: 'Roundtable' });
      if (first.status !== 'accepted') throw new Error('expected admission');
      await exporting.promise;
      const pending = inbox.list({ threadId }, 'pending')[0]!;
      inbox.answer(pending.id, '+1');
      const resumed = engine.dispatchBudgetResume(threadId, pending.id);
      finishExport.resolve();
      await expect(first.completion).resolves.toMatchObject({ status: 'budget_exhausted' });
      await expect(resumed).resolves.toMatchObject({ status: 'completed', turn: { id: first.turn.id } });
      expect(runner.calls.map(call => call.profile.id)).toEqual(['gemini-a', 'claude-main']);
      expect(store.getChatThread(threadId)?.callBudget).toBe(2);
    } finally {
      finishExport.resolve();
      await engine.close();
      inbox.close();
      store.close();
    }
  });

  it('creates a folderless group chat with strictNoToolsOnly enabled by default, allows explicit opt-out switch, mirrors transcript in chats/<threadId>, and persists history across store reopen', async () => {
    const dataDir = makeTempDir('ensem-t24-basic-');
    const dbPath = join(dataDir, 'ensem.db');
    const store = openStore(dbPath);
    const runner = new FakeRunner({
      'gemini-a': [{ sessionId: 'sess-ga-1', text: 'Peer idea from Gemini A' }],
      'claude-main': [{ sessionId: 'sess-cm-1', text: 'Main synthesis from Claude' }],
      'codex-code': [{ sessionId: 'sess-cx-1', text: 'Read-only channel reply after opt-out' }],
    });
    const engine = new ChatEngine({
      store,
      runner,
      inbox: new Inbox(store, { pollIntervalMs: 0 }),
      availability: new Availability(),
      profiles: CHAT_PROFILES,
    });

    try {
      // 1. Rejects non-strict channel (codex) when strictNoToolsOnly is default (true)
      const rejectedStrict = engine.createThread({
        title: 'Strict Room',
        participants: ['claude-main', 'codex-code'],
        mainModel: 'claude-main',
      });
      expect(rejectedStrict.ok).toBe(false);
      if (rejectedStrict.ok) throw new Error('expected strict rejection');
      expect(rejectedStrict.reason).toBe('strict_channel_violation');

      // 2. Creates folderless group chat with strictNoToolsOnly=true by default
      const created = engine.createThread({
        title: 'Folderless Roundtable',
        participants: ['claude-main', 'gemini-a'],
        mainModel: 'claude-main',
      });
      expect(created.ok).toBe(true);
      if (!created.ok) throw new Error('expected created');
      const threadId = created.thread.id;
      expect(created.thread.strictNoToolsOnly).toBe(true);
      expect(created.thread.projectId).toBeNull();

      // 3. Send message -> mirrors transcript in <dataDir>/chats/<threadId>/transcript.md
      const sent = await engine.sendMessage(threadId, {
        requestId: 'req-basic-1',
        text: 'Let us design a local note app',
      });
      expect(sent.status).toBe('completed');
      if (sent.status !== 'completed') throw new Error('expected completed');

      // Every chat call uses sandbox: 'none', persistSession: true, strictNoToolsOnly: true, cwd: chats/<threadId>
      const expectedThreadDir = join(dataDir, 'chats', threadId);
      expect(runner.calls).toHaveLength(2);
      for (const call of runner.calls) {
        expect(call.sandbox).toBe('none');
        expect(call.persistSession).toBe(true);
        expect(call.strictNoToolsOnly).toBe(true);
        expect(call.cwd).toBe(expectedThreadDir);
      }

      const transcriptPath = join(expectedThreadDir, 'transcript.md');
      expect(existsSync(transcriptPath)).toBe(true);
      const transcript = readFileSync(transcriptPath, 'utf8');
      expect(transcript).toContain('Let us design a local note app');
      expect(transcript).toContain('Peer idea from Gemini A');
      expect(transcript).toContain('Main synthesis from Claude');
      expect(transcript.indexOf('Peer idea from Gemini A')).toBeLessThan(
        transcript.indexOf('Main synthesis from Claude'),
      );

      // 4. Explicit opt-out switch allows adding codex-code
      const blockedAdd = engine.updateThread(threadId, {
        participants: ['claude-main', 'gemini-a', 'codex-code'],
      });
      expect(blockedAdd.ok).toBe(false);

      const optedOut = engine.updateThread(threadId, {
        strictNoToolsOnly: false,
        participants: ['claude-main', 'gemini-a', 'codex-code'],
      });
      expect(optedOut.ok).toBe(true);
      if (!optedOut.ok) throw new Error('expected opt-out update');
      expect(optedOut.thread.strictNoToolsOnly).toBe(false);

      const mentionCodex = await engine.sendMessage(threadId, {
        requestId: 'req-basic-2',
        text: '@codex-code check feasibility',
      });
      expect(mentionCodex.status).toBe('completed');
      expect(runner.calls.at(-1)?.strictNoToolsOnly).toBe(false);
    } finally {
      await engine.close();
      store.close();
    }

    // 5. Reopen SQLite store and verify history, sessions, and export cursor persisted
    const reopened = openStore(dbPath);
    try {
      const threads = reopened.listChatThreads();
      expect(threads).toHaveLength(1);
      const saved = threads[0]!;
      expect(saved.strictNoToolsOnly).toBe(false);
      expect(saved.sessions).toEqual({
        'gemini-a': 'sess-ga-1',
        'claude-main': 'sess-cm-1',
        'codex-code': 'sess-cx-1',
      });
      const msgs = reopened.listMessages({ threadId: saved.id });
      expect(msgs.map((m) => m.seq)).toEqual([1, 2, 3, 4, 5]);
      expect(saved.exportedUpToSeq).toBe(5);
    } finally {
      reopened.close();
    }
  });

  it('two connections sending distinct requests to one thread create one turn, return busy to the other, and write one user message', async () => {
    const dataDir = makeTempDir('ensem-t24-dual-');
    const dbPath = join(dataDir, 'ensem.db');
    const storeA = openStore(dbPath);
    const storeB = openStore(dbPath);

    const startedA = Promise.withResolvers<void>();
    const releaseA = Promise.withResolvers<void>();

    const runnerA = new FakeRunner({
      'claude-main': [
        {
          sessionId: 's-a',
          text: 'Reply on thread 1',
          onRun: async () => {
            startedA.resolve();
            await releaseA.promise;
          },
        },
        {
          sessionId: 's-other',
          text: 'Concurrent reply on thread 2',
        },
      ],
    });
    const runnerB = new FakeRunner({});

    const engineA = new ChatEngine({
      store: storeA,
      runner: runnerA,
      inbox: new Inbox(storeA, { pollIntervalMs: 0 }),
      availability: new Availability(),
      profiles: CHAT_PROFILES,
    });
    const engineB = new ChatEngine({
      store: storeB,
      runner: runnerB,
      inbox: new Inbox(storeB, { pollIntervalMs: 0 }),
      availability: new Availability(),
      profiles: CHAT_PROFILES,
    });

    try {
      const t1 = engineA.createThread({
        title: 'Contended Room',
        participants: ['claude-main'],
        mainModel: 'claude-main',
      });
      const t2 = engineA.createThread({
        title: 'Independent Room',
        participants: ['claude-main'],
        mainModel: 'claude-main',
      });
      if (!t1.ok || !t2.ok) throw new Error('expected threads created');

      const dispatch1 = engineA.dispatchMessage(t1.thread.id, {
        requestId: 'connA-1',
        text: 'First message wins the turn',
      });
      expect(dispatch1.status).toBe('accepted');
      if (dispatch1.status !== 'accepted') throw new Error('expected accepted');

      await startedA.promise;

      // Second connection sends distinct request to same thread -> busy + activeTurnId, 0 new messages, 0 reservations
      const dispatch2 = engineB.dispatchMessage(t1.thread.id, {
        requestId: 'connB-2',
        text: 'Competing message while busy',
      });
      expect(dispatch2).toEqual({
        status: 'busy',
        activeTurnId: dispatch1.turn.id,
      });
      expect(storeB.listMessages({ threadId: t1.thread.id })).toHaveLength(1);
      expect(runnerB.calls).toHaveLength(0);

      // Meanwhile, sending to a different thread proceeds concurrently without waiting for t1!
      const otherThreadRes = await engineA.sendMessage(t2.thread.id, {
        requestId: 'connA-t2',
        text: 'Parallel room message',
      });
      expect(otherThreadRes.status).toBe('completed');

      releaseA.resolve();
      const outcome1 = await dispatch1.completion;
      expect(outcome1.status).toBe('completed');
      expect(storeA.listMessages({ threadId: t1.thread.id })).toHaveLength(2);
    } finally {
      releaseA.resolve();
      await engineA.close();
      await engineB.close();
      storeA.close();
      storeB.close();
    }
  });

  it('a retry with the original requestId returns the same running or finished turn', async () => {
    const dataDir = makeTempDir('ensem-t24-idem-');
    const store = openStore(join(dataDir, 'ensem.db'));
    const hold = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();

    const runner = new FakeRunner({
      'gemini-a': [
        {
          sessionId: 'ga-1',
          text: 'Gemini reply',
          onRun: async () => {
            started.resolve();
            await hold.promise;
          },
        },
      ],
      'claude-main': [{ sessionId: 'cm-1', text: 'Claude summary' }],
    });
    const engine = new ChatEngine({
      store,
      runner,
      inbox: new Inbox(store, { pollIntervalMs: 0 }),
      availability: new Availability(),
      profiles: CHAT_PROFILES,
    });

    try {
      const created = engine.createThread({
        title: 'Idempotency Room',
        participants: ['claude-main', 'gemini-a'],
        mainModel: 'claude-main',
      });
      if (!created.ok) throw new Error('expected thread');
      const tid = created.thread.id;

      const first = engine.dispatchMessage(tid, {
        requestId: 'idem-req-1',
        text: 'Hello team',
      });
      expect(first.status).toBe('accepted');
      if (first.status !== 'accepted') throw new Error('expected accepted');
      await started.promise;

      // 1. Retry while running -> deduplicated running turn, same turnId & userMessageId
      const retryWhileRunning = engine.dispatchMessage(tid, {
        requestId: 'idem-req-1',
        text: 'Hello team',
      });
      expect(retryWhileRunning.status).toBe('deduplicated');
      if (retryWhileRunning.status !== 'deduplicated') throw new Error('expected deduplicated');
      expect(retryWhileRunning.turn.id).toBe(first.turn.id);
      expect(retryWhileRunning.turn.status).toBe('running');
      expect(retryWhileRunning.userMessage.id).toBe(first.userMessage.id);

      // 2. Reusing same requestId with altered @mention queue or text -> request_id_conflict
      const conflictMention = engine.dispatchMessage(tid, {
        requestId: 'idem-req-1',
        text: '@gemini-a Hello team',
      });
      expect(conflictMention.status).toBe('request_id_conflict');

      hold.resolve();
      const done = await first.completion;
      expect(done.status).toBe('completed');

      // 3. Retry after finished -> returns same finished turn with zero extra model calls
      const callsBeforeRetry = runner.calls.length;
      const retryAfterDone = await engine.sendMessage(tid, {
        requestId: 'idem-req-1',
        text: 'Hello team',
      });
      expect(retryAfterDone.status).toBe('completed');
      if (retryAfterDone.status !== 'completed') throw new Error('expected completed');
      expect(retryAfterDone.turn.id).toBe(first.turn.id);
      expect(runner.calls.length).toBe(callsBeforeRetry);
      expect(store.listMessages({ threadId: tid })).toHaveLength(3);
    } finally {
      hold.resolve();
      await engine.close();
      store.close();
    }
  });

  it('failed transcript export and crash after rename rebuild exactly one copy of each committed message with no model calls', async () => {
    const dataDir = makeTempDir('ensem-t24-export-');
    const dbPath = join(dataDir, 'ensem.db');
    const store = openStore(dbPath);
    let failWrites = true;
    let simulateCrashAfterRename = false;

    const runner = new FakeRunner({
      'claude-main': [
        { sessionId: 'cm-exp-1', text: 'First committed reply' },
        { sessionId: 'cm-exp-1', text: 'Second committed reply' },
      ],
    });

    const engine = new ChatEngine({
      store,
      runner,
      inbox: new Inbox(store, { pollIntervalMs: 0 }),
      availability: new Availability(),
      profiles: CHAT_PROFILES,
      exportHooks: {
        beforeTempWrite: () => {
          if (failWrites) {
            const err = new Error('ENOSPC: no space left on device');
            (err as NodeJS.ErrnoException).code = 'ENOSPC';
            throw err;
          }
        },
        afterAtomicRename: () => {
          if (simulateCrashAfterRename) {
            throw new Error('Simulated crash after rename before cursor update');
          }
        },
      },
    });

    let threadId = '';
    try {
      const created = engine.createThread({
        title: 'Export Resilience Room',
        participants: ['claude-main'],
        mainModel: 'claude-main',
      });
      if (!created.ok) throw new Error('expected thread');
      threadId = created.thread.id;
      const transcriptPath = join(dataDir, 'chats', threadId, 'transcript.md');

      // 1. Export fails with ENOSPC -> SQLite messages and turn still commit cleanly, cursor stays 0
      const turn1 = await engine.sendMessage(threadId, {
        requestId: 'exp-1',
        text: 'User turn 1',
      });
      expect(turn1.status).toBe('completed');
      expect(store.listMessages({ threadId })).toHaveLength(2);
      expect(store.getChatThread(threadId)?.exportedUpToSeq ?? 0).toBe(0);
      expect(existsSync(transcriptPath)).toBe(false);

      // 2. Next turn renames file then crashes before cursor update -> file exists, cursor still < 4
      failWrites = false;
      simulateCrashAfterRename = true;
      const turn2 = await engine.sendMessage(threadId, {
        requestId: 'exp-2',
        text: 'User turn 2',
      });
      expect(turn2.status).toBe('completed');
      expect(store.listMessages({ threadId })).toHaveLength(4);
      expect(store.getChatThread(threadId)?.exportedUpToSeq ?? 0).toBe(0);
      expect(existsSync(transcriptPath)).toBe(true);
      expect(runner.calls).toHaveLength(2);

      // 3. Recovery rebuilds transcript cleanly, advances cursor to 4, and makes ZERO model calls
      simulateCrashAfterRename = false;
      await engine.recover();
      expect(runner.calls).toHaveLength(2);
      expect(store.getChatThread(threadId)?.exportedUpToSeq).toBe(4);

      const countOccurrences = (haystack: string, needle: string): number =>
        haystack.split(needle).length - 1;

      const content1 = readFileSync(transcriptPath, 'utf8');
      expect(countOccurrences(content1, 'User turn 1')).toBe(1);
      expect(countOccurrences(content1, 'First committed reply')).toBe(1);
      expect(countOccurrences(content1, 'User turn 2')).toBe(1);
      expect(countOccurrences(content1, 'Second committed reply')).toBe(1);

      // 4. Even if transcript.md is manually deleted while exportedUpToSeq === 4, recovery rebuilds it with 0 model calls
      unlinkSync(transcriptPath);
      await engine.recover();
      expect(runner.calls).toHaveLength(2);
      const content2 = readFileSync(transcriptPath, 'utf8');
      expect(content2).toBe(content1);
    } finally {
      await engine.close();
      store.close();
    }
  });

  it('recovers the frozen queue after shutdown with one committed member', async () => {
    const dataDir = makeTempDir('ensem-t24-crash-');
    const dbPath = join(dataDir, 'ensem.db');
    const store1 = openStore(dbPath, { daemonInstance: 'inst-crashed-1' });

    const memberBStarted = Promise.withResolvers<void>();
    const runner1 = new FakeRunner({
      'gemini-a': [{ sessionId: 's-ga', text: 'Member A analysis committed before crash' }],
      'gemini-b': [
        {
          error: 'aborted',
          onRun: async ({ signal }) => {
            memberBStarted.resolve();
            await new Promise<void>(resolve => signal!.addEventListener('abort', () => resolve(), { once: true }));
          },
        },
      ],
    });

    const engine1 = new ChatEngine({
      store: store1,
      runner: runner1,
      inbox: new Inbox(store1, { pollIntervalMs: 0 }),
      availability: new Availability(),
      profiles: CHAT_PROFILES,
    });

    let threadId = '';
    let turnId = '';
    try {
      const created = engine1.createThread({
        title: 'Crash Resume Room',
        participants: ['claude-main', 'gemini-a', 'gemini-b'],
        mainModel: 'claude-main',
      });
      if (!created.ok) throw new Error('expected thread');
      threadId = created.thread.id;

      // Unmentioned message freezes queue as ['gemini-a', 'gemini-b', 'claude-main'] (mainModel last!)
      const dispatched = engine1.dispatchMessage(threadId, {
        requestId: 'crash-turn-1',
        text: 'Propose database indexing strategy',
      });
      if (dispatched.status !== 'accepted') throw new Error('expected accepted');
      turnId = dispatched.turn.id;
      expect(dispatched.turn.queue).toEqual(['gemini-a', 'gemini-b', 'claude-main']);

      await memberBStarted.promise;
      await engine1.close();
      await expect(dispatched.completion).resolves.toMatchObject({ status: 'stopped' });

      // Member A (slot 0) committed: nextIndex === 1, turn is still 'running'
      const midTurn = store1.getChatTurn(turnId)!;
      expect(midTurn.status).toBe('running');
      expect(midTurn.nextIndex).toBe(1);
      expect(store1.listMessages({ threadId }).map((m) => m.sender)).toEqual(['user', 'gemini-a']);
    } finally {
      store1.close();
    }

    // Open fresh store with new daemonInstance (so inst-crashed-1 is recognized as dead!)
    const store2 = openStore(dbPath, { daemonInstance: 'inst-recovered-2' });
    store2.reconcileInvocations({ threadId });
    const runner2 = new FakeRunner({
      // Note: gemini-a has ZERO scripted steps here — calling gemini-a again would immediately throw!
      'gemini-b': [{ sessionId: 's-gb-recovered', text: 'Member B resumed reply' }],
      'claude-main': [{ sessionId: 's-cm-recovered', text: 'Main agent final synthesis' }],
    });
    const engine2 = new ChatEngine({
      store: store2,
      runner: runner2,
      inbox: new Inbox(store2, { pollIntervalMs: 0 }),
      availability: new Availability(),
      profiles: CHAT_PROFILES,
    });

    try {
      await engine2.recover();
      await engine2.waitForIdle();

      const recoveredTurn = store2.getChatTurn(turnId)!;
      expect(recoveredTurn.status).toBe('completed');
      expect(recoveredTurn.nextIndex).toBe(3);
      expect(runner2.calls.map((c) => c.profile.id)).toEqual(['gemini-b', 'claude-main']);

      const allMsgs = store2.listMessages({ threadId });
      expect(allMsgs.map((m) => ({ seq: m.seq, sender: m.sender, roleTag: m.roleTag }))).toEqual([
        { seq: 1, sender: 'user', roleTag: undefined },
        { seq: 2, sender: 'gemini-a', roleTag: undefined },
        { seq: 3, sender: 'gemini-b', roleTag: undefined },
        { seq: 4, sender: 'claude-main', roleTag: 'main' },
      ]);
    } finally {
      await engine2.close();
      store2.close();
    }
  });

  it('chats.stop and (turnId, nextIndex) slot CAS fence drop late same-process replies without writing ghost messages or corrupting the next turn', async () => {
    const dataDir = makeTempDir('ensem-t24-fence-');
    const store = openStore(join(dataDir, 'ensem.db'));

    const slot0Started = Promise.withResolvers<void>();
    const releaseLateSlot0 = Promise.withResolvers<void>();

    const runner = new FakeRunner({
      'gemini-a': [
        {
          sessionId: 'ga-late-sess',
          text: 'GHOST REPLY FROM STOPPED TURN 1',
          costUsd: 0.03,
          // Simulates a child callback that resolves AFTER stop() without honoring abort
          onRun: async () => {
            slot0Started.resolve();
            await releaseLateSlot0.promise;
          },
        },
        {
          sessionId: 'ga-turn2-sess',
          text: 'Valid reply for Turn 2',
          costUsd: 0.02,
        },
      ],
      'claude-main': [
        {
          sessionId: 'cm-turn2-sess',
          text: 'Valid synthesis for Turn 2',
        },
      ],
    });

    const addedMessages: ChatMessage[] = [];
    const updatedTurns: Array<ChatTurn | undefined> = [];
    const engine = new ChatEngine({
      store,
      runner,
      inbox: new Inbox(store, { pollIntervalMs: 0 }),
      availability: new Availability(),
      profiles: CHAT_PROFILES,
    });
    engine.onMessageAdded((ev) => addedMessages.push(ev.message));
    engine.onChatUpdated((ev) => updatedTurns.push(ev.turn));

    try {
      const created = engine.createThread({
        title: 'CAS Fence Room',
        participants: ['claude-main', 'gemini-a'],
        mainModel: 'claude-main',
      });
      if (!created.ok) throw new Error('expected thread');
      const tid = created.thread.id;

      // 1. Launch Turn 1 and wait until gemini-a is in flight at slot 0
      const turn1Dispatch = engine.dispatchMessage(tid, {
        requestId: 'fence-turn-1',
        text: 'Start first topic',
      });
      if (turn1Dispatch.status !== 'accepted') throw new Error('expected accepted');
      await slot0Started.promise;

      // 2. Stop Turn 1 explicitly by turnId
      const stopped = engine.stopTurn(tid, turn1Dispatch.turn.id);
      expect(stopped.stopped).toBe(true);
      expect(store.getChatTurn(turn1Dispatch.turn.id)?.status).toBe('stopped');

      // 3. Immediately start Turn 2 while Turn 1's late callback is STILL unresolved in the same process!
      const turn2Dispatch = engine.dispatchMessage(tid, {
        requestId: 'fence-turn-2',
        text: 'Switch to second topic immediately',
      });
      expect(turn2Dispatch.status).toBe('accepted');
      if (turn2Dispatch.status !== 'accepted') throw new Error('expected turn 2 accepted');

      // Stale stop call targeting Turn 1 MUST NOT stop Turn 2!
      const staleStop = engine.stopTurn(tid, turn1Dispatch.turn.id);
      expect(staleStop.stopped).toBe(false);
      expect(store.getChatTurn(turn2Dispatch.turn.id)?.status).not.toBe('stopped');

      // Now let Turn 1's late reply finish!
      releaseLateSlot0.resolve();
      const [out1, out2] = await Promise.all([turn1Dispatch.completion, turn2Dispatch.completion]);
      expect(out1.status).toBe('stopped');
      expect(out2.status).toBe('completed');

      // Verify ZERO ghost messages in DB or push stream, Turn 2 intact, and late call still billed!
      const msgs = store.listMessages({ threadId: tid });
      expect(msgs.map((m) => m.text)).toEqual([
        'Start first topic',
        'Switch to second topic immediately',
        'Valid reply for Turn 2',
        'Valid synthesis for Turn 2',
      ]);
      expect(addedMessages.some((m) => m.text.includes('GHOST'))).toBe(false);
      expect(store.getChatThread(tid)?.sessions['gemini-a']).toBe('ga-turn2-sess');
      // All 3 model invocations (1 late from Turn 1 + 2 from Turn 2) are accounted for in thread calls
      expect(store.listThreadCalls(tid)).toHaveLength(3);
    } finally {
      releaseLateSlot0.resolve();
      await engine.close();
      store.close();
    }
  });

  it('a message mentioning specific agents is answered by those agents only', async () => {
    const dataDir = makeTempDir('ensem-t24-mention-');
    const store = openStore(join(dataDir, 'ensem.db'));
    const runner = new FakeRunner({
      'gemini-b': [
        { sessionId: 'gb-1', text: 'Only Gemini B speaking' },
        { sessionId: 'gb-1', text: 'Gemini B second reply' },
      ],
      'claude-main': [{ sessionId: 'cm-1', text: 'Claude speaking when mentioned' }],
    });
    const engine = new ChatEngine({
      store,
      runner,
      inbox: new Inbox(store, { pollIntervalMs: 0 }),
      availability: new Availability(),
      profiles: CHAT_PROFILES,
    });

    try {
      const created = engine.createThread({
        title: 'Mention Room',
        participants: ['claude-main', 'gemini-a', 'gemini-b'],
        mainModel: 'claude-main',
      });
      if (!created.ok) throw new Error('expected thread');
      const tid = created.thread.id;

      // Single @mention (note: email foo@gemini-a.com must NOT count as mentioning gemini-a!)
      const res1 = await engine.sendMessage(tid, {
        requestId: 'm-1',
        text: 'Contact dev@gemini-a.com or ask @gemini-b to review',
      });
      expect(res1.status).toBe('completed');
      if (res1.status !== 'completed') throw new Error('expected completed');
      expect(res1.turn.queue).toEqual(['gemini-b']);
      expect(runner.calls.map((c) => c.profile.id)).toEqual(['gemini-b']);

      // Multiple @mentions preserve mention order without duplicates
      const res2 = await engine.sendMessage(tid, {
        requestId: 'm-2',
        text: 'Please compare @gemini-b with @claude-main (@gemini-b first)',
      });
      expect(res2.status).toBe('completed');
      if (res2.status !== 'completed') throw new Error('expected completed');
      expect(res2.turn.queue).toEqual(['gemini-b', 'claude-main']);
      expect(runner.calls.map((c) => c.profile.id)).toEqual([
        'gemini-b',
        'gemini-b',
        'claude-main',
      ]);
    } finally {
      await engine.close();
      store.close();
    }
  });

  it('resumes each agent sessionId with incremental messages, records resume input scale, and bounds fallback transcript backfill by length budget preserving confirmedDecisions and summaryUpToSeq', async () => {
    const dataDir = makeTempDir('ensem-t24-resume-');
    const store = openStore(join(dataDir, 'ensem.db'));
    const promptsByCall: Array<{
      modelId: string;
      resumeSessionId: string | undefined;
      prompt: string;
    }> = [];

    const recordPrompt = (req: { profile: { id: string }; resumeSessionId?: string; prompt: string }) => {
      promptsByCall.push({
        modelId: req.profile.id,
        resumeSessionId: req.resumeSessionId,
        prompt: req.prompt,
      });
    };

    const runner = new FakeRunner({
      'gemini-a': [
        {
          sessionId: 'ga-sess-1',
          text: 'Gemini turn 1 idea: modular SQLite store',
          onRun: recordPrompt,
        },
        {
          sessionId: 'ga-sess-1',
          text: 'Gemini turn 2 incremental follow-up',
          onRun: recordPrompt,
        },
        // Turn 3: simulate expired CLI session file on resume -> triggers automatic bounded backfill rebuild!
        {
          error: 'failed',
          text: 'Session ga-sess-1 not found on disk',
          onRun: recordPrompt,
        },
        {
          sessionId: 'ga-sess-rebuilt',
          text: 'Gemini turn 3 recovered via bounded backfill',
          onRun: recordPrompt,
        },
      ],
      'claude-main': [
        {
          sessionId: 'cm-sess-1',
          text: 'Claude turn 1 synthesis: agreed on SQLite WAL',
          onRun: recordPrompt,
        },
        {
          sessionId: 'cm-sess-1',
          text: 'Claude turn 2 incremental synthesis: added FTS index detail ' + 'x'.repeat(260),
          onRun: recordPrompt,
        },
        {
          sessionId: 'cm-sess-1',
          text: 'Claude turn 3 synthesis',
          onRun: recordPrompt,
        },
      ],
      'gemini-b': [
        {
          sessionId: 'gb-fresh',
          text: 'Newly joined Gemini B caught up via bounded backfill',
          onRun: recordPrompt,
        },
      ],
    });

    const maxBackfillChars = 1_100;
    const engine = new ChatEngine({
      store,
      runner,
      inbox: new Inbox(store, { pollIntervalMs: 0 }),
      availability: new Availability(),
      profiles: CHAT_PROFILES,
      maxBackfillChars,
    });

    try {
      const created = engine.createThread({
        title: 'Incremental & Backfill Room',
        participants: ['claude-main', 'gemini-a'],
        mainModel: 'claude-main',
      });
      if (!created.ok) throw new Error('expected thread');
      const tid = created.thread.id;

      // Turn 1: fresh sessions established (seq 1: user, seq 2: gemini-a, seq 3: claude-main)
      const t1 = await engine.sendMessage(tid, {
        requestId: 'r-1',
        text: 'UNIQUE_TURN_ONE_MARKER: Use built-in node:sqlite only',
      });
      expect(t1.status).toBe('completed');

      // Record a user-confirmed decision anchored to user message seq=1
      const decUpdate = engine.updateThread(tid, {
        confirmedDecisions: [
          {
            question: 'Which SQLite driver?',
            answer: 'Built-in node:sqlite only (never better-sqlite3)',
            userMessageSeq: 1,
          },
        ],
      });
      expect(decUpdate.ok).toBe(true);

      // Turn 2: both agents resume their sessionId with incremental messages ONLY!
      // For gemini-a (lastSeenSeq=2), incremental slice has seq 3 (claude-main) + seq 4 (new user msg), NOT seq 1!
      const t2 = await engine.sendMessage(tid, {
        requestId: 'r-2',
        text: 'Turn two question: how should we index messages? ' + 'y'.repeat(260),
      });
      expect(t2.status).toBe('completed');

      const geminiTurn2Call = promptsByCall[2]!;
      expect(geminiTurn2Call.modelId).toBe('gemini-a');
      expect(geminiTurn2Call.resumeSessionId).toBe('ga-sess-1');
      expect(geminiTurn2Call.prompt).not.toContain('UNIQUE_TURN_ONE_MARKER');
      expect(geminiTurn2Call.prompt).toContain('Claude turn 1 synthesis');
      expect(geminiTurn2Call.prompt).toContain('Turn two question');

      // Verify resume input scale telemetry recorded on CallAttempt
      const callsAfterT2 = store.listThreadCalls(tid);
      const gaT2Record = callsAfterT2.find((c) => c.modelId === 'gemini-a' && c.sessionId === 'ga-sess-1' && c.id !== callsAfterT2[0]?.id);
      const gaAttempt = gaT2Record?.attempts?.[0];
      expect(gaAttempt?.resumedSession).toBe(true);
      expect(gaAttempt?.incrementalChars).toBeGreaterThan(0);
      expect(gaAttempt?.cumulativeHistoryChars).toBeGreaterThan(gaAttempt?.incrementalChars ?? 0);
      expect(gaAttempt?.promptChars).toBe(geminiTurn2Call.prompt.length);

      // Add gemini-b (new member with no session) and run Turn 3 where gemini-a's old session fails & rebuilds
      const addedMember = engine.updateThread(tid, {
        participants: ['claude-main', 'gemini-a', 'gemini-b'],
      });
      expect(addedMember.ok).toBe(true);

      const t3 = await engine.sendMessage(tid, {
        requestId: 'r-3',
        text: 'Turn three: finalize schema details ' + 'z'.repeat(220),
      });
      expect(t3.status).toBe('completed');

      // Check gemini-a fallback rebuild prompt & gemini-b fresh backfill prompt:
      // Both must be bounded <= maxBackfillChars and preserve confirmedDecisions!
      const gaRebuild = promptsByCall.find(
        (c) => c.modelId === 'gemini-a' && c.resumeSessionId === undefined && c !== promptsByCall[0],
      );
      const gbFresh = promptsByCall.find((c) => c.modelId === 'gemini-b');
      expect(gaRebuild).toBeDefined();
      expect(gbFresh).toBeDefined();
      expect(gaRebuild!.prompt.length).toBeLessThanOrEqual(maxBackfillChars);
      expect(gbFresh!.prompt.length).toBeLessThanOrEqual(maxBackfillChars);
      expect(gaRebuild!.prompt).toContain('Built-in node:sqlite only');
      expect(gbFresh!.prompt).toContain('Built-in node:sqlite only');

      const finalThread = store.getChatThread(tid)!;
      expect(finalThread.sessions['gemini-a']).toBe('ga-sess-rebuilt');
      expect(finalThread.sessions['gemini-b']).toBe('gb-fresh');
    } finally {
      await engine.close();
      store.close();
    }
  });

  it('enforces mandatory user-message seq or answered inboxItemId provenance in confirmedDecisions and formats rolling summary into confirmed constraints, rejected options, and open questions without promoting unapproved peer proposals', async () => {
    const dataDir = makeTempDir('ensem-t24-prov-');
    const store = openStore(join(dataDir, 'ensem.db'));
    const inbox = new Inbox(store, { pollIntervalMs: 0 });
    const runner = new FakeRunner({
      'gemini-a': [
        {
          sessionId: 'ga-p1',
          text: 'UNAPPROVED_PEER_PROPOSAL: We should switch everything to GraphQL and MongoDB! ' + 'p'.repeat(240),
        },
        {
          sessionId: 'ga-p1',
          text: 'Follow-up peer thought: what about dark mode palette?',
        },
      ],
      'claude-main': [
        {
          sessionId: 'cm-p1',
          text: 'Let us wait for user confirmation before adopting GraphQL/MongoDB. ' + 'c'.repeat(240),
        },
        {
          sessionId: 'cm-p1',
          text: 'Understood, keeping REST + SQLite.',
        },
      ],
      'gemini-b': [
        {
          sessionId: 'gb-p1',
          text: 'Joined and read structured summary.',
        },
      ],
    });

    const engine = new ChatEngine({
      store,
      runner,
      inbox,
      availability: new Availability(),
      profiles: CHAT_PROFILES,
      maxBackfillChars: 950,
    });

    try {
      const created = engine.createThread({
        title: 'Provenance Guard Room',
        participants: ['claude-main', 'gemini-a'],
        mainModel: 'claude-main',
      });
      if (!created.ok) throw new Error('expected thread');
      const tid = created.thread.id;

      // Turn 1: seq 1 = user, seq 2 = gemini-a (unapproved GraphQL/MongoDB proposal!), seq 3 = claude-main
      await engine.sendMessage(tid, {
        requestId: 'prov-1',
        text: 'We must keep zero external native addons.',
      });

      // Turn 2: seq 4 = user explicitly rejecting GraphQL, seq 5 = gemini-a, seq 6 = claude-main
      await engine.sendMessage(tid, {
        requestId: 'prov-2',
        text: '否决方案：不使用 GraphQL 和 MongoDB，保持轻量 JSON-RPC。',
      });

      // 1. Rejects decision pointing to an AGENT message seq (seq=2 is sender='gemini-a'!)
      expect(() =>
        store.updateChatThread(tid, {
          confirmedDecisions: [
            {
              question: 'API protocol',
              answer: 'Use GraphQL and MongoDB',
              userMessageSeq: 2,
            },
          ],
        }),
      ).toThrow(ChatDecisionProvenanceError);

      // 2. Rejects decision pointing to non-existent userMessageSeq
      expect(() =>
        store.updateChatThread(tid, {
          confirmedDecisions: [
            {
              question: 'API protocol',
              answer: 'Invented seq',
              userMessageSeq: 999,
            },
          ],
        }),
      ).toThrow(ChatDecisionProvenanceError);

      // 3. Rejects decision pointing to a PENDING (unanswered) inbox item or another thread's inbox item
      const pendingQuestion = inbox.createQuestion({
        threadId: tid,
        from: 'claude-main',
        text: 'Should we support custom port?',
      });
      expect(() =>
        store.updateChatThread(tid, {
          confirmedDecisions: [
            {
              question: 'Custom port?',
              answer: 'Yes, port 0 fallback',
              inboxItemId: pendingQuestion.id,
            },
          ],
        }),
      ).toThrow(ChatDecisionProvenanceError);

      const otherThread = store.insertChatThread({
        title: 'Other',
        participants: ['claude-main'],
        mainModel: 'claude-main',
      });
      const otherInbox = inbox.createQuestion({
        threadId: otherThread.id,
        from: 'claude-main',
        text: 'Other thread question?',
      });
      inbox.answer(otherInbox.id, 'Other answer');
      expect(() =>
        store.updateChatThread(tid, {
          confirmedDecisions: [
            {
              question: 'Cross-thread leak?',
              answer: 'Other answer',
              inboxItemId: otherInbox.id,
            },
          ],
        }),
      ).toThrow(ChatDecisionProvenanceError);

      // 4. Accepts valid provenance: userMessageSeq=1 (sender='user') AND answered inboxItemId on THIS thread!
      inbox.answer(pendingQuestion.id, 'Yes, allow port 0 auto-bind');
      const savedThread = store.updateChatThread(tid, {
        confirmedDecisions: [
          {
            question: 'Native addons policy',
            answer: 'Zero external native addons',
            userMessageSeq: 1,
          },
          {
            question: 'Custom port?',
            answer: 'Yes, allow port 0 auto-bind',
            inboxItemId: pendingQuestion.id,
          },
        ],
      });
      expect(savedThread.confirmedDecisions).toHaveLength(2);

      // 5. Verify fresh member backfill under tight maxBackfillChars keeps confirmedDecisions isolated from unapproved peer proposals
      let gbPrompt = '';
      runner.enqueue('gemini-b', {
        sessionId: 'gb-p2',
        text: 'Joined and read bounded backfill.',
        onRun: (req) => {
          gbPrompt = req.prompt;
        },
      });
      engine.updateThread(tid, {
        participants: ['claude-main', 'gemini-a', 'gemini-b'],
      });
      // Replace gemini-b's first queued item by consuming or checking captured prompt via sendMessage
      const capturedPrompts: string[] = [];
      const checkEngine = new ChatEngine({
        store,
        runner: new FakeRunner({
          'gemini-b': [
            {
              sessionId: 'gb-p1',
              text: 'Joined cleanly.',
              onRun: (req) => {
                capturedPrompts.push(req.prompt);
              },
            },
          ],
        }),
        inbox,
        availability: new Availability(),
        profiles: CHAT_PROFILES,
        maxBackfillChars: 950,
      });
      try {
        const t3 = await checkEngine.sendMessage(tid, {
          requestId: 'prov-3',
          text: '@gemini-b summarize open items',
        });
        expect(t3.status).toBe('completed');
      } finally {
        await checkEngine.close();
      }
      void gbPrompt;

      const backfillPrompt = capturedPrompts[0] ?? '';
      expect(backfillPrompt.length).toBeLessThanOrEqual(950);
      const confirmedIdx = backfillPrompt.indexOf('[Confirmed User Decisions]');
      const recentIdx = backfillPrompt.indexOf('[Recent Messages]');
      expect(confirmedIdx).toBeGreaterThanOrEqual(0);
      expect(recentIdx).toBeGreaterThan(confirmedIdx);

      const confirmedSection = backfillPrompt.slice(confirmedIdx, recentIdx);
      expect(confirmedSection).toContain('Zero external native addons');
      expect(confirmedSection).toContain('Yes, allow port 0 auto-bind');
      expect(confirmedSection).not.toContain('UNAPPROVED_PEER_PROPOSAL');
      expect(confirmedSection).not.toContain('switch everything to GraphQL');
    } finally {
      await engine.close();
      inbox.close();
      store.close();
    }
  });

  it('reuses the same engine for project-scoped chat ({ projectId }) and escalates/resumes on thread budget exhaustion', async () => {
    const dataDir = makeTempDir('ensem-t24-projchat-');
    const projDir = makeTempDir('ensem-t24-projdir-');
    writeFileSync(join(projDir, 'README.md'), '# Project Chat\n');
    const store = openStore(join(dataDir, 'ensem.db'));
    const inbox = new Inbox(store, { pollIntervalMs: 0 });
    const runner = new FakeRunner({
      'gemini-a': [{ sessionId: 'ga-pc-1', text: 'Peer thought within budget 1' }],
      'claude-main': [{ sessionId: 'cm-pc-1', text: 'Main synthesis after budget top-up' }],
    });

    const engine = new ChatEngine({
      store,
      runner,
      inbox,
      availability: new Availability(),
      profiles: CHAT_PROFILES,
    });

    try {
      const proj = store.insertProject({
        id: 'proj-chat-1',
        name: 'ProjChat',
        dir: projDir,
        status: 'active',
        allowedModels: ['claude-main', 'gemini-a'],
        mainModel: 'claude-main',
        config: { callBudget: 10 },
      });

      expect(engine.createThread({
        projectId: proj.id, participants: ['claude-main', 'codex-code'], mainModel: 'claude-main',
        strictNoToolsOnly: false,
      })).toMatchObject({ ok: false, reason: 'invalid_models' });

      // Open/get project-scoped chat with thread callBudget=1
      const opened = engine.getOrCreateProjectThread(proj.id, { callBudget: 1 });
      expect(opened.ok).toBe(true);
      if (!opened.ok) throw new Error('expected project thread');
      expect(opened.thread.projectId).toBe(proj.id);

      // Send unmentioned message (2 members needed, budget=1 -> halts after gemini-a and emits thread budget escalation!)
      const partial = await engine.sendMessage(opened.thread.id, {
        requestId: 'pc-1',
        text: 'Discuss project architecture',
      });
      expect(partial.status).toBe('budget_exhausted');
      expect(store.countProjectBudgetUsage(proj.id)).toBe(0); // Project execution budget untouched!
      expect(store.countBudgetUsage({ threadId: opened.thread.id })).toBe(1);

      const pendingItems = inbox.list({ threadId: opened.thread.id }, 'pending');
      expect(pendingItems).toHaveLength(1);
      expect(pendingItems[0]?.reason).toBe('budget');

      // A rejected send must leave the answer available for the suspended turn.
      inbox.answer(pendingItems[0]!.id, '+2');
      expect(engine.dispatchMessage(opened.thread.id, { text: 'unrelated message' })).toMatchObject({ status: 'busy' });
      expect(engine.dispatchMessage(opened.thread.id, { requestId: 'pc-1', text: 'different request' }))
        .toMatchObject({ status: 'request_id_conflict' });
      expect(store.claimChatTurn(opened.thread.id, { requestId: 'invalid', text: 'stale roster', queue: ['removed'] }))
        .toMatchObject({ status: 'invalid_queue' });
      expect(store.getInboxItem(pendingItems[0]!.id)?.consumedAt).toBeUndefined();
      expect(store.getChatThread(opened.thread.id)?.callBudget).toBe(1);

      // Resume the remaining slot (claude-main) without re-calling gemini-a.
      const resumed = await engine.resumeThreadAfterBudget(opened.thread.id, pendingItems[0]!.id);
      expect(resumed.status).toBe('completed');
      expect(store.getChatThread(opened.thread.id)?.callBudget).toBe(3);
      expect(store.listMessages({ threadId: opened.thread.id }).map((m) => m.sender)).toEqual([
        'user',
        'gemini-a',
        'claude-main',
      ]);
    } finally {
      await engine.close();
      inbox.close();
      store.close();
    }
  });
});
