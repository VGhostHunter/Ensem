import { useState } from 'react';
import type { CallRecord, ModelReport, QualityScoreValue, Requirement } from '@ensem/shared';
import type { DesktopRpcClient } from '../rpc/browser-client.ts';
import type { EnsemDesktopBridge } from '../shell/desktop-api.ts';
import { CALL_LABELS, ROLE_LABELS, shortId, timeLabel } from './workbench-labels.ts';
import { ModelAvatar, modelLabel } from '../ui/model-badge.tsx';

export function CallRelay({ calls, now, desktopBridge }: {
  calls: CallRecord[];
  now: number;
  desktopBridge?: EnsemDesktopBridge | undefined;
}) {
  const [error, setError] = useState('');
  if (!calls.length) return <p className="ensem-panel-empty">暂无该候选的调用记录。</p>;
  return <>
    <ol className="ensem-relay">
      {calls.map(call => {
        const attempt = call.attempts?.at(-1);
        const channel = attempt?.channel;
        const sessionId = call.sessionId;
        const elapsed = attempt ? (attempt.endedAt ?? now) - attempt.startedAt : call.durationMs;
        const diagnostic = call.attempts?.findLast(item => item.diagnostic)?.diagnostic;
        return <li key={call.id} data-outcome={attempt?.outcome}>
          <strong>{attempt?.actualModel ?? call.modelId}</strong>
          <small>{ROLE_LABELS[call.role]}{attempt?.reasoningEffort && ' · ' + attempt.reasoningEffort}</small>
          <span>{attempt ? CALL_LABELS[attempt.outcome] : call.verdict ?? '已记录'} · {timeLabel(elapsed)}</span>
          {attempt?.candidateHeadSha && <code title={attempt.candidateHeadSha}>{shortId(attempt.candidateHeadSha)}</code>}
          {attempt && attempt.extensions > 0 && <small>自动续期 {attempt.extensions} 次</small>}
          {attempt?.resumedSession && <small>沿用原会话</small>}
          {diagnostic && <details><summary>运行原因</summary><pre>{diagnostic}</pre></details>}
          {(channel === 'codex' || channel === 'claude') && desktopBridge && sessionId &&
            <button type="button" className="ensem-inline-link" onClick={() => {
              setError('');
              void desktopBridge.openSessionLink({ channel, sessionId }).then(result => {
                if (!result.ok) setError(result.message ?? '无法打开原生会话。');
              }).catch((failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)));
            }}>打开原生会话</button>}
        </li>;
      })}
    </ol>
    {error && <p role="alert">{error}</p>}
  </>;
}

export function ModelRatings({ rpc, req, reports, refresh }: {
  rpc: DesktopRpcClient;
  req: Requirement;
  reports: ModelReport[];
  refresh: () => Promise<void>;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const [score, setScore] = useState<QualityScoreValue>(4);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  async function save() {
    if (!editing || !reason.trim() || busy) return;
    setBusy(true);
    setMessage('');
    try {
      const saved = await rpc.call('requirement.rate', {
        projectId: req.projectId, requirementId: req.id, modelId: editing, score, reason: reason.trim(),
      });
      if (!saved) throw new Error('该模型没有绑定到此需求的调用。');
      setEditing(null);
      await refresh();
      setMessage('评分已保存。');
    } catch (failure) { setMessage(failure instanceof Error ? failure.message : String(failure)); }
    finally { setBusy(false); }
  }

  return (
    <section className="card" aria-label="模型耗时与评分">
      <header className="card-h row"><h2>模型耗时与评分</h2><span className="note">{reports.length} 个模型</span></header>
      {reports.length ? (
        <div className="tr th" style={{ gridTemplateColumns: 'minmax(0,1.4fr) 60px 80px 70px 60px 84px' }}>
          <span>模型</span><span>调用</span><span>耗时</span><span>费用</span><span>评分</span><span />
        </div>
      ) : <p className="empty">暂无评分依据。</p>}
      {reports.map(report => (
        <div className="tr" key={report.modelId} style={{ gridTemplateColumns: 'minmax(0,1.4fr) 60px 80px 70px 60px 84px' }}>
          <span className="who row" title={report.modelId}><ModelAvatar modelId={report.modelId} size={20} /><span className="truncate">{modelLabel(report.modelId)}</span></span>
          <span className="mono" style={{ fontSize: 12 }}>{report.calls}</span>
          <span className="mono" style={{ fontSize: 12 }}>{timeLabel(report.durationMs)}</span>
          <span className="mono" style={{ fontSize: 12 }}>{report.costUsd === undefined ? '—' : '$' + report.costUsd.toFixed(3)}</span>
          <span className="mono" style={{ fontSize: 12 }}>{report.finalScore === null ? '—' : report.finalScore.toFixed(1)}</span>
          <span style={{ textAlign: 'right' }}>{report.calls > 0 && <button type="button" className="link" style={{ background: 'none', border: 0 }}
            onClick={() => { setEditing(report.modelId); setScore(4); setReason(''); setMessage(''); }}>覆盖评分</button>}</span>
        </div>
      ))}
      {editing && <form className="card" style={{ margin: 12 }} onSubmit={e => { e.preventDefault(); void save(); }}>
        <header className="card-h row"><h2>{modelLabel(editing)} · 覆盖评分</h2></header>
        <div style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
          <label className="ensem-field">分数<select value={score} onChange={e => setScore(Number(e.target.value) as QualityScoreValue)}>
            {[1, 2, 3, 4, 5].map(value => <option value={value} key={value}>{value} / 5</option>)}
          </select></label>
          <label className="ensem-field">评分依据<input value={reason} maxLength={2000} onChange={e => setReason(e.target.value)} /></label>
        </div>
        <footer className="card-h row" style={{ borderBottom: 0, borderTop: '1px solid var(--line)' }}>
          <button className="btn primary plain sm" type="submit" disabled={busy || !reason.trim()}>{busy ? '保存中…' : '保存评分'}</button>
          <button className="btn sm" type="button" disabled={busy} onClick={() => setEditing(null)}>取消</button>
        </footer>
      </form>}
      {message && <p className="empty" role="status">{message}</p>}
    </section>
  );
}
