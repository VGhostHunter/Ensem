import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChatThread, Project } from '@ensem/shared';
import { useProjectRead } from '../board/project-read.ts';
import type { DesktopRpcClient } from '../rpc/browser-client.ts';
import { Icon } from '../ui/Icon.tsx';
import type { ThemeSourceSetting } from './desktop-api.ts';
import type { SelectedView } from './navigation-store.ts';

export interface SidebarProps {
  chats: readonly ChatThread[];
  projects: readonly Project[];
  selectedView: SelectedView;
  pendingInboxCount: number;
  themeSource: ThemeSourceSetting;
  daemonVersion: string | null;
  rpc?: DesktopRpcClient | null;
  modelCount?: number;
  tool?: SidebarTool | null;
  onOpenTool?: (tool: SidebarTool) => void;
  onSelectView: (view: Exclude<SelectedView, null>) => void;
  onToggleProjectRun: (project: Project) => void;
  onChangeTheme: (source: ThemeSourceSetting) => void;
  onAddProject: () => void;
}

export type SidebarTool = 'inbox' | 'models' | 'budget';

const CHAT_STATUS_LABELS: Record<ChatThread['status'], string> = {
  chatting: '', incubating: '孵化', converted: '已立项', archived: '已归档',
};

export function Sidebar({
  chats, projects, selectedView, pendingInboxCount, themeSource, daemonVersion, rpc = null, modelCount = 0,
  tool, onOpenTool, onSelectView, onToggleProjectRun, onChangeTheme, onAddProject,
}: SidebarProps) {
  const [query, setQuery] = useState('');
  const search = useRef<HTMLInputElement>(null);
  const appearance = useRef<HTMLDetailsElement>(null);
  const archived = chats.filter(thread => thread.status === 'archived');
  const liveChats = chats.filter(thread => thread.status !== 'archived');
  const needle = query.trim().toLowerCase();
  const viewedProjectId = selectedView?.kind === 'project' ? selectedView.projectId : undefined;
  const viewedThread = selectedView?.kind === 'chat' ? chats.find(thread => thread.id === selectedView.threadId) : undefined;
  const chatTarget = viewedThread ?? liveChats[0];
  const overview = projects.find(project => project.id === (viewedProjectId ?? viewedThread?.projectId))
    ?? projects.find(project => project.status === 'active') ?? projects[0];
  const expandedProjectId = overview?.id;
  const load = useCallback(async () => rpc && expandedProjectId
    ? rpc.call('requirements.list', { projectId: expandedProjectId }) : [], [rpc, expandedProjectId]);
  const { data } = useProjectRead(rpc, expandedProjectId, load);
  const requirements = Array.isArray(data) ? data.filter(req => req.projectId === expandedProjectId) : [];
  const active = requirements.filter(req => req.status === 'running' || req.status === 'blocked');
  const matched = requirements.filter(req => req.title.toLowerCase().includes(needle));
  const shortcuts = needle ? matched : active.slice(0, 2);
  const visibleProjects = projects.filter(project => project.name.toLowerCase().includes(needle)
    || (project.id === expandedProjectId && matched.length > 0));
  const visibleChats = liveChats.filter(thread => thread.title.toLowerCase().includes(needle));
  const visibleArchived = archived.filter(thread => thread.title.toLowerCase().includes(needle));

  useEffect(() => {
    const handleSearch = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k') return;
      event.preventDefault();
      search.current?.focus();
      search.current?.select();
    };
    window.addEventListener('keydown', handleSearch);
    return () => window.removeEventListener('keydown', handleSearch);
  }, []);

  function select(view: Exclude<SelectedView, null>) {
    setQuery('');
    onSelectView(view);
  }

  function chatRow(thread: ChatThread) {
    const selected = viewedThread?.id === thread.id;
    return <li key={thread.id}>
      <button type="button" className={`proj side-entry row${selected ? ' on' : ''}`}
        aria-current={selected ? 'page' : undefined} onClick={() => select({ kind: 'chat', threadId: thread.id })}>
        <i className="sq" /><span className="grow truncate" title={thread.title}>{thread.title}</span>
        <span className="tag">{CHAT_STATUS_LABELS[thread.status]}</span>
      </button>
    </li>;
  }

  const sidebarItems = [
    ['grid', '总览', undefined, !tool && selectedView?.kind !== 'chat' && selectedView?.kind !== 'new-chat',
      () => select(overview ? { kind: 'project', projectId: overview.id } : { kind: 'overview' })],
    ['inbox', '收件箱', pendingInboxCount || undefined, tool === 'inbox', () => onOpenTool?.('inbox')],
    ['chat', '群聊', liveChats.length || undefined, !tool && (selectedView?.kind === 'chat' || selectedView?.kind === 'new-chat'),
      () => select(chatTarget ? { kind: 'chat', threadId: chatTarget.id } : { kind: 'new-chat' })],
    ['cpu', '模型池', modelCount || undefined, tool === 'models', () => onOpenTool?.('models')],
    ['coins', '预算', undefined, tool === 'budget', () => onOpenTool?.('budget')],
  ] as const;

  return (
    <nav className="side" aria-label="主侧边栏">
      <div className="brand row">
        <span className="logo" aria-hidden="true">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
            <path d="M4 6h16M4 12h11M4 18h16" />
          </svg>
        </span>
        <span>Ensem</span>
      </div>
      <details className="workspace-switch">
        <summary className="switcher row">
          <span className="av" aria-hidden="true">EN</span>
          <div className="grow"><b>本机工作区</b><small>{rpc ? '后台在线' : '本地后台'}{daemonVersion ? ` · v${daemonVersion}` : ''}</small></div>
          <Icon name="updown" size={14} className="muted" />
        </summary>
        <div className="card workspace-projects">
          {projects.map(project => <button type="button" className="bare" key={project.id} onClick={event => {
            event.currentTarget.closest('details')?.removeAttribute('open');
            select({ kind: 'project', projectId: project.id });
          }}>{project.name}</button>)}
          {!projects.length && <span className="hint">暂无已接入项目</span>}
        </div>
      </details>
      <label className="search row">
        <Icon name="search" size={14} />
        <input type="search" ref={search} aria-label="搜索" placeholder="搜索需求、群聊、项目" value={query}
          onChange={event => setQuery(event.target.value)} onKeyDown={event => {
            if (event.key === 'Escape') { setQuery(''); event.currentTarget.blur(); }
          }} />
        {!query && <kbd className="kbd">⌘K</kbd>}
      </label>
      <div className="nav">
        {sidebarItems.map(([icon, label, count, selected, activate]) => (
          <button type="button" key={icon} className={`nav-item row${selected ? ' on' : ''}`}
            aria-current={selected ? 'page' : undefined} title={icon === 'inbox' ? '待处理收件箱条目' : undefined} onClick={activate}>
            <Icon name={icon} /><span>{label}</span>{count ? <span className={icon === 'inbox' ? 'n hot' : 'n'}>{count}</span> : null}
          </button>
        ))}
      </div>

      <div className="side-lists">
        <div className="nav-label row">
          <span>项目</span>
          <button type="button" className="bare" aria-label="+ 接入项目" title="接入项目" onClick={onAddProject}><Icon name="plus" size={13} /></button>
        </div>
        <ul className="side-projects">
          {visibleProjects.map(project => {
            const selected = viewedProjectId === project.id;
            const running = project.status === 'active';
            const expanded = expandedProjectId === project.id;
            const count = expanded ? active.length : 0;
            return (
              <li key={project.id} data-testid={`project-item-${project.id}`}>
                <div className={`proj side-project row${selected ? ' on' : ''}`}>
                  <button type="button" className="side-entry bare row" aria-label={`浏览项目 ${project.name}`}
                    aria-current={selected ? 'page' : undefined} onClick={() => select({ kind: 'project', projectId: project.id })}>
                    <i className={`sq${running ? ' running' : ''}`} />
                    <span className="grow truncate" title={project.name}>{project.name}</span>
                    <span className="tag">{count ? `${count} 在途` : running ? '运行中' : '空闲'}</span>
                    {running && count > 0 && <span className="sr-only">运行中</span>}
                  </button>
                  <button type="button" className="pillbtn run-toggle" aria-label={`${running ? '暂停调度' : '启动调度'} ${project.name}`}
                    title={running ? '暂停后台调度' : '设为活跃调度'} onClick={() => onToggleProjectRun(project)}>{running ? '暂停' : '运行'}</button>
                </div>
                {expanded && shortcuts.length > 0 && <ul className="side-shortcuts">
                  {shortcuts.map((req, index) => {
                    const current = selectedView?.kind === 'project' && selectedView.requirementId === req.id;
                    return <li key={req.id}>
                      <button type="button" className={`sub bare row${current ? ' cur' : index === 0 ? ' act' : ''}`}
                        aria-current={current ? 'page' : undefined} onClick={() => select({ kind: 'project', projectId: project.id, requirementId: req.id })}>
                        <span className="grow truncate" title={req.title}>{req.title}</span>{(current || index === 0) && <i className="d" />}
                      </button>
                    </li>;
                  })}
                </ul>}
              </li>
            );
          })}
          {!visibleProjects.length && <li className="hint side-empty">{needle ? '没有匹配的项目或需求' : '暂无已接入项目'}</li>}
        </ul>
        <div className="nav-label row">
          <span>群聊</span>
          <button type="button" className="bare" aria-label="+ 新建群聊" title="新建群聊"
            onClick={() => select({ kind: 'new-chat' })}><Icon name="plus" size={13} /></button>
        </div>
        <ul className="side-chats">{visibleChats.map(chatRow)}</ul>
        {visibleArchived.length > 0 && <details className="archived" open={needle ? true : undefined}>
          <summary>已归档群聊 {visibleArchived.length}</summary><ul>{visibleArchived.map(chatRow)}</ul>
        </details>}
        {!visibleChats.length && !visibleArchived.length && <p className="hint side-empty">{needle ? '没有匹配的群聊' : '暂无群聊'}</p>}
      </div>

      <div className="me row">
        <span className="av" aria-hidden="true">EN</span>
        <div className="grow"><b>本机</b><small>单机 · 本地数据</small></div>
        <details ref={appearance} className="appearance">
          <summary className="bare" aria-label="外观模式" title="外观模式"><Icon name="gear" /></summary>
          <div className="card seg" role="group" aria-label="外观模式">
            {(['system', 'light', 'dark'] as const).map(mode => <button type="button" key={mode}
              aria-pressed={themeSource === mode} className={themeSource === mode ? 'on' : ''} onClick={() => {
                onChangeTheme(mode);
                if (appearance.current) appearance.current.open = false;
              }}>{mode === 'system' ? '自动' : mode === 'light' ? '浅色' : '深色'}</button>)}
          </div>
        </details>
      </div>
    </nav>
  );
}
