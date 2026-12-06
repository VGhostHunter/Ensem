import { useId, useLayoutEffect, useRef, useState } from 'react';
import type { RpcResult } from '@ensem/shared';
import type { DesktopRpcClient } from '../rpc/browser-client.ts';
import type { EnsemDesktopBridge } from '../shell/desktop-api.ts';
import './AddProjectDialog.css';

function dirBasename(dir: string): string {
  return dir.split('/').filter(Boolean).pop() ?? '';
}

export function AddProjectDialog({ rpc, desktopBridge, onClose, onAdded }: {
  rpc: DesktopRpcClient;
  desktopBridge?: EnsemDesktopBridge;
  onClose: () => void;
  onAdded: (projectId: string) => void;
}) {
  const [dir, setDir] = useState('');
  const [name, setName] = useState('');
  const [nameTouched, setNameTouched] = useState(false);
  const [setup, setSetup] = useState('');
  const [check, setCheck] = useState('');
  const [budget, setBudget] = useState('');
  const [scripts, setScripts] = useState<RpcResult<'projects.suggestConfig'>['scripts']>([]);
  const [consent, setConsent] = useState<{ dir: string; message: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [suggesting, setSuggesting] = useState(false);
  const [message, setMessage] = useState('');
  const selection = useRef(0);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const dirRef = useRef<HTMLInputElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
    return () => {
      if (dialog.open && typeof dialog.close === 'function') dialog.close();
    };
  }, []);
  useLayoutEffect(() => {
    if (consent) confirmRef.current?.focus();
    else if (!busy) dirRef.current?.focus();
  }, [consent, busy]);

  async function inspectDir(selected: string) {
    setDir(selected);
    if (!nameTouched) setName(dirBasename(selected));
    setSetup('');
    setCheck('');
    setScripts([]);
    setMessage('');
    if (!selected.trim()) return;
    const current = ++selection.current;
    setSuggesting(true);
    try {
      const suggestions = await rpc.call('projects.suggestConfig', { dir: selected });
      if (current !== selection.current) return;
      setSetup(suggestions.setupCommand);
      setCheck(suggestions.checkCommand);
      setScripts(suggestions.scripts);
    } catch (err) {
      if (current === selection.current) setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      if (current === selection.current) setSuggesting(false);
    }
  }

  async function chooseFolder() {
    try {
      const selected = await desktopBridge?.pickFolder();
      if (!selected) return;
      await inspectDir(selected);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    }
  }

  async function submit(allowInit = false) {
    setBusy(true);
    setMessage('');
    try {
      const parsedBudget = budget.trim() ? Number(budget.trim()) : undefined;
      const result = await rpc.call('projects.add', {
        dir,
        ...(name.trim() ? { name: name.trim() } : {}),
        ...(setup.trim() ? { setupCommand: setup.trim() } : {}),
        ...(check.trim() ? { checkCommand: check.trim() } : {}),
        ...(parsedBudget !== undefined ? { callBudget: parsedBudget } : {}),
        ...(allowInit ? { allowInit: true } : {}),
      }, 600_000);
      switch (result.status) {
        case 'needs_consent':
          setConsent({ dir: result.dir, message: result.message });
          return;
        case 'created':
        case 'reused':
          onAdded(result.project.id);
          return;
        default:
          setMessage(result.message);
      }
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const canSubmit = Boolean(dir.trim()) && !busy && !suggesting && !consent;

  return (
    <dialog
      ref={dialogRef}
      className="ensem-add-project-dialog"
      aria-labelledby={titleId}
      aria-modal="true"
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); onClose(); } }}
    >
      <header className="ensem-overlay-header">
        <div>
          <h2 id={titleId}>接入已有项目</h2>
          <p>登记本机 Git 仓库，Ensem 只在独立工作树里改动</p>
        </div>
        <button type="button" className="ensem-btn ensem-btn-ghost ensem-close-control" aria-label="关闭接入项目" onClick={onClose}>×</button>
      </header>
      <form onSubmit={(event) => { event.preventDefault(); if (canSubmit) void submit(); }}>
        <label>
          项目目录
          <span className="ensem-add-project-dir-row">
            <input
              ref={dirRef}
              value={dir}
              placeholder="/path/to/your-project"
              disabled={busy}
              onChange={(event) => { void inspectDir(event.target.value); }}
            />
            {desktopBridge && (
              <button type="button" className="btn" disabled={busy} onClick={() => void chooseFolder()}>选择文件夹</button>
            )}
          </span>
        </label>
        <p className="ensem-add-project-hint">需要 Git 仓库根目录。非 Git 目录或存在未提交改动时会先征求确认，不改动你的工作区文件。</p>
        <label>
          项目名
          <input
            value={name}
            placeholder={dir.trim() ? dirBasename(dir) : '默认取目录名'}
            disabled={busy}
            onChange={(event) => { setNameTouched(true); setName(event.target.value); }}
          />
        </label>
        <label>
          安装命令
          <input value={setup} disabled={busy || suggesting} onChange={(event) => setSetup(event.target.value)} />
        </label>
        <label>
          检查命令
          <input value={check} disabled={busy || suggesting} onChange={(event) => setCheck(event.target.value)} />
        </label>
        <label>
          调用预算
          <input
            value={budget}
            inputMode="numeric"
            placeholder="默认 60"
            disabled={busy}
            onChange={(event) => setBudget(event.target.value)}
          />
        </label>
        {scripts.length > 0 && (
          <div className="ensem-add-project-scripts">
            <p>来自 package.json 的脚本候选，请核验后使用</p>
            {scripts.map((script) => <p key={script.name}>{script.name}: {script.command}</p>)}
          </div>
        )}
        <div className="ensem-add-project-actions">
          <button type="button" className="btn" disabled={busy} onClick={onClose}>取消</button>
          <button type="submit" className="btn primary plain" disabled={!canSubmit}>接入项目</button>
        </div>
        {consent && (
          <div role="alert" className="ensem-add-project-consent">
            <p>{consent.message}</p>
            <div className="ensem-add-project-actions">
              <button type="button" className="btn sm" disabled={busy} onClick={() => setConsent(null)}>取消</button>
              <button ref={confirmRef} type="button" className="btn sm primary plain" disabled={busy}
                onClick={() => { setConsent(null); void submit(true); }}>
                确认并接入
              </button>
            </div>
          </div>
        )}
        {busy && !message && <p role="status" className="hint">正在登记项目…</p>}
        {suggesting && <p role="status" className="hint">正在读取项目脚本…</p>}
      </form>
      {message && <p role="status" className="ensem-add-project-message">{message}</p>}
    </dialog>
  );
}
