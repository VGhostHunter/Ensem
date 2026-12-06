import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { RPC_METHOD_NOT_FOUND } from '@ensem/shared';
import type { RpcNotificationListener } from '@ensem/shared';
import { expect, it, vi } from 'vitest';
import type { DesktopRpcClient } from '../rpc/browser-client.ts';
import type { EnsemDesktopBridge } from '../shell/desktop-api.ts';
import { ThreadDecisions } from './ThreadDecisions.tsx';

const thread = {
  id: 'thread', title: '群聊', participants: ['main'], mainModel: 'main',
  callBudget: 10, sessions: {}, lastSeenSeq: {}, status: 'chatting' as const,
  createdAt: 1, updatedAt: 1,
};

it('refreshes the live peer review activity and returns to drafting', async () => {
  let listener: RpcNotificationListener | undefined;
  let activity: string | undefined;
  const call = vi.fn(async (method: string) => {
    if (method === 'inbox.list') return { ok: true, thread, items: [] };
    if (method === 'chats.listIncubations') return [{ id: 'inc', threadId: 'thread', stage: 'designing', activity }];
    return {};
  });
  const rpc = { call, onNotification: (callback: RpcNotificationListener) => { listener = callback; return () => {}; } } as unknown as DesktopRpcClient;
  render(<ThreadDecisions rpc={rpc} thread={thread} onOpenProject={() => {}} />);
  await screen.findByText('孵化进度：编写设计方案');
  activity = 'peer_review';
  act(() => listener?.('chat.updated', { threadId: 'thread' }));
  await screen.findByText('孵化进度：群友复核设计方案');
  activity = undefined;
  act(() => listener?.('chat.updated', { threadId: 'thread' }));
  await screen.findByText('孵化进度：编写设计方案');
});

it('resumes an unowned splitting incubation after reopening the converted chat', async () => {
  const pending = Promise.withResolvers<unknown>();
  const call = vi.fn(async (method: string, params?: { projectId?: string }) => {
    if (method === 'inbox.list') return params?.projectId ? { ok: true, items: [] } : { ok: true, thread, items: [] };
    if (method === 'chats.listIncubations') return [{ id: 'inc', threadId: 'thread', projectId: 'project', stage: 'splitting' }];
    if (method === 'chats.incubateToProject') return pending.promise;
    return {};
  });
  const rpc = { call, onNotification: () => () => {} } as unknown as DesktopRpcClient;
  const converted = { ...thread, status: 'converted' as const, projectId: 'project' };
  const { rerender } = render(<ThreadDecisions rpc={rpc} thread={converted} incubationAdmissionId="inc" onOpenProject={() => {}} />);
  await screen.findByText('孵化进度：准备项目目录');
  expect(screen.queryByRole('button', { name: '继续孵化' })).toBeNull();
  rerender(<ThreadDecisions rpc={rpc} thread={converted} onOpenProject={() => {}} />);
  const button = await screen.findByRole('button', { name: '继续孵化' });
  fireEvent.click(button);
  expect(call).toHaveBeenCalledWith('chats.incubateToProject', { threadId: 'thread' }, 600_000);
  expect(button).toBeDisabled();
  await act(async () => pending.resolve({ status: 'failed', message: '拆单失败' }));
  expect(await screen.findByText('拆单失败')).toBeTruthy();
});

