import { fireEvent, render, screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { WorkbenchDialog } from './WorkbenchDialog.tsx';

test('drawer closes when clicking its backdrop but stays open when clicking inside', () => {
  const onClose = vi.fn();
  render(
    <WorkbenchDialog title="收件箱" drawer onClose={onClose}>
      <p>正文</p>
    </WorkbenchDialog>,
  );
  const dialog = screen.getByRole('dialog');
  fireEvent.click(screen.getByText('正文'));
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.click(dialog);
  expect(onClose).toHaveBeenCalledTimes(1);
});

test('modal dialog does not accidentally dismiss on backdrop click', () => {
  const onClose = vi.fn();
  render(
    <WorkbenchDialog title="新需求" onClose={onClose}>
      <p>表单</p>
    </WorkbenchDialog>,
  );
  fireEvent.click(screen.getByRole('dialog'));
  expect(onClose).not.toHaveBeenCalled();
});
