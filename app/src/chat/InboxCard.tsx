import { useState } from 'react';
import type { ReactNode } from 'react';
import type { InboxItem } from '@ensem/shared';
import type { DesktopRpcClient } from '../rpc/browser-client.ts';

export function InboxCard({ rpc, item, refresh, children, writerChoices, onRecover }: {
  rpc: DesktopRpcClient; item: InboxItem; refresh: () => Promise<void>; children?: ReactNode;
  /** 可指派给该需求的写手（项目已许可的档案）；有值时才渲染「指派写手」。 */
  writerChoices?: readonly { id: string; label: string }[];
  /** 走收件箱恢复通道（inbox.recover），而不是普通答复。 */
  onRecover?: (action: { kind: 'assign_writer'; modelId: string } | { kind: 'submit_draft' }) => Promise<void>;
}) {
  const [answer, setAnswer] = useState('');
  const [writer, setWriter] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(value: string | boolean) {
    setBusy(true);
    setError('');
    try {
      const result = await rpc.call('inbox.answer', { itemId: item.id, ...(item.threadId ? { threadId: item.threadId } : {}), answer: value, autoResume: true });
      if (!result.ok && result.reason !== 'already_answered') {
        setError('message' in result ? result.message : '待答条目已不存在。');
      }
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      await refresh();
    } finally { setBusy(false); }
  }
  async function recover(action: { kind: 'assign_writer'; modelId: string } | { kind: 'submit_draft' }) {
    if (!onRecover) return;
    setBusy(true);
    setError('');
    try { await onRecover(action); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }
  const title = item.reason === 'design_approval' ? `设计方案 v${item.designVersion ?? '？'}` : item.reason === 'budget' ? '预算确认' : '待答问题';
  return <article className="card" aria-label={title}>
    <header className="card-h row">
      <h2>{title}</h2>
      <span className="badge pk" style={{ marginLeft: 'auto' }}>{item.kind === 'approval' ? '等待审批' : '等待答复'}</span>
    </header>
    <div style={{ padding: '12px 16px', display: 'flex', flexDirection: 'column', gap: 10 }}>
      <p style={{ margin: 0, fontSize: 12.5, lineHeight: 1.65, color: 'var(--sec)' }}>{item.text}</p>
      {children}
      {item.context && <pre style={{ margin: 0, maxHeight: 200, overflow: 'auto', whiteSpace: 'pre-wrap', font: '11.5px/1.6 var(--mono)', color: 'var(--muted)' }}>{item.context}</pre>}
      {item.reason === 'budget' && <p className="hint" style={{ margin: 0, fontSize: 11.5 }}>可输入 +5 追加次数，或输入 budget=20 设置总额。</p>}
      {onRecover && item.kind === 'escalation' &&
        (item.reason === 'writer_blocked' || item.reason === 'writer_launch_unconfirmed' || item.reason === 'other') &&
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        {writerChoices && writerChoices.length > 0 && <>
          <select aria-label="指派写手" value={writer} onChange={event => setWriter(event.target.value)}>
            <option value="">选择写手…</option>
            {writerChoices.map(choice => <option key={choice.id} value={choice.id}>{choice.label}</option>)}
          </select>
          <button type="button" className="btn sm" disabled={busy || !writer}
            onClick={() => void recover({ kind: 'assign_writer', modelId: writer })}>指派并继续</button>
        </>}
        <button type="button" className="btn sm" disabled={busy}
          onClick={() => void recover({ kind: 'submit_draft' })}>提交当前草稿</button>
      </div>}
      {item.kind !== 'approval' && <label className="ensem-field">答复
        <textarea aria-label="答复" value={answer} onChange={(event) => setAnswer(event.target.value)} rows={3} />
      </label>}
      {error && <p role="alert" className="error-line" style={{ margin: 0 }}>{error}</p>}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {item.kind !== 'approval' && <button type="button" className="btn primary plain sm" disabled={busy || !answer.trim()} onClick={() => void submit(answer.trim())}>{item.reason === 'design_approval' ? '提交修改意见' : '提交答复'}</button>}
        {item.reason === 'design_approval' && <button type="button" className="btn sm" disabled={busy} onClick={() => void submit('approve')}>批准当前版本</button>}
        {item.kind === 'approval' && <><button type="button" className="btn primary plain sm" disabled={busy} onClick={() => void submit(true)}>批准</button><button type="button" className="btn sm" disabled={busy} onClick={() => void submit(false)}>拒绝</button></>}
      </div>
    </div>
  </article>;}
