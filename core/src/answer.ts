import { CallBudgetSchema } from '@ensem/shared';
import type { InboxAnswerKind, InboxItem, InboxKind, InboxReason } from '@ensem/shared';

// 用户答复的文本解析只在这里发生一次（收件箱答复入口 / 迁移回填）；
// 此处只提取无状态的结构化意图（相对增量 `delta` vs 绝对目标 `target`），绝不在答复瞬间依赖易变的当前预算。
// 核心其余部分只读取持久化的 `answerKind` / `answerDelta` / `answerBudget`，不再匹配答复文本。

export type BudgetIntent =
  | { mode: 'delta'; amount: number }
  | { mode: 'target'; target: number };

export function toBooleanAnswer(val: string | boolean): boolean {
  if (typeof val === 'boolean') return val;
  return /^(y|yes|true|1|allow|approve|ok|允许|同意|批准)$/i.test(val.trim());
}

export function isRetryAnswer(text: string): boolean {
  return /^(retry|continue|resume|重试|继续)[.!。！]?$/i.test(text.trim());
}

export function isBudgetEscalation(item: Pick<InboxItem, 'kind' | 'reason'>): boolean {
  return item.kind === 'escalation' && item.reason === 'budget';
}

export function isWorktreeNotice(item: Pick<InboxItem, 'reason'>): boolean {
  return item.reason === 'worktree_cleanup' || item.reason === 'worktree_reset';
}

export function isRefusedApproval(item: Pick<InboxItem, 'kind' | 'answerKind' | 'reason'>): boolean {
  return item.kind === 'approval' && item.answerKind === 'deny' && item.reason !== 'writer_redo_confirmation';
}

export function parseBudgetIntent(answerText: string): BudgetIntent | null {
  const trimmed = answerText.trim();
  if (!trimmed) return null;

  // 任何含否定、拒绝、停止或保留语义的回复一律拒绝加额，保持原预算。
  if (
    /(?:不要|不加|不追加|不增|拒绝|不批|不同意|不给|算了|停止|终止|放弃|取消|暂停|别|勿|\bno\b|\bnot\b|\bdon'?t\b|\bnever\b|\bdeny\b|\bdenied\b|\breject\b|\bcancel\b|\babort\b|\bstop\b|\bpause\b|\bhold\b)/i.test(
      trimmed,
    )
  ) {
    return null;
  }

  // 1. 显式正增量：+5、追加 5、add +10、increase by 5
  const incMatch = /^(?:\+\s*(\d+)|(?:追加|增加|加|add|increase(?:\s+by)?)\s*\+?\s*(\d+))$/i.exec(
    trimmed,
  );
  const incRaw = incMatch?.[1] ?? incMatch?.[2];
  if (incRaw !== undefined) {
    const amount = Number(incRaw);
    return CallBudgetSchema.safeParse(amount).success ? { mode: 'delta', amount } : null;
  }

  // 2. 显式新总额上限：10、budget=10、预算设为 10
  const targetMatch =
    /^(?:(\d+)|(?:budget|预算)\s*(?:=|:|设为|调到|加到|to)?\s*(\d+)|(?:设为|调到|加到)\s*(\d+))$/i.exec(
      trimmed,
    );
  const targetRaw = targetMatch?.[1] ?? targetMatch?.[2] ?? targetMatch?.[3];
  if (targetRaw !== undefined) {
    const target = Number(targetRaw);
    return CallBudgetSchema.safeParse(target).success ? { mode: 'target', target } : null;
  }

  // 3. 仅完整精确的正向确认短词默认追加 10 次；其余任意自由文本或歧义内容均不改预算。
  if (/^(?:y|yes|ok|okay|approve|approved|allow|continue|同意|批准|允许|继续)$/i.test(trimmed)) {
    return { mode: 'delta', amount: 10 };
  }

  return null;
}

export function parseBudgetAuthorization(
  answerText: string,
  currentBudget: number,
): number | null {
  const intent = parseBudgetIntent(answerText);
  if (!intent) return null;
  const next = intent.mode === 'delta' ? currentBudget + intent.amount : intent.target;
  return next > currentBudget && CallBudgetSchema.safeParse(next).success ? next : null;
}

export interface AnswerClassification {
  kind: InboxAnswerKind;
  /** 仅 `budget_increase` 相对增量意图。 */
  delta?: number;
  /** 仅 `budget_increase` 绝对目标上限意图。 */
  budget?: number;
}

export function classifyAnswer(
  item: { kind: InboxKind; reason: InboxReason },
  answer: string | boolean,
): AnswerClassification {
  if (item.kind === 'approval') {
    return { kind: toBooleanAnswer(answer) ? 'approve' : 'deny' };
  }
  const text = typeof answer === 'boolean' ? String(answer) : answer;
  if (item.kind === 'escalation') {
    if (item.reason === 'budget') {
      const intent = parseBudgetIntent(text);
      if (intent?.mode === 'delta') return { kind: 'budget_increase', delta: intent.amount };
      if (intent?.mode === 'target') return { kind: 'budget_increase', budget: intent.target };
      return { kind: 'text' };
    }
    if (isRetryAnswer(text)) return { kind: 'retry' };
  }
  return { kind: 'text' };
}

export type BudgetResolution =
  | { authorized: true; nextBudget: number }
  | { authorized: false; currentBudget: number };

/**
 * 在消费事务内基于实时 `currentBudget` 与已用次数 `usedCalls` 计算预算升级答复结果：
 * - 相对增量（`answerDelta`）：在实时预算上累加，支持多升级单连续 `+N` 且绝不降额；
 * - 绝对目标（`answerBudget`）：若高于当前预算则提升；若外部已将预算调高至高于 `usedCalls` 则保持不降额并放行解封。
 */
export function resolveBudgetOutcome(
  currentBudget: number,
  usedCalls: number,
  item: Pick<InboxItem, 'answerKind' | 'answerDelta' | 'answerBudget'>,
): BudgetResolution {
  if (item.answerKind !== 'budget_increase') {
    return { authorized: false, currentBudget };
  }
  if (item.answerDelta !== undefined && CallBudgetSchema.safeParse(item.answerDelta).success) {
    const nextBudget = currentBudget + item.answerDelta;
    if (CallBudgetSchema.safeParse(nextBudget).success) return { authorized: true, nextBudget };
    return currentBudget > usedCalls ? { authorized: true, nextBudget: currentBudget } : { authorized: false, currentBudget };
  }
  if (item.answerBudget !== undefined && CallBudgetSchema.safeParse(item.answerBudget).success) {
    if (item.answerBudget > currentBudget) {
      return { authorized: true, nextBudget: item.answerBudget };
    }
    if (currentBudget > usedCalls) {
      return { authorized: true, nextBudget: currentBudget };
    }
  }
  return { authorized: false, currentBudget };
}
