import { useState } from 'react';
import {
  AGENT_ROLES, CallBudgetSchema, DEFAULT_RENEWAL_POLICY, inModelScopes, MAX_CALL_BUDGET, modelScopeFor, projectSettingsKey, RenewalPolicySchema,
} from '@ensem/shared';
import type { AgentRole, ModelScope, Project, RoleModelPolicy, RpcResult } from '@ensem/shared';
import type { DesktopRpcClient } from '../rpc/browser-client.ts';
import { ModelConfig } from './ModelConfig.tsx';
import { RoleSettings } from './RoleSettings.tsx';
import { Icon } from '../ui/Icon.tsx';
import './project-settings.css';

const tabs = [['roles', '角色与模型'], ['models', '许可模型'], ['commands', '命令与预算']] as const;
type SettingsTab = (typeof tabs)[number][0];
type Models = RpcResult<'models.status'>;
type ProjectSettingsState = ReturnType<typeof settingsFrom>;

function settingsFrom(project: Project) {
  const renewal = project.config.renewalPolicy ?? DEFAULT_RENEWAL_POLICY;
  return {
    setupCommand: project.config.setupCommand ?? '',
    checkCommand: project.config.checkCommand ?? '',
    baseBranch: project.config.baseBranch ?? 'main',
    callBudget: String(project.config.callBudget),
    initialSeconds: String(renewal.initialSeconds),
    extensionSeconds: String(renewal.extensionSeconds),
    maxSeconds: String(renewal.maxSeconds),
    strictCritic: project.config.strictCritic ?? false,
    mainModel: project.mainModel,
    roleModels: project.config.roleModels ?? {},
    modelScopes: project.config.modelScopes,
  };
}

