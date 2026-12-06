import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ChatThread } from '@ensem/shared';
import { expect, it, vi } from 'vitest';
import type { DesktopRpcClient } from '../rpc/browser-client.ts';
import { ChatRoom } from './ChatRoom.tsx';

vi.mock('./ThreadDecisions.tsx', () => ({ ThreadDecisions: () => null }));

it('restores and stops the exact active turn', async () => {
  const thread: ChatThread = {
    id: 'thread', title: '讨论', participants: ['claude'], mainModel: 'claude', callBudget: 20,
    sessions: {}, lastSeenSeq: {}, status: 'chatting', createdAt: 1, updatedAt: 1,
  };
  const call = vi.fn(async (method: string) => {
    if (method === 'chats.get') return { thread, messages: [], turns: [], activeTurn: { id: 'turn-1' } };
    if (method === 'chats.stop') return { stopped: true };
    return null;
  });
  const rpc = { call, onNotification: () => () => {} } as unknown as DesktopRpcClient;
  render(<ChatRoom rpc={rpc} thread={thread} onOpenProject={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: '停止当前轮次' }));
  await waitFor(() => expect(call).toHaveBeenCalledWith('chats.stop', { threadId: 'thread', turnId: 'turn-1' }));
});

it('clears a stale stop target when the daemon no longer has that turn', async () => {
  const thread: ChatThread = {
    id: 'thread', title: '讨论', participants: ['claude'], mainModel: 'claude', callBudget: 20,
    sessions: {}, lastSeenSeq: {}, status: 'chatting', createdAt: 1, updatedAt: 1,
  };
  const refreshed = Promise.withResolvers<unknown>();
  let reads = 0;
  const call = vi.fn(async (method: string, params?: { afterSeq?: number }) => {
    if (method === 'chats.get' && params?.afterSeq === Number.MAX_SAFE_INTEGER) {
      return ++reads === 1 ? { thread, activeTurn: { id: 'old-turn' } } : refreshed.promise;
    }
    if (method === 'chats.get') return { thread, messages: [] };
    if (method === 'chats.stop') return { stopped: false };
    return [];
  });
  const rpc = { call, onNotification: () => () => {} } as unknown as DesktopRpcClient;
  render(<ChatRoom rpc={rpc} thread={thread} onOpenProject={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: '停止当前轮次' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: '停止当前轮次' })).toBeNull());
  await act(async () => refreshed.resolve({ thread, activeTurn: { id: 'new-turn' } }));
  fireEvent.click(await screen.findByRole('button', { name: '停止当前轮次' }));
  expect(call).toHaveBeenLastCalledWith('chats.stop', { threadId: 'thread', turnId: 'new-turn' });
});

it('retries an uncertain send with the same request id', async () => {
  const thread: ChatThread = {
    id: 'thread', title: '讨论', participants: ['claude'], mainModel: 'claude', callBudget: 20,
    sessions: {}, lastSeenSeq: {}, status: 'chatting', createdAt: 1, updatedAt: 1,
  };
  const call = vi.fn(async (method: string) => {
    if (method === 'chats.get') return { thread, messages: [], turns: [], activeTurn: null };
    if (method === 'chats.send') throw new Error('连接中断');
    return null;
  });
  const rpc = { call, onNotification: () => () => {} } as unknown as DesktopRpcClient;
  render(<ChatRoom rpc={rpc} thread={thread} onOpenProject={() => {}} />);
  fireEvent.change(screen.getByRole('textbox', { name: '群聊消息' }), { target: { value: '你好' } });
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  await screen.findByRole('alert');
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  await waitFor(() => expect(call.mock.calls.filter(([method]) => method === 'chats.send')).toHaveLength(2));
  const sends = call.mock.calls.filter(([method]) => method === 'chats.send') as unknown as [string, { requestId: string }][];
  expect(sends[0]![1].requestId).toBe(sends[1]![1].requestId);
});

