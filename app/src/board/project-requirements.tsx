import { useLayoutEffect, useRef, useState } from 'react';
import type { Requirement } from '@ensem/shared';
import { Icon } from '../ui/Icon.tsx';
import { ModelAvatar, modelLabel } from '../ui/model-badge.tsx';
import { elapsedLabel, phaseLabel, shortId } from './workbench-labels.ts';

export function currentOwner(req: Requirement) {
  if (req.status === 'blocked') return 'system';
  if (req.phase === 'reviewing') return req.phasePayload.reviewerModel ?? req.writerModel;
  if (req.phase === 'critic') return req.phasePayload.pendingCriticObjections?.critic ?? req.phasePayload.attemptedCritics?.at(-1) ?? req.writerModel;
  if (req.phase === 'gating' || req.phase === 'escape_check' || req.phase === 'publishing') return 'system';
  return req.writerModel;
}

const SEGMENT: Record<Requirement['phase'], number> = {
  writing: 1, gating: 2, reviewing: 3, critic: 4, publishing: 5, escape_check: 2,
  awaiting_user: 3, blocked: 3, done: 5,
};

function phaseTone(req: Requirement) {
  if (req.status === 'done') return 'g';
  if (req.status === 'blocked' || req.phase === 'awaiting_user') return 'a';
  if (req.status === 'pending') return '';
  return req.phase === 'writing' ? 'w' : 'p';
}

export function RequirementTable({ projectName, items, now, open, interrupt, focusedId }: {
  projectName: string;
  items: readonly Requirement[];
  now: number;
  focusedId?: string | undefined;
  open: (id: string) => void;
  interrupt: (requirement: Requirement) => void;
}) {
  const [layout, setLayout] = useState<'list' | 'board'>('list');
  const [scope, setScope] = useState<'all' | 'open' | 'done'>('all');
  const focusTarget = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (focusedId) focusTarget.current?.focus();
  }, [focusedId]);
  const active = items.filter(req => req.status === 'running' || req.status === 'blocked');
  const queued = items.filter(req => req.status === 'pending');
  const done = items.filter(req => req.status === 'done');
  const ordered = [...active, ...queued, ...done];
  const shown = scope === 'open' ? [...active, ...queued] : scope === 'done' ? done : ordered;
  const highlight = focusedId ?? active[0]?.id;

  function title(req: Requirement) {
    return <button type="button" className="req-title bare" title={req.title}
      ref={req.id === focusedId ? focusTarget : undefined} onClick={() => open(req.id)}>{req.title}</button>;
  }

  function stage(req: Requirement) {
    const role = phaseTone(req);
    const step = req.status === 'pending' ? 0 : SEGMENT[req.phase];
    return <span className={`stg row tone-${role}`}>
      <span className="track" aria-hidden="true">
        {Array.from({ length: 5 }, (_, index) => {
          const cls = req.merged ? 'm' : index === step - 1 ? role : index < step - 1 ? 'd' : '';
          return <i key={index} className={cls} />;
        })}
      </span>
      <i className={`dot ${role}`} />
      <span>{phaseLabel(req)}{req.status === 'pending' ? ` #${queued.indexOf(req) + 1}` : ''}</span>
    </span>;
  }

  function row(req: Requirement) {
    const owner = currentOwner(req);
    return <div className={`tr ${highlight === req.id ? 'hl' : ''}`} key={req.id}>
      <span className="id" title={req.id}>{shortId(req.id)}</span>
      <span className="ttl">{title(req)}</span>
      <span className="who row">
        {owner ? <><ModelAvatar modelId={owner} size={20} /><span title={owner}>{modelLabel(owner)}</span></> : '—'}
      </span>
      {stage(req)}
      <span className="req-tree" title={req.delivered ? '已交付到目标分支'
        : req.writerSessionId && !req.merged ? '实际路径以需求详情的登记记录为准' : undefined}>
        {req.merged ? 'ensem/work' : req.writerSessionId && req.status !== 'pending' ? shortId(req.id).toLowerCase() : '—'}
      </span>
      <span className="tm">
        {req.claimedAt ? elapsedLabel(now - req.claimedAt) : '—'}
        {req.status === 'running' && <button type="button" className="req-interrupt bare link"
          aria-label={`打断 ${req.title}`} onClick={() => interrupt(req)}>打断</button>}
      </span>
    </div>;
  }

  return (
    <section className="card tbl" aria-label={`${projectName} 需求`}>
      <header className="card-h row">
        <Icon name="list" className="muted" /><h2>{projectName} 需求</h2>
        <div className="right row">
          <select className="req-filter" aria-label="筛选需求" value={scope}
            onChange={event => setScope(event.target.value as typeof scope)}>
            <option value="all">{active.length} 在途 · {queued.length} 排队 · {done.filter(req => req.merged).length} 已合并</option>
            <option value="open">进行中 {active.length + queued.length}</option>
            <option value="done">已完成 {done.length}</option>
          </select>
          <div className="seg table-switch" role="group" aria-label="需求视图">
            <button type="button" className={layout === 'list' ? 'on' : ''} aria-pressed={layout === 'list'} onClick={() => setLayout('list')}>列表</button>
            <button type="button" className={layout === 'board' ? 'on' : ''} aria-pressed={layout === 'board'} onClick={() => setLayout('board')}>看板</button>
          </div>
        </div>
      </header>
      {layout === 'list' ? (
        <>
          <div className="tr th" aria-hidden="true">
            <span>需求</span><span>标题</span><span>当前负责</span><span>阶段</span><span className="req-tree">工作树</span><span className="tm">耗时</span>
          </div>
          <div className="req-rows">
            {shown.length ? shown.map(row) : <p className="empty">暂无需求。</p>}
          </div>
        </>
      ) : <div className="req-lanes">
        {([['在途', active], ['排队', queued], ['已完成', done]] as const).map(([label, group]) => (
          <div key={label}>
            <h3>{label} <span>{group.length}</span></h3>
            {!group.some(req => shown.includes(req)) && <p className="lane-empty">暂无{label}需求</p>}
            {group.filter(req => shown.includes(req)).map(req => (
              <article key={req.id} className="req-lane-card">
                <span className="muted mono">{shortId(req.id)}</span>{title(req)}{stage(req)}
                {req.status === 'running' && <button type="button" className="bare link" onClick={() => interrupt(req)}>打断</button>}
              </article>
            ))}
          </div>
        ))}
      </div>}
    </section>
  );
}

