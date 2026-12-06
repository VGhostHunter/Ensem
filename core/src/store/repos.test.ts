import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { CURRENT_SCHEMA_VERSION } from './db.ts';
import { openStore, registerLiveOwner, unregisterLiveOwner } from './repos.ts';

describe('sqlite store (T1.1)', () => {
  it('migrates the v5 phase constraint and backfills historical inbox links without losing rows', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ensem-v5-relations-'));
    const path = join(dir, 'ensem.db');
    try {
      const old = new DatabaseSync(path);
      try {
        const oldDdl = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8')
          .replace(/^  phase TEXT NOT NULL DEFAULT 'writing'[^\n]*,$/m,
            "  phase TEXT NOT NULL DEFAULT 'writing' CHECK (phase IN ('writing', 'reviewing', 'done')),")
          .replace(/ REFERENCES (?:requirements|projects)\(id\) ON DELETE SET NULL/g, '')
          .replace('delegation_id TEXT REFERENCES delegations(id) ON DELETE CASCADE', 'delegation_id TEXT')
          .replace('project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,\n  topic TEXT NOT NULL,',
            'project_id TEXT NOT NULL UNIQUE REFERENCES projects(id) ON DELETE CASCADE,\n  topic TEXT NOT NULL,')
          .replace(/,\n  closed INTEGER[^\n]*/g, '')
          .replace(/CREATE UNIQUE INDEX IF NOT EXISTS idx_delegations_active_project[^;]+;\n/g, '');
        old.exec(oldDdl);
        old.exec(`
          ALTER TABLE requirements DROP COLUMN handoff_json;
          INSERT INTO schema_meta VALUES ('schema_version', '5');
          INSERT INTO projects (id, name, dir, status, allowed_models, main_model, config_json, created_at)
            VALUES ('p', 'Project', '/legacy', 'active', '["m"]', 'm', '{"callBudget":3}', 1);
          INSERT INTO requirements (id, project_id, title, status, phase, ord, created_at)
            VALUES ('r', 'p', 'Candidate', 'pending', 'reviewing', 1, 1);
          INSERT INTO calls (id, project_id, requirement_id, model_id, role, round, duration_ms, created_at)
            VALUES ('c', 'p', 'r', 'm', 'reviewer', 1, 1, 1);
          INSERT INTO events VALUES ('event', 'p', 'orphan', 'legacy', '{"preserved":true}', 1);
          INSERT INTO inbox_items (id, project_id, requirement_id, delegation_id, kind, from_model, text, status, created_at)
            VALUES ('orphan-req', 'p', 'orphan', NULL, 'question', 'm', 'Old requirement', 'pending', 1),
                   ('old-delegation', 'p', NULL, 'finished', 'question', 'm', 'Old question', 'pending', 2);
          INSERT INTO delegations (id, project_id, topic, created_at) VALUES ('open', 'p', 'Open delegation', 3);
        `);
      } finally {
        old.close();
      }

      const migrated = openStore(path);
      try {
        expect(migrated.schemaVersion()).toBe(CURRENT_SCHEMA_VERSION);
        expect(migrated.getRequirement('r')).toMatchObject({ phase: 'reviewing' });
        expect(migrated.listProjectCalls('p')[0]?.requirementId).toBe('r');
        expect(migrated.getEvent('event')).toMatchObject({ payload: { preserved: true } });
        expect(migrated.getEvent('event')?.requirementId).toBeUndefined();
        expect(migrated.getInboxItem('orphan-req')).toMatchObject({ text: 'Old requirement' });
        expect(migrated.getInboxItem('orphan-req')?.requirementId).toBeUndefined();
        expect(migrated.getInboxItem('old-delegation')?.delegationId).toBe('finished');
        expect(migrated.getDelegation('p')?.id).toBe('open');
        migrated.answerInboxItem('old-delegation', 'Late answer');
        expect(migrated.consumeInboxAnswerIntoDelegation('p', 'old-delegation').consumed).toBe(false);
      } finally {
        migrated.close();
      }
      const raw = new DatabaseSync(path);
      try {
        expect(raw.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
        raw.exec("UPDATE requirements SET phase = 'future_phase' WHERE id = 'r'");
        expect(() => raw.exec("UPDATE events SET requirement_id = 'orphan' WHERE id = 'event'"))
          .toThrow(/foreign key/i);
        expect(() => raw.exec("UPDATE inbox_items SET delegation_id = 'unknown' WHERE id = 'old-delegation'"))
          .toThrow(/foreign key/i);
        expect(() => raw.exec("UPDATE inbox_items SET requirement_id = 'unknown' WHERE id = 'orphan-req'"))
          .toThrow(/foreign key/i);
      } finally {
        raw.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(['reviewing', 'critic'] as const)('records %s model exclusions only after launch or interrupted launch recovery', (phase) => {
    const store = openStore(':memory:');
    const owner = store.createOwnerId();
    registerLiveOwner(owner);
    const attempted = phase === 'reviewing' ? 'attemptedReviewers' : 'attemptedCritics';
    const candidate = { phase, headSha: 'head', baseSha: 'base', repair: false };
    try {
      store.insertProject({ id: 'trial', dir: '/trial', name: 'Trial', status: 'active',
        allowedModels: ['first', 'second'], mainModel: 'first', config: { callBudget: 8 } });
      store.insertRequirement({ id: 'r', projectId: 'trial', title: 'Candidate', detail: '', acceptance: [],
        status: 'pending', ord: 1, merged: false });
      store.updateRequirement('r', { phase, phasePayload: { candidateHeadSha: 'head', candidateBaseSha: 'base' } });
      expect(store.claimRequirement('r', owner)).toBe(true);
      const reserve = (modelId: string, ownerId = owner, repair = false) => store.reserveProjectInvocation('trial', ownerId, {
        requirementId: 'r', modelId, state: 'reserved', role: phase === 'reviewing' ? 'reviewer' : 'critic',
        reviewCandidate: { ...candidate, repair },
      })!;

      const canceled = reserve('first');
      expect(store.getRequirement('r')?.phasePayload[attempted] ?? []).toEqual([]);
      expect(() => reserve('second')).toThrow(/reserved/i);
      expect(store.beginInvocationLaunch(canceled)).toBe(true);
      store.releaseUnstartedInvocation(canceled);
      expect(store.countProjectBudgetUsage('trial')).toBe(0);
      expect(store.getRequirement('r')?.phasePayload[attempted] ?? []).toEqual([]);

      const launched = reserve('first');
      expect(store.beginInvocationLaunch(launched)).toBe(true);
      expect(store.confirmInvocationLaunch(launched)).toBe(true);
      expect(store.getRequirement('r')?.phasePayload[attempted]).toEqual(['first']);
      const repair = reserve('first', owner, true);
      store.releaseUnstartedInvocation(repair);
      expect(store.getRequirement('r')?.phasePayload[attempted]).toEqual(['first']);

      const dead = 'pid:99999999:review-launch';
      store.updateRequirement('r', { claimedBy: dead, claimedAt: Date.now() });
      const ambiguous = reserve('second', dead);
      expect(store.beginInvocationLaunch(ambiguous)).toBe(true);
      expect(store.reconcileProjectInvocations('trial')).toBe(1);
      expect(store.getRequirement('r')?.phasePayload[attempted]).toEqual(['first', 'second']);
    } finally {
      unregisterLiveOwner(owner);
      store.close();
    }
  });

  it('upgrades a v1 ledger without inferring historical timeouts or changing its budget', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ensem-v1-upgrade-'));
    const path = join(dir, 'ensem.db');
    try {
      const store = openStore(path);
      store.insertProject({ id: 'trial', dir, name: 'Trial', status: 'active', allowedModels: ['m'],
        mainModel: 'm', config: { callBudget: 16 } });
      store.insertCall({ id: 'old', projectId: 'trial', requirementId: null, modelId: 'm',
        role: 'reviewer', round: 1, durationMs: 240059, invocations: 5 });
      store.close();
      const old = new DatabaseSync(path);
      old.exec(`ALTER TABLE calls DROP COLUMN attempts_json;
        ALTER TABLE call_reservations DROP COLUMN attempt_json;
        ALTER TABLE requirements DROP COLUMN model_plan_json;
        ALTER TABLE request_ledger DROP COLUMN plan_json;
        UPDATE schema_meta SET value = '1' WHERE key = 'schema_version';`);
      old.close();
      const upgraded = openStore(path);
      try {
        expect(upgraded.countProjectBudgetUsage('trial')).toBe(5);
        expect(upgraded.listProjectCalls('trial')[0]).toMatchObject({ id: 'old', invocations: 5, attempts: [] });
        expect(upgraded.getProject('trial')?.config).toMatchObject({ callBudget: 16,
          renewalPolicy: { initialSeconds: 240, extensionSeconds: 60, maxSeconds: 600 } });
      } finally { upgraded.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('upgrades a v3 ledger and preserves the prior meaning of each reservation state', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ensem-v3-launch-upgrade-'));
    const path = join(dir, 'ensem.db');
    const owner = 'pid:99999999:old-cli';
    try {
      const store = openStore(path);
      store.insertProject({ id: 'trial', dir, name: 'Trial', status: 'active', allowedModels: ['m'],
        mainModel: 'm', config: { callBudget: 3 } });
      const reserved = store.reserveProjectInvocation('trial', owner, { state: 'reserved' })!;
      const dispatched = store.reserveProjectInvocation('trial', owner)!;
      store.close();

      const old = new DatabaseSync(path);
      old.prepare('UPDATE call_reservations SET attempt_json = NULL WHERE id = ?').run(reserved);
      old.exec(`ALTER TABLE call_reservations DROP COLUMN launching_at;
        UPDATE schema_meta SET value = '3' WHERE key = 'schema_version';`);
      old.close();

      const upgraded = openStore(path);
      try {
        expect(upgraded.schemaVersion()).toBe(CURRENT_SCHEMA_VERSION);
        expect(upgraded.reconcileProjectInvocations('trial')).toBe(1);
        expect(upgraded.reconcileProjectInvocations('trial')).toBe(0);
        expect(upgraded.countProjectBudgetUsage('trial')).toBe(1);
        expect(upgraded.listProjectCalls('trial')).toMatchObject([
          { id: `interrupted-${dispatched}`, attempts: [{ outcome: 'interrupted' }] },
        ]);
        expect(upgraded.listUnconfirmedCalls({ projectId: 'trial' })).toEqual([]);
      } finally { upgraded.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('upgrades a v4 database while keeping an existing incubation checkpoint', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ensem-v4-incubation-upgrade-'));
    const path = join(dir, 'ensem.db');
    try {
      const store = openStore(path);
      try {
        store.insertChatThread({ id: 't', title: 'Stored thread', mainModel: 'm', participants: ['m'] });
        store.insertIncubation({ id: 'i', threadId: 't', stage: 'planning', targetDir: dir,
          slug: 'fixture', designVersion: 2, approvedDesignVersion: 2 });
      } finally {
        store.close();
      }

      const old = new DatabaseSync(path);
      try {
        old.exec(`DROP TABLE incubation_admissions;
          ALTER TABLE incubations DROP COLUMN options_json;
          UPDATE schema_meta SET value = '4' WHERE key = 'schema_version';`);
      } finally {
        old.close();
      }

      const upgraded = openStore(path);
      try {
        expect(upgraded.schemaVersion()).toBe(CURRENT_SCHEMA_VERSION);
        expect(upgraded.getIncubation('i')).toMatchObject({ stage: 'planning', approvedDesignVersion: 2 });
        expect(upgraded.updateIncubation('i', { options: { autoRun: false } }).options).toEqual({ autoRun: false });
        const claim = { threadId: 't', targetDir: dir, ownerId: upgraded.createOwnerId(), expectedIncubationId: 'i' };
        expect(upgraded.claimIncubationAdmission(claim)).toEqual({ status: 'claimed', incubationId: 'i' });
        upgraded.releaseIncubationAdmission(claim.threadId, claim.ownerId);
        expect(upgraded.claimChatTurn('t', { requestId: 'chat', text: 'Blocked by the checkpoint', queue: ['m'] }))
          .toEqual({ status: 'busy', activeTurnId: 'incubation:i' });
      } finally {
        upgraded.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('persists fast plans and compares the immutable plan on replay', () => {
    const store = openStore(':memory:');
    try {
      store.insertProject({ id: 'plan-project', name: 'Plan', dir: '/tmp/plan', status: 'active',
        allowedModels: ['writer', 'reviewer'], mainModel: 'writer', config: { callBudget: 5 } });
      const input = { requestId: 'plan-request', title: 'Test', detail: 'Test', kind: 'test',
        acceptance: ['passes'], modelPlan: { writers: ['writer'], reviewers: ['reviewer'] } };
      const created = store.enqueueFastRequirement('plan-project', input);
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      expect(created.requirement).toMatchObject({ kind: 'test', acceptance: ['passes'], modelPlan: input.modelPlan });
      store.updateRequirement(created.requirement.id, { kind: 'code', acceptance: ['changed later'] });
      expect(store.enqueueFastRequirement('plan-project', input)).toMatchObject({ ok: true, deduplicated: true });
      expect(store.enqueueFastRequirement('plan-project', { ...input, acceptance: ['changed'] }))
        .toMatchObject({ ok: false, reason: 'request_id_conflict' });
      expect(store.enqueueFastRequirement('plan-project', { ...input, modelPlan: { writers: ['reviewer'] } }))
        .toMatchObject({ ok: false, reason: 'request_id_conflict' });
      expect(() => store.enqueueFastRequirement('plan-project', { ...input, requestId: 'bad-model', modelPlan: { writers: ['other'] } }))
        .toThrow(/model/i);
    } finally {
      store.close();
    }
  });
  it('rejects unknown requirement phases at the store boundary', () => {
    const store = openStore(':memory:');
    try {
      store.insertProject({ id: 'phase-project', name: 'Phase', dir: '/tmp/phase', status: 'active',
        allowedModels: ['writer'], mainModel: 'writer', config: { callBudget: 5 } });
      expect(() => store.insertRequirement({
        id: 'phase-bad', projectId: 'phase-project', title: 'Bad', status: 'pending', ord: 1, merged: false,
        phase: 'writingg' as never,
      })).toThrow();
      const req = store.insertRequirement({
        id: 'phase-good', projectId: 'phase-project', title: 'Good', status: 'pending', ord: 2, merged: false,
      });
      expect(req.phase).toBe('writing');
      expect(() => store.updateRequirement('phase-good', { phase: 'writingg' as never })).toThrow();
      expect(store.getRequirement('phase-good')?.phase).toBe('writing');
    } finally {
      store.close();
    }
  });
  it('setActiveProject enforces a single active project', () => {
    const store = openStore(':memory:');
    try {
      store.insertProject({
        id: 'p-a',
        name: 'Alpha',
        dir: '/tmp/alpha',
        status: 'paused',
        allowedModels: ['claude-opus', 'gpt-codex'],
        mainModel: 'claude-opus',
        config: { callBudget: 50 },
      });
      store.insertProject({
        id: 'p-b',
        name: 'Beta',
        dir: '/tmp/beta',
        status: 'paused',
        allowedModels: ['gemini-pro', 'deepseek-flash'],
        mainModel: 'gemini-pro',
        config: { callBudget: 30 },
      });

      store.setActiveProject('p-a');
      expect(store.getProject('p-a')?.status).toBe('active');
      expect(store.getProject('p-b')?.status).toBe('paused');

      {
        store.setActiveProject('p-b');
        const list = store.listProjects();
        expect(list.find((p) => p.id === 'p-a')?.status).toBe('paused');
        expect(list.find((p) => p.id === 'p-b')?.status).toBe('active');

        // 即使直接通过 updateProject 或 insertProject 写入 active，也必须保持全局唯一 active。
        store.updateProject('p-a', { status: 'active' });
        expect(store.getProject('p-a')?.status).toBe('active');
        expect(store.getProject('p-b')?.status).toBe('paused');

        store.insertProject({
          id: 'p-c',
          name: 'Gamma',
          dir: '/tmp/gamma',
          status: 'active',
          allowedModels: ['gpt-codex'],
          mainModel: 'gpt-codex',
          config: { callBudget: 20 },
        });
        expect(store.getProject('p-c')?.status).toBe('active');
        expect(store.getProject('p-a')?.status).toBe('paused');
      }
    } finally {
      store.close();
    }
  });

  it('reopening a file db returns saved rows', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ensem-store-'));
    const dbPath = join(dir, 'ensem.db');
    try {
      const s1 = openStore(dbPath);
      s1.insertProject({
        id: 'p1',
        name: 'Demo',
        dir: '/tmp/demo',
        status: 'active',
        allowedModels: ['claude-opus', 'gpt-codex'],
        mainModel: 'claude-opus',
        config: { callBudget: 40 },
      });
      s1.insertRequirement({
        id: 'r1',
        projectId: 'p1',
        title: 'Build greeting',
        detail: 'Write hello.ts and test',
        kind: 'code',
        status: 'running',
        ord: 1,
        merged: false,
      });
      s1.insertCall({
        id: 'c1',
        projectId: 'p1',
        requirementId: 'r1',
        modelId: 'gpt-codex',
        role: 'writer',
        round: 1,
        verdict: 'pass',
        durationMs: 1250,
        costUsd: 0.04,
        sessionId: 'sess-1',
      });
      s1.close();

      const s2 = openStore(dbPath);
      try {
        expect(s2.listProjects()).toHaveLength(1);
        expect(s2.getProject('p1')?.allowedModels).toEqual(['claude-opus', 'gpt-codex']);
        const reqs = s2.listRequirements('p1');
        expect(reqs).toHaveLength(1);
        expect(reqs[0]).toMatchObject({
          id: 'r1',
          title: 'Build greeting',
          detail: 'Write hello.ts and test',
          kind: 'code',
          status: 'running',
          ord: 1,
          merged: false,
        });
        const calls = s2.listCalls('r1');
        expect(calls).toHaveLength(1);
        expect(calls[0]).toMatchObject({
          id: 'c1',
          projectId: 'p1',
          requirementId: 'r1',
          modelId: 'gpt-codex',
          role: 'writer',
          round: 1,
          verdict: 'pass',
          durationMs: 1250,
          costUsd: 0.04,
          sessionId: 'sess-1',
        });
        expect(s2.countProjectCalls('p1')).toBe(1);
      } finally {
        s2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('project config round-trips and updates cleanly', () => {
    const store = openStore(':memory:');
    try {
      store.insertProject({
        id: 'p1',
        name: 'CfgProj',
        dir: '/tmp/cfg',
        status: 'paused',
        allowedModels: ['gpt-codex'],
        mainModel: 'gpt-codex',
        config: {
          setupCommand: 'pnpm install --frozen-lockfile',
          checkCommand: 'pnpm test && pnpm typecheck',
          callBudget: 25,
        },
      });
      expect(store.getProject('p1')?.config).toEqual({
        renewalPolicy: { initialSeconds: 240, extensionSeconds: 60, maxSeconds: 600 },
        setupCommand: 'pnpm install --frozen-lockfile',
        checkCommand: 'pnpm test && pnpm typecheck',
        callBudget: 25,
      });

      store.updateProject('p1', {
        allowedModels: ['gpt-codex', 'gemini-pro'],
        mainModel: 'gemini-pro',
        config: { checkCommand: 'pnpm test', callBudget: 60 },
      });
      expect(store.getProject('p1')).toMatchObject({
        allowedModels: ['gpt-codex', 'gemini-pro'],
        mainModel: 'gemini-pro',
        config: { checkCommand: 'pnpm test', callBudget: 60 },
      });
      expect(store.getProject('p1')?.config.setupCommand).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it('initializes the current schema, supports nullable project_id for group rows, and rejects unknown versions', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ensem-v1-base-'));
    const dbPath = join(dir, 'v1.db');
    const badPath = join(dir, 'v2.db');
    try {
      const store = openStore(dbPath);
      try {
        expect(store.schemaVersion()).toBe(CURRENT_SCHEMA_VERSION);
        store.insertChatThread({
          id: 'lobby-t1',
          title: 'Lobby Thread',
          participants: ['claude-opus'],
          mainModel: 'claude-opus',
        });
      } finally {
        store.close();
      }

      // 验证 v3 允许 calls / call_reservations / inbox_items 的 project_id 为 NULL（绑定 thread_id）
      const raw = new DatabaseSync(dbPath);
      try {
        raw.exec(`
          INSERT INTO calls (id, project_id, thread_id, requirement_id, model_id, role, round, duration_ms, invocations, created_at)
          VALUES ('group-call-1', NULL, 'lobby-t1', NULL, 'claude-opus', 'discussant', 1, 10, 1, 1700000000000);
          INSERT INTO call_reservations (id, project_id, thread_id, requirement_id, model_id, role, round, owner_id, state, created_at)
          VALUES ('group-res-1', NULL, 'lobby-t1', NULL, 'claude-opus', 'discussant', 1, 'pid:1:g', 'reserved', 1700000000000);
          INSERT INTO inbox_items (id, project_id, thread_id, requirement_id, delegation_id, kind, reason, from_model, text, status, created_at)
          VALUES ('group-inbox-1', NULL, 'lobby-t1', NULL, NULL, 'question', 'other', 'claude-opus', 'Lobby?', 'pending', 1700000000000);
        `);
      } finally {
        raw.close();
      }

      const rawBad = new DatabaseSync(badPath);
      rawBad.exec(`
        CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO schema_meta (key, value) VALUES ('schema_version', '99');
      `);
      rawBad.close();
      expect(() => openStore(badPath)).toThrow(/newer than supported version/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists messages by scope, inbox items, events, and quality scores', () => {
    const store = openStore(':memory:');
    try {
      store.insertProject({
        id: 'p1',
        name: 'Proj',
        dir: '/tmp/p1',
        status: 'active',
        allowedModels: ['claude-opus', 'gpt-codex'],
        mainModel: 'claude-opus',
        config: { callBudget: 50 },
      });
      store.insertRequirement({
        id: 'r1',
        projectId: 'p1',
        title: 'Task 1',
        detail: 'Details',
        kind: 'code',
        status: 'pending',
        ord: 1,
        merged: false,
      });

      store.insertMessage({ id: 'm1', scope: 'lobby', sender: 'user', text: 'idea in lobby' });
      store.insertMessage({ id: 'm2', scope: { projectId: 'p1' }, sender: 'claude-opus', roleTag: 'main', text: 'project reply' });
      expect(store.listMessages('lobby').map((m) => m.id)).toEqual(['m1']);
      expect(store.listMessages({ projectId: 'p1' })).toMatchObject([
        { id: 'm2', sender: 'claude-opus', roleTag: 'main', text: 'project reply' },
      ]);

      store.insertInboxItem({
        id: 'in-1',
        projectId: 'p1',
        kind: 'approval',
        from: 'gpt-codex',
        text: 'Allow symlink write?',
        status: 'pending',
      });
      store.updateInboxItem('in-1', { status: 'answered', answer: true });
      expect(store.getInboxItem('in-1')).toMatchObject({
        id: 'in-1',
        status: 'answered',
        answer: true,
      });

      store.insertEvent({ id: 'e1', projectId: 'p1', requirementId: 'r1', type: 'call.finished', payload: { ok: true } });
      expect(store.listEvents('p1')).toMatchObject([{ id: 'e1', type: 'call.finished', payload: { ok: true } }]);

      store.insertQualityScore({ id: 'q1', requirementId: 'r1', modelId: 'gpt-codex', score: 4, reason: 'clean', by: 'reviewer' });
      expect(store.listQualityScores('r1')).toMatchObject([
        { id: 'q1', modelId: 'gpt-codex', score: 4, reason: 'clean', by: 'reviewer' },
      ]);
    } finally {
      store.close();
    }
  });

  it('supports atomic requirement claiming, selected project persistence across pause, invocation-sum call count, and once-only inbox consumption', () => {
    const store = openStore(':memory:');
    try {
      store.insertProject({
        id: 'p1',
        name: 'Proj1',
        dir: '/tmp/p1',
        status: 'active',
        allowedModels: ['gpt-codex'],
        mainModel: 'gpt-codex',
        config: { callBudget: 10 },
      });
      // 暂停项目后，selected 仍然保留为 p1，不会出现找不到目标项目
      store.updateProject('p1', { status: 'paused' });
      expect(store.getProject('p1')?.status).toBe('paused');
      expect(store.getSelectedProject()?.id).toBe('p1');

      store.insertRequirement({
        id: 'r1',
        projectId: 'p1',
        title: 'Task',
        status: 'pending',
        ord: 1,
        merged: false,
      });

      // 两个执行器竞争同一 pending 需求：只有第一个抢占成功
      expect(store.claimRequirement('r1', 'worker-A')).toBe(true);
      expect(store.claimRequirement('r1', 'worker-B')).toBe(false);
      // 同一 owner 重入幂等成功
      expect(store.claimRequirement('r1', 'worker-A')).toBe(true);

      // countProjectCalls 按 invocations 累加（含格式重试产生的第 2 次启动）
      store.insertCall({
        id: 'c-retry',
        projectId: 'p1',
        requirementId: 'r1',
        modelId: 'gpt-codex',
        role: 'writer',
        round: 1,
        durationMs: 200,
        invocations: 2,
      });
      expect(store.countProjectCalls('p1')).toBe(2);

      // 已回答收件箱条目只允许被消费一次
      store.insertInboxItem({
        id: 'esc-1',
        projectId: 'p1',
        requirementId: 'r1',
        kind: 'escalation',
        from: 'gpt-codex',
        text: 'Need hint',
        status: 'pending',
      });
      store.answerInboxItem('esc-1', 'Use approach X');

      const firstConsume = store.consumeAnsweredInboxItems('p1');
      expect(firstConsume).toHaveLength(1);
      expect(firstConsume[0]?.answer).toBe('Use approach X');

      const secondConsume = store.consumeAnsweredInboxItems('p1');
      expect(secondConsume).toEqual([]);

      // 存活 owner 锁不能被其他 worker 抢占，但已退出死进程（不存在的 PID）的遗留锁可被新 worker 回收接管
      store.insertRequirement({
        id: 'r-stale',
        projectId: 'p1',
        title: 'Stale crash task',
        status: 'pending',
        ord: 2,
        merged: false,
      });
      // 模拟 PID 99999999（不存在的死进程）遗留了 running 锁
      expect(store.claimRequirement('r-stale', 'pid:99999999:dead-token')).toBe(true);
      expect(store.claimRequirement('r-stale', 'pid:' + process.pid + ':new-worker')).toBe(true);
      expect(store.getRequirement('r-stale')?.claimedBy).toBe('pid:' + process.pid + ':new-worker');
    } finally {
      store.close();
    }
  });

  it('M1.3: enforces SQLite atomic invocation reservations and delegation claims across connections, and reclaims dead-PID reservations', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ensem-store-m13-'));
    const dbPath = join(dir, 'ensem.db');
    try {
      const s1 = openStore(dbPath);
      const s2 = openStore(dbPath);
      try {
        expect(s1.schemaVersion()).toBe(CURRENT_SCHEMA_VERSION);
        s1.insertProject({
          id: 'p-m13',
          name: 'M13',
          dir: '/tmp/m13',
          status: 'active',
          selected: true,
          allowedModels: ['gpt-codex'],
          mainModel: 'gpt-codex',
          config: { callBudget: 1 },
        });
        s1.insertRequirement({
          id: 'r-v4',
          projectId: 'p-m13',
          title: 'Baseline req',
          status: 'pending',
          ord: 1,
          merged: false,
          approvedCommit: 'sha-old',
        });
        expect(s1.getRequirement('r-v4')?.approvedCommit).toBe('sha-old');
        expect(s1.getRequirement('r-v4')?.criticApprovedCommit).toBeUndefined();

        s1.updateRequirement('r-v4', { criticApprovedCommit: 'sha-critic' });
        expect(s2.getRequirement('r-v4')?.criticApprovedCommit).toBe('sha-critic');

        // 2. 双连接争抢预算为 1 的预约票：s1 拿到唯一预约后，s2 看到在途占用被拒绝
        const ownerA = `pid:${process.pid}:worker-a`;
        const ownerB = `pid:${process.pid}:worker-b`;
        const ticketA = s1.reserveProjectInvocation('p-m13', ownerA);
        expect(ticketA).not.toBeNull();
        expect(s2.countProjectBudgetUsage('p-m13')).toBe(1);
        expect(s2.reserveProjectInvocation('p-m13', ownerB)).toBeNull();

        // 原子转正：插入调用记录同时释放预约票，总占用保持 1，账本为 1
        s1.insertCall(
          {
            id: 'c-atomic-1',
            projectId: 'p-m13',
            requirementId: null,
            modelId: 'gpt-codex',
            role: 'discussant',
            round: 1,
            durationMs: 10,
            invocations: 1,
          },
          { releaseReservationIds: [ticketA!] },
        );
        expect(s2.countProjectCalls('p-m13')).toBe(1);
        expect(s2.countProjectBudgetUsage('p-m13')).toBe(1);
        expect(s2.reserveProjectInvocation('p-m13', ownerB)).toBeNull();

        // 3. 扩容到 2 后，区分确定未启动(reserved)与已派发结果未知(dispatched)：
        // - reserved 死 PID 预约被回收退额；
        // - dispatched 死 PID 预约绝不退额，原子转正为 interrupted 调用保留计费。
        s1.patchProjectConfig('p-m13', (cfg) => ({ ...cfg, callBudget: 2 }));
        const deadReserved = s1.reserveProjectInvocation('p-m13', 'pid:99999999:crashed-reserved', {
          state: 'reserved',
        });
        expect(deadReserved).not.toBeNull();
        const reclaimedAfterReserved = s2.reserveProjectInvocation('p-m13', ownerB, {
          state: 'reserved',
        });
        expect(reclaimedAfterReserved).not.toBeNull();
        s2.releaseProjectInvocations([reclaimedAfterReserved!]);

        const deadDispatched = s1.reserveProjectInvocation(
          'p-m13',
          'pid:99999999:crashed-dispatched',
          { modelId: 'gpt-codex', role: 'discussant', round: 1, state: 'dispatched' },
        );
        expect(deadDispatched).not.toBeNull();
        // 已派发的死 PID 尝试计入占用，s2 尝试再领第 2 个名额必须被拒且该尝试转正为 interrupted 调用
        expect(s2.countProjectBudgetUsage('p-m13')).toBe(2);
        expect(s2.reserveProjectInvocation('p-m13', ownerB)).toBeNull();
        expect(s2.countProjectCalls('p-m13')).toBe(2);
        expect(
          s2.listProjectCalls('p-m13').some((c) => c.verdict === 'interrupted' && c.modelId === 'gpt-codex'),
        ).toBe(true);

        // 4. 双连接原子委托槽位互斥：A 认领后 B 被拒且绝不覆盖 A；释放 owner 后 B 仍被 pending_delegation 拒绝；仅 resume 可认领
        const claimA = s1.claimNewDelegation('p-m13', {
          topic: 'Delegation A',
          strictCritic: false,
          ownerId: ownerA,
        });
        expect(claimA.ok).toBe(true);

        const claimB = s2.claimNewDelegation('p-m13', {
          topic: 'Delegation B',
          strictCritic: true,
          ownerId: ownerB,
        });
        expect(claimB.ok).toBe(false);
        if (!claimB.ok) {
          expect(claimB.reason).toBe('active_delegation');
          expect(claimB.existing?.topic).toBe('Delegation A');
        }
        expect(s1.getDelegation('p-m13')?.topic).toBe('Delegation A');

        // A 释放 ownerId 进入待恢复态后，新请求 B 依然不得覆盖待恢复委托 A，而 resume 的 claimExistingDelegation 可认领 A
        expect(
          s1.updatePendingDelegation('p-m13', ownerA, (cur) => {
            const { ownerId: _o, claimedAt: _c, ...rest } = cur;
            return rest;
          }),
        ).toBe(true);
        const claimBAfterPause = s2.claimNewDelegation('p-m13', {
          topic: 'Delegation B2',
          strictCritic: false,
          ownerId: ownerB,
        });
        expect(claimBAfterPause.ok).toBe(false);
        if (!claimBAfterPause.ok) {
          expect(claimBAfterPause.reason).toBe('pending_delegation');
        }

        const resumeClaim = s2.claimExistingDelegation('p-m13', ownerB);
        expect(resumeClaim.ok).toBe(true);
        if (resumeClaim.ok) {
          expect(resumeClaim.delegation.topic).toBe('Delegation A');
          expect(resumeClaim.delegation.ownerId).toBe(ownerB);
        }
      } finally {
        s1.close();
        s2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('M1.4: rolls back partial split on mid-transaction failure, deduplicates split by delegationId, and atomically consumes inbox answer into bound delegation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ensem-store-m14-'));
    const dbPath = join(dir, 'ensem.db');
    try {
      const store = openStore(dbPath);
      try {
        store.insertProject({
          id: 'p-m14',
          name: 'M14',
          dir: '/tmp/m14',
          status: 'active',
          allowedModels: ['claude-opus', 'gpt-codex'],
          mainModel: 'claude-opus',
          config: { callBudget: 10 },
        });
        const owner = `pid:${process.pid}:worker-m14`;
        // 1. 绑定委托 ID 的收件箱问题：归属不同委托时绝不误消费；归属匹配时单事务消费并写入 qaHistory，重复调用幂等
        store.putDelegation('p-m14', { id: 'del-other', topic: 'Earlier topic', strictCritic: false, ownerId: owner });
        store.insertInboxItem({
          id: 'q-wrong-del',
          projectId: 'p-m14',
          requirementId: null,
          delegationId: 'del-other',
          kind: 'question',
          from: 'claude-opus',
          text: 'Other delegation Q?',
          status: 'pending',
        });
        expect(store.updatePendingDelegation('p-m14', owner, () => null)).toBe(true);
        const claimed = store.claimNewDelegation('p-m14', {
          id: 'del-14',
          topic: 'Atomic split and QA',
          strictCritic: true,
          ownerId: owner,
        });
        expect(claimed.ok).toBe(true);
        store.answerInboxItem('q-wrong-del', 'WRONG_ANS');
        const wrongRes = store.consumeInboxAnswerIntoDelegation('p-m14', 'q-wrong-del');
        expect(wrongRes.consumed).toBe(false);
        expect(store.getInboxItem('q-wrong-del')?.consumedAt).toBeUndefined();

        store.insertInboxItem({
          id: 'q-right-del',
          projectId: 'p-m14',
          requirementId: null,
          delegationId: 'del-14',
          kind: 'question',
          from: 'claude-opus',
          text: 'Target label?',
          status: 'pending',
        });
        store.answerInboxItem('q-right-del', 'LABEL_14');
        const rightRes = store.consumeInboxAnswerIntoDelegation('p-m14', 'q-right-del', {
          expectedOwnerId: owner,
          delegationId: 'del-14',
        });
        expect(rightRes.consumed).toBe(true);
        expect(rightRes.qaHistory).toEqual([
          { question: 'Target label?', answer: 'LABEL_14', inboxItemId: 'q-right-del' },
        ]);
        expect(store.getInboxItem('q-right-del')?.consumedAt).toBeDefined();
        expect(store.getDelegation('p-m14')?.qaHistory).toHaveLength(1);

        // 二次调用完全幂等
        const repeatRes = store.consumeInboxAnswerIntoDelegation('p-m14', 'q-right-del');
        expect(repeatRes.consumed).toBe(false);
        expect(store.getDelegation('p-m14')?.qaHistory).toHaveLength(1);

        // 2. 用持久化数据库触发器模拟“插入 one 后插入 two 时崩溃失败”：事务必须整体回滚（0 条残留，委托仍保留）
        const injector = new DatabaseSync(dbPath);
        try {
          injector.exec(`
            CREATE TRIGGER abort_second_split
            BEFORE INSERT ON requirements
            WHEN NEW.split_index = 1
            BEGIN
              SELECT RAISE(ABORT, 'INJECTED_SPLIT_FAILURE');
            END;
          `);
        } finally {
          injector.close();
        }

        expect(() =>
          store.commitRequirementSplit({
            projectId: 'p-m14',
            delegationId: 'del-14',
            expectedDelegationOwnerId: owner,
            keepStrictCritic: true,
            items: [
              { title: 'one', detail: 'd1', kind: 'code', acceptance: ['a1'], highRisk: false },
              { title: 'two', detail: 'd2', kind: 'code', acceptance: ['a2'], highRisk: false },
            ],
          }),
        ).toThrow(/INJECTED_SPLIT_FAILURE/);

        expect(store.listRequirements('p-m14')).toHaveLength(0);
        expect(store.getDelegation('p-m14')?.id).toBe('del-14');

        // 移除故障触发器后重试：同一事务原子写入 one、two 并清除 pendingDelegation（保留 strictCritic）
        const cleaner = new DatabaseSync(dbPath);
        try {
          cleaner.exec('DROP TRIGGER abort_second_split');
        } finally {
          cleaner.close();
        }

        const firstBatch = store.commitRequirementSplit({
          projectId: 'p-m14',
          delegationId: 'del-14',
          expectedDelegationOwnerId: owner,
          keepStrictCritic: true,
          items: [
            { title: 'one', detail: 'd1', kind: 'code', acceptance: ['a1'], highRisk: false },
            { title: 'two', detail: 'd2', kind: 'code', acceptance: ['a2'], highRisk: false },
          ],
        });
        expect(firstBatch.map((r) => r.title)).toEqual(['one', 'two']);
        expect(firstBatch.every((r) => r.strictCritic === true)).toBe(true);
        expect(store.getDelegation('p-m14')).toBeUndefined();
        expect(store.getProject('p-m14')?.config.strictCritic).toBeUndefined();

        // 以同一 delegationId 再次提交，幂等去重返回原有两项，绝不产生重复需求
        const dupBatch = store.commitRequirementSplit({
          projectId: 'p-m14',
          delegationId: 'del-14',
          items: [
            { title: 'one', detail: 'd1', kind: 'code', acceptance: ['a1'], highRisk: false },
            { title: 'two', detail: 'd2', kind: 'code', acceptance: ['a2'], highRisk: false },
          ],
        });
        expect(dupBatch.map((r) => r.id)).toEqual(firstBatch.map((r) => r.id));
        expect(store.listRequirements('p-m14').map((r) => r.title)).toEqual(['one', 'two']);
      } finally {
        store.close();
      }

      // 3. 验证基线 v1 下死 PID 的 dispatched 预约仍占用预算，并在 reconcileProjectInvocations 时原子转正为 interrupted
      const deadPath = join(dir, 'dead-res.db');
      const seeded = openStore(deadPath);
      try {
        seeded.insertProject({
          id: 'p-dead',
          name: 'DeadRes',
          dir: '/tmp/p-dead',
          status: 'active',
          allowedModels: ['gpt-codex'],
          mainModel: 'gpt-codex',
          config: { callBudget: 1 },
        });
        expect(seeded.reserveProjectInvocation('p-dead', 'pid:99999999:dead-v1')).toBeTruthy();
      } finally {
        seeded.close();
      }

      const reopened = openStore(deadPath);
      try {
        expect(reopened.schemaVersion()).toBe(CURRENT_SCHEMA_VERSION);
        expect(reopened.countProjectBudgetUsage('p-dead')).toBe(1);
        expect(reopened.reconcileProjectInvocations('p-dead')).toBe(1);
        expect(reopened.countProjectCalls('p-dead')).toBe(1);
        expect(reopened.listProjectCalls('p-dead')[0]?.verdict).toBe('interrupted');
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
