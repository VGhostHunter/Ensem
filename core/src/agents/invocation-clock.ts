import { createHash } from 'node:crypto';
import type { RenewalPolicy } from '@ensem/shared';
import type { InvocationActivity } from './types.ts';

const MAX_SEEN_EVENTS = 4096;
const MAX_PARTIAL_LINE_CHARS = 1024 * 1024;

/**
 * 把 CLI 的结构化输出转成「有效进展事件」。
 * 按行切分，跨数据包缓冲半行，并按事件键的哈希去重（只保留最近 4096 个）。
 */
export class ProgressScanner {
  readonly #extract: (line: string) => string[];
  readonly #seen = new Set<string>();
  #remainder = '';

  constructor(extract: (line: string) => string[]) {
    this.#extract = extract;
  }

  /** 返回本次数据中首次出现的有效事件数。 */
  scan(piece: string): number {
    const lines = (this.#remainder + piece).split('\n');
    this.#remainder = lines.pop() ?? '';
    if (this.#remainder.length > MAX_PARTIAL_LINE_CHARS) this.#remainder = '';
    let fresh = 0;
    for (const line of lines) {
      for (const key of this.#extract(line)) {
        const digest = createHash('sha256').update(key).digest('hex');
        if (this.#seen.has(digest)) continue;
        if (this.#seen.size >= MAX_SEEN_EVENTS) this.#seen.delete(this.#seen.values().next().value!);
        this.#seen.add(digest);
        fresh++;
      }
    }
    return fresh;
  }
}

export interface InvocationClockOptions {
  /** 没有策略时的固定时限。 */
  fixedMs: number;
  policy?: RenewalPolicy;
  /** 通道能否输出结构化进展；不能时只用首次检查时限，不续期。 */
  renewable: boolean;
  wallStart: number;
  monotonicStart: number;
}

export type DeadlineDecision = { action: 'renewed'; delayMs: number } | { action: 'expired' };

/**
 * 单次调用的时限状态机，全部用单调时钟计时，便于脱离子进程单测。
 * 到点时：近一个续期窗口内有新进展、且未到总上限，则续期；否则判定超时。
 */
export class InvocationClock {
  readonly activity: InvocationActivity;
  readonly #policy: RenewalPolicy | undefined;
  readonly #renewable: boolean;
  readonly #monotonicStart: number;
  #deadline: number;
  #lastProgress: number | undefined;

  constructor(o: InvocationClockOptions) {
    this.#policy = o.policy;
    this.#renewable = o.renewable;
    this.#monotonicStart = o.monotonicStart;
    const initialMs = o.policy ? o.policy.initialSeconds * 1000 : o.fixedMs;
    this.#deadline = o.monotonicStart + initialMs;
    this.activity = { extensions: 0, deadlineAt: o.wallStart + initialMs };
  }

  /** 距离当前截止点还有多久（毫秒，向上取整，不小于 0）。 */
  delayMs(now: number): number {
    return Math.max(0, Math.ceil(this.#deadline - now));
  }

  /** 记录一次有效进展；返回是否为本次调用的首个进展。 */
  recordProgress(now: number, wallNow: number): boolean {
    this.#lastProgress = now;
    const first = this.activity.firstProgressAt === undefined;
    this.activity.firstProgressAt ??= wallNow;
    this.activity.lastProgressAt = wallNow;
    return first;
  }

  onDeadline(now: number, wallNow: number): DeadlineDecision {
    const policy = this.#policy;
    if (!policy || !this.#renewable) return { action: 'expired' };
    const maxDeadline = this.#monotonicStart + policy.maxSeconds * 1000;
    const extensionMs = policy.extensionSeconds * 1000;
    const recentlyActive = this.#lastProgress !== undefined && this.#lastProgress >= now - extensionMs;
    if (now >= maxDeadline || this.#deadline >= maxDeadline || !recentlyActive) return { action: 'expired' };
    // 每次续期消耗掉已有进展，下一个窗口需要新的进展才能再续。
    this.#lastProgress = undefined;
    this.#deadline = Math.min(now + extensionMs, maxDeadline);
    this.activity.deadlineAt = wallNow + (this.#deadline - now);
    this.activity.extensions++;
    return { action: 'renewed', delayMs: this.delayMs(now) };
  }
}
