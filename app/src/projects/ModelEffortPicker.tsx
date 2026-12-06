import { modelScopeFor } from '@ensem/shared';
import type { ModelProfile } from '@ensem/shared';

export const EFFORT_LABEL = { low: '低', medium: '中', high: '高', xhigh: '极高' } as const;

function groupOf(profile: ModelProfile) {
  return JSON.stringify([modelScopeFor(profile.channel, profile.model), profile.provider ?? '']);
}

export function ModelEffortPicker({ label, profiles, value, onChange }: {
  label: string;
  profiles: readonly ModelProfile[];
  value: string;
  onChange: (id: string) => void;
}) {
  const selected = profiles.find(profile => profile.id === value);
  const group = selected ? groupOf(selected) : '';
  const groups = new Map<string, ModelProfile[]>();
  for (const profile of profiles) {
    const key = groupOf(profile);
    const members = groups.get(key) ?? [];
    members.push(profile);
    groups.set(key, members);
  }
  const efforts = groups.get(group) ?? [];
  return (
    <div className="ensem-model-picker" role="group" aria-label={label + '模型与推理档位'}>
      <select aria-label={label} aria-invalid={Boolean(value && !selected)} value={efforts[0]?.id ?? ''}
        onChange={e => onChange(e.target.value)}>
        {!selected && <option value="">{value ? value + '（不可选）' : '选择模型'}</option>}
        {[...groups].map(([key, items]) => {
          const item = items[0]!;
          return <option key={key} value={item.id}>
            {modelScopeFor(item.channel, item.model).model} · {item.provider ?? item.channel}
          </option>;
        })}
      </select>
      <select aria-label={label + '推理档位'} value={selected?.id ?? ''} disabled={!selected || efforts.length < 2}
        onChange={e => onChange(e.target.value)}>
        {!selected && <option value="">档位</option>}
        {efforts.map(profile => <option key={profile.id} value={profile.id}>
          {profile.reasoningEffort ? EFFORT_LABEL[profile.reasoningEffort] :
            profile.model !== modelScopeFor(profile.channel, profile.model).model ? profile.model.split('-').at(-1) : '默认'}
          {efforts.filter(item => item.reasoningEffort === profile.reasoningEffort && item.model === profile.model).length > 1 &&
            ' · ' + profile.id}
        </option>)}
      </select>
    </div>
  );
}
