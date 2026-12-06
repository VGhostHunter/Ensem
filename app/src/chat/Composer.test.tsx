import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { Composer } from './Composer.tsx';

it('offers thread members after @ and inserts the selected handle', () => {
  const send = vi.fn();
  render(<Composer participants={['claude-opus', 'gemini-pro']} onSend={send} disabled={false} />);
  const input = screen.getByRole('textbox', { name: '群聊消息' });
  fireEvent.change(input, { target: { value: '请 @gem' } });
  fireEvent.click(screen.getByRole('button', { name: '@gemini-pro' }));
  expect(input).toHaveValue('请 @gemini-pro ');
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  expect(send).toHaveBeenCalledWith('请 @gemini-pro');
});

it('keeps the draft when sending fails', async () => {
  render(<Composer participants={[]} onSend={async () => false} disabled={false} />);
  const input = screen.getByRole('textbox', { name: '群聊消息' });
  fireEvent.change(input, { target: { value: '保留草稿' } });
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  await waitFor(() => expect(input).toHaveValue('保留草稿'));
});
it('locks mention and send controls during design approval', () => {
  const send = vi.fn();
  render(<Composer participants={['claude']} onSend={send} disabled disabledReason="设计审批期间暂停发言" />);
  expect(screen.getByText('设计审批期间暂停发言')).toBeVisible();
  expect(screen.getByRole('button', { name: /提及/ })).toBeDisabled();
  expect(screen.getByRole('button', { name: '发送' })).toBeDisabled();
  expect(send).not.toHaveBeenCalled();
});