export function RunningQueue({ items, timeoutSec, now, open }: {
  items: readonly Requirement[]; timeoutSec: number; now: number; open: (id: string) => void;
}) {
  const visible = items.filter(req => req.status !== 'done');
  const activeCount = visible.filter(req => req.status === 'running').length;
  return (
    <section className="card" aria-label="在途任务">
      <header className="card-h row"><Icon name="clock" className="muted" /><h2>在途任务</h2>
        <span className="right">{activeCount} 进行 · 首次检查 {timeoutSec}s</span></header>
      <div className="q">
        {visible.length ? visible.slice(0, 5).map(req => {
          const elapsed = req.claimedAt ? now - req.claimedAt : undefined;
          const owner = currentOwner(req);
          const meter = req.status === 'blocked' ? 100 : req.status === 'running' ? SEGMENT[req.phase] * 20 : 0;
          return <button type="button" key={req.id} className="q-row row bare" onClick={() => open(req.id)}>
            <ModelAvatar modelId={owner ?? 'system'} size={24} />
            <span className="nm grow"><span title={req.title}>{req.title}</span>
              <small>{owner ? `${modelLabel(owner)} · ` : ''}{phaseLabel(req)}</small>
            </span>
            <span className="bar" aria-hidden="true"><i className={phaseTone(req)} style={{ width: `${meter}%` }} /></span>
            <span className="tm">{req.status === 'blocked' ? '暂停' : elapsedLabel(elapsed)}</span>
          </button>;
        }) : <p className="empty">暂无在途任务。</p>}
      </div>
    </section>
  );
}
