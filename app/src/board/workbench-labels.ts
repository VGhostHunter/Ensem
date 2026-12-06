import type { AgentRole, CallOutcome, Requirement } from '@ensem/shared';

export const ROLE_LABELS: Record<AgentRole, string> = {
  main: '主控', writer: '写手', reviewer: '审阅员', critic: '挑刺', discussant: '讨论成员',
};
export const CALL_LABELS: Record<CallOutcome, string> = {
  running: '进行中', succeeded: '已完成', timeout: '超时', aborted: '已停止', interrupted: '中断',
  not_installed: '未安装', not_logged_in: '缺凭据', model_unavailable: '模型未登记',
  rate_limited: '请求过快', usage_limit: '额度用尽',
  schema_invalid: '输出格式错误', budget_exhausted: '预算用尽', failed: '失败', unknown: '启动结果未知',
};
const PHASE_LABELS: Record<Requirement['phase'], string> = {
  writing: '实现中', reviewing: '复核中', gating: '运行检查', awaiting_user: '待你决策',
  publishing: '合入中', escape_check: '检查工作区', critic: '挑刺中', blocked: '待处理', done: '已完成',
};
export function phaseLabel(requirement: Requirement) {
  if (requirement.merged) return '已合入';
  if (requirement.status === 'pending') return '排队';
  if (requirement.status === 'blocked') return '待你决策';
  return PHASE_LABELS[requirement.phase];
}

export function shortId(value: string | undefined | null) {
  return value && value.length > 12 ? value.slice(0, 8) : value ?? '—';
}

export function timeLabel(ms: number | null | undefined) {
  if (ms === null || ms === undefined) return '—';
  const seconds = Math.max(0, Math.round(ms / 1000));
  return seconds < 60 ? seconds + '秒' : Math.floor(seconds / 60) + '分' + (seconds % 60) + '秒';
}

export function clockLabel(time: number) {
  return new Date(time).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
}

export function elapsedLabel(ms: number | null | undefined) {
  if (ms == null) return '—';
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  return minutes >= 60 ? `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, '0')}m`
    : `${String(minutes).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

export function compactDuration(ms: number | null | undefined) {
  if (ms == null) return '—';
  const seconds = Math.max(0, Math.round(ms / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
}
