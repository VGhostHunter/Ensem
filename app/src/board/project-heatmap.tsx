import { useState } from 'react';
import type { ProjectActivityRange, RpcResult } from '@ensem/shared';
import { Icon } from '../ui/Icon.tsx';
import { ModelAvatar, modelLabel } from '../ui/model-badge.tsx';
import { modelStatusText } from '../projects/ModelConfig.tsx';
import { CALL_LABELS, clockLabel, shortId } from './workbench-labels.ts';

type Activity = NonNullable<RpcResult<'projects.activity'>>;
type Models = RpcResult<'models.status'>;

const RANGE_LABELS: Record<ProjectActivityRange, string> = {
  hour: '每格 10 分钟', today: '每格 30 分钟', week: '每格 1 天', month: '每格 1 天',
};
const HALF_HOUR = 30 * 60_000;

export function Heatmap({ activity, modelIds, models, now, open }: {
  activity: Activity; modelIds: readonly string[]; models: Models; now: number; open: (id: string) => void;
}) {
  const { bucketTimes, heatmap, handoff } = activity;
  const range = activity.range ?? 'today';
  const [hover, setHover] = useState<{ model: string; time: number } | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const bin = new Map(heatmap.map(row => [row.modelId, row.counts]));
  const ids = [...new Set([...modelIds, ...bin.keys()])];
  const times = [...bucketTimes];
  const nowColumn = bucketTimes.findLastIndex(time => time <= now);
  const nowFraction = nowColumn < 0 ? 0 : Math.min(1, (now - bucketTimes[nowColumn]!) / HALF_HOUR);
  if (range === 'today' && times.length) {
    const last = times.at(-1)!;
    times.push(...Array.from({ length: Math.max(0, 24 - times.length) }, (_, index) => last + HALF_HOUR * (index + 1)));
  }
  const handoffAt = handoff?.at;
  const handoffColumn = handoffAt == null ? -1 : bucketTimes.findLastIndex(time => time <= handoffAt);
  const handoffTime = bucketTimes[handoffColumn];
  const selected = hover ?? (!dismissed && handoff && handoffTime !== undefined ? { model: handoff.to, time: handoffTime } : null);
  const selectedColumn = selected ? times.indexOf(selected.time) : -1;
  const selectedCount = selected ? bin.get(selected.model)?.[selectedColumn] ?? 0 : 0;
  const selectedHandoff = selected?.model === handoff?.to && selectedColumn === handoffColumn ? handoff : null;
  const dateLabels = range === 'week' || range === 'month';
  const tickEvery = range === 'today' ? 4 : range === 'month' ? 5 : 1;
  const label = (time: number) => dateLabels
    ? new Date(time).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' }) : clockLabel(time);

  return (
    <section className="card heat" aria-label="Agent 调度热度">
      <header className="card-h row">
        <Icon name="pulse" className="muted" />
        <h2>Agent 调度热度</h2>
        <span className="note">{ids.length} 个模型 · {RANGE_LABELS[range]}</span>
        <div className="right row heat-legend" aria-hidden="true">
          <span className="legend row">空闲
            {[0, 1, 2, 4, 5].map(n => <i key={n} className={`hcell h${n}`} />)} 满载
          </span>
          {range === 'today' && <span className="legend row"><i className="cell f" />未来</span>}
        </div>
      </header>
      {ids.length && times.length ? (
        <div className="heat-body" style={{
          '--heat-columns': times.length, '--heat-now': (nowColumn + nowFraction) / times.length,
          '--now-fraction': nowFraction,
        } as React.CSSProperties}
          onKeyDown={event => { if (event.key === 'Escape') { setHover(null); setDismissed(true); } }}>
          {range === 'today' && nowColumn >= 0 && <i className="nowline" aria-hidden="true" />}
          <div className="heat-grid">
            {ids.map(id => {
              const model = models.find(entry => entry.profile.id === id);
              const cooldownUntil = model && !model.status.up ? model.status.untilMs ?? 0 : 0;
              return <div className="hrow" key={id}>
                <span className={`hlabel row ${selected?.model === id ? 'on' : ''}`} title={model?.profile.id ?? id}>
                  <ModelAvatar modelId={id} size={18} /><span>{modelLabel(id).replace(/^Claude /, '')}</span>
                </span>
                <div className="hcells">
                  {times.map((time, index) => {
                    const future = index >= bucketTimes.length;
                    const count = bin.get(id)?.[index] ?? 0;
                    const atHandoff = index === handoffColumn && id === handoff?.to;
                    const highlight = selected?.model === id && selected.time === time;
                    const cooling = cooldownUntil > now && range === 'today' && time < cooldownUntil && time + HALF_HOUR > now;
                    const tooltip = `${modelLabel(id)} · ${label(time)} · ${future ? '未来' : count + ' 次调用'}${cooling && model ? ' · ' + modelStatusText(model, now) : ''}`;
                    const className = `cell hcell h${Math.min(5, Math.ceil(count / 2))}${future ? ' f' : ''}${cooling ? ' cool' : ''}${highlight ? ' sel' : ''}`;
                    return atHandoff ? <button type="button" key={time} className={className}
                      aria-label={`查看 ${shortId(handoff.requirementId)} 接力记录 · ${tooltip}`}
                      onFocus={() => setHover({ model: id, time })} onBlur={() => setHover(null)}
                      onMouseEnter={() => setHover({ model: id, time })} onMouseLeave={() => setHover(null)}
                      onClick={() => open(handoff.requirementId)} />
                      : <span key={time} className={className} title={tooltip}
                        onMouseEnter={() => { if (!future) setHover({ model: id, time }); }} onMouseLeave={() => setHover(null)}>
                        {cooling && index === nowColumn && (
                          <span className="heat-cooldown">
                            {model?.status.up === false && model.status.reason === 'usage_limit'
                              ? `预计 ${clockLabel(cooldownUntil)} 重置`
                              : `冷却至 ${clockLabel(cooldownUntil)}`}
                          </span>
                        )}
                      </span>;
                  })}
                </div>
              </div>;
            })}
            <div className="hrow hclock" aria-hidden="true">
              <span />
              <div className="hcells">
                {times.map((time, index) => (
                  <span key={time} className="htick">
                    {index === nowColumn && range === 'today' ? <span className="nowpill">{clockLabel(now)}</span>
                      : index % tickEvery === 0 && Math.abs(index - nowColumn) > (range === 'today' ? 1 : -1) ? label(time) : ''}
                  </span>
                ))}
              </div>
            </div>
          </div>
          {selected && selectedColumn >= 0 && (
            <div className="tip" data-side={selectedColumn >= times.length * .68 ? 'left' : 'right'} aria-hidden="true">
              <div className="t1 row"><span>{modelLabel(selected.model)} · {label(selectedHandoff?.at ?? selected.time)}</span>
                {selectedHandoff && <span className="r">接手复核</span>}</div>
              <div className="big">{selectedCount}<small>次调用</small></div>
              <div className="bars">{Array.from({ length: 8 }, (_, index) => <i key={index} className={index < selectedCount ? '' : 'o'} />)}</div>
              {selectedHandoff && <div className="t3">{shortId(selectedHandoff.requirementId)} · {modelLabel(selectedHandoff.from)}{CALL_LABELS[selectedHandoff.reason]}后换手</div>}
            </div>
          )}
        </div>
      ) : <p className="empty">此时段没有项目调用。</p>}
      {handoff && handoffTime === undefined && <footer className="heat-fallback row">
        <button type="button" className="bare link" onClick={() => open(handoff.requirementId)}>
          {modelLabel(handoff.to)} 接手 · 查看接力记录 <Icon name="arrow" size={12} />
        </button>
      </footer>}
    </section>
  );
}
