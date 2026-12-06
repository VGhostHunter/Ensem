import type { ComponentProps, ReactNode } from 'react';
import { Icon } from './Icon.tsx';

export function Metric({ icon, label, value, unit, detail, trend, hot }: {
  icon: ComponentProps<typeof Icon>['name'];
  label: string;
  value: ReactNode;
  unit?: ReactNode;
  detail: ReactNode;
  trend?: readonly number[] | undefined;
  hot?: boolean;
}) {
  const max = Math.max(1, ...(trend ?? []));
  return (
    <div className={hot ? 'kpi hot' : 'kpi'}>
      <div className="lab row"><Icon name={icon} size={14} />{label}</div>
      <div className="val"><span>{value}</span>{unit && <small>{unit}</small>}</div>
      <div className="foot row">
        <span>{detail}</span>
        {trend?.some(Boolean) && <div className="spark" aria-hidden="true">
          {trend.slice(-14).map((count, index, bars) => (
            <i key={index} className={index >= bars.length - 3 && count > 0 ? hot ? 'pk' : 'b' : ''}
              style={{ height: 3 + Math.round(17 * count / max) }} />
          ))}
        </div>}
      </div>
    </div>
  );
}

export function BudgetCard({ title, used, limit, recent = 0, chat = false, onSettings }: {
  title: string; used?: number | null | undefined; limit: number; recent?: number | undefined; chat?: boolean; onSettings?: () => void;
}) {
  const cells = Math.min(limit, 60);
  const usedBlocks = Math.min(cells, Math.round((used ?? 0) / Math.max(1, limit) * cells));
  const oldBlocks = Math.max(0, Math.round(((used ?? 0) - recent) / Math.max(1, limit) * cells));
  return (
    <section className="card budget" aria-label={title} tabIndex={-1}>
      <div className="bh row">
        <Icon name="coins" size={14} /> <h2>{title}</h2>
        {onSettings ? <button type="button" className="bare link r" onClick={onSettings} title="设置预算">上限 {limit} 次</button>
          : <span className="r">上限 {limit} 次</span>}
      </div>
      <div className="bv">{used ?? '—'}<small>次{chat ? ' · 群聊独立计费' : ''}</small></div>
      <div className="blocks" role="img" aria-label={used == null ? `上限 ${limit} 次` : `已用 ${used} / ${limit}`}>
        {Array.from({ length: cells }, (_, index) => (
          <i key={index} className={index < oldBlocks && index < usedBlocks ? 's' : index < usedBlocks ? 'c' : ''} />
        ))}
      </div>
      {!chat && <div className="bleg row">
        <span><i className="used" />已用</span><span><i className="recent" />近一小时</span><span><i className="available" />剩余</span>
      </div>}
    </section>
  );
}
