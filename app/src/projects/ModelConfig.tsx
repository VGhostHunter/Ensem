import { useState } from 'react';
import { ALL_CHANNELS, modelScopeFor } from '@ensem/shared';
import type { DiscoveredModel, ModelProfile, ModelScope, ReasoningEffort, RpcResult } from '@ensem/shared';
import type { DesktopRpcClient } from '../rpc/browser-client.ts';
import { EFFORT_LABEL } from './ModelEffortPicker.tsx';

const CHANNEL_NAMES = { agy: 'Antigravity', claude: 'Claude', codex: 'Codex', dsh: 'DeepSeek' };
type Models = RpcResult<'models.status'>;

function formatResetTarget(targetMs: number, now: number) {
  const target = new Date(targetMs);
  const current = new Date(now);
  const sameDay =
    target.getFullYear() === current.getFullYear() &&
    target.getMonth() === current.getMonth() &&
    target.getDate() === current.getDate();
  const hhmm = target.toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  if (sameDay) return hhmm;
  const mmdd = target.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
  return `${mmdd} ${hhmm}`;
}

export function modelStatusText(entry: Models[number], now: number) {
  if (entry.status.up) return '可用';
  if (entry.status.reason === 'not_logged_in') return '缺凭据';
  if (entry.status.reason === 'model_unavailable') return '模型未登记';
  if (entry.status.reason === 'not_installed') return '未安装';
  if (entry.status.reason === 'usage_limit') {
    const resetTarget = entry.status.resetAt ?? entry.status.untilMs;
    if (resetTarget !== undefined && resetTarget > now) {
      return `额度用尽，预计 ${formatResetTarget(resetTarget, now)} 重置`;
    }
    return resetTarget !== undefined ? '额度已重置' : '额度用尽';
  }
  const seconds = entry.status.untilMs === undefined
    ? entry.cooldownRemainingSec ?? 0
    : Math.max(0, Math.ceil((entry.status.untilMs - now) / 1000));
  return seconds > 0 ? `请求过快，${seconds} 秒后重试` : '可重试';
}

function matchesNative(profile: ModelProfile, model: DiscoveredModel, effort?: ReasoningEffort) {
  return profile.channel === model.channel && profile.provider === model.provider &&
    modelScopeFor(profile.channel, profile.model).model === modelScopeFor(model.channel, model.model).model &&
    profile.reasoningEffort === effort;
}

function asProfile(model: DiscoveredModel, effort?: ReasoningEffort): ModelProfile {
  const { channel, provider } = model;
  const slug = modelScopeFor(channel, model.model).model;
  const id = [channel, provider, slug, effort].filter(Boolean).join(':');
  return {
    id, channel, model: slug, ...(provider ? { provider } : {}), ...(effort ? { reasoningEffort: effort } : {}),
    strengths: [],
    costTier: 2, speedTier: 2,
  };
}

