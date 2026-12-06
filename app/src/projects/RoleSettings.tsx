import { AGENT_ROLES, canonicalModelIdentity } from '@ensem/shared';
import type { AgentRole, ModelProfile, ProjectRoleModels, RoleModelPolicy } from '@ensem/shared';
import { ModelEffortPicker } from './ModelEffortPicker.tsx';

const LABELS = {
  main: ['主控', '需求分工与关键决策'],
  writer: ['写手', '实现变更与检查'],
  reviewer: ['审阅员', '核验实现与验收依据'],
  critic: ['挑刺', '复查高风险需求'],
  discussant: ['讨论成员', '参与项目方案讨论'],
} as const;
const EMPTY_POLICY: RoleModelPolicy = { primary: [], backups: [] };

export function RoleSettings({ configured, mainModel, profiles, onMain, onChange }: {
  configured: ProjectRoleModels;
  mainModel: string;
  profiles: readonly ModelProfile[];
  onMain: (id: string) => void;
  onChange: (role: AgentRole, policy: RoleModelPolicy) => void;
}) {
  return (
    <section className="ensem-settings-section">
      <h2>角色与模型</h2>
      <p className="ensem-muted-copy">主候选均不可用时，按备用顺序接手。</p>
      <p className="ensem-role-hint">同一候选提交的写手与审阅员使用不同的底层模型。</p>
      <div className="ensem-role-grid">
        {AGENT_ROLES.map(role => {
          const [label, help] = LABELS[role];
          const policy = configured[role] ?? EMPTY_POLICY;
          const preferred = role === 'main' ? [mainModel] : policy.primary;
          const allIds = [...preferred, ...policy.backups];
          const usedByWriter = [...(configured.writer?.primary ?? []), ...(configured.writer?.backups ?? [])];
          const writerIdentities = new Set(profiles.filter(item => usedByWriter.includes(item.id)).map(canonicalModelIdentity));
          return <article className="ensem-panel ensem-role-card" key={role} aria-label={label}>
            <header><span aria-hidden="true">{label[0]}</span><div><h3>{label}</h3><small>{help}</small></div></header>
            {(['primary', 'backups'] as const).map(group => {
              const isBackup = group === 'backups';
              const entries = isBackup ? policy.backups : preferred;
              const addable = profiles.find(profile => !allIds.includes(profile.id));
              return <div className="ensem-role-group" key={group}>
                <div className="ensem-section-heading">
                  <strong>{isBackup ? '备用顺序' : '主候选'}</strong>
                  {(role !== 'main' || isBackup) && addable && <button type="button" className="ensem-inline-link"
                    onClick={() => onChange(role, { ...policy, [group]: [...entries, addable.id] })}>
                    {isBackup ? '＋ 添加备用' : '＋ 添加候选'}
                  </button>}
                </div>
                {!entries.length && <div className="ensem-role-empty">{isBackup ?
                  role === 'main' ? '沿用项目可用模型顺序' : '尚未设置备用' : '由主 Agent 从许可模型中分派'}</div>}
                {entries.map((id, index) => {
                  const others = allIds.filter(other => other !== id);
                  const name = label + (isBackup ? '备用 ' : '主候选 ') + (index + 1);
                  const selected = profiles.find(profile => profile.id === id);
                  const sameModel = selected && (role === 'reviewer' || role === 'critic') &&
                    writerIdentities.has(canonicalModelIdentity(selected));
                  const setEntry = (value: string) => {
                    if (role === 'main' && !isBackup) onMain(value);
                    else onChange(role, { ...policy, [group]: entries.map((item, i) => i === index ? value : item) });
                  };
                  const move = (delta: number) => {
                    const next = [...entries];
                    [next[index], next[index + delta]] = [next[index + delta]!, next[index]!];
                    onChange(role, { ...policy, [group]: next });
                  };
                  return <div key={index} className="ensem-role-entry">
                    <div className="ensem-role-row">
                      {isBackup && <span>{index + 1}</span>}
                      <ModelEffortPicker label={name} profiles={profiles.filter(item => !others.includes(item.id))}
                        value={id} onChange={setEntry} />
                      {isBackup && <>
                        <button type="button" aria-label={'上移' + name} disabled={index === 0} onClick={() => move(-1)}>↑</button>
                        <button type="button" aria-label={'下移' + name} disabled={index + 1 === entries.length} onClick={() => move(1)}>↓</button>
                      </>}
                      {(role !== 'main' || isBackup) && <button type="button" aria-label={'移除' + name}
                        onClick={() => onChange(role, { ...policy, [group]: entries.filter((_, i) => i !== index) })}>×</button>}
                    </div>
                    {sameModel && <small className="ensem-amber">与写手同源，审阅此模型编写的候选时会跳过。</small>}
                  </div>;
                })}
              </div>;
            })}
          </article>;
        })}
      </div>
    </section>
  );
}
