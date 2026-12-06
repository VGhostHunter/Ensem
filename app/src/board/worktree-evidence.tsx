import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CallRecord, Requirement, RpcResult } from '@ensem/shared';
import type { DesktopRpcClient } from '../rpc/browser-client.ts';
import type { InstalledEditor, EnsemDesktopBridge } from '../shell/desktop-api.ts';
import { CALL_LABELS, shortId } from './workbench-labels.ts';
import { Icon } from '../ui/Icon.tsx';
import { modelLabel, shortSha } from '../ui/model-badge.tsx';
import { WorktreeTools } from './WorktreeTools.tsx';

export type Evidence = Extract<RpcResult<'requirements.evidence'>, { ok: true }>;
export type Candidate = NonNullable<Evidence['candidate']>;
type Patch = Extract<RpcResult<'requirements.diff'>, { ok: true }>;
export interface FileTarget { path: string; line?: number | undefined; }

export function evidenceFile(text: string, candidate: Candidate): FileTarget | null {
  for (const { path } of candidate.files) {
    const index = text.indexOf(path);
    if (index < 0 || (index > 0 && !/[\s`'“"(（]/.test(text[index - 1]!))) continue;
    const after = text.slice(index + path.length);
    const line = /^(?::|#L)(\d+)/.exec(after)?.[1];
    if (line === undefined && after && !/^[\s`'",，。)）:]/.test(after)) continue;
    return { path, ...(line ? { line: Number(line) } : {}) };
  }
  return null;
}

export function diffLines(patch: string) {
  let before = 0;
  let after = 0;
  let inHunk = false;
  return patch.replace(/\n$/, '').split('\n').map(text => {
    if (text.startsWith('diff --git ')) {
      inHunk = false;
      return { text, kind: 'meta' as const };
    }
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (header) {
      before = Number(header[1]);
      after = Number(header[2]);
      inHunk = true;
      return { text, kind: 'hunk' as const };
    }
    if (!inHunk) return { text, kind: 'meta' as const };
    switch (text[0]) {
      case '+': return { text, kind: 'add' as const, after: after++ };
      case '-': return { text, kind: 'remove' as const, before: before++ };
      case ' ':
      case undefined: return { text, kind: 'context' as const, before: before++, after: after++ };
      default: return { text, kind: 'meta' as const };
    }
  });
}

function CandidatePatch({ rpc, req, revision, target, focusRequest }: {
  rpc: DesktopRpcClient;
  req: Requirement;
  revision: Candidate;
  target: FileTarget;
  focusRequest: number;
}) {
  const [data, setData] = useState<Patch | null>(null);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const panel = useRef<HTMLDivElement>(null);
  const targetRow = useRef<HTMLDivElement>(null);
  const { baseSha, headSha } = revision;
  useEffect(() => {
    let disposed = false;
    setError('');
    setData(null);
    void rpc.call('requirements.diff', {
      projectId: req.projectId, requirementId: req.id, baseSha, headSha, path: target.path,
    }).then(result => {
      if (disposed) return;
      if (result.ok && result.baseSha === baseSha && result.headSha === headSha && result.path === target.path) {
        setData(result);
      } else {
        setError(!result.ok && result.reason === 'candidate_changed'
          ? '候选已更新，请重新选择文件。' : '此候选文件的 Diff 暂不可读。');
      }
    }).catch((err: unknown) => {
      if (!disposed) setError(err instanceof Error ? err.message : String(err));
    });
    return () => { disposed = true; };
  }, [rpc, req.projectId, req.id, baseSha, headSha, target.path, reload]);
  useLayoutEffect(() => {
    if (!data || !focusRequest) return;
    const row = targetRow.current;
    const container = panel.current;
    if (row && container) container.scrollTop = row.offsetTop - container.clientHeight / 3;
    container?.focus({ preventScroll: true });
  }, [data, focusRequest, target.line]);

  if (error) return <p role="alert" className="error-line" style={{ margin: 12 }}>{error} <button type="button" className="link" style={{ background: 'none', border: 0 }}
    onClick={() => setReload(value => value + 1)}>重试读取</button></p>;
  if (!data) return <p role="status" className="empty">正在读取候选 Diff…</p>;
  const patchRows = diffLines(data.patch);
  const firstHunk = patchRows.findIndex(row => row.kind === 'hunk');
  const rows = firstHunk < 0 ? patchRows : patchRows.slice(firstHunk);
  return (
    <section className="patch-view">
      {data.truncated && <p className="empty" style={{ textAlign: 'left' }}>仅显示此文件 Diff 的前 24 万字符。</p>}
      <div className="code" ref={panel} tabIndex={0} role="region" aria-label={'候选差异 ' + target.path}>
        {rows.map((row, index) => row.kind === 'hunk' ? (
          <div key={index} className="hunk">{row.text}</div>
        ) : row.kind === 'meta' ? (
          <div key={index} className="ln" style={{ color: 'var(--muted)' }}>
            <span /><span /><span /><span>{row.text}</span>
          </div>
        ) : (
          <div key={index} className={`ln ${row.kind === 'add' ? 'add' : row.kind === 'remove' ? 'del' : ''}`}
            data-highlight={target.line !== undefined && row.after === target.line}
            ref={target.line !== undefined && row.after === target.line ? targetRow : undefined}
            style={target.line !== undefined && row.after === target.line ? { background: '#4d62f522', boxShadow: 'inset 2px 0 0 var(--p4)' } : undefined}>
            <span aria-hidden="true">{row.before ?? ''}</span>
            <span aria-hidden="true">{row.after ?? ''}</span>
            <span aria-hidden="true">{row.kind === 'add' ? '+' : row.kind === 'remove' ? '−' : ''}</span>
            <span>{row.text.slice(1).split(/('(?:[^'\\]|\\.)*'|\b(?:const|return|export|function|async|await|if|else|type|import|from|let|throw|new)\b)/g).map((part, partIndex) => (
              partIndex % 2 === 0 ? part : <span key={partIndex} className={part.startsWith("'") ? 'str' : 'kw'}>{part}</span>
            ))}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

export function WorktreeEvidence({ rpc, requirement, evidence, calls, editors, desktopBridge, writerChannel,
  jump, refresh, onClose }: {
  rpc: DesktopRpcClient;
  requirement: Requirement;
  evidence: Evidence | undefined;
  calls: CallRecord[];
  editors: readonly InstalledEditor[];
  desktopBridge?: EnsemDesktopBridge | undefined;
  writerChannel?: Parameters<typeof WorktreeTools>[0]['writerChannel'];
  jump: { target: FileTarget; sequence: number } | null;
  refresh: () => Promise<void>;
  onClose?: () => void;
}) {
  const [tab, setTab] = useState<'diff' | 'revision' | 'log'>('diff');
  const [file, setFile] = useState<FileTarget | null>(jump?.target ?? null);
  const [focus, setFocus] = useState(jump?.sequence ?? 0);
  const candidate = evidence?.candidate;
  const matched = candidate?.files.find(item => item.path === file?.path);
  const target = matched && file ? file : (candidate?.files[0] ? { path: candidate.files[0].path } : null);
  useEffect(() => {
    if (jump) { setTab('diff'); setFile(jump.target); setFocus(jump.sequence); }
  }, [jump]);

  return (
    <section className="card wt" aria-label="工作树与候选检查">
      {onClose && <header className="card-h row wt-heading">
        <Icon name="folder" className="muted" /><h2>Worktree</h2><span className="cnt">{shortId(requirement.id)}</span>
        <span className="right row"><Icon name="pin" size={13} />已固定</span>
        <button type="button" className="bare muted row" aria-label="关闭工作树侧栏" onClick={onClose}><Icon name="x" size={14} /></button>
      </header>}
      <div className="wt-path">
        <div className="pl row">
          <Icon name="folder" size={13} className="muted" />
          <span className="wt-truncate grow" title={evidence?.checkout?.path}>
            {evidence?.checkout ? '…/' + evidence.checkout.path.split('/').filter(Boolean).slice(-3).join('/') : '无已登记的工作树'}
          </span>
          {evidence?.checkout && <span className="r">{evidence.checkout.state === 'draft' ? '有未提交改动'
            : evidence.checkout.state === 'unverified' ? '待核验' : '已登记'}</span>}
        </div>
        <div className="pl row">
          <Icon name="branch" size={13} className="muted" />
          <span className="wt-truncate grow" title={evidence?.checkout?.branch}>{evidence?.checkout?.branch ?? '—'}</span>
          {candidate && <span className="r mono" title={candidate.headSha}>候选 {shortSha(candidate.headSha)}</span>}
        </div>
        {(evidence?.checkout || !evidence) && <WorktreeTools projectId={requirement.projectId} requirement={requirement}
          editors={editors} desktopBridge={desktopBridge} rpc={rpc} variant="evidence" />}
      </div>
      <div className="tabs row" role="group" aria-label="候选证据视图">
        {([['diff', '变更', candidate?.files.length], ['revision', '候选提交', undefined],
          ['log', '执行记录', (evidence?.events.length ?? 0) + calls.reduce((sum, call) => sum + (call.attempts?.length ?? 0), 0)]] as const)
          .map(([key, label, count]) => (
            <button type="button" key={key} aria-pressed={tab === key} className={tab === key ? 'on' : ''}
              onClick={() => setTab(key)}>{label}{count ? <span className="cnt">{count}</span> : null}</button>
          ))}
      </div>
      {tab === 'diff' && !candidate && <div className="wt-content"><p className="empty">尚无可核对的候选差异。</p></div>}
      {tab === 'diff' && candidate && <>
        {candidate.unavailable && <p className="empty">Git 中已无法读取此候选。</p>}
        {!candidate.unavailable && !candidate.files.length && <p className="empty">候选没有文件差异。</p>}
        {candidate.files.length > 0 && (
          <div className="files">
            {candidate.files.map(item => (
              <button key={item.path} type="button" className={`file row ${target?.path === item.path ? 'on' : ''}`}
                aria-current={target?.path === item.path}
                onClick={() => { setFile({ path: item.path }); setFocus(0); }}>
                <Icon name="file" size={13} /><span title={item.path} className="wt-truncate">{item.path}</span>
                {item.added === null ? <small style={{ marginLeft: 'auto', color: 'var(--muted)' }}>二进制</small>
                  : <small style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}><span className="ad" style={{ margin: 0 }}>+{item.added}</span><span className="rm">−{item.deleted}</span></small>}
              </button>
            ))}
          </div>
        )}
        <div className="wt-content">
          {target && <CandidatePatch key={candidate.baseSha + candidate.headSha + target.path} rpc={rpc}
            req={requirement} revision={candidate} target={target} focusRequest={focus} />}
        </div>
      </>}
      {tab === 'revision' && (
        <div className="wt-content wt-revision">
          {candidate ? <>
            <div className="wt-meta-block">
              <span className="hint">候选基线</span>
              <code className="mono" style={{ fontSize: 12, wordBreak: 'break-all' }}>{candidate.baseSha}</code>
            </div>
            <div className="wt-meta-block">
              <span className="hint">候选提交</span>
              <code className="mono" style={{ fontSize: 12, wordBreak: 'break-all' }}>{candidate.headSha}</code>
            </div>
            <div className="hint">候选提交需通过项目检查和审阅。</div>
          </> : <p className="empty">尚无可核对的候选。</p>}
          <div>
            <button type="button" className="btn sm" onClick={() => void refresh()}>刷新工作树证据</button>
          </div>
        </div>
      )}
      {tab === 'log' && (
        <div className="wt-log">
          {evidence?.events.length || calls.length ? <>
            {calls.flatMap(call => (call.attempts ?? []).map(attempt => (
              <div className="ev" key={attempt.id}>
                <span className={`dot ${attempt.outcome === 'running' ? 'p' : attempt.outcome === 'succeeded' ? 'g' : 'a'}`} />
                <div>
                  <b>{modelLabel(attempt.actualModel ?? call.modelId)} · {CALL_LABELS[attempt.outcome]}</b>
                  <small>{new Date(attempt.startedAt).toLocaleString()} · 续期 {attempt.extensions} 次 · {shortSha(attempt.candidateHeadSha)}</small>
                  {attempt.diagnostic && <pre style={{ whiteSpace: 'pre-wrap', fontSize: 11, color: 'var(--muted)', marginTop: 6 }}>{attempt.diagnostic}</pre>}
                </div>
                <span className="badge">{call.role}</span>
              </div>
            )))}
            {evidence?.events.toReversed().map(event => {
              const payload = event.payload !== undefined && event.payload !== null
                && (typeof event.payload !== 'object' || Object.keys(event.payload as Record<string, unknown>).length > 0)
                ? JSON.stringify(event.payload, null, 2) : null;
              if (!payload) {
                return (
                  <div key={event.id} className="ev">
                    <span className="dot" />
                    <div>
                      <b className="mono" style={{ fontSize: 12.5 }}>{event.type}</b>
                      <small>{new Date(event.createdAt).toLocaleTimeString()}</small>
                    </div>
                    <span className="badge">事件</span>
                  </div>
                );
              }
              return (
                <details key={event.id} className="wt-event">
                  <summary className="ev">
                    <span className="dot" />
                    <div>
                      <b className="mono" style={{ fontSize: 12.5 }}>{event.type}</b>
                      <small>{new Date(event.createdAt).toLocaleTimeString()}</small>
                    </div>
                    <span className="badge">详情</span>
                  </summary>
                  <pre className="wt-event-payload">{payload}</pre>
                </details>
              );
            })}
          </> : <p className="empty">暂无执行记录。</p>}
        </div>
      )}
      <footer className="wt-foot row">
        <Icon name="lock" size={13} />
        <span className="grow">只读预览{candidate ? ' · 候选版本' : ''}</span>
        {evidence?.checkout && <WorktreeTools projectId={requirement.projectId} requirement={requirement} writerChannel={writerChannel}
          editors={editors} desktopBridge={desktopBridge} rpc={rpc} variant="session" />}
      </footer>
    </section>
  );
}
