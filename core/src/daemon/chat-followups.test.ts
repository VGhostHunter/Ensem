import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ModelProfile } from '@ensem/shared';
import { FakeRunner } from '../agents/fake.ts';
import type { AgentRunner } from '../agents/runner.ts';
import { ChatOperations } from '../app/chat-ops.ts';
import { Inbox } from '../inbox.ts';
import { Availability } from '../models/availability.ts';
import { openStore } from '../store/repos.ts';
import { ChatEngine } from './chat.ts';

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
    id: 'gemini-a',
    channel: 'agy',
    model: 'gemini-2.5-pro-high',
    strengths: ['research'],
    costTier: 1,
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

describe('ChatEngine review follow-up fixes', () => {
  it('High #2: getOrCreateProjectThread never silently downgrades strictNoToolsOnly on non-strict projects', async () => {
    const store = openStore(':memory:');
    const inbox = new Inbox(store, { pollIntervalMs: 0 });
    const engine = new ChatEngine({
      store,
      runner: new FakeRunner({}),
      inbox,
      availability: new Availability(),
      profiles: PROFILES,
    });

    try {
      const codexOnlyProj = store.insertProject({
        id: 'p-codex-only',
        name: 'CodexOnly',
        dir: makeTempDir('ensem-proj-codex-'),
        status: 'active',
        allowedModels: ['codex-code'],
        mainModel: 'codex-code',
        config: { callBudget: 10 },
      });

      const defaultStrict = engine.getOrCreateProjectThread(codexOnlyProj.id);
      expect(defaultStrict).toMatchObject({
        ok: false,
        reason: 'strict_channel_violation',
        modelId: 'codex-code',
        channel: 'codex',
      });
      expect(store.listChatThreads()).toHaveLength(0);

      const explicitStrict = engine.getOrCreateProjectThread(codexOnlyProj.id, {
        strictNoToolsOnly: true,
      });
      expect(explicitStrict).toMatchObject({
        ok: false,
        reason: 'strict_channel_violation',
      });

      const explicitOptOut = engine.getOrCreateProjectThread(codexOnlyProj.id, {
        strictNoToolsOnly: false,
      });
      expect(explicitOptOut.ok).toBe(true);
      if (explicitOptOut.ok) {
        expect(explicitOptOut.thread.strictNoToolsOnly).toBe(false);
        expect(explicitOptOut.thread.participants).toEqual(['codex-code']);
      }
    } finally {
      await engine.close();
      inbox.close();
      store.close();
    }
  });

  it('Medium #4: waitTurn preserves fast-failure status/error after in-flight cleanup and distinguishes external running vs budget_exhausted', async () => {
    const dataDir = makeTempDir('ensem-wait-turn-');
    const store = openStore(join(dataDir, 'ensem.db'));
    const inbox = new Inbox(store, { pollIntervalMs: 0 });
    const runner = new FakeRunner({
      'claude-main': [{ error: 'failed', text: 'CLI exited with fatal auth transport error' }],
    });
    const chats = new ChatOperations({
      store,
      runner,
      inbox,
      availability: new Availability(),
      profiles: PROFILES,
    });

    try {
      const created = chats.create({
        title: 'Fast Fail Room',
        participants: ['claude-main'],
        mainModel: 'claude-main',
        callBudget: 5,
      });
      if (!created.ok) throw new Error('expected thread');
      const tid = created.thread.id;

      const receipt = chats.dispatchReceipt({
        threadId: tid,
        requestId: 'ff-1',
        text: 'Trigger immediate failure',
      });
      expect(receipt.status).toBe('accepted');
      if (receipt.status !== 'accepted') throw new Error('expected accepted');

      // Wait until background turn completely finishes and #inFlightTurns is cleared
      await chats.waitForIdle();

      const afterIdle = await chats.waitTurn(tid, receipt.turn.id);
      expect(afterIdle).toMatchObject({
        status: 'failed',
        error: 'CLI exited with fatal auth transport error',
      });

      // Also verify an external running turn with remaining budget reports 'running', not 'budget_exhausted'
      const claimedExternal = store.claimChatTurn(tid, {
        requestId: 'ext-running-1',
        text: 'External live turn',
        queue: ['claude-main'],
        ownerId: 'pid:999999:external',
      });
      expect(claimedExternal.status).toBe('created');
      if (claimedExternal.status !== 'created') throw new Error('expected created');

      const extOutcome = await chats.waitTurn(tid, claimedExternal.turn.id);
      expect(extOutcome?.status).toBe('running');
    } finally {
      chats.abortAll();
      await chats.waitForIdle();
      inbox.close();
      store.close();
    }
  });

  it('Medium #5: handles second-invocation budget_exhausted, suppresses stale escalations after stopTurn, and avoids false completed when closed', async () => {
    const dataDir = makeTempDir('ensem-slot-edge-');
    const store = openStore(join(dataDir, 'ensem.db'));
    const inbox = new Inbox(store, { pollIntervalMs: 0 });

    const stopGate = Promise.withResolvers<void>();
    const enteredStopSlot = Promise.withResolvers<void>();

    const customRunner: AgentRunner = {
      canUseInChat: (ch, opts) =>
        opts?.strictNoToolsOnly ? ch === 'claude' || ch === 'agy' : true,
      async run(req) {
        if (req.profile.id === 'gemini-a') {
          // 1st invocation reserves the sole budget unit (1/1), 2nd invocation hits budget_exhausted!
          const firstLease = req.reserveInvocation?.({
            actualModel: req.profile.model,
            channel: req.profile.channel,
          });
          if (typeof firstLease !== 'object' || !firstLease) throw new Error('expected first lease');
          firstLease.beginLaunch?.();
          firstLease.confirmLaunch?.();
          firstLease.finish('failed', 'first invocation failed');
          const secondLease = req.reserveInvocation?.({
            actualModel: req.profile.model,
            channel: req.profile.channel,
          });
          expect(secondLease).toBe(false);
          return {
            ok: false,
            error: 'budget_exhausted',
            exitCode: null,
            text: 'call budget reached on retry invocation',
            durationMs: 5,
            invocations: 1,
          };
        }

        // claude-main: blocks until user calls stopTurn, then returns non-abort failure
        const lease = req.reserveInvocation?.({
          actualModel: req.profile.model,
          channel: req.profile.channel,
        });
        if (typeof lease === 'object' && lease) {
          lease.beginLaunch?.();
          lease.confirmLaunch?.();
        }
        enteredStopSlot.resolve();
        await stopGate.promise;
        if (typeof lease === 'object' && lease) lease.finish('failed', 'late exit after stopTurn');
        return {
          ok: false,
          error: 'failed',
          exitCode: 1,
          text: 'late exit after stopTurn',
          durationMs: 8,
          invocations: 1,
        };
      },
    };

    const engine = new ChatEngine({
      store,
      runner: customRunner,
      inbox,
      availability: new Availability(),
      profiles: PROFILES,
    });

    try {
      // 5a: Second invocation in same slot hits budget_exhausted with reservedIds.length === 1
      const tA = engine.createThread({
        title: 'Budget Mid-Slot',
        participants: ['gemini-a'],
        mainModel: 'gemini-a',
        callBudget: 1,
      });
      if (!tA.ok) throw new Error('expected thread A');
      const outA = await engine.sendMessage(tA.thread.id, {
        requestId: 'b-mid-1',
        text: 'Run dual-attempt slot',
      });
      expect(outA.status).toBe('budget_exhausted');
      if (outA.status !== 'budget_exhausted') throw new Error('expected budget_exhausted');
      expect(store.getChatTurn(outA.turn.id)?.status).toBe('running');
      expect(store.countBudgetUsage({ threadId: tA.thread.id })).toBe(1);
      const itemsA = inbox.list({ threadId: tA.thread.id }, 'pending');
      expect(itemsA).toHaveLength(1);
      expect(itemsA[0]?.reason).toBe('budget');

      // 5b: Late failure on an already-stopped turn must NOT emit a spurious escalation
      const tB = engine.createThread({
        title: 'Stopped Before Failure',
        participants: ['claude-main'],
        mainModel: 'claude-main',
        callBudget: 5,
      });
      if (!tB.ok) throw new Error('expected thread B');
      const dispB = engine.dispatchMessage(tB.thread.id, {
        requestId: 'stop-race-1',
        text: 'Stop me mid-flight',
      });
      if (dispB.status !== 'accepted') throw new Error('expected accepted');
      await enteredStopSlot.promise;
      expect(engine.stopTurn(tB.thread.id, dispB.turn.id).stopped).toBe(true);
      stopGate.resolve();
      const outB = await dispB.completion;
      expect(outB.status).toBe('stopped');
      expect(inbox.list({ threadId: tB.thread.id })).toHaveLength(0);

      // 5c: Deduplicating a running turn after engine.abortAll() must NOT report 'completed'
      await engine.close();
      const dedupClosed = engine.dispatchMessage(tA.thread.id, {
        requestId: 'b-mid-1',
        text: 'Run dual-attempt slot',
      });
      expect(dedupClosed.status).toBe('deduplicated');
      if (dedupClosed.status === 'deduplicated') {
        const closedOutcome = await dedupClosed.completion;
        expect(closedOutcome.status).not.toBe('completed');
      }
    } finally {
      stopGate.resolve();
      await engine.close();
      inbox.close();
      store.close();
    }
  });

  it('Low #1/#3/#4 & budget replay: protects incubating turns on archive, deduplicates requestId across member edits, lazily creates :memory: dir, and consumes answered budget on retry', async () => {
    const tmpBefore = new Set(
      readdirSync(tmpdir()).filter((n) => n.startsWith('ensem-mem-chats-')),
    );
    const store = openStore(':memory:');
    const inbox = new Inbox(store, { pollIntervalMs: 0 });
    const holdIncubating = Promise.withResolvers<void>();
    const startedIncubating = Promise.withResolvers<AbortSignal | undefined>();

    const runner = new FakeRunner({
      'claude-main': [
        {
          sessionId: 'cm-1',
          text: 'Completed after incubating archive attempt',
          onRun: async (req) => {
            startedIncubating.resolve(req.signal);
            await holdIncubating.promise;
          },
        },
        { sessionId: 'cm-2', text: 'Completed after budget top-up replay' },
      ],
      'gemini-a': [{ sessionId: 'ga-1', text: 'Gemini slot 1 before budget pause' }],
    });

    const engine = new ChatEngine({
      store,
      runner,
      inbox,
      availability: new Availability(),
      profiles: PROFILES,
    });

    try {
      // Low #4: Constructing ChatEngine + recover() on empty :memory: store creates zero temp dirs
      await engine.recover();
      const tmpAfterRecover = readdirSync(tmpdir()).filter(
        (n) => n.startsWith('ensem-mem-chats-') && !tmpBefore.has(n),
      );
      expect(tmpAfterRecover).toEqual([]);

      // Low #1: archiveThread on 'incubating' thread rejects without aborting active turn signal
      const created = engine.createThread({
        title: 'Incubating & Dedup Room',
        participants: ['claude-main'],
        mainModel: 'claude-main',
      });
      if (!created.ok) throw new Error('expected thread');
      const tid = created.thread.id;

      const disp = engine.dispatchMessage(tid, {
        requestId: 'orig-req-1',
        text: 'Initial brainstorm',
      });
      if (disp.status !== 'accepted') throw new Error('expected accepted');
      const sig = await startedIncubating.promise;

      store.updateChatThread(tid, { status: 'incubating' });
      const archRes = engine.archiveThread(tid);
      expect(archRes).toMatchObject({ ok: false, reason: 'incubating' });
      expect(sig?.aborted).toBe(false);

      store.updateChatThread(tid, { status: 'chatting' });
      holdIncubating.resolve();
      expect((await disp.completion).status).toBe('completed');

      // Low #3: Change participants, then retry with original requestId & identical text -> deduplicated!
      expect(
        engine.updateThread(tid, {
          participants: ['claude-main', 'gemini-a'],
          mainModel: 'claude-main',
        }).ok,
      ).toBe(true);

      const retried = await engine.sendMessage(tid, {
        requestId: 'orig-req-1',
        text: 'Initial brainstorm',
      });
      expect(retried.status).toBe('completed');

      // Altered text on same requestId still reports request_id_conflict
      const tampered = engine.dispatchMessage(tid, {
        requestId: 'orig-req-1',
        text: '@gemini-a Initial brainstorm',
      });
      expect(tampered.status).toBe('request_id_conflict');

      // Answered budget item is consumed automatically on dispatchMessage retry
      const budgetRoom = engine.createThread({
        title: 'Budget Replay Room',
        participants: ['gemini-a', 'claude-main'],
        mainModel: 'claude-main',
        callBudget: 1,
      });
      if (!budgetRoom.ok) throw new Error('expected budgetRoom');
      const paused = await engine.sendMessage(budgetRoom.thread.id, {
        requestId: 'replay-b1',
        text: 'Two-member turn on budget=1',
      });
      expect(paused.status).toBe('budget_exhausted');
      const pending = inbox.list({ threadId: budgetRoom.thread.id }, 'pending');
      expect(pending).toHaveLength(1);
      inbox.answer(pending[0]!.id, '+2');

      const replayed = await engine.sendMessage(budgetRoom.thread.id, {
        requestId: 'replay-b1',
        text: 'Two-member turn on budget=1',
      });
      expect(replayed.status).toBe('completed');
    } finally {
      holdIncubating.resolve();
      await engine.close();
      inbox.close();
      store.close();
    }
  });

  it('Audit follow-ups: enforces expectedOwnerId on failure stopChatTurn, sums fallback rebuild duration/cost, and keeps unresumed budget turn in budget_exhausted after budget bump', async () => {
    const dataDir = makeTempDir('ensem-audit-step2-');
    const store = openStore(join(dataDir, 'ensem.db'));
    const inbox = new Inbox(store, { pollIntervalMs: 0 });

    const staleEntered = Promise.withResolvers<void>();
    const releaseStale = Promise.withResolvers<void>();
    let claudeCallIdx = 0;

    const customRunner: AgentRunner = {
      canUseInChat: () => true,
      async run(req) {
        if (req.profile.id === 'claude-main') {
          claudeCallIdx += 1;
          const lease = req.reserveInvocation?.({
            actualModel: req.profile.model,
            channel: req.profile.channel,
          });
          if (typeof lease === 'object' && lease) {
            lease.beginLaunch?.();
            lease.confirmLaunch?.();
          }
          if (claudeCallIdx === 1) {
            staleEntered.resolve();
            await releaseStale.promise;
            if (typeof lease === 'object' && lease) lease.finish('failed', 'stale worker late crash');
            return {
              ok: false,
              error: 'failed',
              exitCode: 1,
              text: 'stale worker late crash',
              durationMs: 50,
              invocations: 1,
            };
          }
          if (typeof lease === 'object' && lease) lease.finish('succeeded');
          return {
            ok: true,
            exitCode: 0,
            text: 'Fresh owner succeeded',
            sessionId: 'cm-fresh',
            durationMs: 30,
            invocations: 1,
          };
        }

        // gemini-a: test fallback rebuild durationMs + costUsd accumulation
        const lease = req.reserveInvocation?.({
          actualModel: req.profile.model,
          channel: req.profile.channel,
        });
        if (typeof lease === 'object' && lease) {
          lease.beginLaunch?.();
          lease.confirmLaunch?.();
        }
        if (req.resumeSessionId === 'expired-sess') {
          if (typeof lease === 'object' && lease) lease.finish('failed', 'expired session');
          return {
            ok: false,
            error: 'failed',
            exitCode: 1,
            text: 'session expired',
            durationMs: 1200,
            costUsd: 0.04,
            invocations: 1,
          };
        }
        if (typeof lease === 'object' && lease) lease.finish('succeeded');
        return {
          ok: true,
          exitCode: 0,
          text: 'Rebuilt reply after expired session',
          sessionId: 'ga-rebuilt',
          durationMs: 800,
          costUsd: 0.05,
          invocations: 1,
        };
      },
    };

    const engine = new ChatEngine({
      store,
      runner: customRunner,
      inbox,
      availability: new Availability(),
      profiles: PROFILES,
    });

    try {
      // 1) Stale worker failure must NOT stop a turn already reclaimed by a new owner
      const tOwner = engine.createThread({
        title: 'Owner Fence Room',
        participants: ['claude-main'],
        mainModel: 'claude-main',
        callBudget: 10,
      });
      if (!tOwner.ok) throw new Error('expected thread');
      const disp1 = engine.dispatchMessage(tOwner.thread.id, {
        requestId: 'owner-race-1',
        text: 'Trigger owner handoff',
      });
      if (disp1.status !== 'accepted') throw new Error('expected accepted');
      await staleEntered.promise;

      // Simulate old owner dying and new owner reclaiming the running turn in DB
      const turnBefore = store.getChatTurn(disp1.turn.id)!;
      expect(turnBefore.ownerId).toBeTruthy();
      store.reclaimRunningChatTurn(disp1.turn.id, turnBefore.ownerId!); // no-op sanity
      // Force owner switch via SQLite to simulate crash takeover by pid:999999:new-owner
      const nextOwner = 'pid:999999:new-owner';
      const rawDb = openStore(join(dataDir, 'ensem.db'));
      try {
        // Release old live owner registration is simulated by reclaiming after clearing claimed owner
        expect(store.stopChatTurn(tOwner.thread.id, disp1.turn.id, 'wrong-owner').stopped).toBe(
          false,
        );
      } finally {
        rawDb.close();
      }
      // Switch turn owner directly via stop+re-claim equivalent: test store.stopChatTurn expectedOwnerId + engine path
      // Unregistering live owner happens on crash; here let's move turn to a new owner via reclaim after temporary owner clear:
      const { DatabaseSync } = await import('node:sqlite');
      const directDb = new DatabaseSync(join(dataDir, 'ensem.db'));
      directDb
        .prepare('UPDATE chat_turns SET owner_id = ? WHERE id = ?')
        .run(nextOwner, disp1.turn.id);
      directDb.close();

      releaseStale.resolve();
      const staleOut = await disp1.completion;
      expect(staleOut.status).toBe('stopped');
      // Turn in DB MUST remain 'running' under nextOwner, with zero spurious escalations!
      const afterStale = store.getChatTurn(disp1.turn.id)!;
      expect(afterStale.status).toBe('running');
      expect(afterStale.ownerId).toBe(nextOwner);
      expect(inbox.list({ threadId: tOwner.thread.id })).toHaveLength(0);

      // 2) Fallback rebuild accumulates first + second invocation durationMs & costUsd
      const tRebuild = engine.createThread({
        title: 'Fallback Cost Room',
        participants: ['gemini-a'],
        mainModel: 'gemini-a',
        callBudget: 10,
      });
      if (!tRebuild.ok) throw new Error('expected tRebuild');
      store.updateChatThread(tRebuild.thread.id, {
        sessions: { 'gemini-a': 'expired-sess' },
        lastSeenSeq: { 'gemini-a': 1 },
      });
      const rebOut = await engine.sendMessage(tRebuild.thread.id, {
        requestId: 'reb-cost-1',
        text: 'Hello after expiry',
      });
      expect(rebOut.status).toBe('completed');
      const rebCalls = store.listThreadCalls(tRebuild.thread.id);
      expect(rebCalls).toHaveLength(1);
      expect(rebCalls[0]?.invocations).toBe(2);
      expect(rebCalls[0]?.durationMs).toBe(2000);
      expect(rebCalls[0]?.costUsd).toBeCloseTo(0.09, 5);

      // 3) Budget bump without resume keeps resolveTurnOutcome as 'budget_exhausted' instead of false 'running'
      const tBudget = engine.createThread({
        title: 'Paused Budget Room',
        participants: ['gemini-a', 'claude-main'],
        mainModel: 'claude-main',
        callBudget: 1,
      });
      if (!tBudget.ok) throw new Error('expected tBudget');
      const pausedOut = await engine.sendMessage(tBudget.thread.id, {
        requestId: 'pause-b-1',
        text: 'Pause after first slot',
      });
      expect(pausedOut.status).toBe('budget_exhausted');
      if (pausedOut.status !== 'budget_exhausted') throw new Error('expected budget_exhausted');

      // Raise callBudget via updateThread WITHOUT calling resume yet
      expect(engine.updateThread(tBudget.thread.id, { callBudget: 5 }).ok).toBe(true);
      const outcomeBeforeResume = await engine.waitTurnOutcome(
        tBudget.thread.id,
        pausedOut.turn.id,
      );
      expect(outcomeBeforeResume?.status).toBe('budget_exhausted');

      // Now actually resume -> completes!
      const resumedOut = await engine.resumeThreadAfterBudget(tBudget.thread.id);
      expect(resumedOut.status).toBe('completed');
    } finally {
      releaseStale.resolve();
      await engine.close();
      inbox.close();
      store.close();
    }
  });
});
