import { useRef, useState } from 'react';
import type { InboxItem, Project, Requirement } from '@ensem/shared';
import { WorkbenchDialog } from '../design/WorkbenchDialog.tsx';
import type { DesktopRpcClient } from '../rpc/browser-client.ts';

export type RequestAction = { kind: 'new' } | { kind: 'interrupt'; requirement: Requirement };

export function RequestDialog({ rpc, project, action, onClose, onDone }: {
  rpc: DesktopRpcClient;
  project: Project;
  action: RequestAction;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const [text, setText] = useState('');
  const [fast, setFast] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const lastIntent = useRef<{ text: string; fast: boolean; requestId: string } | null>(null);

  async function submit() {
    const message = text.trim();
    if (!message || busy) return;
    setBusy(true);
    setError('');
    try {
      if (action.kind === 'interrupt') {
        const result = await rpc.call('requirement.interrupt', { requirementId: action.requirement.id, note: message });
        if (!result) throw new Error('此需求当前无法打断。');
        onDone('打断说明已记录。');
      } else {
        if (lastIntent.current?.text !== message || lastIntent.current?.fast !== fast) {
          lastIntent.current = { text: message, fast, requestId: crypto.randomUUID() };
        }
        const receipt = await rpc.call('project.submitRequest', { projectId: project.id, ...lastIntent.current });
        if (!receipt.accepted) {
          const status = receipt.result.status;
          throw new Error(status === 'busy' ? '项目已有在途需求。' :
            status === 'pending_delegation_exists' ? '项目有一份待续跑的方案。' : '提交失败 · ' + status);
        }
        onDone('需求已提交。');
      }
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setBusy(false); }
  }

  return (
    <WorkbenchDialog title={action.kind === 'interrupt' ? '打断需求' : '新需求'}
      subtitle={action.kind === 'interrupt' ? action.requirement.title : project.name}
      onClose={() => { if (!busy) onClose(); }}>
      <form className="ensem-form-stack" onSubmit={event => { event.preventDefault(); void submit(); }}>
        <label className="ensem-field">{action.kind === 'interrupt' ? '打断说明' : '需求说明'}
          <textarea rows={5} value={text} onChange={e => setText(e.target.value)} disabled={busy} required
            placeholder={action.kind === 'interrupt' ? '说明需要打断并调整的方向…' : '描述你要实现的目标、验收条件或约束…'} />
        </label>
        {action.kind === 'new' && <label className="ensem-checkbox">
          <input type="checkbox" checked={fast} onChange={e => setFast(e.target.checked)} disabled={busy} />直接建需求
        </label>}
        {error && <p role="alert" className="error-line" style={{ margin: 0 }}>{error}</p>}
        <footer className="ensem-actions ensem-overlay-actions">
          <button type="button" className="btn" onClick={onClose} disabled={busy}>取消</button>
          <button type="submit" className="btn primary plain" disabled={busy || !text.trim()}>
            {busy ? '正在提交…' : action.kind === 'interrupt' ? '确认打断' : '提交需求'}
          </button>
        </footer>
      </form>
    </WorkbenchDialog>
  );
}

const deliveryErrors = {
  no_project: '项目已不可用。',
  no_work_branch: '尚无可交付的工作分支。',
  target_branch_not_found: '目标分支已不可用。',
  conflict_or_moved: '候选已移动或无法合并，请重新发起审批。',
  already_integrated: 'ensem/work 已经全部在目标分支里，没有需要交付的改动。',
  approval_required: '当前候选需要有效审批。',
  checked_out_elsewhere: '目标分支仍在其他工作树检出。',
  gate_failed: '交付检查未通过。',
};

export function deliveryStatus(status: keyof typeof deliveryErrors) {
  return deliveryErrors[status];
}

function deliveryBinding(item: InboxItem) {
  try {
    const value = JSON.parse(item.context ?? '{}') as Record<string, unknown>;
    const { targetBranch, expectedWorkSha, expectedTargetSha, expectedTreeSha } = value;
    const sha = (v: unknown): v is string => typeof v === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(v);
    if (typeof targetBranch === 'string' && sha(expectedWorkSha) && sha(expectedTargetSha) && sha(expectedTreeSha)) {
      return { targetBranch, expectedWorkSha, expectedTargetSha, expectedTreeSha };
    }
  } catch {}
  return null;
}

export function DeliveryDecision({ rpc, item, refresh, onMessage }: {
  rpc: DesktopRpcClient;
  item: InboxItem;
  refresh: () => Promise<void>;
  onMessage: (text: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const binding = deliveryBinding(item);

  async function decide(approve: boolean) {
    if (!binding || !item.projectId || busy) return;
    setError('');
    setBusy(true);
    try {
      if (item.status === 'pending') {
        const answer = await rpc.call('inbox.answer', { itemId: item.id, answer: approve, autoResume: false });
        if (!answer.ok) throw new Error('审批已由其他窗口处理，请重新核对。');
      }
      if (approve) {
        const result = await rpc.call('project.deliver', {
          projectId: item.projectId, ...binding, approvalItemId: item.id, requireApproval: true,
        }, 600_000);
        if (result.status !== 'delivered') {
          const details = 'message' in result ? ' ' + result.message : '';
          throw new Error(deliveryStatus(result.status) + details);
        }
        onMessage('已交付到 ' + result.targetBranch + '。');
      } else {
        onMessage('已拒绝交付。');
      }
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setBusy(false); await refresh(); }
  }

  return (
    <article className="card">
      <header className="card-h row">
        <h2>交付审批</h2>
        <span className={`badge ${item.status === 'answered' ? 'ok' : 'pk'}`} style={{ marginLeft: 'auto' }}>
          {item.status === 'answered' ? '已批准' : '等待审批'}
        </span>
      </header>
      <div style={{ padding: '12px 16px 14px', display: 'flex', flexDirection: 'column', gap: 10 }}>
        <p style={{ fontSize: 12.5, lineHeight: 1.65, color: 'var(--sec)' }}>{item.text}</p>
        {binding && <dl className="ensem-bindings" style={{ padding: '10px 12px', borderRadius: 10, border: '1px solid var(--line)', background: 'var(--sunken)' }}>
          <div><dt>目标分支</dt><dd>{binding.targetBranch}</dd></div>
          <div><dt>工作提交</dt><dd>{binding.expectedWorkSha}</dd></div>
          <div><dt>目标提交</dt><dd>{binding.expectedTargetSha}</dd></div>
          <div><dt>合并树</dt><dd>{binding.expectedTreeSha}</dd></div>
        </dl>}
        {(!binding || error) && <p role="alert" className="error-line" style={{ margin: 0 }}>{error || '审批缺少完整的提交绑定，请重新申请。'}</p>}
        <div className="ensem-actions" style={{ justifyContent: 'flex-end' }}>
          {item.status === 'pending' && <button type="button" className="btn sm"
            disabled={busy || !binding} onClick={() => void decide(false)}>拒绝</button>}
          <button type="button" className="btn primary plain sm" disabled={busy || !binding}
            onClick={() => void decide(true)}>
            {busy ? '正在检查并交付…' : item.status === 'pending' ? '批准并交付' : '重试已批准交付'}
          </button>
        </div>
      </div>
    </article>
  );
}
