import { act, render, screen, within } from '@testing-library/react';
import type { ChatMessage, RpcNotificationListener } from '@ensem/shared';
import { expect, it, vi } from 'vitest';
import type { DesktopRpcClient } from '../rpc/browser-client.ts';
import { ChatHistory } from './chat-history.tsx';

function message(seq: number): ChatMessage {
  return {
    id: `m-${seq}`, scope: { threadId: 'saved-chat' }, seq,
    sender: 'user', text: `消息 ${seq}`, createdAt: seq,
  };
}

it('opens saved history and merges live messages by sequence, fetching gaps with afterSeq', async () => {
  const initial = Promise.withResolvers<{ messages: ChatMessage[] }>();
  let notify: RpcNotificationListener | undefined;
  const call = vi.fn(async (_method: string, params: { afterSeq?: number }) => {
    expect(notify).toBeDefined();
    return params.afterSeq === undefined ? initial.promise : { messages: [message(2), message(3)] };
  });
  const rpc = {
    call,
    onNotification(listener) {
      notify = listener;
      return () => { notify = undefined; };
    },
  } satisfies Partial<Omit<DesktopRpcClient, 'call'>> & { call: typeof call };

  render(<ChatHistory rpc={rpc as unknown as DesktopRpcClient} threadId="saved-chat" />);
  await act(async () => {
    notify?.('message.added', { threadId: 'another-chat', message: message(90) });
    notify?.('message.added', { threadId: 'saved-chat', message: message(3) });
    initial.resolve({ messages: [message(1)] });
  });

  expect(call.mock.calls).toEqual([
    ['chats.get', { threadId: 'saved-chat' }],
    ['chats.get', { threadId: 'saved-chat', afterSeq: 1 }],
  ]);
  await act(async () => {
    notify?.('message.added', { threadId: 'saved-chat', message: message(3) });
    notify?.('message.added', { threadId: 'saved-chat', message: message(4) });
  });
  const history = screen.getByRole('list', { name: '群聊消息' });
  expect(within(history).getAllByRole('listitem').map((item) => item.querySelector('.bub')?.textContent))
    .toEqual(['消息 1', '消息 2', '消息 3', '消息 4']);
  expect(call).toHaveBeenCalledTimes(2);
});

it('renders agent role tags on persisted messages', async () => {
  const rpc = {
    call: vi.fn(async () => ({ messages: [{ ...message(1), sender: 'claude-opus', roleTag: 'main' }] })),
    onNotification: () => () => {},
  } as unknown as DesktopRpcClient;
  render(<ChatHistory rpc={rpc} threadId="saved-chat" />);
  expect(await screen.findByText('主 Agent')).toBeInTheDocument();
  expect(screen.getByText('Claude Opus')).toBeInTheDocument();
  expect(screen.getByLabelText('claude-opus 头像')).toBeInTheDocument();
});

it('renders incubation approvals compactly and keeps objections readable', async () => {
  const rpc = {
    call: vi.fn(async () => ({ messages: [
      { ...message(1), sender: 'peer', text: '赞成（设计稿 v2）' },
      { ...message(2), sender: 'critic', text: '不同意见：缺少恢复流程' },
    ] })),
    onNotification: () => () => {},
  } as unknown as DesktopRpcClient;
  render(<ChatHistory rpc={rpc} threadId="saved-chat" />);
  expect((await screen.findByText('赞成（设计稿 v2）')).closest('li')).toHaveClass('ensem-chat-approval');
  expect(screen.getByText('不同意见：缺少恢复流程')).toBeInTheDocument();
});
