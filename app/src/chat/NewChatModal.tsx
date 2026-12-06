import { useEffect, useRef, useState } from 'react';
import { CallBudgetSchema, chatMembershipSettings, DEFAULT_CHAT_CALL_BUDGET, matchesChatMembershipSettings } from '@ensem/shared';
import type { ChatThread, RpcResult } from '@ensem/shared';
import { ModelEffortPicker } from '../projects/ModelEffortPicker.tsx';
import type { DesktopRpcClient } from '../rpc/browser-client.ts';
import { Icon } from '../ui/Icon.tsx';
import { ModelAvatar, modelLabel } from '../ui/model-badge.tsx';
import './chat-settings.css';

type Model = RpcResult<'models.status'>[number];

export function NewChatModal({ rpc, thread, onSaved, onCancel }: {
  rpc: DesktopRpcClient;
  thread?: ChatThread;
  onSaved: (thread: ChatThread) => void | Promise<void>;
  onCancel: () => void;
}) {
  const [models, setModels] = useState<Model[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [title, setTitle] = useState(thread?.title ?? '');
  const [participants, setParticipants] = useState<string[]>(thread?.participants ?? []);
  const [mainModel, setMainModel] = useState(thread?.mainModel ?? '');
  const [budget, setBudget] = useState(String(thread?.callBudget ?? DEFAULT_CHAT_CALL_BUDGET));
  const [strict, setStrict] = useState(thread?.strictNoToolsOnly ?? true);
  const [saving, setSaving] = useState(false);
  const initialSettings = useRef(thread && chatMembershipSettings(thread));
  const changedElsewhere = thread && initialSettings.current && !matchesChatMembershipSettings(thread, initialSettings.current);

  useEffect(() => {
    let active = true;
    void rpc.call('models.status', {}).then((entries) => {
      if (active) setModels(entries);
    }).catch((failure: unknown) => {
      if (active) setError(failure instanceof Error ? failure.message : String(failure));
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [rpc]);

  function toggleMember(id: string) {
    const next = participants.includes(id) ? participants.filter((member) => member !== id) : [...participants, id];
    setParticipants(next);
    if (!next.includes(mainModel)) setMainModel(next[0] ?? '');
  }

  async function save() {
    if (changedElsewhere) return;
    const callBudget = Number(budget);
    if (!participants.length || !participants.includes(mainModel) || !CallBudgetSchema.safeParse(callBudget).success) {
      setError('请选择成员与主控，并填写正整数预算。');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const settings = { participants, mainModel, callBudget, strictNoToolsOnly: strict };
      const result = thread
        ? await rpc.call('chats.updateMembers', { threadId: thread.id, ...settings, expectedSettings: initialSettings.current })
        : await rpc.call('chats.create', { ...settings, ...(title.trim() ? { title: title.trim() } : {}) });
      if (!result.ok) {
        setError(result.message);
        return;
      }
      await onSaved(result.thread);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSaving(false);
    }
  }

  const knownIds = new Set(models.map(entry => entry.profile.id));
  const rows = [
    ...models.map(({ profile, status, chatIsolation }) => ({
      id: profile.id,
      channel: profile.channel as string | undefined,
      up: status.up,
      capability: chatIsolation ? chatIsolation.chatSandboxCapability === 'strict-no-tools' ? '严格无工具' : '只读工具' : '未验证',
      readOnlyTools: chatIsolation?.chatSandboxCapability === 'read-only-tools',
      scope: chatIsolation?.readScopeLabel ?? '读取范围未验证',
    })),
    ...participants.filter(id => !knownIds.has(id)).map(id => ({
      id, channel: undefined, up: true, capability: '未验证', readOnlyTools: false, scope: '读取范围未验证',
    })),
  ];

  const form = (
    <div className={thread ? 'chat-settings-form embedded' : 'chat-settings-form'}>
      <section className="card chat-members" aria-label="群聊成员">
        <header className="card-h row">
          <h2>成员</h2>
          <span className="note">已选 {participants.length} 位</span>
          <span className="right row">{strict ? '仅显示严格无工具通道可选' : '允许只读工具通道'}</span>
        </header>
        {loading ? <p className="empty" role="status">正在读取模型…</p> : null}
        {!loading && !rows.length ? <p className="empty">暂无已启用模型，请先在模型池登记。</p> : null}
        <div className="chat-member-list">
          {rows.map(row => {
            const selected = participants.includes(row.id);
            const blocked = !selected && (!row.up || (strict && row.readOnlyTools));
            return (
              <label key={row.id} className={`chat-member row${selected ? ' on' : ''}${blocked ? ' blocked' : ''}`}>
                <input type="checkbox" aria-label={`选择 ${row.id}`} checked={selected} disabled={blocked}
                  onChange={() => toggleMember(row.id)} />
                <ModelAvatar modelId={row.id} size={26} dim={!row.up} />
                <span className="grow chat-member-name">
                  <b className="truncate" title={row.id}>{modelLabel(row.id)}</b>
                  <small className="mono truncate">{row.id}{row.channel ? ` · ${row.channel}` : ''}</small>
                </span>
                <span className={`badge${row.capability === '严格无工具' ? ' ok' : ''}`}>工具权限：{row.capability}</span>
                <span className="badge chat-scope">{row.scope}</span>
                {!row.up && <span className="badge warn">不可用</span>}
                {selected && row.id === mainModel && <span className="badge pk">主控</span>}
              </label>
            );
          })}
        </div>
      </section>

      <section className="card chat-config" aria-label="群聊设置">
        <header className="card-h row"><h2>群聊设置</h2></header>
        <div className="chat-config-body ensem-form-stack">
          {!thread && <label className="ensem-field">群聊名称（可选）
            <input value={title} placeholder="默认按首条消息命名" onChange={(event) => setTitle(event.target.value)} />
          </label>}
          <label className="switch-row row">
            <span className="grow">
              <b>仅严格无工具通道</b>
              <small>关闭后可选使用只读工具的通道，其读取范围可能超出群聊目录。</small>
            </span>
            <input type="checkbox" role="switch" aria-label="仅严格无工具通道" className="switch" checked={strict} onChange={(event) => setStrict(event.target.checked)} />
          </label>
          <div className="ensem-field"><span>主控</span><ModelEffortPicker label="主控" value={mainModel}
            profiles={models.map(entry => entry.profile).filter(profile => participants.includes(profile.id))}
            onChange={setMainModel} /></div>
          <label className="ensem-field">调用预算
            <input aria-label="调用预算" type="number" min="1" step="1" value={budget} onChange={(event) => setBudget(event.target.value)} />
          </label>
          {error && <p role="alert" className="error-line">{error}</p>}
          {changedElsewhere && <p role="alert" className="error-line">群聊设置已在其他窗口更新，请重新打开设置。</p>}
        </div>
        <footer className="chat-config-actions row">
          <button type="button" className="btn" onClick={onCancel} disabled={saving}>取消</button>
          <button type="button" className="btn primary plain" onClick={() => void save()}
            disabled={saving || loading || changedElsewhere}>{thread ? '保存设置' : '创建群聊'}</button>
        </footer>
      </section>
    </div>
  );

  if (thread) return form;
  return (
    <section className="body page-single chat-new" aria-label="新建群聊">
      <div className="col page-main">
        <header className="head row">
          <button type="button" className="iconbtn" aria-label="返回" onClick={onCancel}><Icon name="back" /></button>
          <h1>新建多 Agent 群聊</h1>
          <span className="meta">挑选成员与主控，群聊不绑定项目目录</span>
        </header>
        {form}
      </div>
    </section>
  );
}
