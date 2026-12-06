import { useEffect, useRef, useState } from 'react';
import type { InboxItem } from '@ensem/shared';
import { Icon } from '../ui/Icon.tsx';
import { clockLabel } from '../board/workbench-labels.ts';
import { WorkbenchDialog } from '../design/WorkbenchDialog.tsx';
import type { DesktopRpcClient } from '../rpc/browser-client.ts';

function sections(markdown: string): Map<string, string> {
  const parts = markdown.trim().split(/\n(?=#{1,6}\s)/);
  const result = new Map<string, string>();
  for (const part of parts) {
    const match = /^(#{1,6}\s+)(.*?)(?:\n|$)/.exec(part);
    const heading = match?.[2] ?? '正文';
    const body = match ? part.slice(match[0].length).trim() : part.trim();
    result.set(heading, [result.get(heading), body].filter(Boolean).join('\n\n'));
  }
  return result;
}

function DesignChanges({ older, newer }: { older: string; newer: string }) {
  const before = sections(older);
  const after = sections(newer);
  const changed = [...new Set([...before.keys(), ...after.keys()])]
    .filter(heading => before.get(heading) !== after.get(heading));
  if (!changed.length) return <p>本版正文与上一版一致。</p>;
  return (
    <div className="ensem-design-changes">
      {changed.map(heading => (
        <section key={heading}>
          <h3>{heading}</h3>
          <div className="ensem-version-columns">
            <div><span>上一版</span><pre>{before.get(heading) ?? '无此节'}</pre></div>
            <div><span>所选版本</span><pre>{after.get(heading) ?? '已移除'}</pre></div>
          </div>
        </section>
      ))}
    </div>
  );
}

export function DesignApproval({ rpc, versions, current, refresh, openRequest }: {
  rpc: DesktopRpcClient;
  versions: readonly InboxItem[];
  current: InboxItem | undefined;
  refresh: () => Promise<void>;
  openRequest?: number | undefined;
}) {
  const [selected, setSelected] = useState<string | null>(null);
  const [tab, setTab] = useState<'document' | 'changes'>('document');
  const [feedback, setFeedback] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const openedRequest = useRef(0);
  const version = versions.find(item => item.id === selected);
  const previous = versions.find(item => item.designVersion === (version?.designVersion ?? 0) - 1);
  const latest = current ?? versions.at(-1);
  const currentId = current?.id;
  useEffect(() => {
    if (!openRequest || openRequest === openedRequest.current || !currentId) return;
    openedRequest.current = openRequest;
    setSelected(currentId); setTab('document'); setFeedback(null); setError('');
  }, [openRequest, currentId]);
  if (!latest) return null;
  const summaries = (latest.context ?? '').split('\n')
    .filter(line => /^(?:#{2,6}|[-*]|\d+\.)\s+/.test(line))
    .slice(0, 3).map(line => line.replace(/^(?:#+|[-*]|\d+\.)\s+/, '').replaceAll('**', ''));
  const canAnswer = version !== undefined && version.id === current?.id && current.status === 'pending' &&
    Boolean(current.threadId && current.incubationId && current.designVersion);

  async function submit(approve: boolean) {
    if (!canAnswer || !version || busy || (!approve && !feedback?.trim())) return;
    setBusy(true);
    setError('');
    try {
      const result = await rpc.call('inbox.answer', {
        itemId: version.id, threadId: version.threadId,
        expectedDesign: { incubationId: version.incubationId, version: version.designVersion },
        answer: approve ? 'approve' : '修改意见：\n' + feedback!.trim(),
        autoResume: true,
      });
      if (result.ok) setSelected(null);
      else setError('message' in result ? result.message : '此版本已处理，请打开当前方案。');
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  function openReview(withFeedback = false) {
    setSelected(latest!.id); setTab('document'); setFeedback(withFeedback ? '' : null); setError('');
  }

  return (
    <article className={`card approval${current ? ' alert' : ''}`}>
      <div className="ah row">
        <Icon name="file" size={16} />
        <h2>{current ? `设计 v${latest.designVersion} 待你确认` : '设计方案历史'}</h2>
        <time className="since mono">{clockLabel(latest.createdAt)}</time>
      </div>
      {current && <p>确认后，<b>主 Agent 将生成实施计划</b>并拆分为需求。</p>}
      <button type="button" className="preview" aria-label="查看设计方案" title="查看完整设计和版本差异" onClick={() => openReview()}>
        <div className="ps" aria-hidden="true"><i className="on" /><i /><i /><i /><i /></div>
        <div className="pm" aria-hidden="true">
          <div className="pk"><i /><i /><i /><i /></div>
          <div className="ph2">
            <div className="hmini">{Array.from({ length: 54 }, (_, index) => <i key={index}
              style={{ opacity: Math.max(.08, .9 - Math.abs(index % 18 - 9) / 9) }} />)}</div><i />
            <i /><i />
          </div>
        </div>
        <span className="vtag mono" aria-hidden="true">v{latest.designVersion}</span>
      </button>
      {summaries.length > 0 && <ul className="ul">
        {summaries.map((summary, index) => <li key={index} className="row">
          <Icon name="check" size={13} /><span title={summary}>{summary}</span>
        </li>)}
      </ul>}
      {current && <div className="btnrow row">
        <button type="button" className="btn primary" onClick={() => openReview()}>
          <Icon name="check" size={14} />批准 v{latest.designVersion}
          <span className="chip"><Icon name="arrow" size={12} /></span>
        </button>
        <button type="button" className="btn" onClick={() => openReview(true)}>提修改意见</button>
      </div>}
      {selected && (
        <WorkbenchDialog title="审阅设计方案" subtitle={version ? '审批单 ' + version.id : '审批记录已更新'}
          onClose={() => { if (!busy) setSelected(null); }}>
          <div className="ensem-form-stack">
            <label className="ensem-field">设计版本
              <select value={version?.id ?? ''} disabled={busy} onChange={e => {
                setSelected(e.target.value); setFeedback(null); setError('');
              }}>
                {!version && <option value="">选择版本</option>}
                {versions.map(item => <option key={item.id} value={item.id}>
                  v{item.designVersion}{item.id === current?.id ? ' · 待审批' : ''}
                </option>)}
              </select>
            </label>
            <div className="ensem-segments" role="group" aria-label="审批内容" style={{ margin: 0 }}>
              <button type="button" aria-pressed={tab === 'document'} onClick={() => setTab('document')}>设计全文</button>
              <button type="button" aria-pressed={tab === 'changes'} onClick={() => setTab('changes')}>较上一版变化</button>
            </div>
            {version && <div className="ensem-doc-scroll" tabIndex={0} role="region" aria-label="设计正文">
              {tab === 'document' ? <pre>{version.context ?? '此版本没有保存正文。'}</pre>
                : previous?.context && version.context ? <DesignChanges older={previous.context} newer={version.context} />
                  : <p className="muted">没有可比较的上一版正文。</p>}
            </div>}
            {feedback !== null && canAnswer && <label className="ensem-field">修改意见
              <textarea value={feedback} onChange={e => setFeedback(e.target.value)} rows={3} disabled={busy}
                placeholder="写明需要调整的设计细节或约束…" />
            </label>}
            {!canAnswer && version && <p className="ensem-muted-copy">此版本已归档，可查看和比较。</p>}
            {error && <p role="alert" className="error-line" style={{ margin: 0 }}>{error}</p>}
            <footer className="ensem-actions ensem-overlay-actions" style={{ marginTop: 0 }}>
              {feedback === null
                ? <button type="button" className="btn" disabled={busy || !canAnswer}
                    onClick={() => setFeedback('')}>提修改意见</button>
                : <button type="button" className="btn" disabled={busy || !canAnswer || !feedback.trim()}
                    onClick={() => void submit(false)}>提交修改意见</button>}
              <button type="button" className="btn primary plain" disabled={busy || !canAnswer}
                onClick={() => void submit(true)}>批准 v{version?.designVersion ?? '？'}</button>
            </footer>
          </div>
        </WorkbenchDialog>
      )}
    </article>
  );
}