export function ModelConfig({ rpc, models, scopes, onToggleScope, reload, now }: {
  rpc: DesktopRpcClient;
  models: Models;
  scopes: readonly ModelScope[];
  onToggleScope: (scope: ModelScope) => void;
  reload: () => Promise<void>;
  now: number;
}) {
  const [catalog, setCatalog] = useState<RpcResult<'models.discover'> | null>(null);
  const [enable, setEnable] = useState<Record<string, ModelProfile>>({});
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState('');

  async function discover() {
    setBusy('discover');
    setMessage('');
    try { setCatalog(await rpc.call('models.discover', { force: true }, 60_000)); }
    catch (error) { setMessage(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(''); }
  }

  async function saveProfiles() {
    setBusy('save');
    setMessage('');
    try {
      const result = await rpc.call('models.saveProfiles', { profiles: Object.values(enable), mode: 'enable' });
      if (!result.ok) throw new Error(result.message);
      setEnable({});
      await reload();
      setMessage('已启用所选模型档案。');
    } catch (error) { setMessage(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(''); }
  }

  async function probe() {
    setBusy('probe');
    setMessage('');
    try { await rpc.call('models.status', { probe: true }, 60_000); await reload(); }
    catch (error) { setMessage(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(''); }
  }

  return (
    <section className="ensem-settings-section">
      <div className="ensem-section-heading">
        <h2>许可模型</h2>
        <button className="ensem-btn ensem-btn-ghost" type="button" disabled={Boolean(busy)} onClick={() => void probe()}>
          {busy === 'probe' ? '检查中…' : '检查通道状态'}
        </button>
      </div>
      <p className="ensem-muted-copy">按通道和模型版本授权。启用同版本的多个档案后，主 Agent 可以按任务选择档位。</p>
      {ALL_CHANNELS.map(channel => {
        const groups = new Map<string, Models>();
        for (const entry of models.filter(entry => entry.profile.channel === channel)) {
          const slug = modelScopeFor(channel, entry.profile.model).model;
          groups.set(slug, [...(groups.get(slug) ?? []), entry]);
        }
        return groups.size > 0 && <fieldset className="ensem-panel ensem-model-channel" key={channel}>
          <legend>{CHANNEL_NAMES[channel]}</legend>
          {[...groups].map(([model, entries]) => (
            <label key={model} className="ensem-permission-row">
              <input type="checkbox" checked={scopes.some(scope => scope.channel === channel && scope.model === model)}
                onChange={() => onToggleScope({ channel, model })} aria-label={channel + ' ' + model} />
              <span>{model}<small>{entries.map(({ profile }) =>
                profile.reasoningEffort ? EFFORT_LABEL[profile.reasoningEffort] : '默认').join(' / ')}</small></span>
              <span className="ensem-permission-status">{[...new Set(entries.map(entry => modelStatusText(entry, now)))].join(' · ')}</span>
            </label>
          ))}
        </fieldset>;
      })}
      <section className="ensem-panel ensem-host-models">
        <div className="ensem-section-heading">
          <h3>本机模型库</h3>
          <button className="ensem-btn ensem-btn-ghost" type="button" disabled={Boolean(busy)} onClick={() => void discover()}>
            {busy === 'discover' ? '发现中…' : '发现本机模型'}
          </button>
        </div>
        {catalog && catalog.channels.map(channel => (
          <details key={channel.channel} className="ensem-model-discovery" open={channel.models.length > 0 || undefined}>
            <summary>{CHANNEL_NAMES[channel.channel]} · {channel.models.length ? channel.models.length + ' 个模型' :
              ({ ok: '无模型', not_installed: '未安装', not_logged_in: '未登录', error: '发现失败' } as const)[channel.status]}</summary>
            {channel.models.map(model => (
              <div className="ensem-discovered-row" key={JSON.stringify([model.model, model.provider])}>
                <span>{model.displayName}{model.provider ? ' · ' + model.provider : ''}</span>
                <div className="ensem-actions">
                  {(model.supportedEfforts.length ? model.supportedEfforts : [undefined]).map(effort => {
                    const profile = asProfile(model, effort);
                    const enabled = models.some(entry => entry.profile.id === profile.id || matchesNative(entry.profile, model, effort));
                    return <label key={profile.id} className="ensem-checkbox">
                      <input type="checkbox" checked={enabled || Boolean(enable[profile.id])} disabled={enabled || Boolean(busy)}
                        onChange={event => setEnable(previous => {
                          const next = { ...previous };
                          if (event.target.checked) next[profile.id] = profile;
                          else delete next[profile.id];
                          return next;
                        })} />
                      {effort ? EFFORT_LABEL[effort] : '默认'}
                    </label>;
                  })}
                </div>
              </div>
            ))}
          </details>
        ))}
        {catalog && <button className="ensem-btn ensem-btn-primary" type="button"
          disabled={Boolean(busy) || !Object.keys(enable).length} onClick={() => void saveProfiles()}>启用所选档案</button>}
        {message && <p role="status">{message}</p>}
      </section>
    </section>
  );
}