it('shows and answers only the current incubation project budget gate', async () => {
  const call = vi.fn(async (method: string, params?: { projectId?: string }) => {
    if (method === 'inbox.list' && params?.projectId) return { ok: true, items: [
      { id: 'budget', projectId: 'project', incubationId: 'inc', kind: 'escalation', reason: 'budget', text: '当前孵化预算', status: 'pending' },
      { id: 'other', projectId: 'project', incubationId: 'other', kind: 'escalation', reason: 'budget', text: '其他孵化预算', status: 'pending' },
    ] };
    if (method === 'inbox.list') return { ok: true, thread, items: [] };
    if (method === 'chats.listIncubations') return [{ id: 'inc', threadId: 'thread', projectId: 'project', stage: 'splitting' }];
    return { ok: true };
  });
  const rpc = { call, onNotification: () => () => {} } as unknown as DesktopRpcClient;
  render(<ThreadDecisions rpc={rpc} thread={{ ...thread, status: 'converted', projectId: 'project' }} onOpenProject={() => {}} />);
  expect(await screen.findByText('当前孵化预算')).toBeTruthy();
  expect(screen.queryByText('其他孵化预算')).toBeNull();
  expect(screen.queryByRole('button', { name: '继续孵化' })).toBeNull();
  fireEvent.change(screen.getByLabelText('答复'), { target: { value: '+5' } });
  fireEvent.click(screen.getByRole('button', { name: '提交答复' }));
  await waitFor(() => expect(call).toHaveBeenCalledWith('inbox.answer', { itemId: 'budget', answer: '+5', autoResume: true }));
});

it('refreshes on owner release and project-scoped incubation notifications', async () => {
  let listener: RpcNotificationListener | undefined;
  let owner: string | undefined = 'worker';
  let budgetPending = false;
  const call = vi.fn(async (method: string, params?: { projectId?: string }) => {
    if (method === 'inbox.list' && params?.projectId) return { ok: true, items: budgetPending
      ? [{ id: 'budget', projectId: 'project', incubationId: 'inc', kind: 'escalation', reason: 'budget', text: '需要增加预算', status: 'pending' }]
      : [] };
    if (method === 'inbox.list') return { ok: true, thread, items: [] };
    if (method === 'chats.listIncubations') return [{ id: 'inc', threadId: 'thread', projectId: 'project', stage: 'splitting', ownerId: owner }];
    return {};
  });
  const rpc = { call, onNotification: (callback: RpcNotificationListener) => { listener = callback; return () => {}; } } as unknown as DesktopRpcClient;
  render(<ThreadDecisions rpc={rpc} thread={{ ...thread, status: 'converted', projectId: 'project' }} onOpenProject={() => {}} />);
  await screen.findByText('孵化进度：拆分需求');
  expect(screen.queryByRole('button', { name: '继续孵化' })).toBeNull();
  owner = undefined;
  act(() => listener?.('chat.updated', { threadId: 'thread' }));
  expect(await screen.findByRole('button', { name: '继续孵化' })).toBeTruthy();
  budgetPending = true;
  act(() => listener?.('inbox.changed', { incubationId: 'inc', projectId: 'project' }));
  expect(await screen.findByText('需要增加预算')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '继续孵化' })).toBeNull();
});

it('opens a labelled modal, focuses the project name, and restores focus on Escape', async () => {
  const call = vi.fn(async (method: string) => method === 'chats.listIncubations' ? [] : { ok: true, thread, items: [] });
  const rpc = { call, onNotification: () => () => {} } as unknown as DesktopRpcClient;
  render(<ThreadDecisions rpc={rpc} thread={thread} onOpenProject={() => {}} />);
  const trigger = screen.getByRole('button', { name: '转为项目' });
  trigger.focus();
  fireEvent.click(trigger);
  const dialog = screen.getByRole('dialog', { name: '转为项目' });
  expect(screen.getByLabelText('项目名')).toHaveFocus();
  fireEvent.keyDown(dialog, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '转为项目' })).toBeNull());
  expect(trigger).toHaveFocus();
});

it('restores inbox items when an older daemon does not implement incubation snapshots', async () => {
  const call = vi.fn(async (method: string) => {
    if (method === 'chats.listIncubations') throw Object.assign(new Error('unsupported'), { code: RPC_METHOD_NOT_FOUND });
    return { ok: true, thread, items: [{ id: 'old', threadId: 'thread', projectId: null, kind: 'question', reason: 'other', from: 'main', text: '旧版待答', status: 'pending', createdAt: 1 }] };
  });
  const rpc = { call, onNotification: () => () => {} } as unknown as DesktopRpcClient;
  render(<ThreadDecisions rpc={rpc} thread={thread} onOpenProject={() => {}} />);
  expect(await screen.findByText('旧版待答')).toBeTruthy();
});

