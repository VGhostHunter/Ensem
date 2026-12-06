import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { classifyAnswer, parseBudgetAuthorization, parseBudgetIntent } from '../answer.ts';
import { CURRENT_SCHEMA_VERSION, SchemaVersionError } from './db.ts';
import { DispatchChangedError, openStore } from './repos.ts';
import type { Store } from './repos.ts';

function seedProject(store: Store, id = 'p', callBudget = 10): void {
  store.insertProject({
    id,
    name: id,
    dir: `/tmp/${id}`,
    status: 'active',
    allowedModels: ['lead', 'writer'],
    mainModel: 'lead',
    config: { callBudget },
  });
}

describe('schema v1 baseline & structured store contracts', () => {
  it('initializes the current schema with required indexes and structured inbox / delegation columns', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ensem-v1-'));
    const path = join(dir, 'ensem.db');
    try {
      const store = openStore(path);
      try {
        expect(store.schemaVersion()).toBe(CURRENT_SCHEMA_VERSION);
        seedProject(store);
        store.putDelegation('p', {
          id: 'del-base',
          topic: 'baseline topic',
          strictCritic: true,
          plan: 'saved plan',
          effectiveMainId: 'lead',
          qaHistory: [{ question: 'Q?', answer: 'A', inboxItemId: 'i-q' }],
          discussionSteps: { 'proposal:lead': { json: { a: 1 }, sessionId: 's1' } },
        });
        store.insertInboxItem({
          id: 'i-budget',
          projectId: 'p',
          kind: 'escalation',
          reason: 'budget',
          from: 'lead',
          text: 'Project call budget (10) reached',
          status: 'answered',
          answer: '+3',
          answeredAt: 1700000000001,
        });
        expect(store.getInboxItem('i-budget')).toMatchObject({
          reason: 'budget',
          answerKind: 'budget_increase',
          answerDelta: 3,
        });
      } finally {
        store.close();
      }

      const check = new DatabaseSync(path);
      try {
        const cfg = check.prepare('SELECT config_json FROM projects WHERE id = ?').get('p') as {
          config_json: string;
        };
        expect(cfg.config_json).not.toContain('pendingDelegation');
        const indexNames = (
          check
            .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
            .all() as Array<{ name: string }>
        ).map((r) => r.name);
        expect(indexNames).toContain('idx_requirements_delegation');
        expect(indexNames).toContain('idx_inbox_requirement_status');
      } finally {
        check.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stores delegations and discussion checkpoints in their own tables, never in config_json', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ensem-v8-del-'));
    const path = join(dir, 'ensem.db');
    try {
      const store = openStore(path);
      try {
        seedProject(store);
        const claim = store.claimNewDelegation('p', { id: 'del-1', topic: 'T', strictCritic: false, ownerId: 'pid:1:a' });
        expect(claim.ok).toBe(true);
        store.insertCall(
          { id: 'c1', projectId: 'p', requirementId: null, modelId: 'lead', role: 'discussant', round: 1, durationMs: 1 },
          { discussion: { delegationId: 'del-1', ownerId: 'pid:1:a', key: 'proposal:lead', step: { json: { ok: true }, sessionId: 's' } } },
        );
        expect(store.getDelegation('p')?.discussionSteps).toEqual({ 'proposal:lead': { json: { ok: true }, sessionId: 's' } });

        const raw = new DatabaseSync(path);
        try {
          expect((raw.prepare('SELECT config_json FROM projects').get() as { config_json: string }).config_json).not.toContain('del-1');
          expect(Number((raw.prepare('SELECT COUNT(*) AS n FROM delegations').get() as { n: number }).n)).toBe(1);
          expect(Number((raw.prepare('SELECT COUNT(*) AS n FROM discussion_steps').get() as { n: number }).n)).toBe(1);
        } finally {
          raw.close();
        }

        // 删除委托时检查点级联删除。
        expect(store.updatePendingDelegation('p', 'pid:1:a', () => null)).toBe(true);
        expect(store.getDelegation('p')).toBeUndefined();
        const raw2 = new DatabaseSync(path);
        try {
          expect(Number((raw2.prepare('SELECT COUNT(*) AS n FROM discussion_steps').get() as { n: number }).n)).toBe(0);
        } finally {
          raw2.close();
        }
      } finally {
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('classifies answers once at the boundary and persists answer_kind', () => {
    const store = openStore(':memory:');
    try {
      seedProject(store, 'p', 10);
      const add = (id: string, kind: 'question' | 'approval' | 'escalation', reason?: 'budget') =>
        store.insertInboxItem({ id, projectId: 'p', kind, from: 'lead', text: id, status: 'pending', ...(reason ? { reason } : {}) });
      add('a-no', 'approval');
      add('a-yes', 'approval');
      add('e-retry', 'escalation');
      add('e-text', 'escalation');
      add('b-plus', 'escalation', 'budget');
      add('b-deny', 'escalation', 'budget');
      add('q', 'question');

      store.answerInboxItem('a-no', 'no');
      store.answerInboxItem('a-yes', true);
      store.answerInboxItem('e-retry', 'Retry.');
      store.answerInboxItem('e-text', 'use approach X');
      store.answerInboxItem('b-plus', '+5');
      store.answerInboxItem('b-deny', '不要增加预算');
      store.answerInboxItem('q', 'retry');

      expect(store.getInboxItem('a-no')?.answerKind).toBe('deny');
      expect(store.getInboxItem('a-yes')?.answerKind).toBe('approve');
      expect(store.getInboxItem('e-retry')?.answerKind).toBe('retry');
      expect(store.getInboxItem('e-text')?.answerKind).toBe('text');
      expect(store.getInboxItem('b-plus')).toMatchObject({ answerKind: 'budget_increase', answerDelta: 5 });
      expect(store.getInboxItem('b-plus')?.answerBudget).toBeUndefined();
      expect(store.getInboxItem('b-deny')?.answerKind).toBe('text');
      expect(store.getInboxItem('b-deny')?.answerBudget).toBeUndefined();
      // 问题的答复永远是文本，即使恰好写成 retry。
      expect(store.getInboxItem('q')?.answerKind).toBe('text');
    } finally {
      store.close();
    }
  });

  it('keeps the answer parsers pure and total', () => {
    expect(parseBudgetAuthorization('+5', 10)).toBe(15);
    expect(parseBudgetAuthorization('yes', 10)).toBe(20);
    expect(parseBudgetAuthorization('不要增加预算', 10)).toBeNull();
    expect(parseBudgetIntent('+5')).toEqual({ mode: 'delta', amount: 5 });
    expect(parseBudgetIntent('yes')).toEqual({ mode: 'delta', amount: 10 });
    expect(parseBudgetIntent('budget=25')).toEqual({ mode: 'target', target: 25 });
    expect(classifyAnswer({ kind: 'approval', reason: 'other' }, 'allow')).toEqual({ kind: 'approve' });
    expect(classifyAnswer({ kind: 'approval', reason: 'other' }, '同意')).toEqual({ kind: 'approve' });
    expect(classifyAnswer({ kind: 'approval', reason: 'other' }, 'whatever')).toEqual({ kind: 'deny' });
    expect(classifyAnswer({ kind: 'escalation', reason: 'budget' }, '+2')).toEqual({ kind: 'budget_increase', delta: 2 });
    expect(classifyAnswer({ kind: 'escalation', reason: 'budget' }, 'budget=25')).toEqual({ kind: 'budget_increase', budget: 25 });
  });

  it('updateRequirement writes only the patched columns', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ensem-v8-upd-'));
    const path = join(dir, 'ensem.db');
    try {
      const store = openStore(path);
      try {
        seedProject(store);
        store.insertRequirement({ id: 'r1', projectId: 'p', title: 'T', status: 'pending', ord: 1, merged: false });
        // 若 updateRequirement 仍然全列回写，把 claimed_by 等列写进 SET 会触发这些触发器。
        const raw = new DatabaseSync(path);
        try {
          raw.exec(`
            CREATE TRIGGER no_claim_write BEFORE UPDATE OF claimed_by, claimed_at, status, approved_commit, writer_session, merged
              ON requirements BEGIN SELECT RAISE(ABORT, 'column outside patch was written'); END;
          `);
        } finally {
          raw.close();
        }
        store.updateRequirement('r1', { title: 'Renamed', highRisk: true });
        expect(store.getRequirement('r1')).toMatchObject({ title: 'Renamed', highRisk: true, status: 'pending' });
      } finally {
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('updateRequirement keeps approved_base consistent with approved_commit', () => {
    const store = openStore(':memory:');
    try {
      seedProject(store);
      store.insertRequirement({ id: 'r1', projectId: 'p', title: 'T', status: 'pending', ord: 1, merged: false });
      store.updateRequirement('r1', { approvedBase: 'base-without-commit' });
      expect(store.getRequirement('r1')?.approvedBase).toBeUndefined();
      store.updateRequirement('r1', { approvedCommit: 'c1', approvedBase: 'b1' });
      expect(store.getRequirement('r1')).toMatchObject({ approvedCommit: 'c1', approvedBase: 'b1' });
      store.updateRequirement('r1', { status: 'running' });
      expect(store.getRequirement('r1')).toMatchObject({ approvedCommit: 'c1', approvedBase: 'b1', status: 'running' });
      // 更新新的 approvedCommit 且未传 approvedBase 时，必须清除旧的 approved_base，防止张冠李戴
      store.updateRequirement('r1', { approvedCommit: 'c2' });
      expect(store.getRequirement('r1')).toMatchObject({ approvedCommit: 'c2' });
      expect(store.getRequirement('r1')?.approvedBase).toBeUndefined();
      store.updateRequirement('r1', { approvedCommit: null });
      expect(store.getRequirement('r1')?.approvedBase).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it('redacts secrets in delegations, discussion_steps, and inbox_items.answer_json', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ensem-v8-redact-'));
    const path = join(dir, 'ensem.db');
    try {
      const s = openStore(path);
      try {
        seedProject(s);
        s.putDelegation('p', {
          id: 'd-sec',
          topic: 'Use key sk-secret1234567890ab',
          strictCritic: false,
          plan: 'Plan with ghp_1234567890abcdef',
          qaHistory: [{ question: 'token?', answer: 'sk-secret9999999999zz' }],
          discussionSteps: { 'p:lead': { json: { note: 'Bearer supersecretvalue12345' } } },
        });
        const del = s.getDelegation('p')!;
        expect(del.topic).not.toContain('sk-secret1234567890ab');
        expect(del.plan).not.toContain('ghp_1234567890abcdef');
        expect(JSON.stringify(del.qaHistory)).not.toContain('sk-secret9999999999zz');
        expect(JSON.stringify(del.discussionSteps)).not.toContain('supersecretvalue12345');

        s.insertInboxItem({ id: 'q-sec', projectId: 'p', kind: 'question', from: 'lead', text: 'key?', status: 'pending' });
        s.answerInboxItem('q-sec', 'use sk-secret1234567890ab');
        expect(String(s.getInboxItem('q-sec')?.answer)).not.toContain('sk-secret1234567890ab');
        expect(String(s.getInboxItem('q-sec')?.answer)).toContain('[REDACTED]');

        // P3-1: requirements.{title, detail, acceptance_json} 在 insert / split / update 三条入口均落库脱敏
        s.insertRequirement({
          id: 'r-sec-1',
          projectId: 'p',
          title: 'Use sk-secret1234567890ab',
          detail: 'Token ghp_1234567890abcdef',
          acceptance: ['Never echo Bearer supersecretvalue12345'],
          status: 'pending',
          ord: 1,
          merged: false,
        });
        const rSec1 = s.getRequirement('r-sec-1')!;
        expect(rSec1.title).not.toContain('sk-secret1234567890ab');
        expect(rSec1.detail).not.toContain('ghp_1234567890abcdef');
        expect(JSON.stringify(rSec1.acceptance)).not.toContain('supersecretvalue12345');

        s.updateRequirement('r-sec-1', {
          title: 'Updated sk-secret9999999999zz',
          detail: 'Updated ghp_abcdef1234567890',
          acceptance: ['Bearer anothersecretvalue9999'],
        });
        const rSec1Upd = s.getRequirement('r-sec-1')!;
        expect(rSec1Upd.title).not.toContain('sk-secret9999999999zz');
        expect(rSec1Upd.detail).not.toContain('ghp_abcdef1234567890');
        expect(JSON.stringify(rSec1Upd.acceptance)).not.toContain('anothersecretvalue9999');

        const [splitReq] = s.commitRequirementSplit({
          projectId: 'p',
          delegationId: 'd-sec',
          items: [
            {
              title: 'Split sk-secret5555555555aa',
              detail: 'Split ghp_5555555555abcdef',
              kind: 'code',
              highRisk: false,
              acceptance: ['Split Bearer splitsecretvalue12345'],
            },
          ],
        });
        expect(splitReq?.title).not.toContain('sk-secret5555555555aa');
        expect(splitReq?.detail).not.toContain('ghp_5555555555abcdef');
        expect(JSON.stringify(splitReq?.acceptance)).not.toContain('splitsecretvalue12345');

        // P2-3: insertInboxItem 对 question/approval 传 expectedOwnerId 时，若所有权不匹配则抛 DispatchChangedError 且整事务回滚
        s.claimRequirement('r-sec-1', 'owner-real');
        expect(() =>
          s.insertInboxItem(
            {
              id: 'q-stale-owner',
              projectId: 'p',
              requirementId: 'r-sec-1',
              kind: 'question',
              from: 'lead',
              text: 'Should rollback?',
              status: 'pending',
            },
            { expectedOwnerId: 'owner-stale' },
          ),
        ).toThrow(/ownership changed/i);
        expect(s.getInboxItem('q-stale-owner')).toBeUndefined();
      } finally {
        s.close();
      }

    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('requirement explicit phases & atomic transitions', () => {
  it('derives conservative initial phase and phasePayload in insertRequirement when phase is omitted', () => {
    const store = openStore(':memory:');
    try {
      seedProject(store);
      store.insertRequirement({
        id: 'r-done',
        projectId: 'p',
        title: 'done',
        approvedCommit: 'sha-done',
        criticApprovedCommit: 'sha-done',
        status: 'done',
        ord: 1,
        merged: true,
      });
      store.insertRequirement({
        id: 'r-pub',
        projectId: 'p',
        title: 'pub',
        approvedCommit: 'sha-pub',
        criticApprovedCommit: 'sha-pub',
        status: 'pending',
        ord: 2,
        merged: false,
      });
      store.insertRequirement({
        id: 'r-crit',
        projectId: 'p',
        title: 'crit',
        approvedCommit: 'sha-crit',
        status: 'pending',
        ord: 3,
        merged: false,
      });
      store.insertRequirement({
        id: 'r-blk-w',
        projectId: 'p',
        title: 'blk-w',
        status: 'blocked',
        ord: 4,
        merged: false,
      });
      store.insertRequirement({
        id: 'r-pend',
        projectId: 'p',
        title: 'pend',
        status: 'pending',
        ord: 5,
        merged: false,
      });

      expect(store.getRequirement('r-done')?.phase).toBe('done');
      expect(store.getRequirement('r-pub')?.phase).toBe('publishing');
      expect(store.getRequirement('r-crit')?.phase).toBe('critic');
      expect(store.getRequirement('r-blk-w')).toMatchObject({
        phase: 'blocked',
        phasePayload: { resumePhase: 'writing' },
      });
      expect(store.getRequirement('r-pend')).toMatchObject({
        phase: 'writing',
        phasePayload: {},
      });
    } finally {
      store.close();
    }
  });

  it('commits call accounting and phase transition atomically in insertCall and rolls back both on failure', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ensem-v8-atomic-'));
    const path = join(dir, 'ensem.db');
    try {
      const store = openStore(path);
      try {
        seedProject(store, 'p', 10);
        store.insertRequirement({ id: 'r1', projectId: 'p', title: 'T', status: 'pending', ord: 1, merged: false });
        expect(store.claimRequirement('r1', 'pid:1:owner')).toBe(true);
        const resId = store.reserveProjectInvocation('p', 'pid:1:owner', { requirementId: 'r1', role: 'writer' })!;

        // 注入故障触发器：若 requirements 更新失败，calls 和 call_reservations 必须一起回滚。
        const injector = new DatabaseSync(path);
        try {
          injector.exec(`
            CREATE TRIGGER fail_phase_update BEFORE UPDATE OF phase ON requirements
              BEGIN SELECT RAISE(ABORT, 'injected phase update failure'); END;
          `);
        } finally {
          injector.close();
        }

        expect(() =>
          store.insertCall(
            { id: 'c-atomic', projectId: 'p', requirementId: 'r1', modelId: 'writer', role: 'writer', round: 1, durationMs: 5 },
            {
              releaseReservationIds: [resId],
              requirement: {
                id: 'r1',
                expectedOwnerId: 'pid:1:owner',
                patch: { phase: 'escape_check', phasePayload: { escapeStage: 'pre_gate', writerCallId: 'c-atomic' } },
              },
            },
          ),
        ).toThrow(/injected phase update failure/);
        expect(store.listCalls('r1')).toHaveLength(0);
        expect(store.getRequirement('r1')?.phase).toBe('writing');

        const cleaner = new DatabaseSync(path);
        try {
          cleaner.exec('DROP TRIGGER fail_phase_update');
        } finally {
          cleaner.close();
        }

        store.insertCall(
          { id: 'c-atomic', projectId: 'p', requirementId: 'r1', modelId: 'writer', role: 'writer', round: 1, durationMs: 5 },
          {
            releaseReservationIds: [resId],
            requirement: {
              id: 'r1',
              expectedOwnerId: 'pid:1:owner',
              patch: { phase: 'escape_check', phasePayload: { escapeStage: 'pre_gate', writerCallId: 'c-atomic' } },
            },
          },
        );
        expect(store.listCalls('r1')).toHaveLength(1);
        expect(store.getRequirement('r1')).toMatchObject({
          phase: 'escape_check',
          phasePayload: { escapeStage: 'pre_gate', writerCallId: 'c-atomic' },
        });
      } finally {
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists and redacts requirement interruptNotes in phase_payload_json across reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ensem-v8-notes-'));
    const path = join(dir, 'ensem.db');
    try {
      const s1 = openStore(path);
      try {
        seedProject(s1);
        s1.insertRequirement({ id: 'r1', projectId: 'p', title: 'T', status: 'pending', ord: 1, merged: false });
        s1.appendRequirementInterruptNote('r1', 'Use constant-time compare, never sk-secret1234567890ab');
      } finally {
        s1.close();
      }
      const s2 = openStore(path);
      try {
        const notes = s2.getRequirement('r1')?.phasePayload.interruptNotes;
        expect(notes).toHaveLength(1);
        expect(notes![0]).toContain('Use constant-time compare');
        expect(notes![0]).not.toContain('sk-secret1234567890ab');
        expect(notes![0]).toContain('[REDACTED]');
      } finally {
        s2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('T2.0b-3.1: rejects future schema_version, redacts request_ledger, isolates requirement strict_critic, and fences commitRequirementSplit', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ensem-v8-31-'));
    const futurePath = join(dir, 'future.db');
    const mainPath = join(dir, 'main.db');
    try {
      // 1. Future schema_version > CURRENT_SCHEMA_VERSION is rejected cleanly
      const rawFuture = new DatabaseSync(futurePath);
      rawFuture.exec(`
        CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO schema_meta (key, value) VALUES ('schema_version', '99');
      `);
      rawFuture.close();
      expect(() => openStore(futurePath)).toThrow(SchemaVersionError);

      // 2. request_ledger redacts secrets & commitRequirementSplit bills call but rejects stale/paused/unowned split
      const store = openStore(mainPath);
      try {
        seedProject(store);
        const enq = store.enqueueFastRequirement('p', {
          requestId: 'req-sec-1',
          ownerId: 'pid:1:w1',
          title: 'Secret title sk-secret1234567890ab',
          detail: 'Secret body Bearer sk-secret1234567890ab',
          acceptance: ['ok'],
          strictCritic: true,
        });
        expect(enq.ok).toBe(true);
        if (!enq.ok) throw new Error('expected ok');
        expect(enq.requirement.strictCritic).toBe(true);
        // Project static config must remain completely untouched
        expect(store.getProject('p')?.config.strictCritic).toBeUndefined();

        const ledgerEntry = store.getRequestLedgerEntry('req-sec-1');
        expect(ledgerEntry).toBeDefined();
        expect(ledgerEntry?.requestText).not.toContain('sk-secret1234567890ab');
        expect(ledgerEntry?.requestText).toContain('[REDACTED]');

        // Put an unclaimed (paused) delegation and verify commitRequirementSplit with expectedDelegationOwnerId
        // commits the call + releases reservation, yet throws DispatchChangedError without inserting orphan requirements!
        store.putDelegation('p', {
          id: 'del-fenced',
          topic: 'Fenced split',
          strictCritic: true,
        });
        const resId = store.reserveProjectInvocation('p', 'pid:1:stale', {
          modelId: 'lead',
          role: 'main',
          round: 1,
        })!;
        expect(resId).toBeTruthy();

        expect(() =>
          store.commitRequirementSplit({
            projectId: 'p',
            call: {
              id: 'call-billed',
              projectId: 'p',
              requirementId: null,
              modelId: 'lead',
              role: 'main',
              round: 1,
              durationMs: 12,
            },
            releaseReservationIds: [resId],
            delegationId: 'del-fenced',
            expectedDelegationOwnerId: 'pid:1:stale',
            items: [
              { title: 'Orphan', detail: 'Must not insert', kind: 'code', acceptance: ['x'], highRisk: false },
            ],
          }),
        ).toThrow(DispatchChangedError);

        // Call WAS billed and reservation WAS released, while 0 orphan requirements were inserted and delegation survived!
        expect(store.listProjectCalls('p').map((c) => c.id)).toContain('call-billed');
        expect(store.countProjectBudgetUsage('p')).toBe(1);
        expect(store.listRequirements('p')).toHaveLength(1); // only req-sec-1
        expect(store.getDelegation('p')?.id).toBe('del-fenced');

        // Once legitimate owner claims and splits del-fenced, a late stale owner with expectedDelegationOwnerId
        // MUST STILL throw DispatchChangedError (and bill its call) rather than hitting existingRows early-return!
        const claimed = store.claimExistingDelegation('p', 'pid:1:ownerB');
        expect(claimed.ok).toBe(true);
        const bSplit = store.commitRequirementSplit({
          projectId: 'p',
          delegationId: 'del-fenced',
          expectedDelegationOwnerId: 'pid:1:ownerB',
          items: [{ title: 'Legit', detail: 'by B', kind: 'code', acceptance: ['ok'], highRisk: false }],
        });
        expect(bSplit).toHaveLength(1);

        expect(() =>
          store.commitRequirementSplit({
            projectId: 'p',
            call: {
              id: 'call-late-stale',
              projectId: 'p',
              requirementId: null,
              modelId: 'lead',
              role: 'main',
              round: 2,
              durationMs: 9,
            },
            delegationId: 'del-fenced',
            expectedDelegationOwnerId: 'pid:1:stale',
            items: [{ title: 'Stale dup', detail: 'by A', kind: 'code', acceptance: ['no'], highRisk: false }],
          }),
        ).toThrow(DispatchChangedError);
        expect(store.listProjectCalls('p').map((c) => c.id)).toContain('call-late-stale');
      } finally {
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('guards inImmediateTx against async callbacks (auto-rolling back) and cleans up reused PGIDs in workspaceProcessAlive', async () => {
    const { inImmediateTx, workspaceProcessAlive } = await import('./tx.ts');
    const dir = mkdtempSync(join(tmpdir(), 'ensem-tx-pgid-'));
    const dbPath = join(dir, 'ensem.db');
    try {
      // 1. Passing an async callback to inImmediateTx throws TypeError and rolls back any SQL done before await!
      const raw = new DatabaseSync(dbPath);
      openStore(dbPath).close();
      try {
        expect(() =>
          inImmediateTx(raw, (() => {
            raw.exec(
              "INSERT INTO schema_meta (key, value) VALUES ('should_rollback', '1')",
            );
            return Promise.resolve('bad');
          }) as unknown as () => never),
        ).toThrow(TypeError);
        expect(
          raw.prepare("SELECT value FROM schema_meta WHERE key = 'should_rollback'").get(),
        ).toBeUndefined();
      } finally {
        raw.close();
      }

      // 2. workspaceProcessAlive: when recorded registered_at predates the process group's birth time by >2s,
      //    treats it as PGID reuse across crash/reboot, deletes the stale row, and unblocks requirement claim!
      const { spawn } = await import('node:child_process');
      const liveLeader = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        detached: true,
        stdio: 'ignore',
      });
      const livePgid = liveLeader.pid!;
      const store = openStore(dbPath);
      const checkDb = new DatabaseSync(dbPath);
      try {
        seedProject(store);
        store.insertRequirement({
          id: 'r-pgid',
          projectId: 'p',
          title: 'PGID reuse check',
          status: 'pending',
          ord: 1,
          merged: false,
        });
        // Simulate a stale row from long ago whose pgid was reused by livePgid (where kill(-livePgid, 0) succeeds!)
        checkDb
          .prepare(
            'INSERT INTO workspace_processes (requirement_id, pgid, registered_at) VALUES (?, ?, ?)',
          )
          .run('r-pgid', livePgid, 1_000);

        const reusedAlive = workspaceProcessAlive(
          checkDb,
          'r-pgid',
          () => Date.now(),
        );
        expect(reusedAlive).toBe(false);
        expect(
          checkDb
            .prepare('SELECT pgid FROM workspace_processes WHERE requirement_id = ?')
            .get('r-pgid'),
        ).toBeUndefined();

        // Contemporary process group born at/before registered_at stays protected (true)
        const now = Date.now();
        checkDb
          .prepare(
            'INSERT INTO workspace_processes (requirement_id, pgid, registered_at) VALUES (?, ?, ?)',
          )
          .run('r-pgid', livePgid, now);
        expect(workspaceProcessAlive(checkDb, 'r-pgid', () => now)).toBe(true);
      } finally {
        try {
          process.kill(-livePgid, 'SIGKILL');
        } catch {}
        checkDb.close();
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('T2.6: relaxes legacy narrow calls.verdict CHECK constraint while preserving rows and scope triggers', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ensem-calls-verdict-'));
    const dbPath = join(dir, 'ensem.db');
    try {
      // Seed full v3 database, then rewrite calls table to pre-T2.6 narrow CHECK (verdict IN ('pass', 'reject', 'interrupted'))
      const initStore = openStore(dbPath);
      seedProject(initStore, 'p1');
      initStore.close();

      const legacy = new DatabaseSync(dbPath);
      try {
        legacy.exec(`
          DROP TABLE calls;
          CREATE TABLE calls (
            id TEXT PRIMARY KEY,
            project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
            thread_id TEXT REFERENCES chat_threads(id) ON DELETE CASCADE,
            requirement_id TEXT REFERENCES requirements(id) ON DELETE CASCADE,
            model_id TEXT NOT NULL,
            role TEXT NOT NULL CHECK (role IN ('writer', 'reviewer', 'critic', 'main', 'discussant')),
            round INTEGER NOT NULL,
            verdict TEXT CHECK (verdict IN ('pass', 'reject', 'interrupted')),
            attempts_json TEXT NOT NULL DEFAULT '[]',
            duration_ms INTEGER NOT NULL,
            invocations INTEGER NOT NULL DEFAULT 1,
            cost_usd REAL,
            session_id TEXT,
            created_at INTEGER NOT NULL,
            CHECK (project_id IS NOT NULL OR thread_id IS NOT NULL)
          );
        `);
        legacy
          .prepare(
            "INSERT INTO calls (id, project_id, thread_id, requirement_id, model_id, role, round, verdict, attempts_json, duration_ms, invocations, cost_usd, session_id, created_at) VALUES ('c-old', 'p1', NULL, NULL, 'm1', 'reviewer', 1, 'pass', '[]', 120, 1, 0.01, 's1', 101)",
          )
          .run();
      } finally {
        legacy.close();
      }

      const store = openStore(dbPath);
      try {
        // Existing row preserved intact
        const priorCalls = store.listProjectCalls('p1');
        expect(priorCalls).toHaveLength(1);
        expect(priorCalls[0]?.id).toBe('c-old');
        expect(priorCalls[0]?.verdict).toBe('pass');

        // New 'uncertain' verdict stores and reads back cleanly
        const uncertainCall = store.insertCall({
          id: 'c-uncertain',
          projectId: 'p1',
          requirementId: null,
          modelId: 'm1',
          role: 'reviewer',
          round: 2,
          verdict: 'uncertain',
          durationMs: 250,
        });
        expect(uncertainCall.verdict).toBe('uncertain');
      } finally {
        store.close();
      }

      // Scope invariant (project_id OR thread_id required) still enforced
      const rawAfter = new DatabaseSync(dbPath);
      try {
        expect(() => {
          rawAfter
            .prepare(
              "INSERT INTO calls (id, project_id, thread_id, requirement_id, model_id, role, round, duration_ms, created_at) VALUES ('bad-scope', NULL, NULL, NULL, 'm1', 'reviewer', 1, 10, 200)",
            )
            .run();
        }).toThrow();
      } finally {
        rawAfter.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('T2.6 followups: commits multiple events atomically in insertCall and preserves insertion rowid order on same-millisecond events and scores', () => {
    const store = openStore(':memory:');
    try {
      seedProject(store, 'p1');
      store.insertRequirement({
        id: 'r1',
        projectId: 'p1',
        title: 'Multi-event & rowid order',
        status: 'pending',
        ord: 1,
        merged: false,
      });
      const ownerId = store.createOwnerId();
      expect(store.claimRequirement('r1', ownerId)).toBe(true);

      // 1. Atomic events[] inside insertCall (first UUID 'zzzz...' > second UUID '0000...', same createdAt = 500)
      store.insertCall(
        {
          id: 'c-rev-1',
          projectId: 'p1',
          requirementId: 'r1',
          modelId: 'm1',
          role: 'reviewer',
          round: 1,
          verdict: 'reject',
          durationMs: 100,
          createdAt: 500,
        },
        {
          requirement: {
            id: 'r1',
            expectedOwnerId: ownerId,
            patch: { phase: 'writing' },
            events: [
              {
                id: 'zzzz-first-inserted',
                projectId: 'p1',
                requirementId: 'r1',
                type: 'review.verdict',
                payload: { verdict: 'reject', seqMarker: 1 },
                createdAt: 500,
              },
              {
                id: 'aaaa-second-inserted',
                projectId: 'p1',
                requirementId: 'r1',
                type: 'quality.notes',
                payload: { role: 'reviewer', modelId: 'm1', notes: ['note-1'] },
                createdAt: 500,
              },
            ],
          },
        },
      );

      // 2nd review verdict in the SAME millisecond (createdAt = 500), with lexicographically smaller UUID '0000-later-verdict'!
      store.insertEvent({
        id: '0000-later-verdict',
        projectId: 'p1',
        requirementId: 'r1',
        type: 'review.verdict',
        payload: { verdict: 'pass', seqMarker: 2 },
        createdAt: 500,
      });

      const events = store.listEvents('p1');
      expect(events.map((e) => e.id)).toEqual([
        'zzzz-first-inserted',
        'aaaa-second-inserted',
        '0000-later-verdict',
      ]);

      // 2. Same-millisecond scores also preserve insertion rowid order (so latest user override wins!)
      store.insertQualityScore({
        id: 'zzzz-user-first',
        requirementId: 'r1',
        modelId: 'm1',
        score: 2,
        reason: 'earlier rating',
        by: 'user',
        createdAt: 600,
      });
      store.insertQualityScore({
        id: '0000-user-second',
        requirementId: 'r1',
        modelId: 'm1',
        score: 5,
        reason: 'latest rating in same ms',
        by: 'user',
        createdAt: 600,
      });
      const scores = store.listQualityScores('r1');
      expect(scores.map((s) => s.score)).toEqual([2, 5]);
    } finally {
      store.close();
    }
  });
});
