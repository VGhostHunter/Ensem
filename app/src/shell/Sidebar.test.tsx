import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { DAEMON_CLOSE, RPC_SUBPROTOCOL } from '@ensem/shared';
import type { ChatThread, Project, RpcNotificationListener } from '@ensem/shared';
import { AppShell } from './AppShell.tsx';
import { Sidebar } from './Sidebar.tsx';

function makeProject(overrides: Partial<Project> & { id: string; name: string }): Project {
  return {
    id: overrides.id,
    name: overrides.name,
    dir: overrides.dir ?? `/Users/example/projects/${overrides.name}`,
    status: overrides.status ?? 'paused',
    allowedModels: overrides.allowedModels ?? ['claude-opus', 'gpt-codex'],
    mainModel: overrides.mainModel ?? 'claude-opus',
    createdAt: overrides.createdAt ?? 1_700_000_000_000,
    config: overrides.config ?? { callBudget: 30 },
  };
}

function makeThread(overrides: Partial<ChatThread> & { id: string; title: string }): ChatThread {
  return {
    id: overrides.id,
    title: overrides.title,
    participants: overrides.participants ?? ['claude-opus', 'gemini-pro'],
    mainModel: overrides.mainModel ?? 'claude-opus',
    callBudget: overrides.callBudget ?? 20,
    strictNoToolsOnly: overrides.strictNoToolsOnly ?? true,
    sessions: {},
    lastSeenSeq: {},
    status: overrides.status ?? 'chatting',
    createdAt: overrides.createdAt ?? 1_700_000_000_000,
    updatedAt: overrides.updatedAt ?? 1_700_000_000_000,
  };
}

