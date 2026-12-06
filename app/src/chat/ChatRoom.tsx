import { useEffect, useRef, useState } from 'react';
import { createSingleFlightRefresh } from '@ensem/shared';
import type { ChatThread, InboxItem, RpcResult } from '@ensem/shared';
import type { DesktopRpcClient } from '../rpc/browser-client.ts';
import type { EnsemDesktopBridge } from '../shell/desktop-api.ts';
import { WorkbenchDialog } from '../design/WorkbenchDialog.tsx';
import { ChatHistory } from './chat-history.tsx';
import { Composer } from './Composer.tsx';
import { ThreadDecisions } from './ThreadDecisions.tsx';
import { NewChatModal } from './NewChatModal.tsx';
import { Icon } from '../ui/Icon.tsx';
import { BudgetCard } from '../ui/workbench-metrics.tsx';
import { ModelAvatar, modelLabel } from '../ui/model-badge.tsx';

export function ChatRoom({ rpc, thread, desktopBridge, onOpenProject, onReloadChats, showDecisions }: {
  rpc: DesktopRpcClient;
  thread: ChatThread;
  desktopBridge?: EnsemDesktopBridge;
  onOpenProject: (projectId: string) => void;
  onReloadChats?: () => Promise<void>;
  showDecisions?: number | undefined;
}) {
  const [turnId, setTurnId] = useState<string | null>(null);
  const [stoppingTurnId, setStoppingTurnId] = useState<string | null>(null);
  const [incubationAdmissionId, setIncubationAdmissionId] = useState<string | null>(null);
  const [metadataReady, setMetadataReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [editing, setEditing] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [archiveBusy, setArchiveBusy] = useState(false);
  const rail = useRef<HTMLElement>(null);
  const [pendingDesign, setPendingDesign] = useState<InboxItem>();
  const [approvalRequest, setApprovalRequest] = useState(0);
  useEffect(() => {
    if (showDecisions) { rail.current?.focus({ preventScroll: true }); rail.current?.scrollIntoView?.({ block: 'nearest' }); }
  }, [showDecisions]);
  const [budgetUsed, setBudgetUsed] = useState<number | null>(null);
  const [models, setModels] = useState<RpcResult<'models.status'>>([]);
  const pendingSend = useRef<{ text: string; requestId: string } | null>(null);
  const revision = useRef(0);
  const refreshMetadata = useRef<(() => void) | null>(null);

  useEffect(() => {
    let active = true;
    void rpc.call('models.status', {}).then((entries) => {
      if (active && Array.isArray(entries)) setModels(entries);
    }).catch((failure: unknown) => {
      if (active) setError(failure instanceof Error ? failure.message : String(failure));
    });
    return () => { active = false; };
  }, [rpc]);

  useEffect(() => {
    const refresh = createSingleFlightRefresh(async (signal) => {
      try {
        const startedAt = revision.current;
        const snapshot = await rpc.call('chats.get', { threadId: thread.id, afterSeq: Number.MAX_SAFE_INTEGER });
        if (!signal.aborted && startedAt === revision.current) {
          setTurnId(snapshot?.activeTurn?.id ?? null);
          setIncubationAdmissionId(snapshot?.incubationAdmissionId ?? null);
          setBudgetUsed(snapshot?.budgetUsed ?? null);
          setMetadataReady(true);
        }
      } catch (failure) {
        if (!signal.aborted) setError(failure instanceof Error ? failure.message : String(failure));
      }
    });
    refreshMetadata.current = () => { void refresh.trigger(); };
    const off = rpc.onNotification((method, params) => {
      if ((method === 'chat.updated' || method === 'message.added') && params.threadId === thread.id) {
        revision.current++;
        void refresh.trigger();
      }
    });
    void refresh.trigger();
    return () => { off(); refresh.cancel(); refreshMetadata.current = null; };
  }, [rpc, thread.id]);

  async function send(text: string) {
    setSending(true);
    setError(null);
    const startedAt = revision.current;
    try {
      if (pendingSend.current?.text !== text) {
        pendingSend.current = { text, requestId: crypto.randomUUID() };
      }
      const receipt = await rpc.call('chats.send', { threadId: thread.id, requestId: pendingSend.current.requestId, text });
      pendingSend.current = null;
      const accepted = receipt.status === 'accepted' || receipt.status === 'deduplicated';
      if (accepted) {
        if (startedAt === revision.current) {
          revision.current++;
          setTurnId(receipt.turn.status === 'running' ? receipt.turn.id : null);
        }
      } else {
        setError('message' in receipt ? receipt.message : `发送失败：${receipt.status}`);
      }
      refreshMetadata.current?.();
      return accepted;
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      return false;
    } finally {
      setSending(false);
    }
  }

  async function stop() {
    if (!turnId || turnId === stoppingTurnId) return;
    setStoppingTurnId(turnId);
    setError(null);
    const startedAt = revision.current;
    try {
      const result = await rpc.call('chats.stop', { threadId: thread.id, turnId });
      if (startedAt === revision.current && (result.stopped || result.turn?.status !== 'running')) {
        revision.current++;
        setTurnId((current) => current === turnId ? null : current);
      }
      refreshMetadata.current?.();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setStoppingTurnId((current) => current === turnId ? null : current);
    }
  }

  async function archive() {
    setArchiveBusy(true);
    setError(null);
    try {
      const result = await rpc.call('chats.archive', { threadId: thread.id });
      if (!result.ok) throw new Error(result.message);
      await onReloadChats?.();
      setArchiving(false);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally { setArchiveBusy(false); }
  }

  const statusLabel = thread.status === 'archived' ? '已归档'
    : thread.status === 'incubating' ? '孵化中'
      : thread.status === 'converted' ? '已立项' : '讨论中';
  const mainModel = thread.mainModel;

  return (
    <section className="body chat-layout" aria-label={'群聊 ' + thread.title}>
      <div className="col chat-main">
        <header className="head row">
          <h1 title={thread.title}>{thread.title}</h1>
          <span className="live pk row"><i className={`dot ${thread.status === 'converted' ? 'g' : 'p'}`} />{statusLabel}</span>
          <span className="meta">{thread.participants.length} 位 Agent · {thread.strictNoToolsOnly ? '严格无工具' : '成员权限'}</span>
          <div className="head-actions row">
            {thread.status !== 'archived' && <button type="button" className="btn" aria-label="调整成员和预算"
              onClick={() => setEditing(true)}><Icon name="users" size={14} />群聊成员</button>}
            {thread.projectId && <button type="button" className="btn" aria-label="打开项目看板"
              onClick={() => { if (thread.projectId) onOpenProject(thread.projectId); }}>项目看板 <Icon name="arrow" size={13} /></button>}
            <button type="button" className="iconbtn chat-rail-shortcut" aria-label="审批与孵化"
              onClick={() => { rail.current?.focus({ preventScroll: true }); rail.current?.scrollIntoView?.({ block: 'start' }); }}><Icon name="file" /></button>
          </div>
        </header>

        <div className="card chatwrap">
          <div className="members row">
            {thread.participants.map(participant => (
              <span key={participant} className={`mchip row ${participant === mainModel ? 'lead' : ''}`}>
                <ModelAvatar modelId={participant} size={22} />
                <span title={participant}>{modelLabel(participant)}</span>
                <em>{participant === mainModel ? '主 Agent' : '成员'}</em>
              </span>
            ))}
            <details className="ensem-chat-members">
              <summary className="row" title="成员与权限">
                <Icon name="lock" size={12} />{thread.strictNoToolsOnly ? '无工具' : '权限'} · 预算 {budgetUsed ?? '—'} / {thread.callBudget}
              </summary>
              <ul className="ensem-chat-member-list" aria-label="成员权限与读取范围">
                {thread.participants.map(participant => {
                  const isolation = models.find(model => model.profile.id === participant)?.chatIsolation;
                  const permission = isolation?.chatSandboxCapability === 'strict-no-tools'
                    ? '严格无工具' : isolation ? '只读工具' : '未验证';
                  return <li key={participant}>
                    <b>{modelLabel(participant)}</b>
                    <span className="ensem-chat-capability">工具权限：{permission}</span>
                    <span className="ensem-chat-capability muted">{isolation?.readScopeLabel ?? '读取范围未验证'}</span>
                  </li>;
                })}
                {thread.status !== 'archived' && thread.status !== 'incubating' && !incubationAdmissionId && <li>
                  <button type="button" className="bare link" disabled={!metadataReady} onClick={() => setArchiving(true)}>归档群聊</button>
                </li>}
              </ul>
            </details>
          </div>

          <ChatHistory rpc={rpc} threadId={thread.id}>
            {pendingDesign && <div className="evt req row approval-event">
              <Icon name="file" size={14} className="pink" />
              <span>设计 v{pendingDesign.designVersion} 请求你确认 · 讨论暂停</span>
              <button type="button" className="bare go" onClick={() => setApprovalRequest(request => request + 1)}>
                查看审批 <Icon name="chev" size={13} />
              </button>
            </div>}
          </ChatHistory>

          {turnId ? (
            <div className="livebox row" style={{ margin: '0 26px 10px' }}>
              <ModelAvatar modelId={mainModel} size={28} />
              <div className="grow">
                <b>{modelLabel(mainModel)} 正在回复</b>
                <small>正在协调群聊成员，稍等片刻</small>
              </div>
              <div className="typing" aria-hidden="true"><i /><i /><i /></div>
              <button type="button" className="btn sm" disabled={stoppingTurnId === turnId}
                onClick={() => void stop()}>停止当前轮次</button>
            </div>
          ) : null}

          {error && !archiving ? <p role="alert" className="error-line" style={{ margin: '0 26px 8px' }}>{error}</p> : null}

          {thread.status !== 'archived' ? (
            <Composer participants={thread.participants} onSend={send} designLocked={Boolean(pendingDesign)}
              disabled={sending || Boolean(turnId || incubationAdmissionId || pendingDesign) || thread.status !== 'chatting'}
              disabledReason={pendingDesign ? '设计审批期间暂停发言'
                : thread.status === 'incubating' || incubationAdmissionId ? '孵化期间暂停发言'
                  : thread.status === 'converted' ? '孵化已完成' : undefined} />
          ) : (
            <div className="composer row"><span className="ph">群聊已归档，可在侧栏回看。</span></div>
          )}
        </div>

      </div>

      <aside className="col chat-rail" ref={rail} tabIndex={-1} aria-label="审批与孵化进度">
        <ThreadDecisions rpc={rpc} thread={thread} {...(desktopBridge ? { desktopBridge } : {})}
          {...(incubationAdmissionId ? { incubationAdmissionId } : {})}
          waitingForChat={!metadataReady} hasActiveTurn={Boolean(turnId)} onOpenProject={onOpenProject}
          onDesignChange={setPendingDesign} approvalRequest={approvalRequest} />
        <BudgetCard title="本群预算" used={budgetUsed} limit={thread.callBudget} chat />
      </aside>

      {editing && <WorkbenchDialog title="群聊成员" onClose={() => setEditing(false)}>
        <NewChatModal rpc={rpc} thread={thread} onCancel={() => setEditing(false)} onSaved={async () => {
          await onReloadChats?.();
          setEditing(false);
        }} />
      </WorkbenchDialog>}
      {archiving && <WorkbenchDialog title="归档群聊" subtitle={thread.title}
        onClose={() => { if (!archiveBusy) setArchiving(false); }}>
        <p>归档后可在侧栏回看聊天、审批和孵化记录。</p>
        {error && <p role="alert">{error}</p>}
        <div className="row" style={{ gap: 8, justifyContent: 'flex-end', marginTop: 16 }}>
          <button type="button" className="btn" disabled={archiveBusy}
            onClick={() => setArchiving(false)}>取消</button>
          <button type="button" className="btn primary plain" disabled={archiveBusy}
            onClick={() => void archive()}>确认归档</button>
        </div>
      </WorkbenchDialog>}
    </section>
  );
}
