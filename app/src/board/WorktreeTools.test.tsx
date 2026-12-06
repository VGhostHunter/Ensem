import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { Requirement } from '@ensem/shared';
import type { DesktopRpcClient } from '../rpc/browser-client.ts';
import type { EnsemDesktopBridge } from '../shell/desktop-api.ts';
import { WorktreeTools } from './WorktreeTools.tsx';

const requirement: Requirement = {
  id: 'req', projectId: 'project', title: 'Synthetic request', detail: '', kind: 'code',
  acceptance: [], highRisk: false, status: 'blocked', phase: 'reviewing',
  phasePayload: {}, ord: 1, merged: false, createdAt: 1,
  writerModel: 'writer', writerSessionId: 'test-session',
};

it('passes IDs to preload and composes the copied command from the verified worktree and persisted writer session', async () => {
  const openWorktree = vi.fn(async () => ({ ok: true, path: '/ignored' }));
  const desktopBridge = { openWorktree } as unknown as EnsemDesktopBridge;
  const call = vi.fn(async (method: string) => {
    if (method === 'worktrees.resolve') return { ok: true, path: '/safe/generated folder' };
    if (method === 'requirements.calls') return { ok: true, requirement, calls: [{
      role: 'writer', sessionId: 'test-session', attempts: [{ channel: 'claude' }],
    }] };
    throw new Error('unexpected method');
  });
  const rpc = { call } as unknown as DesktopRpcClient;
  const writeText = vi.fn().mockResolvedValue(undefined);
  const previous = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  try {
    render(<WorktreeTools rpc={rpc} projectId="project" requirement={requirement} writerChannel="codex"
      desktopBridge={desktopBridge} editors={[{ id: 'vscode', label: 'VS Code', kind: 'editor' }]} />);
    fireEvent.click(screen.getByRole('button', { name: '打开 Worktree' }));
    await waitFor(() => expect(openWorktree).toHaveBeenCalledWith({
      projectId: 'project', requirementId: 'req', appId: 'vscode',
    }));
    await waitFor(() => expect(screen.getByRole('button', { name: '复制 CLI 续跑命令' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: '复制 CLI 续跑命令' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('cd "/safe/generated folder" && claude --resume test-session'));
  } finally {
    if (previous) Object.defineProperty(navigator, 'clipboard', previous);
    else Reflect.deleteProperty(navigator, 'clipboard');
  }
});
it('copies the path returned by the scoped worktree lookup', async () => {
  const rpc = { call: vi.fn().mockResolvedValue({ ok: true, path: '/worktrees/registered' }) };
  const writeText = vi.fn().mockResolvedValue(undefined);
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  try {
    render(<WorktreeTools projectId="p" requirement={{ id: 'r' } as Requirement}
      editors={[]} rpc={rpc as never} variant="evidence" />);
    fireEvent.click(screen.getByRole('button', { name: '复制路径' }));
    expect(await screen.findByRole('status')).toHaveTextContent('已复制工作树路径');
    expect(rpc.call).toHaveBeenCalledWith('worktrees.resolve', { projectId: 'p', requirementId: 'r' });
    expect(writeText).toHaveBeenCalledWith('/worktrees/registered');
  } finally {
    if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
    else Reflect.deleteProperty(navigator, 'clipboard');
  }
});
