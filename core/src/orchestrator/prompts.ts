import { formatNativeTakeoverCommand } from '@ensem/shared';
import type { DiffRiskSignal, InboxItem, ModelId, ModelProfile, Requirement } from '@ensem/shared';
import { isBudgetEscalation, isRefusedApproval } from '../answer.ts';
import { formatDiffRiskSignalsForPrompt, scanDiffRiskSignals } from '../workspace/diff-signals.ts';

const DEFAULT_MAX_DIFF_CHARS = 32_768;
const DIFF_HEAD_CHARS = 20_480;
const DIFF_TAIL_CHARS = 10_240;
const LOCKFILE_OR_GENERATED_RE =
  /(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock|uv\.lock|go\.sum|Gemfile\.lock|composer\.lock|Podfile\.lock)$|\.(?:min\.js|min\.css|bundle\.js|map)$/i;

export function formatDiffForPrompt(
  diff: string,
  maxChars: number = DEFAULT_MAX_DIFF_CHARS,
): string {
  if (!diff) return '(empty diff)';

  const sections = diff.split(/^(?=diff --git )/m);
  const fileStats: string[] = [];
  const formattedSections = sections.map((section) => {
    if (!section.startsWith('diff --git ')) return section;
    const firstNewline = section.indexOf('\n');
    const headerLine = firstNewline >= 0 ? section.slice(0, firstNewline) : section;
    const bMatch = /\sb\/(.+)$/.exec(headerLine);
    const filePath = bMatch?.[1]?.trim() ?? '';
    let added = 0;
    let removed = 0;
    for (const line of section.split('\n')) {
      if (line.startsWith('+') && !line.startsWith('+++ ')) added += 1;
      else if (line.startsWith('-') && !line.startsWith('--- ')) removed += 1;
    }
    if (filePath) {
      fileStats.push(`${filePath} (+${added}/-${removed})`);
    }
    if (!filePath || !LOCKFILE_OR_GENERATED_RE.test(filePath)) {
      return section;
    }
    return `${headerLine}\n[lockfile/generated diff folded: ${filePath} (+${added}/-${removed} lines)]\n`;
  });

  const joined = formattedSections.join('');
  if (joined.length <= maxChars) {
    return joined;
  }

  const maxSummaryItems = 30;
  const shownStats = fileStats.slice(0, maxSummaryItems);
  const moreFiles =
    fileStats.length > maxSummaryItems ? `, +${fileStats.length - maxSummaryItems} more` : '';
  const summaryHeader =
    shownStats.length > 0
      ? `[diff summary (${fileStats.length} files): ${shownStats.join(', ')}${moreFiles}]\n\n`
      : '';
  const contentBudget = Math.max(256, maxChars - summaryHeader.length - 160);
  const headBudget = Math.min(DIFF_HEAD_CHARS, Math.floor(contentBudget * 0.65));
  const tailBudget = Math.min(DIFF_TAIL_CHARS, Math.max(0, contentBudget - headBudget));
  const omitted = joined.length - headBudget - tailBudget;
  return [
    summaryHeader,
    joined.slice(0, headBudget),
    `\n\n... [diff truncated: omitted ${omitted} chars; inspect files directly in workspace] ...\n\n`,
    tailBudget > 0 ? joined.slice(joined.length - tailBudget) : '',
  ].join('');
}

export { formatNativeTakeoverCommand };

export function buildTakeoverContext(
  wsPath: string,
  profile?: ModelProfile | null,
  sessionId?: string,
): string {
  const lines = [`worktree: ${wsPath}`];
  if (profile) {
    lines.push(`native_cli: ${formatNativeTakeoverCommand(profile, wsPath, sessionId)}`);
  }
  return lines.join('\n');
}

export function formatAcceptanceLines(acceptance: readonly string[]): string {
  return acceptance.length > 0
    ? acceptance.map((a, idx) => `${idx + 1}. [criterionIndex=${idx}] ${a}`).join('\n')
    : '1. [criterionIndex=0] 功能正确且通过验证检查';
}

export function formatTaskHandoffMap(
  req: Pick<Requirement, 'targetFiles' | 'relatedTests' | 'constraints'>,
): string {
  const targetFiles = (req.targetFiles ?? []).map((s) => s.trim()).filter(Boolean);
  const relatedTests = (req.relatedTests ?? []).map((s) => s.trim()).filter(Boolean);
  const constraints = (req.constraints ?? []).map((s) => s.trim()).filter(Boolean);
  if (targetFiles.length === 0 && relatedTests.length === 0 && constraints.length === 0) {
    return '';
  }
  const sections: string[] = ['[Task Handoff Map]'];
  if (targetFiles.length > 0) {
    sections.push(`目标文件（优先定位）：\n${targetFiles.map((f) => `- ${f}`).join('\n')}`);
  }
  if (relatedTests.length > 0) {
    sections.push(`关联测试（优先复核/补充）：\n${relatedTests.map((t) => `- ${t}`).join('\n')}`);
  }
  if (constraints.length > 0) {
    sections.push(`实现约束（必须遵守）：\n${constraints.map((c) => `- ${c}`).join('\n')}`);
  }
  return sections.join('\n');
}

