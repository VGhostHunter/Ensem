import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createSingleFlightRefresh, DaemonStopped, RpcError, RPC_METHOD_NOT_FOUND } from '@ensem/shared';
import type { Project } from '@ensem/shared';
import { RequirementDetail } from '../board/RequirementDetail.tsx';
import { AddProjectDialog } from '../projects/AddProjectDialog.tsx';
import { modelStatusText } from '../projects/ModelConfig.tsx';
import { useModelStatus } from '../projects/model-status-store.ts';
import { useDismissablePopovers } from '../ui/popover.ts';
import { ProjectSettings } from '../projects/ProjectSettings.tsx';
import { ProjectOverview } from '../board/project-overview.tsx';
import { ChatRoom } from '../chat/ChatRoom.tsx';
import { NewChatModal } from '../chat/NewChatModal.tsx';
import { useChatsStore } from '../chat/chats-store.ts';
import { useProjectsStore } from '../projects/projects-store.ts';
import { connectBrowserRpcClient } from '../rpc/browser-client.ts';
import type { DesktopRpcClient } from '../rpc/browser-client.ts';
import type {
  DaemonHandshakeState,
  InstalledEditor,
  ThemeSourceSetting,
  EnsemDesktopBridge,
} from './desktop-api.ts';
import { resolveEffectiveView } from './navigation-store.ts';
import type { SelectedView } from './navigation-store.ts';
import { Sidebar } from './Sidebar.tsx';
import type { SidebarTool } from './Sidebar.tsx';
import { WorkspaceTool } from './WorkspaceTool.tsx';
import { Icon } from '../ui/Icon.tsx';
import { clockLabel, shortId } from '../board/workbench-labels.ts';
import { ModelAvatar, modelLabel } from '../ui/model-badge.tsx';

export interface AppShellProps {
  handshake: DaemonHandshakeState;
  rpcClient?: DesktopRpcClient;
  desktopBridge?: EnsemDesktopBridge;
  initialThemeSource?: ThemeSourceSetting;
  onRetryHandshake?: (startIfOffline?: boolean) => void;
}

async function countLegacyPendingInbox(rpc: DesktopRpcClient, signal: AbortSignal): Promise<number> {
  const [projects, chats] = await Promise.all([rpc.call('projects.list'), rpc.call('chats.list', {})]);
  if (signal.aborted) return 0;
  const scopes = [
    ...projects.map(project => ({ projectId: project.id })),
    ...chats.map(thread => ({ threadId: thread.id })),
  ];
  const results = await Promise.all(scopes.map(scope => rpc.call('inbox.list', { ...scope, status: 'pending' })));
  return results.reduce((count, result) => count + (result.ok ? result.items.length : 0), 0);
}

