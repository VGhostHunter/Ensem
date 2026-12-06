import { useState } from 'react';
import { formatNativeTakeoverCommand } from '@ensem/shared';
import type { Channel, Requirement } from '@ensem/shared';
import type { DesktopRpcClient } from '../rpc/browser-client.ts';
import type { InstalledEditor, EnsemDesktopBridge } from '../shell/desktop-api.ts';
import { Icon } from '../ui/Icon.tsx';

export function WorktreeTools({ rpc, projectId, requirement, writerChannel, editors, desktopBridge, allowCopy = true, variant = 'default' }: {
  rpc: DesktopRpcClient;
  projectId: string;
  requirement?: Requirement;
  writerChannel?: Channel | undefined;
  editors: readonly InstalledEditor[];
  desktopBridge?: EnsemDesktopBridge | undefined;
  allowCopy?: boolean;
  variant?: 'default' | 'decision' | 'evidence' | 'session';
}) {
  const [selected, setSelected] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [copyFallback, setCopyFallback] = useState('');
  const editor = editors.find(item => item.id === selected) ?? editors[0];
  const showSession = allowCopy && requirement?.writerSessionId && writerChannel && variant !== 'evidence';
  const showEditor = editor && desktopBridge && variant !== 'session';
  const editorPicker = editor && variant !== 'decision' && editors.length > 1 && (
    <select aria-label="选择打开工具" value={editor.id} disabled={busy} onChange={event => setSelected(event.target.value)}>
      {editors.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
    </select>
  );

  async function openEditor() {
    if (!editor || !desktopBridge || busy) return;
    setBusy(true);
    setMessage('');
    setCopyFallback('');
    try {
      const result = await desktopBridge.openWorktree({
        projectId, ...(requirement ? { requirementId: requirement.id } : {}), appId: editor.id,
      });
      if (!result.ok) throw new Error(result.message);
    } catch (error) { setMessage(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }

  async function copyText(value: string, description: string) {
    try {
      await navigator.clipboard.writeText(value);
      setMessage(`已复制${description}。`);
    } catch {
      setCopyFallback(value);
      setMessage(`请选中并复制下方${description}。`);
    }
  }

  async function copyPath() {
    if (!requirement || busy) return;
    setBusy(true);
    setMessage('');
    setCopyFallback('');
    try {
      const result = await rpc.call('worktrees.resolve', { projectId, requirementId: requirement.id });
      if (!result.ok) throw new Error(result.message);
      await copyText(result.path, '工作树路径');
    } catch (error) { setMessage(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }

  async function copySession() {
    if (!requirement?.writerSessionId || !writerChannel || busy) return;
    setBusy(true);
    setMessage('');
    setCopyFallback('');
    try {
      const resolved = await rpc.call('worktrees.resolve', { projectId, requirementId: requirement.id });
      if (!resolved.ok) throw new Error(resolved.message);
      const info = await rpc.call('requirements.calls', { requirementId: requirement.id });
      const current = info.ok ? info.requirement : undefined;
      if (!info.ok || current?.projectId !== projectId || current.writerSessionId !== requirement.writerSessionId ||
        current.writerModel !== requirement.writerModel) throw new Error('写手会话已更新，请重新打开当前需求。');
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/.test(current.writerSessionId)) throw new Error('当前会话 ID 格式无法续跑。');
      const channel = info.calls.findLast(call => call.role === 'writer' && call.sessionId === current.writerSessionId)
        ?.attempts?.at(-1)?.channel ?? writerChannel;
      const command = formatNativeTakeoverCommand({ channel }, resolved.path, current.writerSessionId);
      await copyText(command, ' CLI 续跑命令');
    } catch (error) { setMessage(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }

  if (!showEditor && !showSession && variant !== 'evidence') return null;
  return (
    <div className={`ensem-worktree-tools tools-${variant}`}>
      <div className="tool-actions row">
        {showEditor && <>
          {variant === 'evidence' ? <div className="tool-editor">
            <button type="button" className="btn primary sm" disabled={busy} onClick={() => void openEditor()}>
              <Icon name="code" size={14} />在 {editor.label} 中打开 <span className="chip"><Icon name="arrow" size={12} /></span>
            </button>
            {editorPicker && <span className="tool-picker" title="选择打开工具">{editorPicker}</span>}
          </div> : <>
            <button type="button" className="btn sm" disabled={busy} onClick={() => void openEditor()}>
              {variant === 'decision' ? '打开工作树' : requirement ? '打开 Worktree' : '打开项目目录'}
            </button>
            {editorPicker}
          </>}
        </>}
        {variant === 'evidence' && requirement && <button type="button" className="btn sm" disabled={busy}
          onClick={() => void copyPath()}><Icon name="copy" size={13} />复制路径</button>}
        {showSession && <button type="button" className={variant === 'session' ? 'bare link row' : 'btn sm'}
          disabled={busy} onClick={() => void copySession()}>复制 CLI 续跑命令{variant === 'session' && <Icon name="copy" size={12} />}</button>}
      </div>
      {message && <p role="status">{message}</p>}
      {copyFallback && <pre>{copyFallback}</pre>}
    </div>
  );
}