it('shows separate tool and verified reading badges for room members', async () => {
  const thread: ChatThread = {
    id: 'thread', title: '讨论', participants: ['claude'], mainModel: 'claude', callBudget: 20,
    sessions: {}, lastSeenSeq: {}, status: 'chatting', createdAt: 1, updatedAt: 1,
  };
  const call = vi.fn(async (method: string) => method === 'models.status'
    ? [{ profile: { id: 'claude' }, chatIsolation: { chatSandboxCapability: 'strict-no-tools', chatReadScope: 'no-tool-reads', readScopeLabel: '无工具读取' } }]
    : { thread, messages: [], turns: [], activeTurn: null });
  const rpc = { call, onNotification: () => () => {} } as unknown as DesktopRpcClient;
  render(<ChatRoom rpc={rpc} thread={thread} onOpenProject={() => {}} />);
  expect(await screen.findByText('工具权限：严格无工具')).toBeInTheDocument();
  expect(screen.getByText('无工具读取')).toBeInTheDocument();
});

it('loads metadata without history and ignores an accepted receipt after the turn has completed', async () => {
  const thread: ChatThread = {
    id: 'thread', title: '讨论', participants: ['claude'], mainModel: 'claude', callBudget: 20,
    sessions: {}, lastSeenSeq: {}, status: 'chatting', createdAt: 1, updatedAt: 1,
  };
  const receipt = Promise.withResolvers<unknown>();
  let notify: ((method: string, params: Record<string, unknown>) => void) | undefined;
  const call = vi.fn(async (method: string) => {
    if (method === 'chats.get') return { thread, messages: [], turns: [], activeTurn: null, budgetUsed: 0 };
    if (method === 'chats.send') return receipt.promise;
    if (method === 'models.status') return [];
    return null;
  });
  const rpc = { call, onNotification: (listener: typeof notify) => { notify = listener; return () => {}; } } as unknown as DesktopRpcClient;
  render(<ChatRoom rpc={rpc} thread={thread} onOpenProject={() => {}} />);
  await waitFor(() => expect(call).toHaveBeenCalledWith('chats.get', { threadId: 'thread', afterSeq: Number.MAX_SAFE_INTEGER }));
  fireEvent.change(screen.getByRole('textbox', { name: '群聊消息' }), { target: { value: '你好' } });
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  await act(async () => {
    notify?.('chat.updated', { threadId: 'thread', status: 'chatting', turn: { id: 'turn-1', status: 'completed', nextIndex: 1 } });
    receipt.resolve({ status: 'accepted', thread, turn: { id: 'turn-1', status: 'running' } });
  });
  await waitFor(() => expect(screen.queryByRole('button', { name: '停止当前轮次' })).not.toBeInTheDocument());
});

it('ignores metadata requested before a successful stop', async () => {
  const thread: ChatThread = {
    id: 'thread', title: '讨论', participants: ['claude'], mainModel: 'claude', callBudget: 20,
    sessions: {}, lastSeenSeq: {}, status: 'chatting', createdAt: 1, updatedAt: 1,
  };
  const oldMetadata = Promise.withResolvers<unknown>();
  let metadataCalls = 0;
  const call = vi.fn(async (method: string, params?: { afterSeq?: number }) => {
    if (method === 'models.status') return [];
    if (method === 'chats.get' && params?.afterSeq === Number.MAX_SAFE_INTEGER) {
      metadataCalls++;
      if (metadataCalls === 1) return oldMetadata.promise;
      return { thread, messages: [], turns: [], activeTurn: null };
    }
    if (method === 'chats.get') return { thread, messages: [] };
    if (method === 'chats.send') return { status: 'accepted', thread, turn: { id: 'turn-1', status: 'running' } };
    if (method === 'chats.stop') return { stopped: true };
    return null;
  });
  const rpc = { call, onNotification: () => () => {} } as unknown as DesktopRpcClient;
  render(<ChatRoom rpc={rpc} thread={thread} onOpenProject={() => {}} />);
  fireEvent.change(screen.getByRole('textbox', { name: '群聊消息' }), { target: { value: '你好' } });
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  fireEvent.click(await screen.findByRole('button', { name: '停止当前轮次' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: '停止当前轮次' })).not.toBeInTheDocument());
  await act(async () => oldMetadata.resolve({ thread, messages: [], turns: [], activeTurn: { id: 'turn-1' } }));
  await waitFor(() => expect(metadataCalls).toBeGreaterThan(1));
  expect(screen.queryByRole('button', { name: '停止当前轮次' })).not.toBeInTheDocument();
});
