import type { CallAttempt, CallRecord, Requirement } from '@ensem/shared';
import { Icon } from '../ui/Icon.tsx';
import { ModelAvatar, modelLabel, shortSha } from '../ui/model-badge.tsx';
import type { Candidate } from './worktree-evidence.tsx';
import { CALL_LABELS, clockLabel, elapsedLabel } from './workbench-labels.ts';

const TIMEOUT_TONES: Partial<Record<CallAttempt['outcome'], string>> = {
  succeeded: 'ok', running: 'cur', timeout: 'warn', rate_limited: 'warn', usage_limit: 'warn', not_logged_in: 'warn',
};

export function RequirementRelay({ requirement, calls, candidate, now }: {
  requirement: Requirement; calls: readonly CallRecord[]; candidate: Candidate | null; now: number;
}) {
  const boundWriter = calls.find(call => call.role === 'writer' && call.id === requirement.phasePayload.writerCallId)
    ?? calls.findLast(call => call.role === 'writer' && candidate && call.attempts?.some(attempt =>
      attempt.candidateHeadSha === candidate.headSha && attempt.candidateBaseSha === candidate.baseSha));
  const writer = boundWriter ?? calls.findLast(call => call.role === 'writer');
  const attempts = calls.flatMap(call => (
    (call.role === 'reviewer' || call.role === 'critic') ? (call.attempts ?? [])
      .filter(attempt => candidate ? attempt.candidateHeadSha === candidate.headSha && attempt.candidateBaseSha === candidate.baseSha
        : !attempt.candidateHeadSha && !attempt.candidateBaseSha && attempt.outcome === 'running')
      .map(attempt => ({ call, attempt })) : []
  )).sort((a, b) => a.attempt.startedAt - b.attempt.startedAt);
  const writerAttempt = writer?.attempts?.at(-1);
  const nodes: Array<{ key: string; model?: string; title: string; detail: string; label: string; tone: string }> = [];

  if (writer) {
    const model = writerAttempt?.actualModel ?? writer.modelId;
    nodes.push({
      key: writer.id, model, title: `${modelLabel(model)} 写手`,
      detail: boundWriter && candidate ? `提交候选 · ${clockLabel(writerAttempt?.endedAt ?? writer.createdAt)}`
        : clockLabel(writerAttempt?.startedAt ?? writer.createdAt),
      label: boundWriter && candidate ? shortSha(candidate.headSha) : writerAttempt ? CALL_LABELS[writerAttempt.outcome] : '写手记录',
      tone: writerAttempt ? TIMEOUT_TONES[writerAttempt.outcome] ?? 'warn' : boundWriter && candidate ? 'ok' : 'todo',
    });
  }
  if (attempts.length && candidate) {
    nodes.push({ key: 'gate', title: '自动检查', detail: '候选已进入复核', label: '通过', tone: 'ok' });
  }

  let reviewerCount = 0;
  for (const { call, attempt } of attempts) {
    const model = attempt.actualModel ?? call.modelId;
    const label = call.role === 'critic' ? '挑刺' : (++reviewerCount === 1 ? '首轮复核' : '接手续审');
    const elapsed = (attempt.endedAt ?? now) - attempt.startedAt;
    nodes.push({
      key: attempt.id, model, title: modelLabel(model), detail: `${label} · ${clockLabel(attempt.startedAt)}`,
      label: attempt.outcome === 'running' ? `进行中 ${elapsedLabel(elapsed)}`
        : attempt.outcome === 'timeout' ? `${Math.max(0, Math.round(elapsed / 1000))}s 超时` : CALL_LABELS[attempt.outcome],
      tone: TIMEOUT_TONES[attempt.outcome] ?? 'warn',
    });
  }
  if (requirement.merged || requirement.phase === 'publishing') {
    nodes.push({ key: 'publish', title: '合入工作分支', detail: 'ensem/work',
      label: requirement.merged ? '已合入' : '进行中', tone: requirement.merged ? 'ok' : 'cur' });
  }

  const firstFailedReview = attempts.find(({ call, attempt }) => call.role === 'reviewer' && attempt.outcome === 'timeout');
  const handoff = firstFailedReview && attempts.some(({ call, attempt }) => call.role === 'reviewer' &&
    attempt.startedAt >= (firstFailedReview.attempt.endedAt ?? firstFailedReview.attempt.startedAt) &&
    call.modelId !== firstFailedReview.call.modelId);
  const shown = nodes.length > 4 ? [nodes[0]!, ...nodes.slice(-3)] : nodes;

  return (
    <section className="card relay" aria-label="接力轨道">
      <header className="relay-heading row">
        <Icon name="spark" className="pink" /><h2>接力轨道</h2>
        {candidate && <span className="note" title={candidate.headSha}>
          {handoff ? '首轮复核超时后换手，沿用候选' : '候选'} {shortSha(candidate.headSha)}
        </span>}
      </header>
      {shown.length ? (
        <ol className="relay-track" style={{ '--relay-columns': shown.length } as React.CSSProperties}>
          {shown.map(node => (
            <li key={node.key} className={`node ${node.tone}`}>
              <span className="ring">
                {node.model ? <ModelAvatar modelId={node.model} size={26} />
                  : node.key === 'gate' ? <ModelAvatar modelId="system" size={26} /> : <Icon name="branch" />}
              </span>
              <b title={node.title}>{node.title}</b><small>{node.detail}</small><span className="tg">{node.label}</span>
            </li>
          ))}
        </ol>
      ) : <p className="empty">暂无调度记录。</p>}
    </section>
  );
}
