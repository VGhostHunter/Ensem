import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Inbox } from '../inbox.ts';
import { openStore, registerLiveOwner, unregisterLiveOwner } from './repos.ts';
import type { Store } from './types.ts';

/**
 * 归属语义：一行记录只属于一个作用域。`thread_id` 非空即归群聊；`project_id` 在群聊行上只是转项目后的
 * 「归因链接」（历史/费用统计用），绝不能让项目侧的预算、收件箱、对账把群聊行当成自己的。
 */
function withConvertedThread<T>(
  fn: (ctx: {
    store: Store;
    inbox: Inbox;
    threadId: string;
    projectId: string;
    owner: string;
  }) => T,
): T {
  const dir = mkdtempSync(join(tmpdir(), 'ensem-scope-owner-'));
  const store = openStore(join(dir, 'ensem.db'));
  const inbox = new Inbox(store, { pollIntervalMs: 0 });
  const owner = store.createOwnerId();
  registerLiveOwner(owner);
  try {
    const thread = store.insertChatThread({
      id: 't-own',
      title: 'Scope owner',
      participants: ['claude-opus', 'gpt-codex'],
      mainModel: 'claude-opus',
      callBudget: 3,
    });
    const project = store.insertProject({
      id: 'p-own',
      name: 'Owner',
      dir: join(dir, 'app'),
      status: 'active',
      allowedModels: ['claude-opus', 'gpt-codex'],
      mainModel: 'claude-opus',
      config: { callBudget: 2 },
    });
    store.convertChatThreadToProject(thread.id, project.id);
    return fn({ store, inbox, threadId: thread.id, projectId: project.id, owner });
  } finally {
    unregisterLiveOwner(owner);
    inbox.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('scope ownership after a chat thread is converted to a project', () => {
  it('counts each visible pending item once and excludes archived thread items', () => {
    withConvertedThread(({ store, inbox, threadId, projectId }) => {
      inbox.createQuestion({ threadId, from: 'claude-opus', text: 'Thread question' });
      const project = inbox.createQuestion({ projectId, from: 'claude-opus', text: 'Project question' });
      expect(store.countVisiblePendingInbox()).toBe(2);
      store.archiveChatThread(threadId);
      expect(store.countVisiblePendingInbox()).toBe(1);
      inbox.answer(project.id, 'done');
      expect(store.countVisiblePendingInbox()).toBe(0);
    });
  });

  it('keeps thread-owned inbox items out of the project scope for listing and consumption', () => {
    withConvertedThread(({ store, inbox, threadId, projectId }) => {
      const esc = inbox.emitEscalation({
        threadId,
        reason: 'budget',
        from: 'claude-opus',
        text: 'Thread call budget (3) reached',
      });
      // 归因链接仍在，但归属不变。
      expect(esc.projectId).toBe(projectId);
      expect(esc.threadId).toBe(threadId);
      inbox.answer(esc.id, '+5');

      expect(store.listInboxItems({ projectId })).toEqual([]);
      expect(store.listInboxItems(projectId, 'answered')).toEqual([]);
      expect(store.consumeAnsweredInboxItems(projectId)).toEqual([]);
      expect(store.consumeBudgetEscalationAnswer({ projectId }, esc.id)).toEqual({
        status: 'skipped',
      });
      expect(store.getProject(projectId)?.config.callBudget).toBe(2);
      expect(store.getInboxItem(esc.id)?.consumedAt).toBeUndefined();

      // 归属方仍能正常消费并只调高群聊预算。
      expect(store.consumeBudgetEscalationAnswer({ threadId }, esc.id)).toEqual({
        status: 'applied',
        nextBudget: 8,
      });
      expect(store.getChatThread(threadId)?.callBudget).toBe(8);
      expect(store.getProject(projectId)?.config.callBudget).toBe(2);
    });
  });

  it('refuses to fold a thread-owned answer into the project delegation', () => {
    withConvertedThread(({ store, inbox, threadId, projectId }) => {
      const q = inbox.createQuestion({ threadId, from: 'claude-opus', text: 'Which stack?' });
      inbox.answer(q.id, 'TypeScript');
      expect(store.consumeInboxAnswerIntoDelegation(projectId, q.id)).toEqual({
        consumed: false,
      });
      expect(store.getInboxItem(q.id)?.consumedAt).toBeUndefined();
    });
  });

  it('budgets thread and project independently', () => {
    withConvertedThread(({ store, threadId, projectId, owner }) => {
      const reservation = store.reserveInvocation({ threadId }, owner, {
        modelId: 'gpt-codex',
        role: 'discussant',
      });
      expect(reservation).toBeTruthy();
      store.insertCall({
        id: 't-call',
        projectId: null,
        threadId,
        requirementId: null,
        modelId: 'gpt-codex',
        role: 'discussant',
        round: 1,
        durationMs: 10,
      });

      expect(store.countBudgetUsage({ threadId })).toBe(2);
      expect(store.countBudgetUsage({ projectId })).toBe(0);
      expect(store.countProjectBudgetUsage(projectId)).toBe(0);
      expect(store.countProjectCalls(projectId)).toBe(0);

      // 项目预算 2：群聊已用 2 次不应挤占项目额度。
      expect(store.reserveInvocation({ projectId }, owner, { modelId: 'claude-opus' })).toBeTruthy();
      expect(store.reserveInvocation({ projectId }, owner, { modelId: 'claude-opus' })).toBeTruthy();
      expect(store.reserveInvocation({ projectId }, owner, { modelId: 'claude-opus' })).toBeNull();

      // 群聊对账不会被项目侧预约污染。
      expect(store.countBudgetUsage({ threadId })).toBe(2);
      // 但归因历史仍保留群聊调用供统计去重使用。
      expect(store.listProjectCalls(projectId).map((c) => c.id)).toEqual(['t-call']);
    });
  });

  it('reconciles a dead thread reservation exactly once, from the thread scope', () => {
    withConvertedThread(({ store, threadId, projectId }) => {
      const dead = store.reserveInvocation({ threadId }, 'pid:99999999:orch-dead', {
        modelId: 'gpt-codex',
        role: 'discussant',
      });
      expect(dead).toBeTruthy();

      expect(store.reconcileInvocations({ projectId })).toBe(0);
      expect(store.listThreadCalls(threadId)).toEqual([]);
      expect(store.reconcileInvocations({ threadId })).toBe(1);
      expect(store.listThreadCalls(threadId).map((c) => c.id)).toEqual([`interrupted-${dead}`]);
    });
  });
});
