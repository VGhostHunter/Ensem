import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { InboxItem } from '@ensem/shared';
import type { DesktopRpcClient } from '../rpc/browser-client.ts';
import { DesignApproval } from './DesignApproval.tsx';

const first: InboxItem = {
  id: 'v1-id', projectId: null, threadId: 'chat', incubationId: 'inc', designVersion: 1,
  kind: 'question', reason: 'design_approval', text: '请审阅',
  status: 'answered', from: 'lead', createdAt: 1, context: '## 边界\n旧方案',
};
const second: InboxItem = { ...first, id: 'v2-id', status: 'pending', designVersion: 2, context: '## 边界\n新方案' };

it('reads both versions but sends approval only for the current inbox ID and version', async () => {
  const call = vi.fn(async () => ({ ok: true }));
  const rpc = { call } as unknown as DesktopRpcClient;
  render(<DesignApproval rpc={rpc} versions={[first, second]} current={second} refresh={async () => {}} />);
  const trigger = screen.getByRole('button', { name: '查看设计方案' });
  trigger.focus();
  fireEvent.click(trigger);
  const review = within(screen.getByRole('dialog', { name: '审阅设计方案' }));
  fireEvent.change(screen.getByLabelText('设计版本'), { target: { value: 'v1-id' } });
  expect(screen.getByText(/旧方案/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '批准 v1' })).toBeDisabled();
  fireEvent.change(screen.getByLabelText('设计版本'), { target: { value: 'v2-id' } });
  fireEvent.click(screen.getByRole('button', { name: '较上一版变化' }));
  expect(screen.getByText('旧方案')).toBeInTheDocument();
  expect(screen.getByText('新方案')).toBeInTheDocument();
  fireEvent.click(review.getByRole('button', { name: '批准 v2' }));
  await waitFor(() => expect(call).toHaveBeenCalledWith('inbox.answer', {
    itemId: 'v2-id', threadId: 'chat', expectedDesign: { incubationId: 'inc', version: 2 },
    answer: 'approve', autoResume: true,
  }));
  expect(trigger).toHaveFocus();
});