it('keeps the latest folder suggestion and waits for it before starting', async () => {
  const first = Promise.withResolvers<unknown>();
  const second = Promise.withResolvers<unknown>();
  const call = vi.fn(async (method: string, params?: { dir?: string }) => {
    if (method === 'inbox.list') return { ok: true, thread, items: [] };
    if (method === 'chats.listIncubations') return [];
    if (method === 'projects.suggestConfig') return params?.dir === '/a' ? first.promise : second.promise;
    return {};
  });
  const pickFolder = vi.fn().mockResolvedValueOnce('/a').mockResolvedValueOnce('/b');
  const rpc = { call, onNotification: () => () => {} } as unknown as DesktopRpcClient;
  render(<ThreadDecisions rpc={rpc} thread={thread} desktopBridge={{ pickFolder } as unknown as EnsemDesktopBridge} onOpenProject={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: '转为项目' }));
  fireEvent.click(screen.getByRole('button', { name: '选择文件夹' }));
  await waitFor(() => expect(call).toHaveBeenCalledWith('projects.suggestConfig', { dir: '/a' }));
  fireEvent.click(screen.getByRole('button', { name: '选择文件夹' }));
  await waitFor(() => expect(call).toHaveBeenCalledWith('projects.suggestConfig', { dir: '/b' }));
  expect((screen.getByRole('button', { name: '开始孵化' }) as HTMLButtonElement).disabled).toBe(true);
  await act(async () => second.resolve({ setupCommand: 'setup-b', checkCommand: 'check-b', scripts: [] }));
  await act(async () => first.resolve({ setupCommand: 'setup-a', checkCommand: 'check-a', scripts: [] }));
  expect(screen.getByDisplayValue('setup-b')).toBeTruthy();
  expect(screen.queryByDisplayValue('setup-a')).toBeNull();
});

it('reports a folder picker error', async () => {
  const call = vi.fn(async (method: string) => method === 'chats.listIncubations' ? [] : { ok: true, thread, items: [] });
  const rpc = { call, onNotification: () => () => {} } as unknown as DesktopRpcClient;
  const bridge = { pickFolder: async () => { throw new Error('选择失败'); } } as unknown as EnsemDesktopBridge;
  render(<ThreadDecisions rpc={rpc} thread={thread} desktopBridge={bridge} onOpenProject={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: '转为项目' }));
  fireEvent.click(screen.getByRole('button', { name: '选择文件夹' }));
  expect(await screen.findByText('选择失败')).toBeTruthy();
});

it('restores pending questions and submits their answer', async () => {
  const call = vi.fn(async (method: string) => {
    if (method === 'inbox.list') return { ok: true, thread, items: [{ id: 'item', threadId: 'thread', projectId: null, kind: 'question', reason: 'other', from: 'main', text: '需要什么？', status: 'pending', createdAt: 1 }] };
    if (method === 'chats.listIncubations') return [];
    return { ok: true };
  });
  const rpc = { call, onNotification: () => () => {} } as unknown as DesktopRpcClient;
  render(<ThreadDecisions rpc={rpc} thread={thread} onOpenProject={() => {}} />);
  expect(await screen.findByText('需要什么？')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('答复'), { target: { value: '答案' } });
  fireEvent.click(screen.getByRole('button', { name: '提交答复' }));
  await waitFor(() => expect(call).toHaveBeenCalledWith('inbox.answer', expect.objectContaining({ itemId: 'item', threadId: 'thread', answer: '答案' })));
});

