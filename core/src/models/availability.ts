import type { ModelId } from '@ensem/shared';

export type DownReason =
  | 'not_installed'
  | 'not_logged_in'
  | 'model_unavailable'
  | 'rate_limited'
  | 'usage_limit';

export type ModelStatus =
  | { up: true }
  | { up: false; reason: DownReason; untilMs?: number; resetAt?: number };

const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 60_000;
const DEFAULT_USAGE_LIMIT_COOLDOWN_MS = 30 * 60_000;

interface DownEntry {
  reason: DownReason;
  untilMs?: number;
  resetAt?: number;
}

export class Availability {
  readonly #down = new Map<ModelId, DownEntry>();

  markDown(id: ModelId, reason: DownReason, untilMs?: number, resetAt?: number): void {
    if (reason === 'rate_limited') {
      const target = untilMs ?? Date.now() + DEFAULT_RATE_LIMIT_COOLDOWN_MS;
      this.#down.set(id, { reason, untilMs: target });
      return;
    }
    if (reason === 'usage_limit') {
      const explicitReset = resetAt ?? untilMs;
      const target = explicitReset ?? Date.now() + DEFAULT_USAGE_LIMIT_COOLDOWN_MS;
      this.#down.set(id, {
        reason,
        untilMs: target,
        ...(explicitReset !== undefined ? { resetAt: explicitReset } : {}),
      });
      return;
    }
    this.#down.set(id, { reason });
  }

  /**
   * 若错误属于通道不可用（未安装 / 未登录 / 模型未登记 / 请求过快 / 额度用尽），统一登记下线或冷却并返回 true。
   */
  recordError(
    id: ModelId,
    error: string | undefined,
    retryAfterMs?: number,
    resetAt?: number,
    now: number = Date.now(),
  ): boolean {
    if (error === 'usage_limit') {
      const explicitReset =
        resetAt ?? (retryAfterMs !== undefined ? now + retryAfterMs : undefined);
      this.markDown(
        id,
        'usage_limit',
        explicitReset ?? now + DEFAULT_USAGE_LIMIT_COOLDOWN_MS,
        explicitReset,
      );
      return true;
    }
    if (error === 'rate_limited') {
      const until =
        resetAt ??
        (retryAfterMs !== undefined ? now + retryAfterMs : now + DEFAULT_RATE_LIMIT_COOLDOWN_MS);
      this.markDown(id, 'rate_limited', until);
      return true;
    }
    if (
      error === 'not_installed' ||
      error === 'not_logged_in' ||
      error === 'model_unavailable'
    ) {
      this.markDown(id, error);
      return true;
    }
    return false;
  }

  clear(id: ModelId): void {
    this.#down.delete(id);
  }

  isUp(id: ModelId, now: number = Date.now()): boolean {
    return this.statusOf(id, now).up;
  }

  statusOf(id: ModelId, now: number = Date.now()): ModelStatus {
    const entry = this.#down.get(id);
    if (!entry) return { up: true };
    if (
      (entry.reason === 'rate_limited' || entry.reason === 'usage_limit') &&
      entry.untilMs !== undefined &&
      now >= entry.untilMs
    ) {
      this.#down.delete(id);
      return { up: true };
    }
    return {
      up: false,
      reason: entry.reason,
      ...(entry.untilMs !== undefined ? { untilMs: entry.untilMs } : {}),
      ...(entry.resetAt !== undefined ? { resetAt: entry.resetAt } : {}),
    };
  }
}
