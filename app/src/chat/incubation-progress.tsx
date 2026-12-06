import type { IncubationRecord } from '@ensem/shared';
import { Icon } from '../ui/Icon.tsx';
import { clockLabel } from '../board/workbench-labels.ts';

const stageNames: Record<IncubationRecord['stage'], string> = {
  designing: '编写设计方案',
  awaiting_design_approval: '等待设计审批',
  planning: '编写实施计划',
  committing: '保存方案',
  splitting: '拆分需求',
  completed: '孵化完成',
  failed: '孵化失败',
};

const reviewedStages: Partial<Record<IncubationRecord['stage'], string>> = {
  designing: '群友复核设计方案',
  planning: '群友复核实施计划',
};

export function incubationStatus(record: IncubationRecord): string {
  const review = record.activity === 'peer_review' ? reviewedStages[record.stage] : undefined;
  return review ?? stageNames[record.stage];
}

const steps = ['设计方案', '设计审批', '实施计划', '拆分需求'];
const currentStep: Record<Exclude<IncubationRecord['stage'], 'failed'>, number> = {
  designing: 0, awaiting_design_approval: 1, planning: 2, committing: 2, splitting: 3, completed: 4,
};

export function IncubationProgress({ record }: { record: IncubationRecord }) {
  const step = record.stage === 'failed' ? -1 : currentStep[record.stage];
  return (
    <>
      <p role="status" className="sr-only">{incubationStatus(record)}</p>
      {step >= 0 && (
        <ol className="ensem-convert-steps" aria-label="孵化阶段">
          {steps.map((label, index) => (
            <li
              key={label}
              aria-current={index === step ? 'step' : undefined}
              data-complete={index < step || undefined}
            >{label}</li>
          ))}
        </ol>
      )}
    </>
  );
}

export function IncubationTimeline({ record, memberCount }: { record: IncubationRecord; memberCount: number }) {
  const progress = record.stage === 'completed' ? 4 : record.stage === 'failed' ? -1
    : record.stage === 'designing' ? 1 : record.stage === 'awaiting_design_approval' ? 2 : 3;
  const timeline = [
    ['收敛讨论', `${memberCount} 位成员`],
    [record.designVersion > 0 ? `更新设计到 v${record.designVersion}` : '编写设计方案', '主 Agent 草拟并发给群友复核'],
    ['你确认当前版本', progress === 2 ? '等待中 · 讨论暂停' : '锁定已批准的设计'],
    ['生成实施计划', record.stage === 'splitting' ? '正在拆分需求' : '拆分为项目需求'],
  ];
  return <>
    <header className="card-h row"><Icon name="branch" className="muted" /><h2>孵化进度</h2>
      <span className="right">{progress < 0 ? '孵化失败' : `${progress} / 4`}</span>
      <span className="sr-only">孵化进度：{incubationStatus(record)}</span>
    </header>
    {progress >= 0 && <ol className="steps" aria-label="孵化阶段">
      {timeline.map(([title, detail], index) => {
        const done = index < progress;
        const current = index === progress;
        return <li className={`step${done ? ' done' : current ? ' now' : ''}`} key={title} aria-current={current ? 'step' : undefined}>
          <span className="k">{done && <Icon name="check" size={11} />}</span>
          <span>{title}<small>{detail}</small></span>
          <span className="st">{index === 0 ? clockLabel(record.createdAt)
            : index === 1 && progress === 2 ? clockLabel(record.updatedAt) : current && index === 2 ? '等你'
              : current ? '进行中' : done ? '完成' : '未开始'}</span>
        </li>;
      })}
    </ol>}
  </>;
}
