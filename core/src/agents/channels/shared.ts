import type { RunErrorKind, RunResult } from '../types.ts';

export interface CliFailureInput {
  /** 仅含 CLI 结构化错误与去噪后的 stderr，严禁混入模型正常回复正文。 */
  diagnosticParts: ReadonlyArray<string | undefined>;
  /** 可选的模型已输出正文，用于排查上下文（不参与错误分类）。 */
  bodyParts?: ReadonlyArray<string | undefined>;
  error: RunErrorKind;
  retryAfterMs?: number;
  resetAt?: number;
  sessionId?: string;
  costUsd?: number;
}

const DEFAULT_USAGE_LIMIT_RE =
  /usage[_\s-]?limit|hit your (?:usage )?limit|plan limit|billing hard limit|insufficient[_\s-](?:balance|quota)|third-party quota reached|(?:daily|weekly|monthly|5h|five[-_\s]hour|7d|seven[-_\s]day)\s+(?:usage\s+|rate\s+)?(?:limit|quota)/i;
const JSON_RESET_AT_RE = /"(?:resets?_at|resetAt)"\s*:\s*(?:"([^"]+)"|(\d+(?:\.\d+)?))/i;
const KV_RESET_AT_RE = /\b(?:resets?_at|resetAt)\s*=\s*(\d{10,13}|\d{4}-\d{2}-\d{2}[T ][^\s,;)]+)/i;
const PIPE_EPOCH_RE = /limit[^|\n]*\|(\d{10,13})\b/i;
const TEXT_RESET_ISO_RE = /(?:resets?|try again)\s+at\s+(\d{4}-\d{2}-\d{2}[T ][^\s",;)]+)/i;
const RESETS_IN_SECONDS_RE = /"resets_in_seconds"\s*:\s*(\d+(?:\.\d+)?)/i;
const RESETS_IN_DURATION_RE =
  /\bresets?\s+in\s+(?:(\d+)d\s*)?(?:(\d+)h\s*)?(?:(\d+)m\s*)?(?:(\d+(?:\.\d+)?)s)?/i;
const RETRY_AFTER_MS_JSON_RE = /"retryAfterMs"\s*:\s*(\d+)/i;
const RETRY_AFTER_RE =
  /(?:"retry_after"\s*:\s*|retry[-_\s]after:?\s+)(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds?|m|min|minutes?)?/i;
const WINDOW_DURATION_THRESHOLD_MS = 15 * 60_000;

export function normalizeResetTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return undefined;
    return raw < 1e11 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim().replace(/\.$/, '');
    if (!trimmed) return undefined;
    if (/^\d{10,13}(?:\.\d+)?$/.test(trimmed)) {
      return normalizeResetTimestampMs(Number(trimmed));
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

export function extractStructuredResetHint(
  record: Record<string, unknown> | undefined,
  now: number = Date.now(),
): number | undefined {
  if (!record) return undefined;
  for (const key of ['resetAt', 'reset_at', 'resetsAt', 'resets_at']) {
    const ts = normalizeResetTimestampMs(record[key]);
    if (ts !== undefined) return ts;
  }
  const inSec = record.resets_in_seconds;
  if (typeof inSec === 'number' && Number.isFinite(inSec) && inSec > 0) {
    return now + Math.round(inSec * 1000);
  }
  return undefined;
}

function parseDiagnosticTiming(
  diagnostic: string,
): { explicitResetAt?: number; resetsInMs?: number; retryAfterMs?: number } {
  const jsonReset = JSON_RESET_AT_RE.exec(diagnostic);
  const explicitResetAt =
    normalizeResetTimestampMs(jsonReset?.[1] ?? (jsonReset?.[2] ? Number(jsonReset[2]) : undefined)) ??
    normalizeResetTimestampMs(KV_RESET_AT_RE.exec(diagnostic)?.[1]) ??
    normalizeResetTimestampMs(PIPE_EPOCH_RE.exec(diagnostic)?.[1]) ??
    normalizeResetTimestampMs(TEXT_RESET_ISO_RE.exec(diagnostic)?.[1]);

  let resetsInMs: number | undefined;
  const inSecMatch = RESETS_IN_SECONDS_RE.exec(diagnostic);
  if (inSecMatch?.[1]) {
    const ms = Math.round(Number(inSecMatch[1]) * 1000);
    if (ms > 0) resetsInMs = ms;
  } else {
    const durMatch = RESETS_IN_DURATION_RE.exec(diagnostic);
    if (durMatch && (durMatch[1] || durMatch[2] || durMatch[3] || durMatch[4])) {
      const d = durMatch[1] ? Number(durMatch[1]) : 0;
      const h = durMatch[2] ? Number(durMatch[2]) : 0;
      const min = durMatch[3] ? Number(durMatch[3]) : 0;
      const sec = durMatch[4] ? Number(durMatch[4]) : 0;
      const totalMs = Math.round((d * 86_400 + h * 3_600 + min * 60 + sec) * 1000);
      if (totalMs > 0) resetsInMs = totalMs;
    }
  }

  let retryAfterMs: number | undefined;
  const jsonRetryMs = RETRY_AFTER_MS_JSON_RE.exec(diagnostic);
  if (jsonRetryMs?.[1]) {
    const ms = Number(jsonRetryMs[1]);
    if (ms > 0) retryAfterMs = ms;
  } else {
    const retryMatch = RETRY_AFTER_RE.exec(diagnostic);
    if (retryMatch?.[1]) {
      const n = Number(retryMatch[1]);
      const unit = (retryMatch[2] ?? 's').toLowerCase();
      const mult = unit === 'ms' ? 1 : unit.startsWith('m') ? 60_000 : 1_000;
      const ms = Math.round(n * mult);
      if (ms > 0) retryAfterMs = ms;
    }
  }

  return {
    ...(explicitResetAt !== undefined ? { explicitResetAt } : {}),
    ...(resetsInMs !== undefined ? { resetsInMs } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
}

export function joinNonEmpty(parts: ReadonlyArray<string | undefined>): string {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const part of parts) {
    const trimmed = part?.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    lines.push(trimmed);
  }
  return lines.join('\n');
}

export function buildCliFailure(input: CliFailureInput): Partial<RunResult<unknown>> {
  const diagnostic = joinNonEmpty(input.diagnosticParts);
  const text = joinNonEmpty([...(input.bodyParts ?? []), diagnostic]);
  return {
    text,
    error: input.error,
    ...(diagnostic ? { diagnostic } : {}),
    ...(input.retryAfterMs !== undefined ? { retryAfterMs: input.retryAfterMs } : {}),
    ...(input.resetAt !== undefined ? { resetAt: input.resetAt } : {}),
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    ...(input.costUsd !== undefined ? { costUsd: input.costUsd } : {}),
  };
}

export interface ClassifiedCliError {
  error: RunErrorKind;
  retryAfterMs?: number;
  resetAt?: number;
}

export function classifyCliErrorWithTiming(
  diagnostic: string,
  opts: {
    notLoggedInRe: RegExp;
    rateLimitRe: RegExp;
    usageLimitRe?: RegExp;
    modelUnavailableRe?: RegExp;
    statusCode?: unknown;
    resetAtHint?: number;
    now?: number;
  },
): ClassifiedCliError {
  if (opts.modelUnavailableRe?.test(diagnostic)) return { error: 'model_unavailable' };
  if (opts.statusCode === 401 || opts.notLoggedInRe.test(diagnostic)) return { error: 'not_logged_in' };

  const now = opts.now ?? Date.now();
  const timing = parseDiagnosticTiming(diagnostic);
  const explicitResetAt = opts.resetAtHint ?? timing.explicitResetAt;
  const usageMatched = (opts.usageLimitRe ?? DEFAULT_USAGE_LIMIT_RE).test(diagnostic);
  const rateMatched = opts.statusCode === 429 || opts.rateLimitRe.test(diagnostic);

  if (explicitResetAt !== undefined && (usageMatched || rateMatched)) {
    return { error: 'usage_limit', resetAt: explicitResetAt };
  }
  if (timing.resetsInMs !== undefined && (usageMatched || rateMatched)) {
    if (usageMatched || timing.resetsInMs >= WINDOW_DURATION_THRESHOLD_MS) {
      return { error: 'usage_limit', resetAt: now + timing.resetsInMs };
    }
    return { error: 'rate_limited', retryAfterMs: timing.resetsInMs };
  }
  if (usageMatched) {
    return {
      error: 'usage_limit',
      ...(timing.retryAfterMs !== undefined ? { resetAt: now + timing.retryAfterMs } : {}),
    };
  }
  if (rateMatched) {
    return {
      error: 'rate_limited',
      ...(timing.retryAfterMs !== undefined ? { retryAfterMs: timing.retryAfterMs } : {}),
    };
  }
  return { error: 'failed' };
}

export function classifyCliError(
  diagnostic: string,
  opts: {
    notLoggedInRe: RegExp;
    rateLimitRe: RegExp;
    usageLimitRe?: RegExp;
    modelUnavailableRe?: RegExp;
    statusCode?: unknown;
    resetAtHint?: number;
  },
): RunErrorKind {
  return classifyCliErrorWithTiming(diagnostic, opts).error;
}

export function forEachJsonLine(
  raw: string,
  visitor: (event: Record<string, unknown>) => void,
): void {
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        visitor(parsed as Record<string, unknown>);
      }
    } catch {
      // Ignore malformed or non-JSON log lines.
    }
  }
}

export function stableFields(value: unknown, fields: readonly string[]): Record<string, string | number> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const record = value as Record<string, unknown>;
  const result: Record<string, string | number> = {};
  for (const field of fields) {
    const item = record[field];
    if ((typeof item === 'string' && item.trim()) || typeof item === 'number') result[field] = item as string | number;
  }
  return result;
}