export function collectWriterInboxNotes(
  answeredItems: readonly InboxItem[],
  requirementId: string,
  hasWriterSession: boolean,
  deliveredInboxIds?: readonly string[],
): { notes: string[]; includedIds: string[] } {
  const deliveredSet = hasWriterSession ? new Set(deliveredInboxIds ?? []) : undefined;
  const notes: string[] = [];
  const includedIds: string[] = [];

  for (const item of answeredItems) {
    if (
      item.requirementId !== requirementId ||
      item.consumedAt === undefined ||
      isBudgetEscalation(item) ||
      item.reason === 'worktree_cleanup' || item.reason === 'worktree_reset' || item.reason === 'writer_redo_confirmation' ||
      (item.kind === 'escalation' && item.answerKind === 'retry')
    ) {
      continue;
    }
    if (deliveredSet?.has(item.id)) {
      continue;
    }
    if (item.kind !== 'approval') {
      notes.push('问：' + item.text + '\n答：' + String(item.answer));
      includedIds.push(item.id);
    } else if (isRefusedApproval(item) && !hasWriterSession) {
      notes.push(`用户拒绝了以下越界审批，工作区已重置。请在工作区内完成实现。\n${item.text}`);
      includedIds.push(item.id);
    }
  }

  return { notes, includedIds };
}

export function buildWriterPrompt(args: {
  writerId: ModelId;
  req: Requirement;
  writerSessionId?: string;
  pendingNotes: readonly string[];
  inboxNotes: readonly string[];
}): string {
  const writerNotes = [...args.pendingNotes, ...args.inboxNotes];
  const notesSection =
    writerNotes.length > 0
      ? `用户补充指令（最高优先级）：\n${writerNotes.map((n) => '- ' + n).join('\n')}`
      : '';

  const acceptanceLines = formatAcceptanceLines(args.req.acceptance);
  const feedbackForWriter = args.req.phasePayload.feedbackForWriter;
  const carryOverDiffContext = args.req.phasePayload.carryOverDiffContext;

  if (args.writerSessionId !== undefined) {
    return [
      feedbackForWriter ?? '请继续完善当前子需求实现。',
      ...(notesSection ? [notesSection] : []),
      '修改完成后，请按 JSON Schema 输出总结（summary、filesTouched、questionsForUser）。',
    ].join('\n\n');
  }

  const handoffMap = formatTaskHandoffMap(args.req);

  return [
    `你现在担任开发工程师（${args.writerId}），在独立工作区中实现以下子需求：`,
    `标题：${args.req.title}`,
    `详细要求：${args.req.detail}`,
    `验收条件（Reviewer 将逐条核对）：\n${acceptanceLines}`,
    ...(handoffMap ? [handoffMap] : []),
    ...(carryOverDiffContext ? [carryOverDiffContext] : []),
    ...(feedbackForWriter ? [`需要重点处理的反馈：\n${feedbackForWriter}`] : []),
    ...(notesSection ? [notesSection] : []),
    '请在当前工作区直接修改代码并运行必要自检。若存在关键歧义需用户确认，请写入 questionsForUser；否则留空数组。完成后按 JSON Schema 输出。',
  ].join('\n\n');
}

export function collectRequirementClarifications(
  answeredItems: readonly InboxItem[],
  requirementId: string,
): string[] {
  const clarifications: string[] = [];
  for (const item of answeredItems) {
    if (
      item.requirementId !== requirementId ||
      item.consumedAt === undefined ||
      isBudgetEscalation(item) ||
      (item.kind === 'escalation' && item.answerKind === 'retry') ||
      item.kind === 'approval'
    ) {
      continue;
    }
    clarifications.push('问：' + item.text + '\n答：' + String(item.answer));
  }
  return clarifications;
}

function formatClarificationsSection(clarifications?: readonly string[]): string {
  if (!clarifications || clarifications.length === 0) return '';
  return (
    '用户已确认的澄清与裁决（核验验收条件时以此为准）：\n' +
    clarifications.map((c) => '- ' + c.replace(/\n/g, '\n  ')).join('\n')
  );
}

