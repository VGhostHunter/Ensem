import { useCallback, useEffect, useRef, useState } from 'react';
import { RPC_METHOD_NOT_FOUND } from '@ensem/shared';
import type { Project, RpcResult, WorkbenchEvent } from '@ensem/shared';
import { WorkbenchDialog } from '../design/WorkbenchDialog.tsx';
import type { DesktopRpcClient } from '../rpc/browser-client.ts';
import type { InstalledEditor, EnsemDesktopBridge } from '../shell/desktop-api.ts';
import { RequestDialog } from './project-actions.tsx';
import { useProjectRead } from './project-read.ts';
import { ModelRatings } from './requirement-calls.tsx';
import { CALL_LABELS, elapsedLabel, phaseLabel, shortId } from './workbench-labels.ts';
import { evidenceFile, WorktreeEvidence } from './worktree-evidence.tsx';
import type { FileTarget } from './worktree-evidence.tsx';
import { ModelAvatar, modelLabel, shortSha } from '../ui/model-badge.tsx';
import { Icon } from '../ui/Icon.tsx';
import { Metric } from '../ui/workbench-metrics.tsx';
import { RequirementRelay } from './requirement-relay.tsx';

const WIDE = '(min-width: 1310px)';

function useWideWorkbench() {
  const [wide, setWide] = useState(() => globalThis.matchMedia?.(WIDE).matches ?? false);
  useEffect(() => {
    const media = globalThis.matchMedia?.(WIDE);
    if (!media) return;
    const update = () => setWide(media.matches);
    media.addEventListener('change', update);
    update();
    return () => media.removeEventListener('change', update);
  }, []);
  return wide;
}



function eventPayload(event: WorkbenchEvent) {
  return typeof event.payload === 'object' && event.payload !== null ? event.payload as Record<string, unknown> : {};
}

