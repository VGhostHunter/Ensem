import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { Runs } from '../daemon/runs.ts';
import { Inbox } from '../inbox.ts';
import { summarizeCallHistory } from '../stats/calls.ts';
import { CURRENT_SCHEMA_VERSION } from './db.ts';
import { openStore, registerLiveOwner, unregisterLiveOwner } from './repos.ts';

function buildRealV2Database(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO schema_meta (key, value) VALUES ('schema_version', '2');

      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        dir TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('active', 'paused')),
        selected INTEGER NOT NULL DEFAULT 0,
        allowed_models TEXT NOT NULL,
        main_model TEXT NOT NULL,
        config_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE requirements (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL DEFAULT 'code',
        acceptance_json TEXT NOT NULL DEFAULT '[]',
        model_plan_json TEXT,
        high_risk INTEGER NOT NULL DEFAULT 0,
        strict_critic INTEGER NOT NULL DEFAULT 0,
        approved_commit TEXT,
        approved_base TEXT,
        writer_model TEXT,
        writer_session TEXT,
        critic_approved_commit TEXT,
        delegation_id TEXT,
        split_index INTEGER,
        claimed_by TEXT,
        claimed_at INTEGER,
        status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'blocked', 'done')),
        phase TEXT NOT NULL DEFAULT 'writing',
        phase_payload_json TEXT NOT NULL DEFAULT '{}',
        ord INTEGER NOT NULL,
        merged INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE workspace_processes (
        requirement_id TEXT PRIMARY KEY REFERENCES requirements(id) ON DELETE CASCADE,
        pgid INTEGER NOT NULL
      );

      CREATE TABLE calls (
        id TEXT PRIMARY KEY,
        project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
        requirement_id TEXT REFERENCES requirements(id) ON DELETE CASCADE,
        model_id TEXT NOT NULL,
        role TEXT NOT NULL,
        round INTEGER NOT NULL,
        verdict TEXT,
        attempts_json TEXT NOT NULL DEFAULT '[]',
        duration_ms INTEGER NOT NULL,
        invocations INTEGER NOT NULL DEFAULT 1,
        cost_usd REAL,
        session_id TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE call_reservations (
        id TEXT PRIMARY KEY,
        project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
        requirement_id TEXT,
        model_id TEXT NOT NULL DEFAULT 'unknown',
        role TEXT NOT NULL DEFAULT 'main',
        round INTEGER NOT NULL DEFAULT 1,
        owner_id TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'dispatched',
        attempt_json TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        scope_key TEXT NOT NULL,
        sender TEXT NOT NULL,
        role_tag TEXT,
        text TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE events (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        requirement_id TEXT,
        type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE inbox_items (
        id TEXT PRIMARY KEY,
        project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
        requirement_id TEXT,
        delegation_id TEXT,
        kind TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT 'other',
        from_model TEXT NOT NULL,
        text TEXT NOT NULL,
        context TEXT,
        status TEXT NOT NULL,
        answer_json TEXT,
        answer_kind TEXT,
        answer_delta INTEGER,
        answer_budget INTEGER,
        created_at INTEGER NOT NULL,
        answered_at INTEGER,
        consumed_at INTEGER
      );

      CREATE TABLE delegations (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL UNIQUE REFERENCES projects(id) ON DELETE CASCADE,
        topic TEXT NOT NULL,
        strict_critic INTEGER NOT NULL DEFAULT 0,
        plan TEXT,
        effective_main_id TEXT,
        qa_history_json TEXT NOT NULL DEFAULT '[]',
        owner_id TEXT,
        claimed_at INTEGER,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE discussion_steps (
        delegation_id TEXT NOT NULL REFERENCES delegations(id) ON DELETE CASCADE,
        step_key TEXT NOT NULL,
        step_json TEXT NOT NULL,
        PRIMARY KEY (delegation_id, step_key)
      );

      CREATE TABLE request_ledger (
        request_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        mode TEXT NOT NULL,
        request_text TEXT NOT NULL,
        plan_json TEXT,
        strict_critic INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE scores (
        id TEXT PRIMARY KEY,
        requirement_id TEXT NOT NULL REFERENCES requirements(id) ON DELETE CASCADE,
        model_id TEXT NOT NULL,
        score INTEGER NOT NULL,
        reason TEXT NOT NULL,
        rated_by TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      INSERT INTO projects (id, name, dir, status, selected, allowed_models, main_model, config_json, created_at)
      VALUES ('proj-v2', 'Legacy V2', '/tmp/proj-v2', 'active', 1, '["claude-opus","gpt-codex"]', 'claude-opus', '{"callBudget":12}', 1700000000000);

      INSERT INTO calls (id, project_id, requirement_id, model_id, role, round, verdict, attempts_json, duration_ms, invocations, cost_usd, created_at)
      VALUES ('v2-call-1', 'proj-v2', NULL, 'claude-opus', 'main', 1, 'pass', '[{"id":"a1","outcome":"succeeded","startedAt":1700000000000,"extensions":0}]', 1200, 2, 0.08, 1700000001000);

      INSERT INTO messages (id, scope_key, sender, role_tag, text, created_at)
      VALUES
        ('m-lobby-1', 'lobby', 'user', NULL, 'hello lobby', 1700000000100),
        ('m-proj-1', 'project:proj-v2', 'user', NULL, 'first project msg', 1700000000200),
        ('m-proj-2', 'project:proj-v2', 'claude-opus', 'main', 'second project msg', 1700000000300);

      INSERT INTO request_ledger (request_id, project_id, mode, request_text, plan_json, strict_critic, created_at)
      VALUES ('req-v2-1', 'proj-v2', 'fast', 'Ship legacy fix', NULL, 0, 1700000000400);

      INSERT INTO requirements (id, project_id, title, detail, kind, acceptance_json, delegation_id, split_index, status, phase, phase_payload_json, ord, merged, created_at)
      VALUES ('req-row-v2', 'proj-v2', 'Ship legacy fix', 'Ship legacy fix', 'code', '["passes check"]', 'req-v2-1', 0, 'done', 'done', '{}', 1, 1, 1700000000400);
    `);
    const fp = createHash('sha256')
      .update(JSON.stringify(['proj-v2', 'submit', 'Ship legacy fix', true, false]))
      .digest('hex');
    db.prepare(
      'INSERT INTO events (id, project_id, requirement_id, type, payload_json, created_at) VALUES (?, ?, NULL, ?, ?, ?)',
    ).run('rpc.start:req-v2-1', 'proj-v2', 'rpc.started', JSON.stringify(fp), 1700000000400);
    db.prepare(
      'INSERT INTO events (id, project_id, requirement_id, type, payload_json, created_at) VALUES (?, ?, NULL, ?, ?, ?)',
    ).run(
      'rpc.end:req-v2-1',
      'proj-v2',
      'rpc.ended',
      JSON.stringify({
        state: 'finished',
        runId: 'req-v2-1',
        projectId: 'proj-v2',
        result: { status: 'completed', projectId: 'proj-v2', mergedCount: 1, totalCount: 1 },
      }),
      1700000001500,
    );
    db.exec(`
      SELECT 1;
    `);
  } finally {
    db.close();
  }
}

describe('T2.3 schema v3, chat threads/turns/incubations, and cross-scope budget', () => {
  it('migrates v2 to the current schema with chats, incubations and thread-scoped budget reservations', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ensem-t23-mig-'));
    const dbPath = join(dir, 'ensem.db');
    try {
      buildRealV2Database(dbPath);

      const store = openStore(dbPath);
      try {
        expect(store.schemaVersion()).toBe(CURRENT_SCHEMA_VERSION);

        // Existing v2 budget, calls, run receipts, request_ledger deduplication, and backfilled message seq survive intact
        expect(store.countProjectBudgetUsage('proj-v2')).toBe(2);
        expect(store.getRequestLedgerEntry('req-v2-1')?.requestText).toBe('Ship legacy fix');
        const runs = new Runs(store, () => {}, () => {});
        expect(runs.get('req-v2-1')).toEqual({
          state: 'finished',
          runId: 'req-v2-1',
          projectId: 'proj-v2',
          result: { status: 'completed', projectId: 'proj-v2', mergedCount: 1, totalCount: 1 },
        });
        await expect(
          runs.start('req-v2-1', 'proj-v2', ['submit', 'Ship legacy fix', true, false], () => {
            throw new Error('must not redispatch replayed v2 run');
          }),
        ).resolves.toEqual({ accepted: true, runId: 'req-v2-1', projectId: 'proj-v2' });
        expect(() =>
          runs.start('req-v2-1', 'proj-v2', ['submit', 'Different payload', true, false], () => {
            throw new Error('must reject conflict');
          }),
        ).toThrow(/Request ID conflict/);
        expect(
          store.enqueueFastRequirement('proj-v2', {
            requestId: 'req-v2-1',
            title: 'Ship legacy fix',
            detail: 'Ship legacy fix',
          }),
        ).toMatchObject({ ok: true, deduplicated: true });
        expect(store.listMessages('lobby').map((m) => ({ id: m.id, seq: m.seq }))).toEqual([
          { id: 'm-lobby-1', seq: 1 },
        ]);
        expect(store.listMessages({ projectId: 'proj-v2' }).map((m) => ({ id: m.id, seq: m.seq }))).toEqual([
          { id: 'm-proj-1', seq: 1 },
          { id: 'm-proj-2', seq: 2 },
        ]);

        // Create two folderless chat threads
        const threadA = store.insertChatThread({
          id: 'thread-a',
          title: 'Brainstorm A',
          participants: ['claude-opus', 'gpt-codex'],
          mainModel: 'claude-opus',
          callBudget: 40,
          strictNoToolsOnly: true,
        });
        const threadB = store.insertChatThread({
          id: 'thread-b',
          title: 'Brainstorm B',
          participants: ['claude-opus'],
          mainModel: 'claude-opus',
        });
        expect(threadA.status).toBe('chatting');
        expect(threadA.callBudget).toBe(40);
        expect(threadA.strictNoToolsOnly).toBe(true);
        expect(threadA.projectId).toBeNull();
        expect(threadB.callBudget).toBe(40);

        // Thread-scoped messages increment seq monotonically per scope
        const m1 = store.insertMessage({
          id: 'tm-1',
          scope: { threadId: threadA.id },
          sender: 'user',
          text: 'Hello roundtable',
        });
        const m2 = store.insertMessage({
          id: 'tm-2',
          scope: { threadId: threadA.id },
          sender: 'claude-opus',
          roleTag: 'main',
          text: 'Welcome!',
        });
        expect(m1.seq).toBe(1);
        expect(m2.seq).toBe(2);
        expect(store.listMessages({ threadId: threadA.id }, { afterSeq: 1 }).map((m) => m.id)).toEqual(['tm-2']);

        // Thread-scoped reservation works without any projectId
        const owner = store.createOwnerId();
        const resId = store.reserveInvocation({ threadId: threadA.id }, owner, {
          modelId: 'claude-opus',
          role: 'discussant',
          round: 1,
        });
        expect(resId).toBeTruthy();
        expect(store.countBudgetUsage({ threadId: threadA.id })).toBe(1);

        // Active targetDir mutual exclusion on incubations: second thread targeting same dir is blocked until terminal
        const targetDir = join(dir, 'target-repo');
        const incA = store.insertIncubation({
          id: 'inc-a',
          threadId: threadA.id,
          targetDir,
          slug: 'demo-app',
          stage: 'designing',
        });
        expect(incA.stage).toBe('designing');

        expect(() =>
          store.insertIncubation({
            id: 'inc-b-conflict',
            threadId: threadB.id,
            targetDir,
            slug: 'demo-app-2',
            stage: 'designing',
          }),
        ).toThrow();

        // Once inc-a fails (terminal), thread B can claim targetDir
        store.updateIncubation('inc-a', { stage: 'failed' });
        const incB = store.insertIncubation({
          id: 'inc-b-ok',
          threadId: threadB.id,
          targetDir,
          slug: 'demo-app-2',
          stage: 'designing',
        });
        expect(incB.id).toBe('inc-b-ok');
      } finally {
        store.close();
      }

      // Verify migrated DB also enforces at-least-one-scope constraint on calls, call_reservations, and inbox_items
      const raw = new DatabaseSync(dbPath);
      try {
        expect(() =>
          raw.exec(
            "INSERT INTO calls (id, project_id, thread_id, requirement_id, model_id, role, round, duration_ms, invocations, created_at) VALUES ('bad-c', NULL, NULL, NULL, 'm', 'main', 1, 1, 1, 1)",
          ),
        ).toThrow();
        expect(() =>
          raw.exec(
            "INSERT INTO call_reservations (id, project_id, thread_id, owner_id, state, created_at) VALUES ('bad-r', NULL, NULL, 'pid:1:x', 'reserved', 1)",
          ),
        ).toThrow();
        expect(() =>
          raw.exec(
            "INSERT INTO inbox_items (id, project_id, thread_id, kind, reason, from_model, text, status, created_at) VALUES ('bad-i', NULL, NULL, 'question', 'other', 'm', 'hi', 'pending', 1)",
          ),
        ).toThrow();
      } finally {
        raw.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces thread callBudget under dual-connection contention, promotes crashed dispatched calls to interrupted, and counts history once after project conversion', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ensem-t23-dual-'));
    const dbPath = join(dir, 'ensem.db');
    const storeA = openStore(dbPath);
    const storeB = openStore(dbPath);
    const inboxA = new Inbox(storeA, { pollIntervalMs: 0 });
    const liveOwner = storeA.createOwnerId();
    registerLiveOwner(liveOwner);
    try {
      const thread = storeA.insertChatThread({
        id: 't-contend',
        title: 'Dual Connection Chat',
        participants: ['claude-opus', 'gpt-codex'],
        mainModel: 'claude-opus',
        callBudget: 2,
      });

      // 1. Dual-connection turn creation: first wins running turn + 1 user message;
      //    competing distinct request gets busy + activeTurnId and writes 0 messages;
      //    retrying original requestId is idempotent; altering text on same requestId reports conflict!
      const turn1 = storeA.claimChatTurn(thread.id, {
        requestId: 'send-1',
        text: 'Design cache layer',
        queue: ['gpt-codex', 'claude-opus'],
        ownerId: storeA.createOwnerId(),
      });
      expect(turn1.status).toBe('created');
      if (turn1.status !== 'created') throw new Error('expected created');

      const turnBusy = storeB.claimChatTurn(thread.id, {
        requestId: 'send-2',
        text: 'Concurrent message from second window',
        queue: ['claude-opus'],
        ownerId: storeB.createOwnerId(),
      });
      expect(turnBusy).toEqual({
        status: 'busy',
        activeTurnId: turn1.turn.id,
      });
      expect(storeB.listMessages({ threadId: thread.id })).toHaveLength(1);

      const turnRetry = storeB.claimChatTurn(thread.id, {
        requestId: 'send-1',
        text: 'Design cache layer',
        queue: ['gpt-codex', 'claude-opus'],
        ownerId: storeB.createOwnerId(),
      });
      expect(turnRetry).toMatchObject({
        status: 'deduplicated',
        turn: { id: turn1.turn.id },
      });

      const turnConflict = storeB.claimChatTurn(thread.id, {
        requestId: 'send-1',
        text: 'Tampered text on same requestId',
        queue: ['gpt-codex', 'claude-opus'],
        ownerId: storeB.createOwnerId(),
      });
      expect(turnConflict.status).toBe('request_id_conflict');

      // 2. Dual-connection thread budget contention (callBudget = 2):
      //    Connection A holds 1 live reservation; Connection B inserts 1 dead-PID dispatched reservation;
      //    a 3rd reservation attempt MUST be rejected (null), and reconciling promotes the dead PID to interrupted!
      const rLive = storeA.reserveInvocation({ threadId: thread.id }, liveOwner, {
        modelId: 'gpt-codex',
        role: 'discussant',
        round: 1,
      });
      const rCrashed = storeB.reserveInvocation({ threadId: thread.id }, 'pid:99999999:orch-dead', {
        modelId: 'claude-opus',
        role: 'main',
        round: 1,
      });
      expect(rLive).toBeTruthy();
      expect(rCrashed).toBeTruthy();

      // Reconcile inside next reserveInvocation promotes dead rCrashed -> interrupted call, keeping total usage = 2/2 -> returns null!
      const rOverBudget = storeA.reserveInvocation({ threadId: thread.id }, liveOwner, {
        modelId: 'claude-opus',
        role: 'main',
        round: 1,
      });
      expect(rOverBudget).toBeNull();

      const threadCallsAfterCrash = storeB.listThreadCalls(thread.id);
      expect(threadCallsAfterCrash).toHaveLength(1);
      expect(threadCallsAfterCrash[0]).toMatchObject({
        id: `interrupted-${rCrashed}`,
        projectId: null,
        threadId: thread.id,
        verdict: 'interrupted',
      });

      // Settle live reservation into a real thread call with costUsd = 0.05
      storeA.insertCall(
        {
          id: 't-call-live',
          projectId: null,
          threadId: thread.id,
          requirementId: null,
          modelId: 'gpt-codex',
          role: 'discussant',
          round: 1,
          durationMs: 400,
          costUsd: 0.05,
          sessionId: 'codex-s1',
        },
        { releaseReservationIds: [rLive!] },
      );
      expect(storeA.countBudgetUsage({ threadId: thread.id })).toBe(2);

      // 3. Thread budget escalation & increase via Inbox + consumeBudgetEscalationAnswer
      const esc = inboxA.emitEscalation({
        threadId: thread.id,
        reason: 'budget',
        from: 'claude-opus',
        text: 'Thread call budget (2) reached',
      });
      expect(esc.projectId).toBeNull();
      expect(esc.threadId).toBe(thread.id);
      expect(inboxA.list({ threadId: thread.id }, 'pending')).toHaveLength(1);

      inboxA.answer(esc.id, '+3');
      const budgetRes = storeB.consumeBudgetEscalationAnswer({ threadId: thread.id }, esc.id);
      expect(budgetRes).toEqual({ status: 'applied', nextBudget: 5 });
      expect(storeA.getChatThread(thread.id)?.callBudget).toBe(5);

      // 4. Convert thread to project: backfills project_id on historical calls & inbox_items,
      //    and combined history counts every call.id and costUsd strictly ONCE!
      const project = storeA.insertProject({
        id: 'proj-from-chat',
        name: 'Converted App',
        dir: join(dir, 'converted-app'),
        status: 'active',
        allowedModels: ['claude-opus', 'gpt-codex'],
        mainModel: 'claude-opus',
        config: { callBudget: 20 },
      });
      const converted = storeA.convertChatThreadToProject(thread.id, project.id);
      expect(converted.status).toBe('converted');
      expect(converted.projectId).toBe(project.id);

      // Add a post-conversion project call (costUsd = 0.12)
      storeB.insertCall({
        id: 'p-call-after',
        projectId: project.id,
        requirementId: null,
        modelId: 'claude-opus',
        role: 'main',
        round: 1,
        durationMs: 600,
        costUsd: 0.12,
      });

      expect(storeA.getInboxItem(esc.id)?.projectId).toBe(project.id);
      expect(storeA.listProjectCalls(project.id).map((c) => c.id)).toEqual([
        `interrupted-${rCrashed}`,
        't-call-live',
        'p-call-after',
      ]);

      const history = summarizeCallHistory(storeA, {
        projectId: project.id,
        threadId: thread.id,
      });
      expect(history.calls.map((c) => c.id)).toEqual([
        `interrupted-${rCrashed}`,
        't-call-live',
        'p-call-after',
      ]);
      expect(history.totalCalls).toBe(3);
      expect(history.costUsd).toBeCloseTo(0.17, 6);
    } finally {
      unregisterLiveOwner(liveOwner);
      inboxA.close();
      storeA.close();
      storeB.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
