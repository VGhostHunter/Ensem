import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { DesktopRpcClient } from '../rpc/browser-client.ts';
import type { ChatThread } from '@ensem/shared';
import { NewChatModal } from './NewChatModal.tsx';

it('allows legacy model selection while leaving strict validation to the backend', async () => {
  const call = vi.fn(async (method: string) => {
    if (method === 'models.status') return [{ profile: { id: 'legacy', channel: 'claude', model: 'sonnet', strengths: [], costTier: 1, speedTier: 1 }, status: { up: true } }];
    return { ok: false, reason: 'strict_channel_violation', message: '该通道不支持严格无工具' };
  });
  render(<NewChatModal rpc={{ call } as unknown as DesktopRpcClient} onSaved={() => {}} onCancel={() => {}} />);
  expect(await screen.findByText('读取范围未验证')).toBeInTheDocument();
  expect(screen.getByLabelText('选择 legacy')).toBeEnabled();
  fireEvent.click(screen.getByLabelText('选择 legacy'));
  fireEvent.click(screen.getByRole('button', { name: '创建群聊' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('该通道不支持严格无工具');
  expect(call).toHaveBeenCalledWith('chats.create', expect.objectContaining({ participants: ['legacy'], strictNoToolsOnly: true }));
});

it('prevents stale settings from overwriting another window', async () => {
  const thread: ChatThread = { id: 'thread', title: '讨论', participants: ['legacy'], mainModel: 'legacy', callBudget: 20, sessions: {}, lastSeenSeq: {}, status: 'chatting', createdAt: 1, updatedAt: 1 };
  const call = vi.fn(async () => []);
  const rpc = { call } as unknown as DesktopRpcClient;
  const { rerender } = render(<NewChatModal rpc={rpc} thread={thread} onSaved={() => {}} onCancel={() => {}} />);
  await screen.findByRole('button', { name: '保存设置' });
  rerender(<NewChatModal rpc={rpc} thread={{ ...thread, callBudget: 40 }} onSaved={() => {}} onCancel={() => {}} />);
  expect(screen.getByText('群聊设置已在其他窗口更新，请重新打开设置。')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '保存设置' })).toBeDisabled();
});