it('coalesces thread notifications while the first snapshot is loading', async () => {
  const pending = Promise.withResolvers<unknown>();
  let listener: RpcNotificationListener | undefined;
  const call = vi.fn(async (method: string) => {
    if (method === 'chats.listIncubations') return [];
    if (method === 'inbox.list') return call.mock.calls.filter(([name]) => name === 'inbox.list').length === 1
      ? pending.promise : { ok: true, thread, items: [] };
    return {};
  });
  const rpc = { call, onNotification: (callback: RpcNotificationListener) => { listener = callback; return () => {}; } } as unknown as DesktopRpcClient;
  render(<ThreadDecisions rpc={rpc} thread={thread} onOpenProject={() => {}} />);
  act(() => {
    listener?.('inbox.changed', { threadId: 'thread' });
    listener?.('chat.updated', { threadId: 'thread' });
  });
  expect(call.mock.calls.filter(([method]) => method === 'inbox.list')).toHaveLength(1);
  await act(async () => pending.resolve({ ok: true, thread, items: [] }));
  await waitFor(() => expect(call.mock.calls.filter(([method]) => method === 'inbox.list')).toHaveLength(2));
});

it('loads editable suggestions for a selected folder and opens the completed project', async () => {
  const openProject = vi.fn();
  const call = vi.fn(async (method: string) => {
    if (method === 'inbox.list') return { ok: true, thread, items: [] };
    if (method === 'chats.listIncubations') return [{ id: 'inc', threadId: 'thread', stage: 'completed', projectId: 'project' }];
    if (method === 'projects.suggestConfig') return { setupCommand: 'pnpm install --offline --frozen-lockfile', checkCommand: 'pnpm test', scripts: [{ name: 'test', command: 'vitest', source: 'package.json' }] };
    return {};
  });
  const rpc = { call, onNotification: () => () => {} } as unknown as DesktopRpcClient;
  const bridge = { pickFolder: async () => '/repo' } as EnsemDesktopBridge;
  render(<ThreadDecisions rpc={rpc} thread={thread} desktopBridge={bridge} onOpenProject={openProject} />);
  fireEvent.click(await screen.findByRole('button', { name: '打开项目看板' }));
  expect(openProject).toHaveBeenCalledWith('project');
  fireEvent.click(screen.getByRole('button', { name: '转为项目' }));
  fireEvent.click(screen.getByRole('button', { name: '选择文件夹' }));
  expect(await screen.findByText('test: vitest')).toBeTruthy();
  expect(screen.getByDisplayValue('pnpm test')).toBeTruthy();
  expect(call).toHaveBeenCalledWith('projects.suggestConfig', { dir: '/repo' });
});

it('shows a versioned gate and approves the server item', async () => {
  const call = vi.fn(async (method: string) => {
    if (method === 'inbox.list') return { ok: true, thread, items: [{ id: 'gate', threadId: 'thread', projectId: null, kind: 'question', reason: 'design_approval', designVersion: 3, from: 'main', text: '审阅方案', context: '设计内容', status: 'pending', createdAt: 1 }] };
    if (method === 'chats.listIncubations') return [];
    return { ok: true };
  });
  const rpc = { call, onNotification: () => () => {} } as unknown as DesktopRpcClient;
  render(<ThreadDecisions rpc={rpc} thread={thread} onOpenProject={() => {}} />);
  expect(await screen.findByText('设计方案 v3')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '批准当前版本' }));
  await waitFor(() => expect(call).toHaveBeenCalledWith('inbox.answer', expect.objectContaining({ itemId: 'gate', answer: 'approve', autoResume: true })));
});

