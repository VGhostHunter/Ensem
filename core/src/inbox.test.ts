import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { openStore } from './store/repos.ts';
import { Inbox, InboxAlreadyAnsweredError, InboxWaitAbortedError } from './inbox.ts';

function seedProject(store: ReturnType<typeof openStore>, id = 'p1') {
  store.insertProject({
    id,
    name: 'Demo',
    dir: '/tmp/demo',
    status: 'active',
    allowedModels: ['claude-opus', 'gpt-codex'],
    mainModel: 'claude-opus',
    config: { callBudget: 50 },
  });
}

describe('unified inbox escalation refresh', () => {
  it('refreshes the same writer-blocked card instead of stacking duplicates', () => {
    const store = openStore(':memory:');
    seedProject(store);
    const inbox = new Inbox(store);
    store.insertRequirement({
      id: 'r1', projectId: 'p1', title: 'T', detail: 'd', kind: 'code',
      acceptance: ['a'], status: 'blocked', phase: 'blocked', ord: 1, merged: false,
    });
    const first = inbox.emitEscalation({
      projectId: 'p1', requirementId: 'r1', from: 'claude-opus',
      reason: 'writer_blocked', text: '没有可用的写手模型：第一次',
    });
    const second = inbox.emitEscalation({
      projectId: 'p1', requirementId: 'r1', from: 'claude-opus',
      reason: 'writer_blocked', text: '没有可用的写手模型：第二次（带新细节）',
    });
    expect(second.id).toBe(first.id);
    expect(store.listInboxItems('p1', 'pending')).toHaveLength(1);
    expect(store.getInboxItem(first.id)?.text).toContain('第二次');
  });
});

