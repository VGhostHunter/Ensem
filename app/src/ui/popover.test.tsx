import { fireEvent, render, screen } from '@testing-library/react';
import { expect, test } from 'vitest';
import { useDismissablePopovers } from './popover.ts';

function Harness() {
  useDismissablePopovers();
  return (
    <div>
      <details className="project-menu" open data-testid="menu">
        <summary>项目操作</summary>
        <button type="button">项目设置</button>
        <select aria-label="编辑器"><option>VS Code</option></select>
      </details>
      <details className="detail-notes" open data-testid="notes"><summary>需求说明</summary>正文</details>
      <button type="button">外部</button>
    </div>
  );
}

test('popover menus close on outside press but disclosures stay open', () => {
  render(<Harness />);
  fireEvent.pointerDown(screen.getByRole('button', { name: '外部' }));
  expect(screen.getByTestId('menu')).not.toHaveAttribute('open');
  expect(screen.getByTestId('notes')).toHaveAttribute('open');
});

test('popover menus stay open while interacting inside and close after choosing an action', () => {
  render(<Harness />);
  fireEvent.pointerDown(screen.getByLabelText('编辑器'));
  expect(screen.getByTestId('menu')).toHaveAttribute('open');
  fireEvent.click(screen.getByRole('button', { name: '项目设置' }));
  expect(screen.getByTestId('menu')).not.toHaveAttribute('open');
});

test('Escape closes open popover menus', () => {
  render(<Harness />);
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.getByTestId('menu')).not.toHaveAttribute('open');
});
