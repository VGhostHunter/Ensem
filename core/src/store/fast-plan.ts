import { redactSecrets, redactUnknown, RequirementKindSchema } from '@ensem/shared';
import type { RequirementModelPlan } from '@ensem/shared';

export const DEFAULT_FAST_ACCEPTANCE = ['功能满足需求描述且通过项目验证检查'];
export const DEFAULT_TITLE_MAX_CHARS = 80;
export const MAX_EXPLICIT_TITLE_CHARS = 120;

const LEADING_MARKDOWN_RE = /^(?:#{1,6}\s+|[-*+]\s+|\d+\.\s+)/;
const TRAILING_CONNECTOR_RE = /[\s,，、:：;；\-—–/]+$/u;
const SENTENCE_END_CHARS = new Set(['。', '！', '？', '；', '!', '?', ';']);
const CLAUSE_BREAK_CHARS = new Set([',', '，', '、', ':', '：', ' ', '\t']);
const OPEN_TO_CLOSE_BRACKET = new Map<string, string>([
  ['(', ')'],
  ['（', '）'],
  ['[', ']'],
  ['【', '】'],
  ['「', '」'],
]);
const CLOSE_BRACKETS = new Set(OPEN_TO_CLOSE_BRACKET.values());

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function normalizeExplicitTitle(raw: string): string {
  const clean = collapseWhitespace(raw);
  if (!clean) {
    throw new Error('Title must be non-empty');
  }
  if ([...clean].length > MAX_EXPLICIT_TITLE_CHARS) {
    throw new Error(`Title must be at most ${MAX_EXPLICIT_TITLE_CHARS} characters`);
  }
  return clean;
}

/**
 * 推导简洁可读的需求标题：
 * - 显式传入 title 时按单行规整并校验长度；
 * - 缺省取首条实质非空行（剥离 Markdown 标题/列表前缀），超长时优先在括号外层的句界、未闭合左括号之前或词/子句边界优雅截断。
 */
export function deriveRequirementTitle(
  detail: string,
  explicitTitle?: string,
  maxChars: number = DEFAULT_TITLE_MAX_CHARS,
): string {
  if (explicitTitle !== undefined) {
    return normalizeExplicitTitle(explicitTitle);
  }
  const lines = detail
    .split(/\r?\n/)
    .map((line) => collapseWhitespace(line))
    .filter(Boolean);
  let base = '';
  for (const line of lines) {
    const stripped = collapseWhitespace(line.replace(LEADING_MARKDOWN_RE, ''));
    if (stripped) {
      base = stripped;
      break;
    }
  }
  if (!base) {
    base = lines[0] ?? collapseWhitespace(detail);
  }

  const chars = [...base];
  if (chars.length <= maxChars) {
    return base;
  }

  const limit = Math.max(4, maxChars);
  const minUseful = Math.min(12, Math.floor(limit / 4));
  const bracketStack: Array<{ close: string; startIdx: number }> = [];
  let lastSentenceEnd = -1;
  let lastClauseBreak = -1;

  for (let i = 0; i < limit; i += 1) {
    const ch = chars[i]!;
    const closing = OPEN_TO_CLOSE_BRACKET.get(ch);
    if (closing) {
      bracketStack.push({ close: closing, startIdx: i });
      continue;
    }
    if (CLOSE_BRACKETS.has(ch)) {
      if (bracketStack.length > 0 && bracketStack.at(-1)!.close === ch) {
        bracketStack.pop();
      }
      continue;
    }
    if (bracketStack.length === 0) {
      if (SENTENCE_END_CHARS.has(ch)) {
        lastSentenceEnd = i + 1;
      } else if (CLAUSE_BREAK_CHARS.has(ch)) {
        lastClauseBreak = i;
      }
    }
  }

  // 若在最大长度处恰好切进未闭合的括号补充说明，优先退回该最外层左括号之前，避免产生残缺未闭合括号。
  if (bracketStack.length > 0) {
    const outerOpenIdx = bracketStack[0]!.startIdx;
    if (outerOpenIdx >= minUseful) {
      const beforeBracket = chars.slice(0, outerOpenIdx).join('').replace(TRAILING_CONNECTOR_RE, '').trim();
      if ([...beforeBracket].length >= minUseful) {
        return beforeBracket;
      }
    }
  }

  if (lastSentenceEnd >= minUseful) {
    return chars.slice(0, lastSentenceEnd).join('').trim();
  }

  if (lastClauseBreak >= minUseful) {
    const prefix = chars.slice(0, lastClauseBreak).join('').replace(TRAILING_CONNECTOR_RE, '').trim();
    if (prefix) {
      return `${prefix}…`;
    }
  }

  return `${chars.slice(0, limit - 1).join('').trimEnd()}…`;
}

export interface FastPlanInput {
  title?: string;
  kind?: string;
  acceptance?: string[];
  modelPlan?: RequirementModelPlan;
}

export function normalizeFastPlan(input: FastPlanInput) {
  const title =
    input.title !== undefined ? redactSecrets(normalizeExplicitTitle(input.title)) : undefined;
  const kind = RequirementKindSchema.parse(input.kind ?? 'code');
  const acceptance = input.acceptance ?? DEFAULT_FAST_ACCEPTANCE;
  if (acceptance.length === 0 || acceptance.some((item) => !item.trim())) {
    throw new Error('Acceptance criteria must be non-empty');
  }
  const modelPlan = input.modelPlan;
  for (const list of [modelPlan?.writers, modelPlan?.reviewers]) {
    if (list !== undefined && (list.length === 0 || list.some((id) => !id.trim() || id !== id.trim()) || new Set(list).size !== list.length)) {
      throw new Error('Model lists must contain unique non-empty IDs');
    }
  }
  return {
    ...(title !== undefined ? { title } : {}),
    kind,
    acceptance: redactUnknown(acceptance) as string[],
    ...(modelPlan?.writers !== undefined || modelPlan?.reviewers !== undefined ? {
      modelPlan: {
        ...(modelPlan.writers !== undefined ? { writers: modelPlan.writers } : {}),
        ...(modelPlan.reviewers !== undefined ? { reviewers: modelPlan.reviewers } : {}),
      },
    } : {}),
  };
}

export function fastPlanJson(input: FastPlanInput): string {
  return JSON.stringify(normalizeFastPlan(input));
}

export function matchesFastPlan(stored: string | undefined, input: FastPlanInput): boolean {
  return (stored ?? fastPlanJson({})) === fastPlanJson(input);
}

export function isModelPlanAllowed(plan: RequirementModelPlan | undefined, allowed: readonly string[]): boolean {
  return [plan?.writers, plan?.reviewers].every(ids => ids === undefined ||
    (ids.length > 0 && new Set(ids).size === ids.length && ids.every(id => allowed.includes(id))));
}
