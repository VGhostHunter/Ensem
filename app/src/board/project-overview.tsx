import { useCallback, useEffect, useState } from 'react';
import { DEFAULT_RENEWAL_POLICY, RPC_METHOD_NOT_FOUND } from '@ensem/shared';
import type { InboxItem, Project, ProjectActivityRange, RpcResult } from '@ensem/shared';
import { InboxCard } from '../chat/InboxCard.tsx';
import { WorkbenchDialog } from '../design/WorkbenchDialog.tsx';
import { modelStatusText } from '../projects/ModelConfig.tsx';
import type { DesktopRpcClient } from '../rpc/browser-client.ts';
import type { InstalledEditor, EnsemDesktopBridge } from '../shell/desktop-api.ts';
import { Icon } from '../ui/Icon.tsx';
import { ModelAvatar, modelLabel } from '../ui/model-badge.tsx';
import { BudgetCard, Metric } from '../ui/workbench-metrics.tsx';
import { DeliveryDecision, deliveryStatus, RequestDialog } from './project-actions.tsx';
import type { RequestAction } from './project-actions.tsx';
import { Heatmap } from './project-heatmap.tsx';
import { useProjectRead } from './project-read.ts';
import { RequirementTable, RunningQueue } from './project-requirements.tsx';
import { clockLabel, compactDuration, shortId } from './workbench-labels.ts';
import { WorktreeTools } from './WorktreeTools.tsx';

type Models = RpcResult<'models.status'>;

const ranges = [
  ['hour', '1h'], ['today', '今天'], ['week', '7 天'], ['month', '30 天'],
] as const;

const SUGGESTIONS: Partial<Record<InboxItem['reason'], [string, string]>> = {
  worktree_cleanup: ['建议：先保存工作树改动', '确认已备份后，再继续回收'],
  worktree_reset: ['建议：检查当前工作树', '先核对未提交改动，再选择下一步'],
  budget: ['建议：核对调用预算', '提高额度后可以继续调度'],
  writer_blocked: ['建议：检查写手阻塞原因', '可在决策中指派写手或提交现有草稿'],
  delivery_approval: ['建议：核对候选交付', '确认工作分支与目标分支后再批准'],
};

