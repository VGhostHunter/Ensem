import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createSingleFlightRefresh, RPC_METHOD_NOT_FOUND } from '@ensem/shared';
import type { ChatThread, InboxItem, IncubationRecord } from '@ensem/shared';
import type { DesktopRpcClient } from '../rpc/browser-client.ts';
import type { EnsemDesktopBridge } from '../shell/desktop-api.ts';
import { ConvertToProject } from './ConvertToProject.tsx';
import { DesignApproval } from './DesignApproval.tsx';
import { InboxCard } from './InboxCard.tsx';
import { IncubationTimeline, incubationStatus } from './incubation-progress.tsx';
import './ThreadDecisions.css';

export function ThreadDecisions({
  rpc, thread, desktopBridge, incubationAdmissionId, waitingForChat, hasActiveTurn, onOpenProject, onDesignChange, approvalRequest,
}: {
  rpc: DesktopRpcClient;
  thread: ChatThread;
  desktopBridge?: EnsemDesktopBridge;
  incubationAdmissionId?: string;
  waitingForChat?: boolean;
  hasActiveTurn?: boolean;
  onOpenProject: (projectId: string) => void;
  onDesignChange?: (design: InboxItem | undefined) => void;
  approvalRequest?: number;
}) {
  const [items, setItems] = useState<InboxItem[]>([]);
  const [designs, setDesigns] = useState<InboxItem[]>([]);
  const [incubations, setIncubations] = useState<IncubationRecord[]>([]);
  const [error, setError] = useState('');
  const [resumeError, setResumeError] = useState('');
  const [resuming, setResuming] = useState(false);
  const [snapshotReady, setSnapshotReady] = useState(false);
  const incubationId = useRef<string | undefined>(undefined);
  const refresher = useMemo(() => createSingleFlightRefresh(async (signal) => {
    try {
      const [inbox, records] = await Promise.all([
        rpc.call('inbox.list', { threadId: thread.id }),
        rpc.call('chats.listIncubations', { threadId: thread.id }).catch((err: unknown) => {
          if (err instanceof Error && 'code' in err && err.code === RPC_METHOD_NOT_FOUND) return [];
          throw err;
        }),
      ]);
      if (signal.aborted) return;
      if (!inbox.ok) throw new Error('群聊收件箱不可用。');
      const latestRecord = records.at(-1);
      incubationId.current = latestRecord?.id;
      let projectItems: InboxItem[] = [];
      if (latestRecord?.stage === 'splitting' && latestRecord.projectId) {
        const projectInbox = await rpc.call('inbox.list', { projectId: latestRecord.projectId, status: 'pending' });
        if (signal.aborted) return;
        if (!projectInbox.ok) throw new Error('项目收件箱不可用。');
        projectItems = projectInbox.items.filter((item) => !item.threadId && item.incubationId === latestRecord.id && item.reason === 'budget');
      }
      const history = inbox.items.filter(item => item.reason === 'design_approval'
        && latestRecord !== undefined && item.incubationId === latestRecord.id && item.designVersion !== undefined);
      setDesigns(history.sort((a, b) => a.designVersion! - b.designVersion! || a.createdAt - b.createdAt));
      setItems([...inbox.items, ...projectItems].filter(item => item.status === 'pending' || item.status === undefined));
      setIncubations(records);
      setSnapshotReady(true);
      setError('');
    } catch (err) { if (!signal.aborted) { setSnapshotReady(false); setError(err instanceof Error ? err.message : String(err)); } }
  }), [rpc, thread.id]);
  useEffect(() => {
    setItems([]);
    setDesigns([]);
    setIncubations([]);
    setSnapshotReady(false);
    incubationId.current = undefined;
    const off = rpc.onNotification((method, params) => {
      if (((method === 'inbox.changed' || method === 'chat.updated') && params.threadId === thread.id)
        || (method === 'inbox.changed' && params.incubationId && params.incubationId === incubationId.current)) void refresher.trigger();
    });
    void refresher.trigger();
    return () => { off(); refresher.cancel(); };
  }, [rpc, thread.id, refresher]);
  const refresh = useCallback(() => refresher.trigger(), [refresher]);
  const latest = incubations.at(-1);
  const active = latest && latest.stage !== 'completed' && latest.stage !== 'failed' ? latest : undefined;
  const waitingForAnswer = active && items.some((item) => item.id === active.pendingInboxId
    || (item.incubationId === active.id && (item.reason === 'design_approval' || item.reason === 'budget')));
  const preparing = incubationAdmissionId && (latest?.id !== incubationAdmissionId
    || (active && !active.ownerId && !waitingForAnswer));
  const canResume = snapshotReady && !waitingForChat && active && !active.ownerId && !waitingForAnswer
    && !incubationAdmissionId && !hasActiveTurn && thread.status !== 'archived';
  async function resumeIncubation() {
    setResuming(true);
    setResumeError('');
    try {
      const result = await rpc.call('chats.incubateToProject', { threadId: thread.id }, 600_000);
      if ('message' in result) setResumeError(result.message);
    } catch (err) {
      setResumeError(err instanceof Error ? err.message : String(err));
    } finally {
      await refresh();
      setResuming(false);
    }
  }
  const currentDesign = thread.status !== 'archived' && snapshotReady && latest?.stage === 'awaiting_design_approval'
    ? designs.find(item => item.id === latest.pendingInboxId && item.designVersion === latest.designVersion && item.status === 'pending')
    : undefined;
  useEffect(() => { onDesignChange?.(currentDesign); }, [currentDesign, onDesignChange]);
  const status = preparing ? '准备项目目录' : latest && incubationStatus(latest);
  const completedProject = latest?.stage === 'completed' && latest.projectId !== thread.projectId ? latest.projectId : undefined;
  return (
    <section className="col" aria-label="群聊待办与孵化">
      {error && <p role="alert" className="error-line" style={{ margin: 0 }}>{error}</p>}
      {designs.length > 0 && <DesignApproval rpc={rpc} versions={designs} current={currentDesign} refresh={refresh} openRequest={approvalRequest} />}
      {status && (
        <div className="card">
          {!preparing && latest ? <IncubationTimeline record={latest} memberCount={thread.participants.length} />
            : <header className="card-h row"><h2>孵化进度</h2><span className="note">{status}</span>
              <span className="sr-only">孵化进度：{status}</span></header>}
          {(canResume || resumeError || completedProject) && <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', padding: '0 16px 14px' }}>
            {canResume && <button type="button" className="btn primary plain sm" disabled={resuming} onClick={() => void resumeIncubation()}>{resuming ? '正在继续…' : '继续孵化'}</button>}
            {completedProject && <button type="button" className="btn sm" onClick={() => onOpenProject(completedProject)}>打开项目看板</button>}
            {resumeError && <p role="alert" className="error-line" style={{ width: '100%', margin: 0 }}>{resumeError}</p>}
          </div>}
        </div>
      )}
      {thread.status !== 'archived' && items.filter(item => item.reason !== 'design_approval' || !latest)
        .map(item => <InboxCard key={item.id} rpc={rpc} item={item} refresh={refresh} />)}
      <ConvertToProject
        rpc={rpc}
        thread={thread}
        {...(desktopBridge ? { desktopBridge } : {})}
        canStart={thread.status === 'chatting' && !waitingForChat && !hasActiveTurn && !incubationAdmissionId}
        latest={latest}
        refresh={refresh}
        onOpenProject={onOpenProject}
      />
    </section>
  );
}
