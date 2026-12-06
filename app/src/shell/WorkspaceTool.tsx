import { useEffect, useState } from 'react';
import { createSingleFlightRefresh } from '@ensem/shared';
import type { ChatThread, InboxItem, Project, RpcResult } from '@ensem/shared';
import { WorkbenchDialog } from '../design/WorkbenchDialog.tsx';
import { modelStatusText } from '../projects/ModelConfig.tsx';
import type { DesktopRpcClient } from '../rpc/browser-client.ts';
import { Icon } from '../ui/Icon.tsx';
import { ModelAvatar, modelLabel } from '../ui/model-badge.tsx';
import { BudgetCard } from '../ui/workbench-metrics.tsx';
import { clockLabel } from '../board/workbench-labels.ts';
import type { SidebarTool } from './Sidebar.tsx';

type InboxEntry = { item: InboxItem; label: string; projectId?: string; threadId?: string };

function InboxOverview({ rpc, projects, chats, onOpen }: {
  rpc: DesktopRpcClient;
  projects: readonly Project[];
  chats: readonly ChatThread[];
  onOpen: (entry: InboxEntry) => void;
}) {
  const [items, setItems] = useState<InboxEntry[]>();
  const [error, setError] = useState('');
  useEffect(() => {
    const scopes = [
      ...projects.map(project => ({ projectId: project.id, label: project.name })),
      ...chats.filter(chat => chat.status !== 'archived').map(chat => ({ threadId: chat.id, label: chat.title })),
    ];
    const refresh = createSingleFlightRefresh(async signal => {
      const results = await Promise.allSettled(scopes.map(async scope => {
        const { label, ...input } = scope;
        const result = await rpc.call('inbox.list', { ...input, status: 'pending' });
        return result.ok ? result.items.map(item => ({ ...scope, label, item })) : [];
      }));
      if (signal.aborted) return;
      const unique = new Map<string, InboxEntry>();
      for (const result of results) {
        if (result.status === 'fulfilled') for (const entry of result.value) unique.set(entry.item.id, entry);
      }
      setItems([...unique.values()].sort((a, b) => a.item.createdAt - b.item.createdAt));
      setError(results.some(result => result.status === 'rejected') ? '部分收件箱暂时不可用。' : '');
    });
    const detach = rpc.onNotification((method) => { if (method === 'inbox.changed') void refresh.trigger(); });
    void refresh.trigger();
    return () => { detach(); refresh.cancel(); };
  }, [rpc, projects, chats]);

  return (
    <div className="ensem-form-stack">
      {error && <p className="error-line" role="status">{error}</p>}
      {items?.length ? items.map(entry => (
        <button type="button" key={entry.item.id} className="card inbox-entry row" onClick={() => onOpen(entry)}>
          <ModelAvatar modelId={entry.item.from} size={24} />
          <span className="grow"><b>{entry.label}</b><small>{entry.item.text}</small></span>
          <time className="muted mono">{clockLabel(entry.item.createdAt)}</time><Icon name="chev" size={14} />
        </button>
      )) : <p className="empty">{items ? '没有待处理事项。' : '正在读取收件箱…'}</p>}
    </div>
  );
}

function WorkspaceBudget({ rpc, project, thread, onProjectSettings }: {
  rpc: DesktopRpcClient;
  project: Project | undefined;
  thread: ChatThread | null;
  onProjectSettings: () => void;
}) {
  const [used, setUsed] = useState<number | null>();
  const [recent, setRecent] = useState<number>();
  const threadId = thread?.id;
  const projectId = project?.id;
  useEffect(() => {
    let disposed = false;
    const load = async () => {
      if (threadId) {
        const result = await rpc.call('chats.get', { threadId, afterSeq: Number.MAX_SAFE_INTEGER });
        if (!disposed) setUsed(result?.budgetUsed ?? null);
      } else if (projectId) {
        const result = await rpc.call('projects.activity', { projectId });
        if (!disposed) { setUsed(result?.budgetUsed ?? null); setRecent(result?.lastHourCalls); }
      }
    };
    void load().catch(() => { if (!disposed) setUsed(null); });
    return () => { disposed = true; };
  }, [rpc, projectId, threadId]);
  if (thread) return <BudgetCard title="本群预算" limit={thread.callBudget} used={used} chat />;
  return project ? <BudgetCard title="项目预算" limit={project.config.callBudget} used={used} recent={recent} onSettings={onProjectSettings} />
    : <p className="empty">打开项目或群聊后查看预算。</p>;
}

const TOOL_TITLES: Record<SidebarTool, string> = { inbox: '收件箱', models: '模型池', budget: '预算' };

export function WorkspaceTool({ tool, rpc, projects, chats, project, thread, models, now, onClose, onInboxEntry, onProjectSettings }: {
  tool: SidebarTool;
  rpc: DesktopRpcClient;
  projects: readonly Project[];
  chats: readonly ChatThread[];
  project: Project | undefined;
  thread: ChatThread | null;
  models: RpcResult<'models.status'>;
  now: number;
  onClose: () => void;
  onInboxEntry: (entry: InboxEntry) => void;
  onProjectSettings: (section: 'commands' | 'models') => void;
}) {
  return (
    <WorkbenchDialog title={TOOL_TITLES[tool]} drawer onClose={onClose}>
      {tool === 'inbox' && <InboxOverview rpc={rpc} projects={projects} chats={chats} onOpen={onInboxEntry} />}
      {tool === 'models' && <section className="card">
        <header className="card-h row">
          <h2>已启用的模型</h2>
          {project && <button type="button" className="bare link right" onClick={() => onProjectSettings('models')}>项目许可模型 →</button>}
        </header>
        {models.length ? models.map(entry => <div className="q-row row" key={entry.profile.id}>
          <ModelAvatar modelId={entry.profile.id} size={24} />
          <span className="grow truncate" title={entry.profile.id}>{modelLabel(entry.profile.id)}</span>
          <span className={entry.status.up ? 'mint' : 'amber'}>{modelStatusText(entry, now)}</span>
        </div>) : <p className="empty">暂无已启用模型。</p>}
      </section>}
      {tool === 'budget' && <WorkspaceBudget rpc={rpc} project={project} thread={thread} onProjectSettings={() => onProjectSettings('commands')} />}
    </WorkbenchDialog>
  );
}