export function ProjectOverview({ project, rpc, editors, desktopBridge, models, now, onToggleRun,
  onOpenRequirement, onSettings, onOpenChat, focusedId, decisionRequest }: {
  project: Project;
  rpc: DesktopRpcClient;
  editors: readonly InstalledEditor[];
  desktopBridge?: EnsemDesktopBridge | undefined;
  models: Models;
  now: number;
  onToggleRun: (project: Project) => void;
  onOpenRequirement: (id: string) => void;
  onSettings: (section?: 'commands') => void;
  onOpenChat: (threadId: string) => void;
  focusedId?: string | undefined;
  decisionRequest?: number | undefined;
}) {
  const [action, setAction] = useState<RequestAction | null>(null);
  const [overlay, setOverlay] = useState<'decisions' | 'design' | 'plan' | null>(decisionRequest ? 'decisions' : null);
  const [notice, setNotice] = useState('');
  const [actionError, setActionError] = useState('');
  const [working, setWorking] = useState('');
  const [range, setRange] = useState<ProjectActivityRange>('today');
  useEffect(() => { if (decisionRequest) setOverlay('decisions'); }, [decisionRequest]);
  const load = useCallback(async () => {
    const input = { projectId: project.id };
    const [requirements, inbox, activity] = await Promise.all([
      rpc.call('requirements.list', input),
      rpc.call('inbox.list', input),
      rpc.call('projects.activity', range === 'today' ? input : { ...input, range }).catch((error: unknown) => {
        if (error instanceof Error && 'code' in error && error.code === RPC_METHOD_NOT_FOUND) return null;
        throw error;
      }),
    ]);
    return { requirements: requirements ?? [], items: inbox?.ok ? inbox.items : [], activity };
  }, [rpc, project.id, range]);
  const { data, error, refresh } = useProjectRead(rpc, project.id, load);
  useEffect(() => {
    const timer = window.setInterval(() => void refresh(), 60_000);
    return () => window.clearInterval(timer);
  }, [refresh]);
  const requirements = data?.requirements ?? [];
  const items = data?.items ?? [];
  const activity = data?.activity;
  const open = requirements.filter(req => req.status !== 'done');
  const done = requirements.filter(req => req.status === 'done');
  const merged = done.filter(req => req.merged);
  const queued = open.filter(req => req.status === 'pending').length;
  const pending = items.filter(item => item.status === 'pending').sort((a, b) => a.createdAt - b.createdAt);
  const approvals = items.filter(item => item.reason === 'delivery_approval' && item.status === 'answered' &&
    (item.answerKind === 'approve' || item.answer === true) && item.consumedAt === undefined);
  const origin = activity?.origin;
  const allowedStatus = models.filter(entry => project.allowedModels.includes(entry.profile.id));
  const timeout = (project.config.renewalPolicy ?? DEFAULT_RENEWAL_POLICY).initialSeconds;
  const priority = pending[0];
  const decisionReq = open.find(req => req.id === priority?.requirementId);
  const suggestion = priority ? SUGGESTIONS[priority.reason] : undefined;
  const callsTrend = activity?.bucketTimes.map((_, index) => activity.heatmap.reduce((sum, model) => sum + (model.counts[index] ?? 0), 0));

  async function requestDelivery() {
    setWorking('delivery');
    setActionError('');
    setNotice('');
    try {
      const result = await rpc.call('project.requestDeliveryApproval', { projectId: project.id }, 30_000);
      if (result.status === 'already_integrated') {
        setNotice('ensem/work 已全部合入目标分支，没有需要交付的改动。');
        await refresh();
        return;
      }
      if (result.status !== 'approval_requested') throw new Error(deliveryStatus(result.status));
      setNotice('交付审批已加入待你决策。');
      setOverlay('decisions');
      await refresh();
    } catch (failure) { setActionError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setWorking(''); }
  }

  async function resume() {
    setWorking('resume');
    setActionError('');
    setNotice('');
    try {
      const result = await rpc.call('project.resume', { projectId: project.id });
      if (!result.accepted) throw new Error('暂无法继续调度 · ' + result.result.status);
      setNotice('已请求继续调度。');
    } catch (failure) { setActionError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setWorking(''); }
  }

  function renderItem(item: InboxItem) {
    if (item.reason === 'delivery_approval') return <DeliveryDecision key={item.id} rpc={rpc}
      item={item} refresh={refresh} onMessage={setNotice} />;
    const req = requirements.find(r => r.id === item.requirementId);
    const channel = models.find(entry => entry.profile.id === req?.writerModel)?.profile.channel;
    const writerChoices = allowedStatus.map(entry => ({
      id: entry.profile.id, label: entry.profile.id + (entry.status.up ? '' : '（当前不可用）'),
    }));
    return <InboxCard key={item.id} rpc={rpc} item={item} refresh={refresh}
      writerChoices={writerChoices}
      onRecover={async action => {
        const result = await rpc.call('inbox.recover', { projectId: project.id, itemId: item.id, action });
        if (!result.ok) throw new Error(result.message);
        setNotice('已记录恢复方式，正在继续调度。');
        await rpc.call('project.resume', { projectId: project.id });
        await refresh();
      }}>
      {req && <>
        <button type="button" className="link" style={{ background: 'none', border: 0 }} onClick={() => onOpenRequirement(req.id)}>{req.title}</button>
        {!req.merged && <WorktreeTools projectId={project.id} requirement={req} writerChannel={channel}
          editors={editors} desktopBridge={desktopBridge} rpc={rpc} />}
      </>}
    </InboxCard>;
  }

  return (
    <section className="body board-layout" aria-label={'项目概览 ' + project.name}>
      <div className="col board-main">
        <header className="head row">
          <h1 title={project.name}>{project.name}</h1>
          <details className="project-menu">
            <summary className="live pk row" title="项目操作" aria-label="项目操作">
              <i className={`dot ${project.status === 'active' ? 'p' : 'w'}`} />
              {project.status === 'active' ? '调度运行中' : '调度已暂停'}
              <Icon name="updown" size={11} className="menu-caret" />
            </summary>
            <div className="card project-menu-content">
              <button type="button" className="bare" onClick={() => onToggleRun(project)}>
                {project.status === 'active' ? '暂停后台调度' : '设为活跃调度'}
              </button>
              {project.status === 'active' && <button type="button" className="bare" disabled={Boolean(working)}
                onClick={() => void resume()}>{working === 'resume' ? '正在继续…' : '继续调度'}</button>}
              <button type="button" className="bare" onClick={() => onSettings()}>项目设置</button>
              <WorktreeTools projectId={project.id} editors={editors} desktopBridge={desktopBridge} rpc={rpc} />
              {origin?.designSpec && <button type="button" className="bare" onClick={() => setOverlay('design')}>设计方案</button>}
              {origin?.implementationPlan && <button type="button" className="bare" onClick={() => setOverlay('plan')}>实施计划</button>}
              {origin && <button type="button" className="bare" onClick={() => onOpenChat(origin.threadId)}>孵化群聊 ↗</button>}
            </div>
          </details>
          <span className="meta" title={project.dir}>{requirements.length} 条需求 · {project.allowedModels.length} 位 Agent</span>
          <div className="head-actions row">
            <div className="seg time-range" role="group" aria-label="调度热度时间范围">
              {ranges.map(([value, label]) =>
                <button type="button" key={value} className={range === value ? 'on' : ''} aria-pressed={range === value}
                  disabled={value !== 'today' && !activity?.range}
                  title={value === 'today' ? '今天的调度热度' : !activity?.range ? '当前后台仅支持默认时间范围' : undefined}
                  onClick={() => setRange(value)}>{label}</button>
              )}
            </div>
            <button type="button" className="iconbtn compact-decisions" aria-label="查看决策" onClick={() => setOverlay('decisions')}>
              <Icon name="warn" />{priority && <i className="ping" />}
            </button>
            <button type="button" className="btn primary" onClick={() => setAction({ kind: 'new' })}>
              <Icon name="plus" size={14} />新需求 <span className="chip"><Icon name="arrow" size={12} /></span>
            </button>
          </div>
        </header>
        {(error || actionError) && <p role="alert" className="error-line">{error || actionError}</p>}
        {notice && <p role="status" className="outdated">{notice}</p>}
        {!data && !error && <p role="status" className="hint">正在读取项目…</p>}
        {data && <>
          <section className="card kpis" aria-label="运行指标">
            <Metric icon="pulse" label="今日调用" hot value={activity?.todayCalls ?? '—'} unit={`/ ${project.config.callBudget}`}
              detail={activity?.lastHourCalls === undefined ? '—' : <span className="pink">+{activity.lastHourCalls} 近一小时</span>}
              trend={callsTrend} />
            <Metric icon="clock" label="复核耗时 p95" value={compactDuration(activity?.reviewP95Ms)}
              detail={<span className="amber">首次检查 {timeout}s</span>} />
            <Metric icon="layers" label="在途需求" value={open.length - queued} detail={`${queued} 条排队`} />
            <Metric icon="branch" label="已合入" value={merged.length} unit="条"
              detail={<span className="mint">已交付 {merged.filter(req => req.delivered).length}{activity?.todayRejections !== undefined
                ? ` · 今日 ${activity.todayRejections} 次打回` : ''}</span>} />
          </section>
          {activity && <Heatmap key={activity.range ?? 'legacy'} activity={activity} modelIds={project.allowedModels}
            models={allowedStatus} now={now} open={onOpenRequirement} />}
          <RequirementTable items={requirements} projectName={project.name} now={now} open={onOpenRequirement}
            interrupt={requirement => setAction({ kind: 'interrupt', requirement })} focusedId={focusedId} />
        </>}
      </div>

      <aside className="col board-rail" aria-label="待决策与运行概况">
        <section className="card alert">
          <div className="ah row">
            <Icon name="warn" size={16} />
            {decisionReq ? `${shortId(decisionReq.id)} 待你决策` : '待你决策'}
            <span className="since">{priority ? `${clockLabel(priority.createdAt)} 起` : '全部已读'}</span>
          </div>
          {priority ? <p className="decision-copy">{priority.text}</p>
            : <p>{approvals.length ? '已批准的交付可继续处理。' : '目前没有待处理事项。'}</p>}
          {(suggestion || approvals.length > 0) && <div className="suggest row">
            <Icon name="spark" size={16} />
            <div>
              <b>{suggestion?.[0] ?? '有交付审批可以重试'}</b>
              <small>{suggestion?.[1] ?? `${approvals.length} 项已批准但未合入`}</small>
            </div>
          </div>}
          <div className="btnrow row">
            <button type="button" className="btn primary" onClick={() => setOverlay('decisions')}>
              查看决策 <span className="chip"><Icon name="arrow" size={12} /></span>
            </button>
            {decisionReq && !decisionReq.merged && <WorktreeTools projectId={project.id} requirement={decisionReq}
              editors={editors} desktopBridge={desktopBridge} rpc={rpc} variant="decision" allowCopy={false} />}
          </div>
        </section>
        <RunningQueue items={requirements} timeoutSec={timeout} now={now} open={onOpenRequirement} />
        <BudgetCard title="项目预算" used={activity?.budgetUsed} limit={project.config.callBudget}
          recent={activity?.lastHourCalls} onSettings={() => onSettings('commands')} />
        <section className="card deliver row">
          <Icon name="branch" className="pink" size={17} />
          <div className="grow">
            <b className="mono">ensem/work → 目标分支</b>
            <small>{merged.length} 项已合入 · 交付需你审批</small>
          </div>
          <button type="button" className="btn sm" aria-label="申请交付到目标分支"
            disabled={Boolean(working)} onClick={() => void requestDelivery()}>
            {working === 'delivery' ? '准备中…' : '申请交付'} <Icon name="arrow" size={12} />
          </button>
        </section>
      </aside>
      {overlay === 'decisions' && <WorkbenchDialog title="待你决策" drawer onClose={() => setOverlay(null)}>
        <div className="ensem-form-stack">
          {notice && <p role="status" className="ensem-notice">{notice}</p>}
          {[...pending, ...approvals].map(renderItem)}
          {!pending.length && !approvals.length && <p className="empty card">暂无待决策，Agent 遇到需要你拍板的事项会出现在这里。</p>}
          {allowedStatus.length > 0 && <section className="card">
            <header className="card-h row"><h2>模型状态</h2><span className="note">{allowedStatus.length} 个许可模型</span></header>
            <div className="drawer-list">{allowedStatus.map(entry => <div key={entry.profile.id} className="q-row row">
              <ModelAvatar modelId={entry.profile.id} size={24} dim={!entry.status.up} />
              <span className="grow truncate" title={entry.profile.id}>{modelLabel(entry.profile.id)}</span>
              <span className={entry.status.up ? 'mint' : 'amber'}>{modelStatusText(entry, now)}</span>
            </div>)}</div>
          </section>}
        </div>
      </WorkbenchDialog>}
      {origin && (overlay === 'design' || overlay === 'plan') && <WorkbenchDialog
        title={overlay === 'design' ? '设计方案' : '实施计划'} onClose={() => setOverlay(null)}
        subtitle={(overlay === 'design' ? origin.designPath : origin.planPath) ?? project.name}>
        <pre className="ensem-artifact-text">{overlay === 'design' ? origin.designSpec : origin.implementationPlan}</pre>
      </WorkbenchDialog>}
      {action && <RequestDialog project={project} rpc={rpc} action={action} onClose={() => setAction(null)}
        onDone={message => { setNotice(message); setAction(null); void refresh(); }} />}
    </section>
  );
}
