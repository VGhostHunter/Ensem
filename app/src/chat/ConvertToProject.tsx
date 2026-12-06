import { useId, useLayoutEffect, useRef, useState } from 'react';
import type { ChatThread, IncubationRecord, RpcResult } from '@ensem/shared';
import type { DesktopRpcClient } from '../rpc/browser-client.ts';
import type { EnsemDesktopBridge } from '../shell/desktop-api.ts';
import { IncubationProgress } from './incubation-progress.tsx';
import './ConvertToProject.css';

type Intent = {
  threadId: string;
  projectName: string;
  targetDir?: string;
  setupCommand: string;
  checkCommand: string;
  requestId: string;
};

export function ConvertToProject({ rpc, thread, desktopBridge, canStart, latest, refresh, onOpenProject }: {
  rpc: DesktopRpcClient;
  thread: ChatThread;
  desktopBridge?: EnsemDesktopBridge;
  canStart: boolean;
  latest: IncubationRecord | undefined;
  refresh: () => Promise<void>;
  onOpenProject: (projectId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(thread.title);
  const [dir, setDir] = useState('');
  const [setup, setSetup] = useState('');
  const [check, setCheck] = useState('');
  const [scripts, setScripts] = useState<RpcResult<'projects.suggestConfig'>['scripts']>([]);
  const [consent, setConsent] = useState<{ intent: Intent & { targetDir: string }; explanation: string } | null>(null);
  const [request, setRequest] = useState<{ id: string; record?: IncubationRecord } | null>(null);
  const [busy, setBusy] = useState(false);
  const [suggesting, setSuggesting] = useState(false);
  const selection = useRef(0);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const progressRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const [message, setMessage] = useState('');
  const liveRecord = latest && request && (latest.requestId === request.id || latest.id === request.record?.id)
    ? latest
    : undefined;
  const record = liveRecord && (!request?.record || liveRecord.updatedAt >= request.record.updatedAt)
    ? liveRecord
    : request?.record;
  const showProgress = Boolean(record);
  const locked = busy || Boolean(consent);

  useLayoutEffect(() => {
    if (!open) return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
    return () => {
      if (dialog.open && typeof dialog.close === 'function') dialog.close();
      if (triggerRef.current?.isConnected) triggerRef.current.focus();
    };
  }, [open]);
  useLayoutEffect(() => {
    if (!open || showProgress || busy) return;
    if (!consent) nameRef.current?.focus();
    else if (canStart) confirmRef.current?.focus();
  }, [open, showProgress, consent, busy, canStart]);
  useLayoutEffect(() => {
    if (open && showProgress) progressRef.current?.focus();
  }, [open, showProgress]);

  async function chooseFolder() {
    const current = ++selection.current;
    setSuggesting(true);
    try {
      const selected = await desktopBridge?.pickFolder();
      if (!selected || current !== selection.current) return;
      setDir(selected);
      setSetup('');
      setCheck('');
      setScripts([]);
      const suggestions = await rpc.call('projects.suggestConfig', { dir: selected });
      if (current !== selection.current) return;
      setSetup(suggestions.setupCommand);
      setCheck(suggestions.checkCommand);
      setScripts(suggestions.scripts);
      setMessage('');
    } catch (err) {
      if (current === selection.current) setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      if (current === selection.current) setSuggesting(false);
    }
  }
  async function start(intent: Intent, allowInit = false) {
    setBusy(true);
    setMessage('');
    setRequest({ id: intent.requestId });
    try {
      const result = await rpc.call('chats.incubateToProject', { ...intent, ...(allowInit ? { allowInit: true } : {}) }, 600_000);
      if (result.status === 'needs_consent') {
        setConsent({ intent: { ...intent, targetDir: result.dir }, explanation: result.message });
        setRequest(null);
      } else {
        setConsent(null);
        if ('incubation' in result && result.incubation) {
          setRequest({ id: intent.requestId, record: result.incubation });
        } else {
          setRequest(null);
        }
        if ('message' in result) setMessage(result.message);
        await refresh();
      }
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  const canReopenProgress = record && record.stage !== 'completed' && record.stage !== 'failed';
  if (!canStart && !canReopenProgress && !open) return null;
  const completedProject = record?.stage === 'completed' ? record.projectId : undefined;
  return (
    <section className="card ensem-decision-card row">
      <div className="grow">
        <b>{canStart ? '将讨论孵化为项目' : '项目孵化进行中'}</b>
        <small>{canStart ? '达成共识后生成设计与实施计划并拆单执行' : '可随时打开查看当前孵化阶段'}</small>
      </div>
      {canStart && (
        <button ref={triggerRef} type="button" className="btn primary plain sm" onClick={() => {
          if (!busy && record?.stage === 'failed') { setRequest(null); setMessage(''); }
          setOpen(true);
        }}>转为项目</button>
      )}
      {!canStart && canReopenProgress && !open && (
        <button ref={triggerRef} type="button" className="btn sm" onClick={() => setOpen(true)}>查看孵化进度</button>
      )}
      {open && (
        <dialog ref={dialogRef} className="ensem-convert-dialog" aria-labelledby={titleId} aria-modal="true"
          onCancel={(event) => { event.preventDefault(); setOpen(false); }}
          onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); setOpen(false); } }}>
          <header className="ensem-overlay-header">
            <div>
              <h2 id={titleId}>转为项目</h2>
              <p>{thread.title}</p>
            </div>
            <button type="button" className="ensem-btn ensem-btn-ghost ensem-close-control" aria-label="关闭转项目" onClick={() => setOpen(false)}>×</button>
          </header>
          {record ? (
            <div className="ensem-convert-progress" ref={progressRef} tabIndex={-1}>
              <IncubationProgress record={record} />
              {record.stage === 'awaiting_design_approval' && (
                <button type="button" className="btn" onClick={() => setOpen(false)}>返回群聊审批</button>
              )}
              {completedProject && <button type="button" className="btn primary plain" onClick={() => {
                setOpen(false);
                onOpenProject(completedProject);
              }}>打开项目看板</button>}
            </div>
          ) : (
            <form onSubmit={(event) => {
              event.preventDefault();
              if (canStart && !locked && !suggesting && name.trim()) {
                void start({
                  threadId: thread.id, projectName: name.trim(), ...(dir ? { targetDir: dir } : {}),
                  setupCommand: setup, checkCommand: check, requestId: crypto.randomUUID(),
                });
              }
            }}>
              <label>项目名<input disabled={locked} ref={nameRef} value={name} onChange={(event) => setName(event.target.value)} /></label>
              <div className="ensem-convert-dir row">
                <p className="grow ensem-convert-path">目标文件夹 {consent?.intent.targetDir || dir || `~/Projects/${name.trim() || '<项目名>'}`}</p>
                {desktopBridge && <button type="button" className="btn sm" disabled={locked} onClick={() => void chooseFolder()}>选择文件夹</button>}
              </div>
              <label>安装命令<input disabled={locked || suggesting} value={setup} onChange={(event) => setSetup(event.target.value)} /></label>
              <label>检查命令<input disabled={locked || suggesting} value={check} onChange={(event) => setCheck(event.target.value)} /></label>
              {scripts.length > 0 && (
                <div className="ensem-add-project-scripts">
                  <p>来自 package.json 的脚本候选，请核验后使用</p>
                  {scripts.map((script) => <p key={script.name}>{script.name}: {script.command}</p>)}
                </div>
              )}
              <div className="ensem-add-project-actions"><button type="submit" className="btn primary plain" disabled={!canStart || locked || suggesting || !name.trim()}>开始孵化</button></div>
              {consent && (
                <div role="alert" className="ensem-add-project-consent">
                  <p>{consent.explanation}</p>
                  <div className="ensem-add-project-actions">
                  <button type="button" className="btn sm" disabled={busy} onClick={() => setConsent(null)}>取消</button>
                  <button ref={confirmRef} type="button" className="btn sm primary plain" disabled={busy || !canStart} onClick={() => {
                    setDir(consent.intent.targetDir);
                    void start(consent.intent, true);
                  }}>确认并继续</button>
                  </div>
                </div>
              )}
              {busy && !message && <p role="status" className="hint">准备项目目录</p>}
            </form>
          )}
          {message && <p role="status" className="ensem-add-project-message">{message}</p>}
        </dialog>
      )}
    </section>
  );
}
