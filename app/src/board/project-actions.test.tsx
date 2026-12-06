import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { InboxItem } from '@ensem/shared';
import type { DesktopRpcClient } from '../rpc/browser-client.ts';
import { DeliveryDecision } from './project-actions.tsx';

it('publishes only after approving the specific inbox item and sends both commits and the verified tree', async () => {
  const binding = { targetBranch: 'main', expectedWorkSha: 'a'.repeat(40),
    expectedTargetSha: 'b'.repeat(40), expectedTreeSha: 'c'.repeat(40) };
  const item: InboxItem = {
    id: 'delivery-item', projectId: 'project', reason: 'delivery_approval', kind: 'approval',
    from: 'system', text: 'Review delivery candidate', status: 'pending', createdAt: 1,
    context: JSON.stringify(binding),
  };
  const call = vi.fn(async (method: string) => method === 'inbox.answer' ? { ok: true } : {
    status: 'delivered', targetBranch: binding.targetBranch,
  });
  const rpc = { call } as unknown as DesktopRpcClient;
  const done = vi.fn();
  render(<DeliveryDecision rpc={rpc} item={item} onMessage={done} refresh={async () => {}} />);
  expect(call).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '批准并交付' }));
  await waitFor(() => expect(done).toHaveBeenCalledWith('已交付到 main。'));
  expect(call).toHaveBeenNthCalledWith(1, 'inbox.answer', { itemId: item.id, answer: true, autoResume: false });
  expect(call).toHaveBeenNthCalledWith(2, 'project.deliver', {
    projectId: 'project', ...binding, approvalItemId: item.id, requireApproval: true,
  }, 600_000);
});
