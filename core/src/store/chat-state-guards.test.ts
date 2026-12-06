import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { ChatThreadStateError } from './chats-repo.ts';
import { normalizeDirPath } from './mappers.ts';
import { openStore, registerLiveOwner, unregisterLiveOwner } from './repos.ts';
import type { Store } from './types.ts';

function withStores<T>(fn: (a: Store, b: Store, dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'ensem-chat-guards-'));
  const dbPath = join(dir, 'ensem.db');
  const a = openStore(dbPath);
  const b = openStore(dbPath);
  try {
    return fn(a, b, dir);
  } finally {
    a.close();
    b.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function newThread(store: Store, id = 't-guard') {
  return store.insertChatThread({
    id,
    title: 'Guards',
    participants: ['claude-opus', 'gpt-codex'],
    mainModel: 'claude-opus',
  });
}

describe('strictNoToolsOnly secure default and explicit opt-out switch', () => {
  it('defaults strictNoToolsOnly to true on new threads and allows explicit opt-out at creation or update', () => {
    withStores((store) => {
      const secureByDefault = newThread(store, 't-default');
      expect(secureByDefault.strictNoToolsOnly).toBe(true);

      const optedOutAtCreate = store.insertChatThread({
        id: 't-opt-out',
        title: 'Broader Allowed',
        participants: ['claude-opus', 'gpt-codex'],
        mainModel: 'claude-opus',
        strictNoToolsOnly: false,
      });
      expect(optedOutAtCreate.strictNoToolsOnly).toBe(false);

      const toggledOff = store.updateChatThread(secureByDefault.id, { strictNoToolsOnly: false });
      expect(toggledOff.strictNoToolsOnly).toBe(false);

      const toggledBackOn = store.updateChatThread(secureByDefault.id, { strictNoToolsOnly: true });
      expect(toggledBackOn.strictNoToolsOnly).toBe(true);
    });
  });
});

describe('chat turn queue validation and deduplication', () => {
  it('rejects empty, duplicate and non-participant queues without writing anything', () => {
    withStores((store) => {
      const thread = newThread(store);
      const claim = (queue: string[], requestId: string) =>
        store.claimChatTurn(thread.id, { requestId, text: 'hi', queue });

      expect(claim([], 'r-empty')).toEqual({ status: 'invalid_queue', reason: 'empty' });
      expect(claim(['gpt-codex', 'gpt-codex'], 'r-dup')).toEqual({
        status: 'invalid_queue',
        reason: 'duplicate_member',
        modelId: 'gpt-codex',
      });
      expect(claim(['gemini-pro'], 'r-out')).toEqual({
        status: 'invalid_queue',
        reason: 'not_participant',
        modelId: 'gemini-pro',
      });
      expect(store.listMessages({ threadId: thread.id })).toEqual([]);
      expect(store.listChatTurns(thread.id)).toEqual([]);
    });
  });

  it('checks deduplication before archived status and compares frozen queue on same requestId', () => {
    withStores((store) => {
      const thread = newThread(store);
      const owner = store.createOwnerId();
      const first = store.claimChatTurn(thread.id, {
        requestId: 'r-1',
        text: 'hello',
        queue: ['gpt-codex'],
        ownerId: owner,
      });
      expect(first.status).toBe('created');
      if (first.status !== 'created') throw new Error('expected created');

      // Reusing requestId with a different @-mention queue reports conflict
      expect(
        store.claimChatTurn(thread.id, {
          requestId: 'r-1',
          text: 'hello',
          queue: ['claude-opus'],
        }),
      ).toEqual({
        status: 'request_id_conflict',
        existingTurn: first.turn,
      });

      // Keep replaying an accepted request after one of its members left the room
      store.updateChatThread(thread.id, { participants: ['claude-opus'] });
      expect(
        store.claimChatTurn(thread.id, { requestId: 'r-1', text: 'hello', queue: ['gpt-codex'] }),
      ).toMatchObject({ status: 'deduplicated' });

      // Even after archiving the thread, retrying an already-created requestId returns deduplicated,
      // while a brand-new requestId returns archived.
      const archived = store.archiveChatThread(thread.id);
      expect(archived.status).toBe('archived');
      expect(store.getChatTurn(first.turn.id)?.status).toBe('stopped');

      expect(
        store.claimChatTurn(thread.id, { requestId: 'r-1', text: 'hello', queue: ['gpt-codex'] }),
      ).toMatchObject({
        status: 'deduplicated',
        turn: { id: first.turn.id, status: 'stopped' },
      });
      expect(
        store.claimChatTurn(thread.id, { requestId: 'r-new-after-archive', text: 'hello', queue: ['claude-opus'] }),
      ).toEqual({ status: 'archived' });
    });
  });
});

describe('per-member thread state merging and participant removal cleanup', () => {
  it('keeps concurrent session and lastSeenSeq writes from different connections', () => {
    withStores((a, b) => {
      const thread = newThread(a);
      a.updateChatThread(thread.id, {
        sessions: { 'claude-opus': 'sess-a' },
        lastSeenSeq: { 'claude-opus': 3 },
      });
      b.updateChatThread(thread.id, {
        sessions: { 'gpt-codex': 'sess-b' },
        lastSeenSeq: { 'gpt-codex': 4 },
      });

      const merged = a.getChatThread(thread.id)!;
      expect(merged.sessions).toEqual({ 'claude-opus': 'sess-a', 'gpt-codex': 'sess-b' });
      expect(merged.lastSeenSeq).toEqual({ 'claude-opus': 3, 'gpt-codex': 4 });
    });
  });

  it('overwrites one member entry, removes with null, and purges removed participants in the same transaction', () => {
    withStores((store) => {
      const thread = newThread(store);
      store.updateChatThread(thread.id, {
        sessions: { 'claude-opus': 's1', 'gpt-codex': 's2' },
        lastSeenSeq: { 'claude-opus': 2, 'gpt-codex': 5 },
      });
      store.updateChatThread(thread.id, { sessions: { 'claude-opus': 's1b' } });
      expect(store.getChatThread(thread.id)!.sessions).toEqual({
        'claude-opus': 's1b',
        'gpt-codex': 's2',
      });

      // Removing gpt-codex from participants automatically cleans its session and lastSeenSeq
      const afterRemove = store.updateChatThread(thread.id, {
        participants: ['claude-opus'],
      });
      expect(afterRemove.sessions).toEqual({ 'claude-opus': 's1b' });
      expect(afterRemove.lastSeenSeq).toEqual({ 'claude-opus': 2 });

      // Explicit null still clears an active member session
      store.updateChatThread(thread.id, { sessions: { 'claude-opus': null } });
      expect(store.getChatThread(thread.id)!.sessions).toEqual({});
    });
  });
});

describe('slot-level CAS fence on chat_turns replaces unconditional updateChatTurn', () => {
  it('advances slots atomically, settles calls and reservations even when stopped or mismatched, and never writes ghost messages', () => {
    withStores((store) => {
      expect('updateChatTurn' in store).toBe(false);

      const ownerA = store.createOwnerId();
      const ownerB = store.createOwnerId();
      registerLiveOwner(ownerA);
      registerLiveOwner(ownerB);
      try {
        const thread = newThread(store, 't-cas');
        const claimed = store.claimChatTurn(thread.id, {
          requestId: 'req-cas-1',
          text: 'Roundtable check',
          queue: ['gpt-codex', 'claude-opus'],
          ownerId: ownerA,
        });
        if (claimed.status !== 'created') throw new Error('expected created');
        const turnId = claimed.turn.id;

        const res1 = store.reserveInvocation({ threadId: thread.id }, ownerA, {
          modelId: 'gpt-codex',
          role: 'discussant',
          round: 1,
        });
        expect(res1).toBeTruthy();

        // Wrong owner rejected on slot 0 without writing message
        const wrongOwner = store.commitChatTurnSlot({
          turnId,
          expectedNextIndex: 0,
          expectedOwnerId: ownerB,
          memberId: 'gpt-codex',
          sessionId: 'evil-sess',
          message: { sender: 'gpt-codex', text: 'ghost from wrong owner' },
        });
        expect(wrongOwner).toMatchObject({ committed: false, reason: 'owner_mismatch' });
        expect(store.listMessages({ threadId: thread.id })).toHaveLength(1);

        // Matching slot 0 commits message, updates session + lastSeenSeq, settles call, advances nextIndex -> 1
        const slot0 = store.commitChatTurnSlot({
          turnId,
          expectedNextIndex: 0,
          expectedOwnerId: ownerA,
          memberId: 'gpt-codex',
          sessionId: 'codex-s1',
          message: { sender: 'gpt-codex', text: 'Reply from codex' },
          call: {
            id: 'call-slot-0',
            projectId: null,
            threadId: thread.id,
            requirementId: null,
            modelId: 'gpt-codex',
            role: 'discussant',
            round: 1,
            durationMs: 120,
            sessionId: 'codex-s1',
          },
          releaseReservationIds: [res1!],
        });
        expect(slot0.committed).toBe(true);
        if (!slot0.committed) throw new Error('expected slot0 committed');
        expect(slot0.turn.nextIndex).toBe(1);
        expect(slot0.turn.status).toBe('running');
        expect(slot0.message?.seq).toBe(2);
        expect(store.getChatThread(thread.id)?.sessions['gpt-codex']).toBe('codex-s1');
        expect(store.getChatThread(thread.id)?.lastSeenSeq['gpt-codex']).toBe(2);

        // Stale duplicate callback for slot 0 is rejected (slot_mismatch), settles its call if any, writes 0 ghost messages
        const resDup = store.reserveInvocation({ threadId: thread.id }, ownerA, {
          modelId: 'gpt-codex',
          role: 'discussant',
          round: 1,
        });
        const staleSlot0 = store.commitChatTurnSlot({
          turnId,
          expectedNextIndex: 0,
          expectedOwnerId: ownerA,
          memberId: 'gpt-codex',
          sessionId: 'stale-s0',
          message: { sender: 'gpt-codex', text: 'late duplicate slot 0' },
          call: {
            id: 'call-stale-0',
            projectId: null,
            threadId: thread.id,
            requirementId: null,
            modelId: 'gpt-codex',
            role: 'discussant',
            round: 1,
            verdict: 'interrupted',
            durationMs: 50,
          },
          releaseReservationIds: [resDup!],
        });
        expect(staleSlot0).toMatchObject({ committed: false, reason: 'slot_mismatch' });
        expect(store.listMessages({ threadId: thread.id })).toHaveLength(2);
        expect(store.listThreadCalls(thread.id).map((c) => c.id)).toContain('call-stale-0');

        // Stop the running turn for slot 1; in-flight member B finishes late -> call is billed, ghost message dropped!
        const res2 = store.reserveInvocation({ threadId: thread.id }, ownerA, {
          modelId: 'claude-opus',
          role: 'main',
          round: 1,
        });
        const stopRes = store.stopChatTurn(thread.id, turnId);
        expect(stopRes).toMatchObject({ stopped: true, turn: { id: turnId, status: 'stopped' } });

        // Start a brand-new turn 2 while turn 1's late callback is still in flight
        const turn2 = store.claimChatTurn(thread.id, {
          requestId: 'req-cas-2',
          text: 'Next turn',
          queue: ['claude-opus'],
          ownerId: ownerA,
        });
        expect(turn2.status).toBe('created');
        if (turn2.status !== 'created') throw new Error('expected turn2 created');

        const lateSlot1 = store.commitChatTurnSlot({
          turnId,
          expectedNextIndex: 1,
          expectedOwnerId: ownerA,
          memberId: 'claude-opus',
          sessionId: 'late-opus',
          message: { sender: 'claude-opus', roleTag: 'main', text: 'Late reply after stop' },
          call: {
            id: 'call-late-1',
            projectId: null,
            threadId: thread.id,
            requirementId: null,
            modelId: 'claude-opus',
            role: 'main',
            round: 1,
            verdict: 'interrupted',
            durationMs: 300,
          },
          releaseReservationIds: [res2!],
        });
        expect(lateSlot1).toMatchObject({ committed: false, reason: 'not_running' });
        // Turn 2 is untouched, no ghost message written, and res2 was properly settled into call-late-1!
        expect(store.listMessages({ threadId: thread.id }).map((m) => m.text)).toEqual([
          'Roundtable check',
          'Reply from codex',
          'Next turn',
        ]);
        expect(store.listThreadCalls(thread.id).map((c) => c.id)).toContain('call-late-1');
        expect(store.getChatTurn(turn2.turn.id)?.status).toBe('running');

        // Final slot on turn 2 automatically marks turn completed and clears ownerId
        const doneTurn2 = store.commitChatTurnSlot({
          turnId: turn2.turn.id,
          expectedNextIndex: 0,
          expectedOwnerId: ownerA,
          memberId: 'claude-opus',
          sessionId: 'opus-s2',
          message: { sender: 'claude-opus', roleTag: 'main', text: 'Turn 2 summary' },
        });
        expect(doneTurn2.committed).toBe(true);
        if (!doneTurn2.committed) throw new Error('expected doneTurn2');
        expect(doneTurn2.turn.status).toBe('completed');
        expect(doneTurn2.turn.nextIndex).toBe(1);
        expect(doneTurn2.turn.ownerId).toBeUndefined();
      } finally {
        unregisterLiveOwner(ownerA);
        unregisterLiveOwner(ownerB);
      }
    });
  });

  it('reclaims a running turn from a dead owner while refusing takeover from a live owner', () => {
    withStores((store) => {
      const liveOwner = store.createOwnerId();
      const rescuer = store.createOwnerId();
      registerLiveOwner(liveOwner);
      registerLiveOwner(rescuer);
      try {
        const tLive = newThread(store, 't-live');
        const cLive = store.claimChatTurn(tLive.id, {
          requestId: 'r-live',
          text: 'hi',
          queue: ['claude-opus'],
          ownerId: liveOwner,
        });
        if (cLive.status !== 'created') throw new Error('expected created');
        expect(store.reclaimRunningChatTurn(cLive.turn.id, rescuer)).toBeNull();

        const tDead = newThread(store, 't-dead');
        const cDead = store.claimChatTurn(tDead.id, {
          requestId: 'r-dead',
          text: 'hi',
          queue: ['claude-opus'],
          ownerId: 'pid:99999999:orch-crashed',
        });
        if (cDead.status !== 'created') throw new Error('expected created');
        const reclaimed = store.reclaimRunningChatTurn(cDead.turn.id, rescuer);
        expect(reclaimed?.ownerId).toBe(rescuer);
      } finally {
        unregisterLiveOwner(liveOwner);
        unregisterLiveOwner(rescuer);
      }
    });
  });
});

describe('thread lifecycle state guards', () => {
  function project(store: Store, dir: string, id: string) {
    return store.insertProject({
      id,
      name: id,
      dir: join(dir, id),
      status: 'paused',
      allowedModels: ['claude-opus'],
      mainModel: 'claude-opus',
      config: { callBudget: 20 },
    });
  }

  it('is idempotent for converting to the same project, blocks reverting converted status, and refuses deleting converted threads', () => {
    withStores((store, _b, dir) => {
      const thread = newThread(store);
      const p1 = project(store, dir, 'p1');
      const p2 = project(store, dir, 'p2');
      store.insertCall({
        id: 'c1',
        projectId: null,
        threadId: thread.id,
        requirementId: null,
        modelId: 'claude-opus',
        role: 'discussant',
        round: 1,
        durationMs: 1,
      });

      const first = store.convertChatThreadToProject(thread.id, p1.id);
      expect(store.convertChatThreadToProject(thread.id, p1.id)).toEqual(first);
      expect(() => store.convertChatThreadToProject(thread.id, p2.id)).toThrow(ChatThreadStateError);
      expect(() => store.updateChatThread(thread.id, { status: 'chatting' })).toThrow(
        ChatThreadStateError,
      );
      expect(() => store.deleteChatThread(thread.id)).toThrow(ChatThreadStateError);
      expect(store.getChatThread(thread.id)!.projectId).toBe(p1.id);
      expect(store.listProjectCalls(p1.id).map((c) => c.id)).toEqual(['c1']);
      expect(store.listProjectCalls(p2.id)).toEqual([]);
    });
  });

  it('enforces archiveChatThread one-way state transitions and refuses archiving while incubating', () => {
    withStores((store, _b, dir) => {
      const thread = newThread(store);
      const p1 = project(store, dir, 'p1');

      store.updateChatThread(thread.id, { status: 'incubating' });
      expect(() => store.archiveChatThread(thread.id)).toThrow(ChatThreadStateError);

      store.updateChatThread(thread.id, { status: 'chatting' });
      const archived = store.archiveChatThread(thread.id);
      expect(archived.status).toBe('archived');
      // Idempotent archive
      expect(store.archiveChatThread(thread.id).status).toBe('archived');

      // Archived thread cannot be modified or converted back
      expect(() => store.updateChatThread(thread.id, { title: 'Mutate archived' })).toThrow(
        ChatThreadStateError,
      );
      expect(() => store.convertChatThreadToProject(thread.id, p1.id)).toThrow(ChatThreadStateError);
    });
  });
});

describe('normalizeDirPath symlinked ancestors and case-insensitive uniqueness', () => {
  it('resolves symlinked parent directories and unifies case on case-insensitive volumes for non-existent targetDirs', () => {
    withStores((store, _b, dir) => {
      const realParent = join(dir, 'RealParent');
      const linkParent = join(dir, 'link-parent');
      mkdirSync(realParent, { recursive: true });
      symlinkSync(realParent, linkParent);

      const viaSymlinkUpper = join(linkParent, 'SubFolder', 'MyApp');
      const viaRealLower = join(realParent, 'subfolder', 'myapp');
      expect(normalizeDirPath(viaSymlinkUpper)).toBe(normalizeDirPath(viaRealLower));

      const t1 = newThread(store, 't-dir-1');
      const t2 = newThread(store, 't-dir-2');
      store.insertIncubation({
        id: 'inc-sym-1',
        threadId: t1.id,
        targetDir: viaSymlinkUpper,
        slug: 'my-app',
      });
      expect(() =>
        store.insertIncubation({
          id: 'inc-sym-2',
          threadId: t2.id,
          targetDir: viaRealLower,
          slug: 'my-app-2',
        }),
      ).toThrow();
    });
  });
});

describe('fresh v3 CHECK constraints vs v2-migrated triggers parity', () => {
  function assertScopeConstraints(dbPath: string) {
    const raw = new DatabaseSync(dbPath);
    try {
      raw.exec(`
        INSERT INTO projects (id, name, dir, status, selected, allowed_models, main_model, config_json, created_at)
        VALUES ('p-chk', 'Chk', '/tmp/chk', 'paused', 0, '["claude-opus"]', 'claude-opus', '{"callBudget":5}', 1);
        INSERT INTO calls (id, project_id, thread_id, requirement_id, model_id, role, round, duration_ms, invocations, created_at)
        VALUES ('ok-c', 'p-chk', NULL, NULL, 'claude-opus', 'main', 1, 1, 1, 1);
        INSERT INTO call_reservations (id, project_id, thread_id, owner_id, state, created_at)
        VALUES ('ok-r', 'p-chk', NULL, 'pid:1:x', 'reserved', 1);
        INSERT INTO inbox_items (id, project_id, thread_id, kind, reason, from_model, text, status, created_at)
        VALUES ('ok-i', 'p-chk', NULL, 'question', 'other', 'claude-opus', 'hi', 'pending', 1);
      `);
      // Both INSERT and UPDATE to (NULL, NULL) must fail
      expect(() =>
        raw.exec(
          "INSERT INTO calls (id, project_id, thread_id, requirement_id, model_id, role, round, duration_ms, invocations, created_at) VALUES ('bad-c', NULL, NULL, NULL, 'm', 'main', 1, 1, 1, 1)",
        ),
      ).toThrow();
      expect(() => raw.exec("UPDATE calls SET project_id = NULL, thread_id = NULL WHERE id = 'ok-c'")).toThrow();

      expect(() =>
        raw.exec(
          "INSERT INTO call_reservations (id, project_id, thread_id, owner_id, state, created_at) VALUES ('bad-r', NULL, NULL, 'pid:1:x', 'reserved', 1)",
        ),
      ).toThrow();
      expect(() =>
        raw.exec("UPDATE call_reservations SET project_id = NULL, thread_id = NULL WHERE id = 'ok-r'"),
      ).toThrow();

      expect(() =>
        raw.exec(
          "INSERT INTO inbox_items (id, project_id, thread_id, kind, reason, from_model, text, status, created_at) VALUES ('bad-i', NULL, NULL, 'question', 'other', 'm', 'hi', 'pending', 1)",
        ),
      ).toThrow();
      expect(() =>
        raw.exec("UPDATE inbox_items SET project_id = NULL, thread_id = NULL WHERE id = 'ok-i'"),
      ).toThrow();
    } finally {
      raw.close();
    }
  }

  it('rejects null-scope INSERT and UPDATE identically on fresh v3 schema and v2-migrated schema', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ensem-scope-parity-'));
    try {
      const freshPath = join(dir, 'fresh.db');
      openStore(freshPath).close();
      assertScopeConstraints(freshPath);

      const migPath = join(dir, 'migrated.db');
      const v2 = new DatabaseSync(migPath);
      try {
        v2.exec(`
          CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
          INSERT INTO schema_meta (key, value) VALUES ('schema_version', '2');
          CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, dir TEXT NOT NULL, status TEXT NOT NULL, selected INTEGER NOT NULL DEFAULT 0, allowed_models TEXT NOT NULL, main_model TEXT NOT NULL, config_json TEXT NOT NULL, created_at INTEGER NOT NULL);
          CREATE TABLE requirements (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL DEFAULT 'code', acceptance_json TEXT NOT NULL DEFAULT '[]', model_plan_json TEXT, high_risk INTEGER NOT NULL DEFAULT 0, strict_critic INTEGER NOT NULL DEFAULT 0, approved_commit TEXT, approved_base TEXT, writer_model TEXT, writer_session TEXT, critic_approved_commit TEXT, delegation_id TEXT, split_index INTEGER, claimed_by TEXT, claimed_at INTEGER, status TEXT NOT NULL, phase TEXT NOT NULL DEFAULT 'writing', phase_payload_json TEXT NOT NULL DEFAULT '{}', ord INTEGER NOT NULL, merged INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
          CREATE TABLE workspace_processes (requirement_id TEXT PRIMARY KEY, pgid INTEGER NOT NULL);
          CREATE TABLE calls (id TEXT PRIMARY KEY, project_id TEXT, requirement_id TEXT, model_id TEXT NOT NULL, role TEXT NOT NULL, round INTEGER NOT NULL, verdict TEXT, attempts_json TEXT NOT NULL DEFAULT '[]', duration_ms INTEGER NOT NULL, invocations INTEGER NOT NULL DEFAULT 1, cost_usd REAL, session_id TEXT, created_at INTEGER NOT NULL);
          CREATE TABLE call_reservations (id TEXT PRIMARY KEY, project_id TEXT, requirement_id TEXT, model_id TEXT NOT NULL DEFAULT 'unknown', role TEXT NOT NULL DEFAULT 'main', round INTEGER NOT NULL DEFAULT 1, owner_id TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'dispatched', attempt_json TEXT, created_at INTEGER NOT NULL);
          CREATE TABLE messages (id TEXT PRIMARY KEY, scope_key TEXT NOT NULL, sender TEXT NOT NULL, role_tag TEXT, text TEXT NOT NULL, created_at INTEGER NOT NULL);
          CREATE TABLE events (id TEXT PRIMARY KEY, project_id TEXT, requirement_id TEXT, type TEXT NOT NULL, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL);
          CREATE TABLE inbox_items (id TEXT PRIMARY KEY, project_id TEXT, requirement_id TEXT, delegation_id TEXT, kind TEXT NOT NULL, reason TEXT NOT NULL DEFAULT 'other', from_model TEXT NOT NULL, text TEXT NOT NULL, context TEXT, status TEXT NOT NULL, answer_json TEXT, answer_kind TEXT, answer_delta INTEGER, answer_budget INTEGER, created_at INTEGER NOT NULL, answered_at INTEGER, consumed_at INTEGER);
          CREATE TABLE delegations (id TEXT PRIMARY KEY, project_id TEXT NOT NULL UNIQUE, topic TEXT NOT NULL, strict_critic INTEGER NOT NULL DEFAULT 0, plan TEXT, effective_main_id TEXT, qa_history_json TEXT NOT NULL DEFAULT '[]', owner_id TEXT, claimed_at INTEGER, created_at INTEGER NOT NULL);
          CREATE TABLE discussion_steps (delegation_id TEXT NOT NULL, step_key TEXT NOT NULL, step_json TEXT NOT NULL, PRIMARY KEY (delegation_id, step_key));
          CREATE TABLE request_ledger (request_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, mode TEXT NOT NULL, request_text TEXT NOT NULL, plan_json TEXT, strict_critic INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
          CREATE TABLE scores (id TEXT PRIMARY KEY, requirement_id TEXT NOT NULL, model_id TEXT NOT NULL, score INTEGER NOT NULL, reason TEXT NOT NULL, rated_by TEXT NOT NULL, created_at INTEGER NOT NULL);
        `);
      } finally {
        v2.close();
      }
      openStore(migPath).close();
      assertScopeConstraints(migPath);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