export function AppShell({
  handshake,
  rpcClient,
  desktopBridge,
  initialThemeSource = 'system',
  onRetryHandshake,
}: AppShellProps) {
  const [liveRpc, setLiveRpc] = useState<DesktopRpcClient | null>(rpcClient ?? null);
  const [rpcError, setRpcError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [selectedView, setSelectedView] = useState<SelectedView>(null);
  const [returnFocusId, setReturnFocusId] = useState<string>();
  const { models, now, reloadModels } = useModelStatus(liveRpc);
  useDismissablePopovers();
  const [themeSource, setThemeSource] = useState<ThemeSourceSetting>(initialThemeSource);
  const [editors, setEditors] = useState<InstalledEditor[]>([]);
  const [pendingInboxCount, setPendingInboxCount] = useState(0);
  const [addingProject, setAddingProject] = useState(false);
  const [tool, setTool] = useState<SidebarTool | null>(null);
  const [decisionTarget, setDecisionTarget] = useState<{ id: string; request: number }>();
  const [updatedAt, setUpdatedAt] = useState<number>();
  useEffect(() => { if (liveRpc) setUpdatedAt(Date.now()); }, [liveRpc, models]);
  const attemptedOpenRecovery = useRef(false);

  useEffect(() => {
    if (rpcClient) {
      setLiveRpc(rpcClient);
      setRpcError(null);
      return;
    }
    if (handshake.mode !== 'connected') {
      setLiveRpc(null);
      return;
    }
    setRpcError(null);
    let disposed = false;
    let opened: DesktopRpcClient | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    void connectBrowserRpcClient(handshake.rpcUrl, handshake.token)
      .then((client) => {
        if (disposed) {
          client.close();
          return;
        }
        opened = client;
        attemptedOpenRecovery.current = false;
        setLiveRpc(client);
        setRpcError(null);
        void client.closed.then((error) => {
          if (disposed) return;
          setLiveRpc(null);
          setRpcError('与后台的连接已断开。');
          if (onRetryHandshake) {
            reconnectTimer = setTimeout(() => onRetryHandshake(!(error instanceof DaemonStopped)), 300);
          }
        });
      })
      .catch((err: unknown) => {
        if (disposed) return;
        setRpcError(err instanceof Error ? err.message : String(err));
        // The daemon can rotate credentials between the main-process probe and the WebSocket upgrade.
        if (onRetryHandshake && !attemptedOpenRecovery.current) {
          attemptedOpenRecovery.current = true;
          reconnectTimer = setTimeout(() => onRetryHandshake(false), 300);
        }
      });
    return () => {
      disposed = true;
      clearTimeout(reconnectTimer);
      opened?.close();
    };
  }, [handshake, rpcClient, onRetryHandshake]);

  useEffect(() => setThemeSource(initialThemeSource), [initialThemeSource]);

  useEffect(() => {
    if (!desktopBridge) return;
    void desktopBridge.listInstalledEditors().then(setEditors).catch(() => {});
  }, [desktopBridge]);

  const { projects, loading: projectsLoading, error: projectsError, activateProject, pauseProject, reload: reloadProjects } =
    useProjectsStore(liveRpc);
  const { chats, loading: chatsLoading, error: chatsError, reload: reloadChats } = useChatsStore(liveRpc);

  const inboxCounter = useMemo(() => {
    if (!liveRpc) return null;
    let legacyDaemon = false;
    return createSingleFlightRefresh(async (signal) => {
      try {
        const aggregate = legacyDaemon ? undefined : await liveRpc.call('inbox.pendingCount').catch((error: unknown) => {
          if (!(error instanceof RpcError) || error.code !== RPC_METHOD_NOT_FOUND) throw error;
          legacyDaemon = true;
          return undefined;
        });
        const count = aggregate ?? await countLegacyPendingInbox(liveRpc, signal);
        if (signal.aborted) return;
        setPendingInboxCount(count);
        void desktopBridge?.setPendingInboxCount(count).catch(() => {});
      } catch {
        // Ignore transient badge refresh errors.
      }
    });
  }, [liveRpc, desktopBridge]);

  useEffect(() => {
    if (!liveRpc || !inboxCounter) {
      setPendingInboxCount(0);
      void desktopBridge?.setPendingInboxCount(0).catch(() => {});
      return;
    }
    const off = liveRpc.onNotification((method, params) => {
      if (
        method === 'inbox.changed' ||
        (method === 'chat.updated' && params.status === 'archived')
      ) {
        void inboxCounter.trigger();
      }
    });
    void inboxCounter.trigger();
    return () => {
      off();
      inboxCounter.cancel();
    };
  }, [liveRpc, inboxCounter, desktopBridge]);

  const effectiveView = useMemo(
    () => resolveEffectiveView(selectedView, projects, chats),
    [selectedView, projects, chats],
  );
  useEffect(() => {
    if (liveRpc && !selectedView && !projectsLoading && !chatsLoading && effectiveView) {
      setSelectedView(effectiveView);
    }
  }, [liveRpc, selectedView, projectsLoading, chatsLoading, effectiveView]);

  const handleToggleProjectRun = useCallback(
    (project: Project) => {
      setActionError(null);
      const action = project.status === 'active' ? pauseProject : activateProject;
      void action(project.id).catch((err: unknown) => {
        setActionError(err instanceof Error ? err.message : String(err));
      });
    },
    [activateProject, pauseProject],
  );

  const handleChangeTheme = useCallback(
    (next: ThemeSourceSetting) => {
      setThemeSource(next);
      if (typeof document !== 'undefined') {
        if (next === 'system') {
          delete document.documentElement.dataset.theme;
        } else {
          document.documentElement.dataset.theme = next;
        }
      }
      void desktopBridge?.setThemeSource(next).catch(() => {});
    },
    [desktopBridge],
  );

  if (handshake.mode === 'legacy-incompatible') {
    return (
      <main className="ensem-compat-screen">
        <div className="ensem-compat-card">
          <div className="ensem-compat-eyebrow">守护进程兼容保护</div>
          <h1 className="ensem-compat-title">检测到正在运行的旧版 CLI 后台</h1>
          <p className="ensem-compat-body">{handshake.guidance}</p>
          <div className="ensem-compat-meta">
            <span>实例 {handshake.instanceId}</span>
            <span>PID {handshake.pid}</span>
            <span>端口 {handshake.port}</span>
          </div>
          {onRetryHandshake ? (
            <button type="button" className="ensem-btn ensem-btn-primary" onClick={() => onRetryHandshake()}>
              重新检测
            </button>
          ) : null}
        </div>
      </main>
    );
  }

  if (handshake.mode === 'error' || rpcError) {
    return (
      <main className="ensem-compat-screen">
        <div className="ensem-compat-card">
          <div className="ensem-compat-eyebrow">连接异常</div>
          <h1 className="ensem-compat-title">无法连接本地调度后台</h1>
          <p className="ensem-compat-body">
            {handshake.mode === 'error' ? handshake.message : rpcError}
          </p>
          {onRetryHandshake ? (
            <button type="button" className="ensem-btn ensem-btn-primary" onClick={() => onRetryHandshake()}>
              重新检测
            </button>
          ) : null}
        </div>
      </main>
    );
  }

  const viewedProject =
    effectiveView?.kind === 'project'
      ? projects.find((p) => p.id === effectiveView.projectId) ?? null
      : null;
  const viewedChat =
    effectiveView?.kind === 'chat'
      ? chats.find((c) => c.id === effectiveView.threadId) ?? null
      : null;
  const unavailableHeading = effectiveView?.kind === 'project' && !projectsLoading && !projectsError && !viewedProject
    ? '当前项目暂不可用'
    : effectiveView?.kind === 'chat' && !chatsLoading && !chatsError && !viewedChat
      ? '当前群聊暂不可用'
      : null;

  const projectView = effectiveView?.kind === 'project' ? effectiveView : undefined;
  const contextProject = viewedProject ?? projects.find(project => project.id === viewedChat?.projectId)
    ?? projects.find(project => project.status === 'active') ?? projects[0];
  const showBoard = (projectId: string) => setSelectedView({ kind: 'project', projectId });
  const selectChat = (threadId: string) => {
    setDecisionTarget(undefined);
    setReturnFocusId(undefined);
    setSelectedView({ kind: 'chat', threadId });
  };
  const openSettings = (projectId: string, section?: 'commands' | 'models') => {
    setTool(null);
    setDecisionTarget(undefined);
    setSelectedView({ kind: 'project', projectId, settings: section ?? true });
  };

  const headerModels = viewedChat
    ? models.filter(entry => viewedChat.participants.includes(entry.profile.id))
    : models.filter(entry => contextProject?.allowedModels.includes(entry.profile.id));
  const statusModels = contextProject ? models.filter(entry => contextProject.allowedModels.includes(entry.profile.id)) : models;
  const orderedHeader = [...headerModels].sort((a, b) => Number(b.status.up) - Number(a.status.up));
  const requirementId = projectView?.requirementId;
  const crumbs = viewedProject
    ? requirementId ? [viewedProject.name, '需求', shortId(requirementId)]
      : projectView?.settings ? ['本机', '项目', viewedProject.name, '项目设置'] : ['本机', '项目', viewedProject.name]
    : viewedChat ? ['本机', '群聊', viewedChat.title]
    : effectiveView?.kind === 'new-chat' ? ['本机', '群聊', '新建群聊'] : ['本机', '工作台'];

  return (
    <div className="app">
      <div className="window">
        <Sidebar
          chats={chats}
          projects={projects}
          selectedView={effectiveView}
          pendingInboxCount={pendingInboxCount}
          themeSource={themeSource}
          daemonVersion={handshake.version}
          rpc={liveRpc}
          modelCount={models.length}
          tool={tool}
          onOpenTool={setTool}
          onSelectView={(view) => {
            setTool(null); setDecisionTarget(undefined); setReturnFocusId(undefined); setSelectedView(view); setActionError(null);
          }}
          onToggleProjectRun={handleToggleProjectRun}
          onChangeTheme={handleChangeTheme}
          onAddProject={() => setAddingProject(true)}
        />
        {liveRpc && addingProject && (
          <AddProjectDialog
            rpc={liveRpc}
            {...(desktopBridge ? { desktopBridge } : {})}
            onClose={() => setAddingProject(false)}
            onAdded={(projectId) => {
              setAddingProject(false);
              void reloadProjects().then(() => setSelectedView({ kind: 'project', projectId }));
            }}
          />
        )}

        <div className="main">
          <div className="top row">
            <div className="crumb row" aria-label="当前位置">
              {crumbs.slice(0, -1).map((part, index) => {
                const isProjectBack = Boolean(viewedProject && (requirementId || projectView?.settings) && part === viewedProject.name);
                return (
                  <span className="crumb-part row" key={index}>
                    {isProjectBack && viewedProject
                      ? <button type="button" className="crumb-link" onClick={() => showBoard(viewedProject.id)}>{part}</button>
                      : part}
                    <span className="sl">/</span>
                  </span>
                );
              })}
              <b className="truncate" title={crumbs.at(-1)}>{crumbs.at(-1)}</b>
            </div>
            <div className="drag-fill" />
            {updatedAt && liveRpc ? <time className="updated">更新于 {clockLabel(updatedAt)}</time> : null}
            {orderedHeader.length > 0 ? (
              <div className="stack row" aria-label="当前模型">
                {orderedHeader.slice(0, 4).map(entry => (
                  <ModelAvatar key={entry.profile.id} modelId={entry.profile.id} size={24} dim={!entry.status.up} />
                ))}
              </div>
            ) : null}
            <button type="button" className="iconbtn" aria-label="打开收件箱"
              title={pendingInboxCount > 0 ? `待处理收件箱条目 ${pendingInboxCount}` : '收件箱'}
              onClick={() => setTool('inbox')}>
              <Icon name="bell" />
              {pendingInboxCount > 0 ? <i className="ping" /> : null}
            </button>
          </div>

          {handshake.outdatedNotice ? (
            <div className="outdated row" role="status" style={{ marginTop: 10, gap: 8 }}>
              <span className="grow">{handshake.outdatedNotice}</span>
              {handshake.canRetire && onRetryHandshake ? (
                <button type="button" className="link" style={{ background: 'none', border: 0 }} onClick={() => onRetryHandshake()}>
                  重新检测
                </button>
              ) : null}
            </div>
          ) : null}

          <div className="main-scroll" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
            {actionError || projectsError || chatsError ? (
              <p className="error-line" role="status">{actionError || projectsError || chatsError}</p>
            ) : null}
            {liveRpc && viewedProject && projectView ? (
              projectView.settings ? (
                <ProjectSettings key={viewedProject.id + String(projectView.settings)} project={viewedProject} projects={projects} rpc={liveRpc}
                  initialTab={projectView.settings === true ? 'roles' : projectView.settings}
                  models={models} now={now} reloadModels={reloadModels}
                  onBack={() => showBoard(viewedProject.id)} onSave={() => { void reloadProjects(); }}
                  onSelectProject={projectId => openSettings(projectId, typeof projectView.settings === 'string' ? projectView.settings : undefined)} />
              ) : projectView.requirementId ? (
                <RequirementDetail key={projectView.requirementId} project={viewedProject} requirementId={projectView.requirementId}
                  rpc={liveRpc} models={models} now={now} editors={editors} desktopBridge={desktopBridge}
                  onBack={() => { setReturnFocusId(projectView.requirementId); showBoard(viewedProject.id); }} />
              ) : (
                <ProjectOverview key={viewedProject.id} project={viewedProject} rpc={liveRpc} editors={editors}
                  models={models} now={now} desktopBridge={desktopBridge} focusedId={returnFocusId}
                  onToggleRun={handleToggleProjectRun} onOpenChat={selectChat}
                  onSettings={section => openSettings(viewedProject.id, section)}
                  decisionRequest={decisionTarget?.id === viewedProject.id ? decisionTarget.request : undefined}
                  onOpenRequirement={requirementId => {
                    setDecisionTarget(undefined);
                    setReturnFocusId(undefined);
                    setSelectedView({ kind: 'project', projectId: viewedProject.id, requirementId });
                  }} />
              )
            ) : liveRpc && viewedChat ? (
              <ChatRoom key={viewedChat.id} rpc={liveRpc} thread={viewedChat}
                onReloadChats={reloadChats}
                showDecisions={decisionTarget?.id === viewedChat.id ? decisionTarget.request : undefined}
                {...(desktopBridge ? { desktopBridge } : {})}
                onOpenProject={(projectId) => {
                  void reloadProjects().then(() => setSelectedView({ kind: 'project', projectId }));
                }} />
            ) : liveRpc && effectiveView?.kind === 'new-chat' ? (
              <NewChatModal rpc={liveRpc} onCancel={() => setSelectedView(null)} onSaved={async (thread) => {
                await reloadChats();
                setSelectedView({ kind: 'chat', threadId: thread.id });
              }} />
            ) : liveRpc && unavailableHeading ? (
              <section className="pane" role="status">
                <h1 className="head" style={{ fontSize: 23 }}>{unavailableHeading}</h1>
                <p className="hint" style={{ marginTop: 8 }}>可以从左侧打开其他项目或群聊。</p>
              </section>
            ) : (
              <section className="welcome">
                <div className="inner">
                  <div className="eyebrow">Local multi-agent workbench</div>
                  <h1>让几个模型<br />在同一张桌上干活</h1>
                  <p>
                    接入一个本地 Git 项目，或者建个群聊先聊方案；也可以在命令行用 <code>ensem project add</code> 登记。
                    写手、审阅、挑刺各就各位，你只负责在关键节点拍板。
                  </p>
                  {liveRpc && (
                    <div className="actions">
                      <button type="button" className="btn primary plain" onClick={() => setAddingProject(true)}>
                        接入已有项目
                      </button>
                      <button type="button" className="btn" onClick={() => setSelectedView({ kind: 'new-chat' })}>
                        新建群聊
                      </button>
                    </div>
                  )}
                </div>
              </section>
            )}
          </div>
          {liveRpc && (
            <footer className="statusbar row">
              <span className="sb-item"><i className="dot g" />本地后台在线</span>
              {statusModels.slice(0, 4).map(entry => (
                <span key={entry.profile.id} className="sb-item">
                  {modelLabel(entry.profile.id)}
                  <span className={entry.status.up ? 'ok' : 'amber'}>{modelStatusText(entry, now)}</span>
                </span>
              ))}
              <code>{contextProject ? 'ensem/work → 目标分支' : handshake.version ? 'v' + handshake.version : ''}</code>
            </footer>
          )}
        </div>
      </div>
      {liveRpc && tool && <WorkspaceTool key={tool} tool={tool} rpc={liveRpc} projects={projects} chats={chats}
        project={contextProject} thread={viewedChat} models={models} now={now} onClose={() => setTool(null)}
        onProjectSettings={section => { if (contextProject) openSettings(contextProject.id, section); }}
        onInboxEntry={entry => {
          const id = entry.threadId ?? entry.projectId;
          if (!id) return;
          setReturnFocusId(undefined);
          setTool(null);
          setSelectedView(entry.threadId ? { kind: 'chat', threadId: id } : { kind: 'project', projectId: id });
          setDecisionTarget(target => ({ id, request: (target?.request ?? 0) + 1 }));
        }} />}
    </div>
  );
}