describe('unified inbox with cross-process polling wakeup (T1.7)', () => {
  it('ask and requestApproval resolve when answered in the same process and fire onChange', async () => {
    const store = openStore(':memory:');
    seedProject(store);
    const inbox = new Inbox(store);
    const events: Array<{ id: string; status: string }> = [];
    const unsub = inbox.onChange((item) => events.push({ id: item.id, status: item.status }));

    try {
      const askPromise = inbox.ask({
        projectId: 'p1',
        from: 'claude-opus',
        text: 'Use ESM or CJS?',
      });
      const pending = inbox.list('p1', 'pending');
      expect(pending).toHaveLength(1);
      inbox.answer(pending[0]!.id, 'ESM');
      expect(await askPromise).toBe('ESM');

      const approvePromise = inbox.requestApproval({
        projectId: 'p1',
        from: 'gpt-codex',
        text: 'Allow tag creation?',
      });
      const pending2 = inbox.list('p1', 'pending');
      expect(pending2).toHaveLength(1);
      inbox.answer(pending2[0]!.id, false);
      expect(await approvePromise).toBe(false);

      expect(events).toHaveLength(4); // 2 creates + 2 answers
      unsub();

      // P3-1: 进程内 answer() 唤醒 waitFor 时必须传递脱敏后的文本，与跨进程轮询语义一致
      const secretAsk = inbox.ask({
        projectId: 'p1',
        from: 'claude-opus',
        text: 'API key?',
      });
      const pendingSecret = inbox.list('p1', 'pending')[0]!;
      inbox.answer(pendingSecret.id, 'use sk-secret1234567890ab');
      const resolvedSecret = await secretAsk;
      expect(resolvedSecret).not.toContain('sk-secret1234567890ab');
      expect(resolvedSecret).toContain('[REDACTED]');
    } finally {
      inbox.close();
      store.close();
    }
  });

  it('pending items persist across a new Inbox on the same store and answering twice throws', async () => {
    const store = openStore(':memory:');
    seedProject(store);
    const inbox1 = new Inbox(store);
    try {
      inbox1.emitEscalation({
        projectId: 'p1',
        requirementId: null,
        from: 'claude-opus',
        text: 'Budget reached',
      });
      const item = inbox1.list('p1', 'pending')[0]!;
      expect(item).toBeDefined();
      inbox1.close();

      // 重建新 Inbox 实例挂接等待
      const inbox2 = new Inbox(store);
      try {
        expect(inbox2.list('p1', 'pending')).toHaveLength(1);
        const waitPromise = inbox2.waitFor(item.id);
        inbox2.answer(item.id, 'Continue with +20 calls');
        expect(await waitPromise).toBe('Continue with +20 calls');

        // 第二次重复回答必须报错拒绝覆盖
        expect(() => inbox2.answer(item.id, 'Second conflicting answer')).toThrow(/already answered/i);
      } finally {
        inbox2.close();
      }
    } finally {
      store.close();
    }
  });

  it('waitFor wakes up when answered via a separate Store connection on the same sqlite file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ensem-inbox-ipc-'));
    const dbPath = join(dir, 'ensem.db');
    const storeA = openStore(dbPath);
    const storeB = openStore(dbPath);
    seedProject(storeA);

    const inboxA = new Inbox(storeA, { pollIntervalMs: 25 });
    const inboxB = new Inbox(storeB, { pollIntervalMs: 25 });
    try {
      // 模拟终端 A (ensem run) 阻塞等待，终端 B (ensem inbox) 独立连接写库回答
      const waitingInTerminalA = inboxA.ask({
        projectId: 'p1',
        from: 'claude-opus',
        text: 'Confirm API route prefix?',
      });

      const listedInTerminalB = inboxB.list('p1', 'pending');
      expect(listedInTerminalB).toHaveLength(1);
      const targetId = listedInTerminalB[0]!.id;

      setTimeout(() => {
        inboxB.answer(targetId, '/api/v1');
      }, 40);

      expect(await waitingInTerminalA).toBe('/api/v1');
      // 终端 B 回答后，若另一客户端再尝试回答同一条目应原子失败
      expect(() => inboxA.answer(targetId, '/api/v2')).toThrow(/already answered/i);
    } finally {
      inboxA.close();
      inboxB.close();
      storeA.close();
      storeB.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps a standalone Node process alive while waiting for an inbox answer instead of exiting prematurely', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ensem-inbox-proc-'));
    const dbPath = join(dir, 'ensem.db');
    const storeSetup = openStore(dbPath);
    seedProject(storeSetup);
    storeSetup.close();

    const coreRoot = resolve(import.meta.dirname, '..');
    const childScript = `
      import { openStore } from './src/store/repos.ts';
      import { Inbox } from './src/inbox.ts';
      const store = openStore(${JSON.stringify(dbPath)});
      const inbox = new Inbox(store, { pollIntervalMs: 30 });
      const ans = await inbox.ask({ projectId: 'p1', from: 'claude-opus', text: 'Real process wait?' });
      process.stdout.write('ANSWERED:' + ans);
      inbox.close();
      store.close();
    `;

    try {
      const childPromise = new Promise<{ code: number | null; stdout: string; stderr: string }>(
        (resolveDone) => {
          const child = spawn(process.execPath, ['--input-type=module', '-e', childScript], {
            cwd: coreRoot,
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          let stdout = '';
          let stderr = '';
          child.stdout.on('data', (b: Buffer) => (stdout += b.toString('utf8')));
          child.stderr.on('data', (b: Buffer) => (stderr += b.toString('utf8')));
          child.on('close', (code) => resolveDone({ code, stdout, stderr }));
        },
      );

      // 等待子进程把 pending 问题写入 SQLite，再由父进程打开第二个连接写入答复
      const storeAnswerer = openStore(dbPath);
      try {
        let itemId: string | undefined;
        for (let i = 0; i < 40; i++) {
          const items = storeAnswerer.listInboxItems('p1', 'pending');
          if (items.length > 0) {
            itemId = items[0]!.id;
            break;
          }
          await new Promise((r) => setTimeout(r, 25));
        }
        expect(itemId).toBeDefined();
        // 再多等 80ms 确认子进程不会因为 timer.unref() 提前空退出
        await new Promise((r) => setTimeout(r, 80));
        storeAnswerer.answerInboxItem(itemId!, 'STAYED_ALIVE_OK');
      } finally {
        storeAnswerer.close();
      }

      const childRes = await childPromise;
      expect(childRes.stderr).toBe('');
      expect(childRes.code).toBe(0);
      expect(childRes.stdout).toBe('ANSWERED:STAYED_ALIVE_OK');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('T2.0b-3.1: aborts waitFor via AbortSignal, tracks waitingCount, isolates subscriber errors, and throws InboxAlreadyAnsweredError', async () => {
    const store = openStore(':memory:');
    seedProject(store);
    const inbox = new Inbox(store, { pollIntervalMs: 60_000 });
    const receivedByHealthy: string[] = [];

    // Register a throwing listener BEFORE a healthy listener
    inbox.onChange(() => {
      throw new Error('broken websocket client');
    });
    inbox.onChange((item) => {
      receivedByHealthy.push(`${item.id}:${item.status}`);
    });

    try {
      const ac = new AbortController();
      const askPromise = inbox.askWithItem(
        { projectId: 'p1', from: 'claude-opus', text: 'Cancelable question?' },
        { signal: ac.signal },
      );
      expect(inbox.waitingCount).toBe(1);
      ac.abort();
      await expect(askPromise).rejects.toBeInstanceOf(InboxWaitAbortedError);
      expect(inbox.waitingCount).toBe(0);

      // Healthy subscriber received pending notification despite earlier subscriber throwing;
      // answering now succeeds and does NOT misclassify the throwing subscriber as already_answered!
      const pending = inbox.list('p1', 'pending')[0]!;
      const answered = inbox.answer(pending.id, 'late answer');
      expect(answered.status).toBe('answered');
      expect(receivedByHealthy).toEqual([`${pending.id}:pending`, `${pending.id}:answered`]);

      expect(() => inbox.answer(pending.id, 'dup')).toThrow(InboxAlreadyAnsweredError);

      // Pre-aborted signal MUST reject BEFORE inserting any orphan pending item in SQLite
      const preAborted = new AbortController();
      preAborted.abort();
      await expect(
        inbox.askWithItem(
          { projectId: 'p1', from: 'claude-opus', text: 'Should never be inserted' },
          { signal: preAborted.signal },
        ),
      ).rejects.toBeInstanceOf(InboxWaitAbortedError);
      expect(inbox.list('p1', 'pending')).toHaveLength(0);

      // Un-signaled waitFor MUST also reject cleanly when inbox.close() is called
      const unSignaledItem = inbox.emitEscalation({
        projectId: 'p1',
        from: 'claude-opus',
        text: 'Wait until close',
      });
      const unSignaledWait = inbox.waitFor(unSignaledItem.id);
      inbox.close();
      await expect(unSignaledWait).rejects.toBeInstanceOf(InboxWaitAbortedError);
    } finally {
      inbox.close();
      store.close();
    }
  });

  it('T2.0c-3: pollIntervalMs=0 wakes waiters purely in-memory without starting a polling timer', async () => {
    const store = openStore(':memory:');
    seedProject(store);
    const spyInterval = vi.spyOn(globalThis, 'setInterval');
    const inbox = new Inbox(store, { pollIntervalMs: 0 });
    try {
      const waitPromise = inbox.ask({
        projectId: 'p1',
        from: 'claude-opus',
        text: 'Zero-poll daemon question?',
      });
      waitPromise.catch(() => {});
      expect(inbox.waitingCount).toBe(1);
      expect(spyInterval).not.toHaveBeenCalled();

      const pending = inbox.list('p1', 'pending')[0]!;
      inbox.answer(pending.id, 'in-memory wake with sk-secret1234567890ab');
      const ans = await waitPromise;
      expect(ans).toContain('[REDACTED]');
      expect(ans).not.toContain('sk-secret1234567890ab');
      expect(inbox.waitingCount).toBe(0);
    } finally {
      spyInterval.mockRestore();
      inbox.close();
      store.close();
    }
  });
});