describe('Sidebar & AppShell (jsdom)', () => {
  it('uses one aggregate badge request per inbox change and ignores member progress', async () => {
    let count = 3;
    const listeners = new Set<RpcNotificationListener>();
    const call = vi.fn(async (method: string) => method === 'inbox.pendingCount' ? count : []);
    const rpc = {
      call, close: () => {},
      onNotification: (listener: RpcNotificationListener) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    };
    render(<AppShell
      handshake={{
        mode: 'connected', rpcUrl: 'ws://localhost', token: 'token', instanceId: 'id',
        pid: 1, port: 1, version: '0.3.5', canRetire: true, outdatedNotice: null,
      }}
      rpcClient={rpc as never}
    />);
    const badge = () => screen.getByTitle('待处理收件箱条目');
    await waitFor(() => expect(badge()).toHaveTextContent('3'));
    expect(call.mock.calls.filter(([method]) => method.startsWith('inbox.'))).toEqual([['inbox.pendingCount']]);

    call.mockClear();
    await act(async () => {
      for (const listener of listeners) listener('chat.updated', { status: 'chatting', turn: { status: 'running' } });
      for (const listener of listeners) listener('projects.changed', { reason: 'activated' });
    });
    expect(call.mock.calls.some(([method]) => method.startsWith('inbox.'))).toBe(false);
    call.mockClear();

    count = 2;
    await act(async () => {
      for (const listener of listeners) listener('inbox.changed', { id: 'item', status: 'answered' });
    });
    expect(badge()).toHaveTextContent('2');
    expect(call.mock.calls).toEqual([['inbox.pendingCount']]);

    count = 1;
    await act(async () => {
      for (const listener of listeners) listener('chat.updated', { status: 'archived' });
    });
    expect(badge()).toHaveTextContent('1');
  });

  it('creates a folderless chat and restores member and budget changes across windows', async () => {
    const listeners = new Set<RpcNotificationListener>();
    let threads: ChatThread[] = [];
    let budgetUsed = 3;
    const models = [
      { profile: { id: 'claude-opus', channel: 'claude', model: 'opus', strengths: [], costTier: 1, speedTier: 1 }, status: { up: true }, chatIsolation: { chatSandboxCapability: 'strict-no-tools', chatReadScope: 'no-tool-reads', readScopeLabel: '无工具读取' } },
      { profile: { id: 'gpt-codex', channel: 'codex', model: 'codex', strengths: [], costTier: 1, speedTier: 1 }, status: { up: true }, chatIsolation: { chatSandboxCapability: 'read-only-tools', chatReadScope: 'broader', readScopeLabel: '可读取目录外' } },
      { profile: { id: 'unknown', channel: 'dsh', model: 'unknown', strengths: [], costTier: 1, speedTier: 1 }, status: { up: true } },
    ];
    const call = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
      if (method === 'projects.list') return [];
      if (method === 'models.status') return models;
      if (method === 'chats.list') return threads;
      if (method === 'chats.create') {
        threads = [makeThread({ id: 'created', title: '新讨论', participants: params.participants as string[], mainModel: params.mainModel as string })];
        return { ok: true, thread: threads[0] };
      }
      if (method === 'chats.get') return { thread: threads[0], messages: [], turns: [], activeTurn: null, budgetUsed };
      if (method === 'chats.updateMembers') {
        threads = [{ ...threads[0]!, participants: params.participants as string[], mainModel: params.mainModel as string, callBudget: params.callBudget as number, strictNoToolsOnly: params.strictNoToolsOnly as boolean }];
        for (const listener of listeners) listener('chat.updated', { threadId: 'created', status: 'chatting' });
        return { ok: true, thread: threads[0] };
      }
      if (method === 'inbox.list') return { ok: true, items: [] };
      if (method === 'chats.listIncubations') return [];
      throw new Error(`Unhandled RPC: ${method}`);
    });
    const rpc = { call, onNotification: (listener: RpcNotificationListener) => { listeners.add(listener); return () => listeners.delete(listener); }, close: () => {} };
    const handshake = { mode: 'connected', rpcUrl: 'ws://localhost', token: 'token', instanceId: 'id', pid: 1, port: 1, version: '1', canRetire: true, outdatedNotice: null } as const;
    const first = render(<AppShell handshake={handshake} rpcClient={rpc as never} />);
    fireEvent.click(screen.getByRole('button', { name: /\+\s*新建群聊/ }));
    expect(await screen.findByText('无工具读取')).toBeInTheDocument();
    expect(screen.getByText('读取范围未验证')).toBeInTheDocument();
    expect(screen.getByLabelText('仅严格无工具通道')).toBeChecked();
    expect(screen.getByLabelText('选择 gpt-codex')).toBeDisabled();
    fireEvent.click(screen.getByLabelText('选择 claude-opus'));
    fireEvent.click(screen.getByRole('button', { name: '创建群聊' }));
    await screen.findByRole('heading', { name: '新讨论' });
    expect(call).toHaveBeenCalledWith('chats.create', expect.objectContaining({ participants: ['claude-opus'], mainModel: 'claude-opus', strictNoToolsOnly: true }));
    expect(call.mock.calls.find(([method]) => method === 'chats.create')?.[1]).not.toHaveProperty('dir');
    fireEvent.click(screen.getByRole('button', { name: '调整成员和预算' }));
    fireEvent.click(screen.getByLabelText('仅严格无工具通道'));
    fireEvent.click(await screen.findByLabelText('选择 gpt-codex'));
    fireEvent.change(screen.getByLabelText('调用预算'), { target: { value: '30' } });
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('chats.updateMembers', expect.objectContaining({ threadId: 'created', participants: ['claude-opus', 'gpt-codex'], callBudget: 30, strictNoToolsOnly: false })));
    first.unmount();
    const reopened = render(<AppShell handshake={handshake} rpcClient={rpc as never} />);
    const otherWindow = render(<AppShell handshake={handshake} rpcClient={rpc as never} />);
    expect(await within(reopened.container).findByText(/预算 3 \/ 30/)).toBeInTheDocument();
    expect(await within(otherWindow.container).findByText(/预算 3 \/ 30/)).toBeInTheDocument();
    threads = [{ ...threads[0]!, callBudget: 40 }];
    budgetUsed = 4;
    await act(async () => {
      for (const listener of listeners) listener('chat.updated', { threadId: 'created', status: 'chatting' });
    });
    expect(await within(reopened.container).findByText(/预算 4 \/ 40/)).toBeInTheDocument();
    expect(await within(otherWindow.container).findByText(/预算 4 \/ 40/)).toBeInTheDocument();
  });
  it('lists projects above saved group chats as in the v4 sidebar and marks the sole active project', () => {
    const onAddProject = vi.fn();
    const chats = [
      makeThread({ id: 'th-1', title: '架构头脑风暴' }),
      makeThread({ id: 'th-2', title: '配色讨论', status: 'incubating' }),
    ];
    const projects = [
      makeProject({ id: 'p-active', name: 'Ensem', status: 'active' }),
      makeProject({ id: 'p-history', name: 'Sample-Game', status: 'paused' }),
    ];

    render(
      <Sidebar
        chats={chats}
        projects={projects}
        selectedView={{ kind: 'project', projectId: 'p-active' }}
        pendingInboxCount={2}
        themeSource="system"
        daemonVersion="0.3.0"
        onSelectView={() => {}}
        onToggleProjectRun={() => {}}
        onChangeTheme={() => {}}
        onAddProject={onAddProject}
      />,
    );

    const nav = screen.getByRole('navigation', { name: '主侧边栏' });
    const chatsHeading = within(nav).getByText('群聊', { selector: '.nav-label > span' });
    const projectsHeading = within(nav).getByText('项目', { selector: '.nav-label > span' });
    expect(
      projectsHeading.compareDocumentPosition(chatsHeading) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    expect(within(nav).getByRole('button', { name: /\+\s*新建群聊/ })).toBeInTheDocument();
    fireEvent.click(within(nav).getByRole('button', { name: /\+\s*接入项目/ }));
    expect(onAddProject).toHaveBeenCalledTimes(1);
    expect(within(nav).getByText('架构头脑风暴')).toBeInTheDocument();
    expect(within(nav).getByText('配色讨论')).toBeInTheDocument();

    const activeRow = within(nav).getByTestId('project-item-p-active');
    const pausedRow = within(nav).getByTestId('project-item-p-history');
    expect(within(activeRow).getByText('运行中')).toBeInTheDocument();
    expect(within(pausedRow).queryByText('运行中')).toBeNull();
  });

  it('selecting a project or chat thread to view does not pause the active project while toggling run state calls projects.activate', async () => {
    const calls: Array<{ method: string; params: unknown }> = [];
    const fakeRpc = {
      call: vi.fn(async (method: string, params: unknown = {}) => {
        calls.push({ method, params });
        if (method === 'projects.list') {
          return [
            makeProject({ id: 'p-active', name: 'Ensem', status: 'active' }),
            makeProject({ id: 'p-history', name: 'Sample-Game', status: 'paused' }),
          ];
        }
        if (method === 'chats.list') {
          return [makeThread({ id: 'th-1', title: '产品群聊' })];
        }
        if (method === 'chats.get') {
          return { messages: [], thread: makeThread({ id: 'th-1', title: '产品群聊' }) };
        }
        if (method === 'inbox.list') {
          return { ok: true, project: makeProject({ id: 'p-active', name: 'Ensem' }), items: [] };
        }
        if (method === 'requirements.list') {
          return [];
        }
        if (method === 'projects.activate') {
          return {
            ok: true,
            project: makeProject({ id: 'p-history', name: 'Sample-Game', status: 'active' }),
          };
        }
        if (method === 'project.pause') {
          return true;
        }
        throw new Error(`Unhandled RPC: ${method}`);
      }),
      onNotification: () => () => {},
      close: () => {},
    };

    render(
      <AppShell
        handshake={{
          mode: 'connected',
          rpcUrl: 'ws://127.0.0.1:47821',
          token: 'tok',
          instanceId: 'inst-1',
          pid: 100,
          port: 47821,
          version: '0.3.0',
          canRetire: true,
          outdatedNotice: null,
        }}
        rpcClient={fakeRpc as never}
      />,
    );

    // Wait for initial projects & chats to render
    const historyRow = await screen.findByTestId('project-item-p-history');
    const chatButton = await screen.findByRole('button', { name: /产品群聊/ });

    // 1. Clicking historical project row selects it for browsing WITHOUT pausing p-active or activating p-history!
    fireEvent.click(within(historyRow).getByRole('button', { name: /浏览项目 Sample-Game/ }));
    expect(calls.filter((c) => c.method === 'project.pause' || c.method === 'projects.activate')).toEqual([]);
    expect(await screen.findByRole('heading', { name: 'Sample-Game' })).toBeInTheDocument();

    // 2. Clicking saved chat thread switches view WITHOUT touching project run state!
    fireEvent.click(chatButton);
    expect(calls.filter((c) => c.method === 'project.pause' || c.method === 'projects.activate')).toEqual([]);
    expect(await screen.findByRole('heading', { name: '产品群聊' })).toBeInTheDocument();

    // 3. Clicking the dedicated run-state toggle on p-history explicitly calls `projects.activate` while keeping the current chat view!
    fireEvent.click(within(historyRow).getByRole('button', { name: '启动调度 Sample-Game' }));
    expect(calls.filter((c) => c.method === 'projects.activate')).toEqual([
      { method: 'projects.activate', params: { projectId: 'p-history' } },
    ]);
    // Current browsing view stays on the chat thread!
    expect(screen.getByRole('heading', { name: '产品群聊' })).toBeInTheDocument();
  });

  it('renders restart guidance without opening a browser WebSocket when daemon is legacy Bearer-only', () => {
    const onRetry = vi.fn();
    render(
      <AppShell
        handshake={{
          mode: 'legacy-incompatible',
          instanceId: 'legacy-cli-1',
          pid: 999,
          port: 47821,
          version: null,
          guidance:
            '检测到旧版 CLI 后台正在运行（不支持桌面端浏览器子协议）。请在终端执行 ensem daemon stop 后重试。',
        }}
        onRetryHandshake={onRetry}
      />,
    );

    expect(screen.getByText(/ensem daemon stop/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '重新检测' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('preserves the viewed project through scheduling updates and an unavailable snapshot', async () => {
    let otherStatus: 'active' | 'paused' = 'paused';
    let firstStatus: 'active' | 'paused' = 'active';
    let includeHistory = true;
    const listeners = new Set<RpcNotificationListener>();

    const fakeRpc = {
      call: vi.fn(async (method: string) => {
        if (method === 'projects.list') {
          return [
            makeProject({ id: 'p-first', name: 'Ensem', status: firstStatus }),
            ...(includeHistory ? [makeProject({ id: 'p-history', name: 'Sample-Game', status: 'paused' })] : []),
            makeProject({ id: 'p-other', name: 'Sample-Site', status: otherStatus }),
          ];
        }
        if (method === 'chats.list') return [];
        if (method === 'inbox.list') {
          return {
            ok: true,
            project: makeProject({ id: 'p-history', name: 'Sample-Game' }),
            items: [],
          };
        }
        if (method === 'requirements.list') return [];
        throw new Error(`Unhandled RPC: ${method}`);
      }),
      onNotification: (fn: RpcNotificationListener) => {
        listeners.add(fn);
        return () => {
          listeners.delete(fn);
        };
      },
      close: () => {},
    };

    render(
      <AppShell
        handshake={{
          mode: 'connected',
          rpcUrl: 'ws://127.0.0.1:47821',
          token: 'tok',
          instanceId: 'inst-1',
          pid: 100,
          port: 47821,
          version: '0.3.0',
          canRetire: true,
          outdatedNotice: null,
        }}
        rpcClient={fakeRpc as never}
      />,
    );

    // Desktop user clicks historical project Sample-Game to browse it.
    const historyRow = await screen.findByTestId('project-item-p-history');
    fireEvent.click(within(historyRow).getByRole('button', { name: '浏览项目 Sample-Game' }));
    expect(await screen.findByRole('heading', { name: 'Sample-Game' })).toBeInTheDocument();

    // CLI client 1st action: activates Sample-Site (which pauses Sample-First) -> broadcasts projects.changed.
    firstStatus = 'paused';
    otherStatus = 'active';
    await act(async () => {
      for (const fn of listeners) fn('projects.changed', { reason: 'activated', projectId: 'p-other' });
    });

    await waitFor(() => {
      const otherRow = screen.getByTestId('project-item-p-other');
      expect(within(otherRow).getByText('运行中')).toBeInTheDocument();
      expect(within(screen.getByTestId('project-item-p-first')).queryByText('运行中')).toBeNull();
    });
    // Browsing selection remains on Sample-Game!
    expect(screen.getByRole('heading', { name: 'Sample-Game' })).toBeInTheDocument();

    // CLI client 2nd action: pauses Sample-Site -> broadcasts projects.changed.
    otherStatus = 'paused';
    await act(async () => {
      for (const fn of listeners) fn('projects.changed', { reason: 'paused', projectId: 'p-other' });
    });

    await waitFor(() => {
      expect(within(screen.getByTestId('project-item-p-other')).queryByText('运行中')).toBeNull();
    });
    expect(screen.getByRole('heading', { name: 'Sample-Game' })).toBeInTheDocument();

    includeHistory = false;
    await act(async () => {
      for (const fn of listeners) fn('projects.changed', { reason: 'paused', projectId: 'p-history' });
    });
    expect(await screen.findByRole('heading', { name: '当前项目暂不可用' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Ensem' })).toBeNull();

    includeHistory = true;
    await act(async () => {
      for (const fn of listeners) fn('projects.changed', { reason: 'activated', projectId: 'p-history' });
    });
    expect(await screen.findByRole('heading', { name: 'Sample-Game' })).toBeInTheDocument();
  });

  it('reattaches after a daemon handoff and reloads the project list without changing the default browsing selection', async () => {
    const sockets: TestSocket[] = [];
    let activeId = 'first';
    class TestSocket extends EventTarget {
      static OPEN = 1;
      protocol = RPC_SUBPROTOCOL;
      readyState = TestSocket.OPEN;
      readonly protocols: string[];

      constructor(_url: string, protocols: string[]) {
        super();
        this.protocols = protocols;
        sockets.push(this);
        queueMicrotask(() => this.dispatchEvent(new Event('open')));
      }

      send(frame: string) {
        const req = JSON.parse(frame) as { id: number; method: string };
        const projects = [
          makeProject({ id: 'first', name: '原项目', status: activeId === 'first' ? 'active' : 'paused' }),
          makeProject({ id: 'second', name: '另一个项目', status: activeId === 'second' ? 'active' : 'paused' }),
        ];
        const result = req.method === 'projects.list' ? projects
          : req.method === 'inbox.list' ? { ok: true, project: projects[0], items: [] }
          : [];
        this.dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify({ jsonrpc: '2.0', id: req.id, result }),
        }));
      }

      close() {
        this.readyState = 3;
        this.dispatchEvent(new CloseEvent('close', DAEMON_CLOSE));
      }
    }
    vi.stubGlobal('WebSocket', TestSocket);
    try {
      const retry = vi.fn();
      const handshake = {
        mode: 'connected', rpcUrl: 'ws://127.0.0.1:47821', token: 'old-token',
        instanceId: 'instance-1', pid: 101, port: 47821, version: '0.3.0',
        canRetire: true, outdatedNotice: null,
      } as const;
      const { rerender } = render(<AppShell handshake={handshake} onRetryHandshake={retry} />);
      expect(await screen.findByRole('heading', { name: '原项目' })).toBeInTheDocument();

      activeId = 'second';
      await act(async () => sockets[0]!.close());
      await waitFor(() => expect(retry).toHaveBeenCalledWith(false));
      rerender(<AppShell handshake={{ ...handshake, instanceId: 'instance-2', token: 'new-token' }} onRetryHandshake={retry} />);

      const second = await screen.findByTestId('project-item-second');
      expect(within(second).getByText('运行中')).toBeInTheDocument();
      expect(screen.getByRole('heading', { name: '原项目' })).toBeInTheDocument();
      expect(sockets[1]!.protocols).toEqual([RPC_SUBPROTOCOL, 'new-token']);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
