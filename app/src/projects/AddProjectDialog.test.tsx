import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { DesktopRpcClient } from '../rpc/browser-client.ts';
import type { EnsemDesktopBridge } from '../shell/desktop-api.ts';
import { AddProjectDialog } from './AddProjectDialog.tsx';

function fakeRpc(handler: (method: string, params: Record<string, unknown>) => unknown) {
  const call = vi.fn(async (method: string, params: Record<string, unknown> = {}) => handler(method, params));
  return { call, client: { call } as unknown as DesktopRpcClient };
}

const project = {
  id: 'proj-1', name: 'my-app', dir: '/repos/my-app', status: 'active', selected: true,
  allowedModels: ['claude-opus'], mainModel: 'claude-opus', config: {}, createdAt: 1, updatedAt: 1,
};

it('picks a folder, prefills suggested commands and registers the project', async () => {
  const { call, client } = fakeRpc((method) => {
    if (method === 'projects.suggestConfig') {
      return { setupCommand: 'pnpm install', checkCommand: 'pnpm test', scripts: [{ name: 'test', command: 'pnpm test', source: 'package.json' }] };
    }
    return { status: 'created', project, init: { createdRepo: false } };
  });
  const bridge = { pickFolder: async () => '/repos/my-app' } as unknown as EnsemDesktopBridge;
  const onAdded = vi.fn();
  render(<AddProjectDialog rpc={client} desktopBridge={bridge} onClose={() => {}} onAdded={onAdded} />);

  fireEvent.click(screen.getByRole('button', { name: '选择文件夹' }));
  await waitFor(() => expect(screen.getByLabelText('检查命令')).toHaveValue('pnpm test'));
  expect(screen.getByLabelText('安装命令')).toHaveValue('pnpm install');
  expect(screen.getByLabelText('项目名')).toHaveValue('my-app');

  fireEvent.click(screen.getByRole('button', { name: '接入项目' }));
  await waitFor(() => expect(onAdded).toHaveBeenCalledWith('proj-1'));
  expect(call).toHaveBeenCalledWith('projects.add', {
    dir: '/repos/my-app', name: 'my-app', setupCommand: 'pnpm install', checkCommand: 'pnpm test',
  }, 600_000);
});

it('asks for confirmation before initializing a non-git directory and forwards allowInit', async () => {
  let adds = 0;
  const { call, client } = fakeRpc((method) => {
    if (method === 'projects.suggestConfig') return { setupCommand: '', checkCommand: '', scripts: [] };
    adds += 1;
    return adds === 1
      ? { status: 'needs_consent', dir: '/repos/plain', message: '目录不是 Git 仓库，将先做快照。' }
      : { status: 'created', project, init: { createdRepo: true } };
  });
  const onAdded = vi.fn();
  render(<AddProjectDialog rpc={client} onClose={() => {}} onAdded={onAdded} />);

  fireEvent.change(screen.getByLabelText('项目目录'), { target: { value: '/repos/plain' } });
  await waitFor(() => expect(screen.getByLabelText('项目名')).toHaveValue('plain'));
  await waitFor(() => expect(screen.getByRole('button', { name: '接入项目' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: '接入项目' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('目录不是 Git 仓库');
  expect(onAdded).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: '确认并接入' }));
  await waitFor(() => expect(onAdded).toHaveBeenCalledWith('proj-1'));
  expect(call).toHaveBeenLastCalledWith('projects.add', {
    dir: '/repos/plain', name: 'plain', allowInit: true,
  }, 600_000);
});

it('shows the rejection reason and keeps the dialog open for invalid directories', async () => {
  const { client } = fakeRpc((method) => method === 'projects.suggestConfig'
    ? { setupCommand: '', checkCommand: '', scripts: [] }
    : { status: 'invalid_directory', message: '/repos/missing 不存在或不可读。' });
  const onAdded = vi.fn();
  render(<AddProjectDialog rpc={client} onClose={() => {}} onAdded={onAdded} />);

  fireEvent.change(screen.getByLabelText('项目目录'), { target: { value: '/repos/missing' } });
  await waitFor(() => expect(screen.getByRole('button', { name: '接入项目' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: '接入项目' }));
  expect(await screen.findByText('/repos/missing 不存在或不可读。')).toBeInTheDocument();
  expect(onAdded).not.toHaveBeenCalled();
});