it('binds consent to the resolved directory and preserves the submitted commands', async () => {
  const call = vi.fn(async (method: string, params?: object) => {
    if (method === 'inbox.list') return { ok: true, thread, items: [] };
    if (method === 'chats.listIncubations') return [];
    if (method === 'chats.incubateToProject') return 'allowInit' in (params ?? {})
      ? { status: 'failed', message: '测试结束' }
      : { status: 'needs_consent', dir: '/existing', message: '确认初始化' };
    return {};
  });
  const rpc = { call, onNotification: () => () => {} } as unknown as DesktopRpcClient;
  render(<ThreadDecisions rpc={rpc} thread={thread} onOpenProject={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: '转为项目' }));
  expect(screen.getByText('目标文件夹 ~/Projects/群聊')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('安装命令'), { target: { value: 'pnpm install --offline' } });
  fireEvent.change(screen.getByLabelText('检查命令'), { target: { value: 'pnpm test' } });
  fireEvent.click(screen.getByRole('button', { name: '开始孵化' }));
  const confirm = await screen.findByRole('button', { name: '确认并继续' });
  expect(within(screen.getByRole('dialog', { name: '转为项目' })).getByText('目标文件夹 /existing')).toBeTruthy();
  expect(screen.getByLabelText('检查命令')).toBeDisabled();
  await waitFor(() => expect(confirm).toHaveFocus());
  fireEvent.click(confirm);
  await waitFor(() => expect(call.mock.calls.filter(([method]) => method === 'chats.incubateToProject')).toHaveLength(2));
  const requests = call.mock.calls.filter(([method]) => method === 'chats.incubateToProject');
  expect(requests[1]?.[1]).toEqual({
    ...requests[0]?.[1], targetDir: '/existing', allowInit: true,
    setupCommand: 'pnpm install --offline', checkCommand: 'pnpm test',
  });
});

it('keeps the conversion dialog open through live stages and offers the project on completion', async () => {
  let listener: RpcNotificationListener | undefined;
  let requestId: string | undefined;
  let stage = 'designing';
  const response = Promise.withResolvers<unknown>();
  const record = () => ({ id: 'inc', threadId: thread.id, requestId, stage, projectId: 'placed', updatedAt: Date.now() });
  const call = vi.fn(async (method: string, params?: { requestId?: string }) => {
    if (method === 'inbox.list') return { ok: true, thread, items: [] };
    if (method === 'chats.listIncubations') return requestId ? [record()] : [];
    if (method === 'chats.incubateToProject') { requestId = params?.requestId; return response.promise; }
    return {};
  });
  const rpc = { call, onNotification: (callback: RpcNotificationListener) => { listener = callback; return () => {}; } } as unknown as DesktopRpcClient;
  const onOpenProject = vi.fn();
  const { rerender } = render(<ThreadDecisions rpc={rpc} thread={thread} onOpenProject={onOpenProject} />);
  fireEvent.click(screen.getByRole('button', { name: '转为项目' }));
  fireEvent.click(screen.getByRole('button', { name: '开始孵化' }));
  rerender(<ThreadDecisions rpc={rpc} thread={{ ...thread, status: 'incubating' }} onOpenProject={onOpenProject} />);
  act(() => listener?.('chat.updated', { threadId: thread.id }));
  const dialog = within(screen.getByRole('dialog', { name: '转为项目' }));
  expect(await dialog.findByText('编写设计方案', { selector: 'p' })).toBeInTheDocument();
  expect(dialog.getByRole('list', { name: '孵化阶段' })).toBeInTheDocument();

  stage = 'awaiting_design_approval';
  await act(async () => response.resolve({ status: stage, incubation: record() }));
  expect(await dialog.findByText('等待设计审批', { selector: 'p' })).toBeInTheDocument();

  stage = 'completed';
  rerender(<ThreadDecisions rpc={rpc} thread={{ ...thread, status: 'converted' }} onOpenProject={onOpenProject} />);
  act(() => listener?.('chat.updated', { threadId: thread.id }));
  fireEvent.click(await dialog.findByRole('button', { name: '打开项目看板' }));
  expect(onOpenProject).toHaveBeenCalledWith('placed');
});