export function ProjectSettings({ project, projects, rpc, models, now, reloadModels, onSelectProject, onBack, onSave, initialTab = 'roles' }: {
  project: Project;
  projects: readonly Project[];
  rpc: DesktopRpcClient;
  models: Models;
  now: number;
  reloadModels: () => Promise<void>;
  onSelectProject: (projectId: string) => void;
  onBack: () => void;
  initialTab?: SettingsTab;
  onSave: (project: Project) => void;
}) {
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const [base, setBase] = useState(project);
  const [draft, setDraft] = useState(() => settingsFrom(project));
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const [failed, setFailed] = useState(false);
  const dirty = JSON.stringify(draft) !== JSON.stringify(settingsFrom(base));
  const changedElsewhere = projectSettingsKey(project) !== projectSettingsKey(base);
  const profiles = models.map(({ profile }) => profile);
  const legacyProfiles = profiles.filter(profile => base.allowedModels.includes(profile.id));
  const scopes = draft.modelScopes ?? [...new Map(legacyProfiles.map(profile => {
    const scope = modelScopeFor(profile.channel, profile.model);
    return [JSON.stringify(scope), scope];
  })).values()];
  const permittedProfiles = draft.modelScopes
    ? profiles.filter(profile => inModelScopes(profile.channel, profile.model, draft.modelScopes!))
    : legacyProfiles;

  function set<F extends keyof ProjectSettingsState>(field: F, value: ProjectSettingsState[F]) {
    setDraft(current => ({ ...current, [field]: value }));
    setMessage('');
  }

  function onToggleScope(scope: ModelScope) {
    const exact = (item: ModelScope) => item.channel === scope.channel && item.model === scope.model;
    set('modelScopes', scopes.some(exact) ? scopes.filter(item => !exact(item)) : [...scopes, scope]);
  }

  function setRole(role: AgentRole, policy: RoleModelPolicy) {
    const next = { ...draft.roleModels };
    if (policy.primary.length || policy.backups.length) next[role] = policy;
    else delete next[role];
    set('roleModels', next);
  }

  function reset() {
    setBase(project);
    setDraft(settingsFrom(project));
    setMessage('');
    setFailed(false);
  }

  async function save() {
    const renewal = RenewalPolicySchema.safeParse({
      initialSeconds: Number(draft.initialSeconds), extensionSeconds: Number(draft.extensionSeconds),
      maxSeconds: Number(draft.maxSeconds),
    });
    const callBudget = Number(draft.callBudget);
    const permitted = new Set(permittedProfiles.map(profile => profile.id));
    const roleIds = AGENT_ROLES.flatMap(role => {
      const policy = draft.roleModels[role];
      return policy ? [...policy.primary, ...policy.backups] : [];
    });
    setFailed(true);
    if (!CallBudgetSchema.safeParse(callBudget).success) return setMessage(`调用预算须为 1 至 ${MAX_CALL_BUDGET} 的整数。`);
    if (!renewal.success) return setMessage('审阅时限须为正整数，总时限不得小于首次检查时限。');
    if (!permitted.has(draft.mainModel) || roleIds.some(id => !permitted.has(id))) {
      return setMessage('请为主控和所有候选选择项目已许可的档案。');
    }
    setSaving(true);
    setMessage('');
    try {
      const result = await rpc.call('project.updateConfig', {
        projectId: project.id,
        expectedSettings: projectSettingsKey(base),
        patch: {
          mainModel: draft.mainModel, roleModels: draft.roleModels,
          ...(draft.modelScopes ? { modelScopes: draft.modelScopes } : {}),
          setupCommand: draft.setupCommand, checkCommand: draft.checkCommand,
          baseBranch: draft.baseBranch.trim() || 'main',
          callBudget, renewalPolicy: renewal.data, strictCritic: draft.strictCritic,
        },
      });
      if (!result.ok) throw new Error(result.message);
      setBase(result.project);
      setDraft(settingsFrom(result.project));
      onSave(result.project);
      setFailed(false);
      setMessage('项目设置已保存。');
    } catch (error) { setMessage(error instanceof Error ? error.message : String(error)); }
    finally { setSaving(false); }
  }

  return (
    <section className="ensem-project-settings" aria-label="项目设置">
      <header className="head row">
        <button type="button" className="iconbtn" aria-label="返回项目看板" title="返回项目看板" onClick={onBack}><Icon name="back" /></button>
        <h1>项目设置</h1>
        <span className="meta">按项目保存，修改后点「保存设置」生效</span>
        <label className="ensem-field ensem-project-switcher row">当前项目
          <select value={project.id} disabled={saving} onChange={e => {
            if (!dirty || window.confirm('切换项目会放弃当前未保存的设置。')) onSelectProject(e.target.value);
          }}>
            {projects.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </label>
      </header>
      <form onSubmit={event => { event.preventDefault(); void save(); }}>
        <div className="ensem-settings-layout">
          <nav aria-label="设置分类" className="ensem-settings-nav">
            {tabs.map(([id, label]) => <button type="button" key={id} aria-pressed={tab === id}
              onClick={() => setTab(id)}>{label}</button>)}
          </nav>
          <div className="ensem-settings-content">
            {tab === 'roles' && <RoleSettings configured={draft.roleModels} mainModel={draft.mainModel}
              profiles={permittedProfiles} onMain={id => set('mainModel', id)} onChange={setRole} />}
            <div hidden={tab !== 'models'}>
              <ModelConfig rpc={rpc} scopes={scopes} onToggleScope={onToggleScope} models={models}
                now={now} reload={reloadModels} />
            </div>
            {tab === 'commands' && <CommandSettings project={project} rpc={rpc} draft={draft} set={set} />}
          </div>
        </div>
        <footer className="ensem-settings-footer">
          <span role={failed && message ? 'alert' : 'status'}>
            {message || (changedElsewhere ? '项目设置已在其他窗口更新。请重新加载后编辑。' :
              dirty ? '有未保存的更改' : '设置按项目保存')}
          </span>
          <div className="ensem-actions">
            <button className="ensem-btn ensem-btn-ghost" type="button" disabled={saving || (!dirty && !changedElsewhere)}
              onClick={reset}>{changedElsewhere ? '重新加载' : '放弃更改'}</button>
            <button className="ensem-btn ensem-btn-primary" disabled={saving || !dirty || changedElsewhere} type="submit">
              {saving ? '保存中…' : '保存设置'}
            </button>
          </div>
        </footer>
      </form>
    </section>
  );
}

function CommandSettings({ project, rpc, draft, set }: {
  project: Project;
  rpc: DesktopRpcClient;
  draft: ProjectSettingsState;
  set: <F extends keyof ProjectSettingsState>(field: F, value: ProjectSettingsState[F]) => void;
}) {
  const [hint, setHint] = useState<RpcResult<'projects.suggestConfig'> | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  async function suggest() {
    setBusy(true);
    setMessage('');
    try {
      const value = await rpc.call('projects.suggestConfig', { dir: project.dir });
      setHint(value);
      if (value.setupCommand) set('setupCommand', value.setupCommand);
      if (value.checkCommand) set('checkCommand', value.checkCommand);
      if (!value.setupCommand && !value.checkCommand) setMessage('此仓库没有匹配的命令模板。');
    } catch (err) { setMessage(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }

  return (
    <section className="ensem-settings-section">
      <h2>命令与预算</h2>
      <div className="ensem-panel ensem-command-settings">
        <div className="ensem-section-heading"><h3>仓库命令</h3>
          <button type="button" className="ensem-btn ensem-btn-ghost" disabled={busy} onClick={() => void suggest()}>
            {busy ? '正在读取…' : '应用建议'}
          </button>
        </div>
        {message && <p role="status">{message}</p>}
        <label className="ensem-field">安装命令<input value={draft.setupCommand} onChange={e => set('setupCommand', e.target.value)} /></label>
        <label className="ensem-field">检查命令<input value={draft.checkCommand} onChange={e => set('checkCommand', e.target.value)} /></label>
        <label className="ensem-field">基线分支<input value={draft.baseBranch} placeholder="main"
          onChange={e => set('baseBranch', e.target.value)} /></label>
        <p className="hint">新需求开始前会先把 ensem/work 同步到这条分支；留空即 main；分支不存在时，新建需求会停下来提示。</p>
        {hint?.scripts.map(script => <button type="button" key={script.name} className="ensem-inline-link"
          onClick={() => set('checkCommand', script.command)}>{script.source} · {script.command}</button>)}
      </div>
      <div className="ensem-panel ensem-command-settings">
        <h3>调用与审阅</h3>
        <div className="ensem-command-grid">
          {([['callBudget', '项目调用预算'], ['initialSeconds', '首次检查（秒）'],
            ['extensionSeconds', '每次延长（秒）'], ['maxSeconds', '总时限（秒）']] as const).map(([key, label]) =>
            <label className="ensem-field" key={key}>{label}
              <input inputMode="numeric" type="number" min="1" step="1" value={draft[key]}
                onChange={e => set(key, e.target.value)} />
            </label>)}
        </div>
        <label className="ensem-checkbox"><input type="checkbox" checked={draft.strictCritic}
          onChange={e => set('strictCritic', e.target.checked)} />启用严格挑刺</label>
      </div>
    </section>
  );
}