export function RequirementDetail({ project, requirementId, rpc, desktopBridge, editors, models, now, onBack }: {
  project: Project;
  requirementId: string;
  rpc: DesktopRpcClient;
  desktopBridge?: EnsemDesktopBridge | undefined;
  editors: readonly InstalledEditor[];
  models: RpcResult<'models.status'>;
  now: number;
  onBack: () => void;
}) {
  const [drawer, setDrawer] = useState(false);
  const [pinned, setPinned] = useState(true);
  const [interrupt, setInterrupt] = useState(false);
  const [notice, setNotice] = useState('');
  const [jump, setJump] = useState<{ target: FileTarget; sequence: number } | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const rail = useRef<HTMLElement>(null);
  const wide = useWideWorkbench();
  useEffect(() => { if (wide) setDrawer(false); }, [wide]);
  const load = useCallback(async () => {
    const input = { projectId: project.id, requirementId };
    const [records, report, evidence] = await Promise.all([
      rpc.call('requirements.calls', { requirementId }),
      rpc.call('reports.get', input),
      rpc.call('requirements.evidence', input).catch((failure: unknown) => {
        if (failure instanceof Error && 'code' in failure && failure.code === RPC_METHOD_NOT_FOUND) return null;
        throw failure;
      }),
    ]);
    if (!records.ok || records.requirement.projectId !== project.id || !report.ok) return null;
    return { requirement: records.requirement, calls: records.calls, report: report.entries[0]?.report, evidence };
  }, [rpc, project.id, requirementId]);
  const { data, error, refresh } = useProjectRead(rpc, project.id, load, requirementId);
  const requirement = data?.requirement;
  const hasRequirement = Boolean(requirement);
  useEffect(() => { if (hasRequirement) heading.current?.focus(); }, [hasRequirement]);

  if (!data || !requirement) return <section className="body page-single">
    <div className="col page-main">
      <header className="head row">
        <button type="button" className="iconbtn" aria-label="返回项目看板" onClick={onBack}><Icon name="back" /></button>
        <h1>需求详情</h1>
      </header>
      <div className="card" style={{ padding: '24px 20px', display: 'flex', flexDirection: 'column', gap: 12, alignItems: 'flex-start' }}>
        <p role="status" className="sec">{error || '正在读取需求，或此需求已不可用。'}</p>
        <div className="row" style={{ gap: 8 }}>
          <button type="button" className="btn" onClick={onBack}>返回项目看板</button>
          <button type="button" className="btn primary plain" onClick={() => void refresh()}>重新读取</button>
        </div>
      </div>
    </div>
  </section>;

  const { calls, report } = data;
  const evidence = data.evidence?.ok ? data.evidence : undefined;
  const candidate = evidence?.candidate;
  const renderBinding = requirement.phasePayload.candidateHeadSha ?? requirement.approvedCommit;
  const renderBase = requirement.phasePayload.candidateHeadSha ? requirement.phasePayload.candidateBaseSha : requirement.approvedBase;
  const currentCandidate = candidate && candidate.headSha === renderBinding && candidate.baseSha === renderBase ? candidate : null;
  const latest = report?.latestReview;
  const currentReview = latest?.candidateHeadSha && latest.candidateHeadSha === currentCandidate?.headSha &&
    latest.candidateBaseSha === currentCandidate.baseSha ? latest : null;
  const risks = evidence?.events.filter(event => event.type === 'diff.risk_signals' && currentCandidate &&
    eventPayload(event).candidateHeadSha === currentCandidate.headSha && eventPayload(event).candidateBaseSha === currentCandidate.baseSha)
    .flatMap(event => {
      const signals = eventPayload(event).signals;
      return Array.isArray(signals) ? signals.filter((row): row is { file: string; detail: string } =>
        typeof row?.file === 'string' && typeof row?.detail === 'string') : [];
    }) ?? [];
  const active = calls.flatMap(call => (call.attempts ?? []).map(attempt => ({ attempt, model: attempt.actualModel ?? call.modelId, role: call.role })))
    .findLast(({ attempt }) => attempt.outcome === 'running');
  const elapsed = active ? elapsedLabel(now - active.attempt.startedAt) : '—';
  const passed = currentReview?.acceptanceChecks.filter(check => check.met).length ?? 0;
  const changes = currentCandidate && !currentCandidate.unavailable && !currentCandidate.truncated
    ? currentCandidate.files.reduce((counts, file) => [counts[0]! + (file.added ?? 0), counts[1]! + (file.deleted ?? 0)], [0, 0])
    : null;
  const channel = calls.findLast(c => c.role === 'writer' && c.modelId === requirement.writerModel)?.attempts?.at(-1)?.channel ??
    models.find(entry => entry.profile.id === requirement.writerModel)?.profile.channel;

  function openEvidence(target?: FileTarget) {
    if (target) setJump(previous => ({ target, sequence: (previous?.sequence ?? 0) + 1 }));
    if (wide) {
      if (!pinned) setPinned(true);
      else if (!target) rail.current?.focus();
    } else {
      setDrawer(true);
    }
  }

  const panel = (onClose?: () => void) => <WorktreeEvidence rpc={rpc} requirement={requirement} calls={calls} editors={editors}
    evidence={evidence ? { ...evidence, candidate: currentCandidate } : undefined}
    desktopBridge={desktopBridge} writerChannel={channel} jump={jump} refresh={refresh}
    {...(onClose ? { onClose } : {})} />;

  return (
    <section className={`body detail-layout${wide && pinned ? ' with-worktree' : ''}`} aria-label={'需求 ' + requirement.title}>
      <div className="col detail-main">
        <div className="detail-primary">
          <header className="head row">
            <button type="button" className="iconbtn" aria-label="返回项目看板" onClick={onBack}><Icon name="back" /></button>
            <h1 ref={heading} tabIndex={-1} title={requirement.title}>{requirement.title}</h1>
            <span className={`live ${requirement.status === 'running' ? 'pk' : ''} row`}>
              <i className={`dot ${requirement.status === 'running' ? 'p' : requirement.status === 'blocked' ? 'a' : requirement.status === 'done' ? 'g' : 'w'}`} />
              {phaseLabel(requirement)}
            </span>
            <span className="meta mono" title={requirement.id}>{shortId(requirement.id)}</span>
            <div className="head-actions row">
              {requirement.status === 'running' && <button type="button" className="btn" onClick={() => setInterrupt(true)}>打断</button>}
              {(!wide || !pinned) && <button type="button" className="btn primary plain" onClick={() => openEvidence()}>工作树与差异</button>}
            </div>
          </header>

        {notice && <p className="outdated" role="status" style={{ margin: 0 }}>{notice}</p>}
        {(error || data.evidence?.ok === false) && (
          <p role="status" className="error-line" style={{ margin: 0 }}>
            {error || '候选状态已变更。'} <button type="button" className="link" style={{ background: 'none', border: 0 }} onClick={() => void refresh()}>重新读取</button>
          </p>
        )}

        <section className="card kpis" aria-label="需求运行指标">
          <Metric icon="clock" label={active?.role === 'reviewer' ? '本轮复核' : '本轮耗时'} value={elapsed} hot
            detail={active ? <span className="pink">进行中</span> : '暂无调用进行中'}
            trend={calls.flatMap(call => (call.attempts ?? []).map(attempt => (attempt.endedAt ?? now) - attempt.startedAt)).slice(-14)} />
          <Metric icon="pulse" label="调用" value={report?.totalCalls ?? calls.reduce((sum, call) => sum + (call.invocations ?? 1), 0)} unit="次"
            detail={report ? `${report.totalRounds} 轮${active?.attempt.extensions ? ` · 本轮续期 ${active.attempt.extensions} 次` : ''}` : '本需求实际调用'} />
          <Metric icon="layers" label="打回" value={report?.totalRejections ?? '—'} unit="次" detail="审阅与挑刺打回" />
          <Metric icon="code" label="改动" value={changes ? <><span className="mint">+{changes[0]}</span> <span className="removed">−{changes[1]}</span></> : '—'}
            detail={currentCandidate && !currentCandidate.unavailable ? `${currentCandidate.files.length}${currentCandidate.truncated ? '+' : ''} 个文件` : '等待候选提交'} />
        </section>

        <RequirementRelay requirement={requirement} calls={calls} candidate={currentCandidate} now={now} />

        <section className="card detail-evidence" aria-label="验收证据">
          <header className="card-h row">
            <Icon name="shield" className="muted" /><h2>验收证据</h2>
            <span className="right" title={currentCandidate?.headSha}>{passed} / {requirement.acceptance.length} 通过</span>
          </header>
          {latest && !currentReview && (
            <p className="empty" style={{ textAlign: 'left' }}>最近一次复核 · {modelLabel(latest.modelId)} · 候选 {shortSha(latest.candidateHeadSha)} · {latest.score} / 5（历史记录）</p>
          )}
          <div>
            {requirement.acceptance.map((criterion, index) => {
              const check = currentReview?.acceptanceChecks.find(entry => entry.criterionIndex === index);
              const target = check && currentCandidate && evidenceFile(check.evidence, currentCandidate);
              const detail = check?.evidence ?? (check ? '无附加说明' : '等待审阅给出核验证据');
              const row = <>
                <Icon name={check?.met === true ? 'checkc' : check ? 'warn' : 'clock'} size={17}
                  className={check?.met === true ? 'mint' : check ? 'amber' : 'pink'} />
                <span className="evidence-copy"><b>{criterion}</b><small>{detail}</small></span>
                <span className="evidence-status row">
                  <span className={`badge ${check?.met === true ? 'ok' : check ? 'warn' : 'pk'}`}>
                    {check?.met === true ? '检查通过' : check ? '未通过' : '待复核'}
                  </span>
                  {target && <Icon name="chev" size={13} />}
                </span>
              </>;
              const rowClass = check ? 'ev' : 'ev pend';
              return target
                ? <button key={index} type="button" className={`${rowClass} bare`}
                    title={`查看 ${target.path}${target.line ? ':' + target.line : ''}`} onClick={() => openEvidence(target)}>{row}</button>
                : <div key={index} className={rowClass}>{row}</div>;
            })}
          </div>
          {currentReview?.blockingIssues.length ? (
            <div style={{ padding: '4px 0' }}>
              {currentReview.blockingIssues.map((issue, index) => (
                <div className="ev" key={index}>
                  <span className="dot a" />
                  <div><b style={{ color: 'var(--amber)' }}>阻塞问题</b><small>{issue}</small></div>
                  <span className="badge warn">blocking</span>
                </div>
              ))}
            </div>
          ) : null}
          {risks.length > 0 && (
            <div style={{ padding: '10px 16px', borderTop: '1px solid var(--line)' }}>
              <div className="hint" style={{ marginBottom: 6 }}>Diff 风险提示</div>
              {risks.map((risk, index) => (
                <div key={index} className="row" style={{ gap: 8, fontSize: 12.5, padding: '3px 0' }}>
                  <code className="mono" style={{ fontSize: 11.5, color: 'var(--amber)' }}>{risk.file}</code>
                  <span className="sec">{risk.detail}</span>
                </div>
              ))}
            </div>
          )}
          {report?.nonBlockingNotes?.filter(note => currentCandidate && note.candidateHeadSha === currentCandidate.headSha &&
            note.candidateBaseSha === currentCandidate.baseSha).map((note, index) => (
            <div key={index} style={{ padding: '10px 16px', borderTop: '1px solid var(--line)' }}>
              <div className="hint" style={{ marginBottom: 6 }}>非阻塞建议 · {modelLabel(note.modelId)}</div>
              <ul style={{ paddingLeft: 16, fontSize: 12.5, color: 'var(--sec)', display: 'flex', flexDirection: 'column', gap: 4 }}>
                {note.notes.map((line, i) => <li key={i}>{line}</li>)}
              </ul>
            </div>
          ))}
          {active && <div className="livebox row">
            <ModelAvatar modelId={active.model} size={28} />
            <div className="grow">
              <b>{modelLabel(active.model)} {active.role === 'reviewer' ? '正在复核' : '正在执行'}</b>
              <small>{currentCandidate ? `候选 ${shortSha(currentCandidate.headSha)} · ` : ''}{CALL_LABELS[active.attempt.outcome]} {elapsed}</small>
            </div>
            <div className="typing" aria-hidden="true"><i /><i /><i /></div>
          </div>}
        </section>
        </div>

        <details className="card detail-notes">
          <summary className="row" style={{ cursor: 'pointer', padding: '13px 0', fontSize: 13, fontWeight: 600, listStyle: 'none' }}>
            需求说明
            <span className="note" style={{ marginLeft: 'auto' }}>展开 / 收起</span>
          </summary>
          <p style={{ fontSize: 12.5, lineHeight: 1.7, color: 'var(--sec)' }}>{requirement.detail}</p>
          {requirement.constraints?.length ? (
            <ul style={{ paddingLeft: 16, marginTop: 8, fontSize: 12.5, color: 'var(--sec)', display: 'flex', flexDirection: 'column', gap: 4 }}>
              {requirement.constraints.map((text, i) => <li key={i}>{text}</li>)}
            </ul>
          ) : null}
        </details>

        <ModelRatings rpc={rpc} req={requirement} reports={report?.byModel ?? []} refresh={refresh} />
      </div>

      {wide && pinned && <aside ref={rail} tabIndex={-1} aria-label="固定工作树侧栏" className="worktree-rail">
        {panel(() => { setPinned(false); heading.current?.focus(); })}
      </aside>}
      {!wide && drawer && <WorkbenchDialog title="Worktree" subtitle={shortId(requirement.id)} drawer onClose={() => setDrawer(false)}>
        {panel()}
      </WorkbenchDialog>}
      {interrupt && <RequestDialog project={project} rpc={rpc} action={{ kind: 'interrupt', requirement }}
        onClose={() => setInterrupt(false)} onDone={message => { setNotice(message); setInterrupt(false); void refresh(); }} />}
    </section>
  );
}