const REVIEW_CONTRACT_INSTRUCTIONS = [
  '请严格按结构化契约输出 ReviewVerdict（verdict、score、acceptanceChecks、blockingIssues、nonBlockingNotes、questionsForUser）：',
  '- acceptanceChecks：凡填写检查项，按从 0 开始的 criterionIndex 覆盖全部验收条件，每项给出文件、测试或代码行依据；',
  '- pass：所有验收项均 met=true，且 blockingIssues 与 questionsForUser 均必须为空数组 []；风格优化、可选重构等非阻塞建议只放入 nonBlockingNotes（仅留痕，不触发返工）；',
  '- reject：至少给出真实阻塞缺陷（blockingIssues）或未满足的验收项（met=false）。若只报告阻塞缺陷，acceptanceChecks 可填 []。questionsForUser 填 []；',
  '- uncertain：仅当产品需求本身自相矛盾、缺失关键业务定义或需人工视觉裁决时使用，并在 questionsForUser 填入具体问题；凡可在当前只读代码库或 docs/plans/ 中自行查证的技术细节，必须自行核实，严禁标 uncertain。',
].join('\n');

export function buildReviewPrompt(args: {
  reviewerId: ModelId;
  req: Requirement;
  candidateHeadSha: string;
  diff: string;
  reviewerSessionId?: string;
  riskSignals?: readonly DiffRiskSignal[];
  clarifications?: readonly string[];
}): string {
  const signals = args.riskSignals ?? scanDiffRiskSignals(args.diff).signals;
  const riskHeader = formatDiffRiskSignalsForPrompt(signals);
  const renderedDiff = formatDiffForPrompt(args.diff);
  const clarificationsSection = formatClarificationsSection(args.clarifications);
  const writerSummary = args.req.phasePayload.writerSummary ?? '(resumed candidate)';
  if (args.reviewerSessionId !== undefined) {
    return [
      ...(riskHeader ? [riskHeader] : []),
      ...(clarificationsSection ? [clarificationsSection] : []),
      `开发工程师已提交更新（候选 SHA: ${args.candidateHeadSha.slice(0, 12)}）\n开发总结：${writerSummary}`,
      `以下是最新完整 diff（相对 ensem/work）：\n${renderedDiff}`,
      '请结合最新开发总结与用户澄清复核全部验收条件是否均已满足，并留意是否引入回归漏洞。',
      REVIEW_CONTRACT_INSTRUCTIONS,
    ].join('\n\n');
  }

  return [
    ...(riskHeader ? [riskHeader] : []),
    `你现在担任独立代码审阅与挑刺质检员（${args.reviewerId}，只读沙箱）。`,
    `子需求：${args.req.title}\n说明：${args.req.detail}`,
    args.req.acceptance.length
      ? `必须逐条核对的验收条件：\n${formatAcceptanceLines(args.req.acceptance)}`
      : '此需求没有单列验收条件，检查实际改动，acceptanceChecks 填 []。',
    ...(clarificationsSection ? [clarificationsSection] : []),
    `候选提交 SHA：${args.candidateHeadSha.slice(0, 12)}\n开发总结：${writerSummary}`,
    `相对 ensem/work 的 Git Diff：\n${renderedDiff}`,
    REVIEW_CONTRACT_INSTRUCTIONS,
  ].join('\n\n');
}

export function buildCriticPrompt(args: {
  stage: 'plan' | 'requirement';
  subject: string;
  acceptance?: readonly string[];
  riskSignals?: readonly DiffRiskSignal[];
  clarifications?: readonly string[];
}): string {
  const riskHeader =
    args.riskSignals && args.riskSignals.length > 0
      ? formatDiffRiskSignalsForPrompt(args.riskSignals)
      : '';
  const acceptanceSection =
    args.acceptance && args.acceptance.length > 0
      ? `验收条件：\n${formatAcceptanceLines(args.acceptance)}`
      : '';
  const clarificationsSection = formatClarificationsSection(args.clarifications);
  return [
    ...(riskHeader ? [riskHeader] : []),
    `你现在担任独立挑刺员（Critic），阶段：${args.stage}（只读沙箱，不要修改文件）。`,
    '请专门寻找隐藏漏洞、边界条件遗漏、并发或恢复缺陷、安全隐患：',
    '- 仅将必须修复或需主控裁决的实质隐患写入 objections（无实质问题必须返回 objections: []）；',
    '- 风格优化、文档润色、可选重构或顺带建议请放入 nonBlockingNotes（仅留痕记录，不触发主控裁决或返工；无则填 []）。',
    ...(acceptanceSection ? [acceptanceSection] : []),
    ...(clarificationsSection ? [clarificationsSection] : []),
    args.subject,
  ].join('\n\n');
}
