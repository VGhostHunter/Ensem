import { describe, expect, it } from 'vitest';
import { InvocationClock, ProgressScanner } from './invocation-clock.ts';

const policy = { initialSeconds: 10, extensionSeconds: 5, maxSeconds: 18 };

function clock(over: { renewable?: boolean; withPolicy?: boolean } = {}) {
  return new InvocationClock({
    fixedMs: 3000,
    renewable: over.renewable ?? true,
    wallStart: 1_000_000,
    monotonicStart: 0,
    ...(over.withPolicy === false ? {} : { policy }),
  });
}

describe('InvocationClock', () => {
  it('uses the fixed limit without a policy', () => {
    const c = clock({ withPolicy: false });
    expect(c.delayMs(0)).toBe(3000);
    expect(c.activity.deadlineAt).toBe(1_003_000);
    expect(c.onDeadline(3000, 1_003_000)).toEqual({ action: 'expired' });
  });

  it('expires at the first check when no progress arrived', () => {
    const c = clock();
    expect(c.delayMs(0)).toBe(10_000);
    expect(c.onDeadline(10_000, 1_010_000)).toEqual({ action: 'expired' });
  });

  it('renews once per progress, never past the maximum', () => {
    const c = clock();
    expect(c.recordProgress(9_000, 1_009_000)).toBe(true);
    expect(c.onDeadline(10_000, 1_010_000)).toEqual({ action: 'renewed', delayMs: 5_000 });
    expect(c.activity).toMatchObject({ extensions: 1, deadlineAt: 1_015_000, firstProgressAt: 1_009_000 });
    // 新窗口内没有新进展：不能再续。
    expect(c.onDeadline(15_000, 1_015_000)).toEqual({ action: 'expired' });
  });

  it('caps the last extension at the maximum and then expires', () => {
    const c = clock();
    c.recordProgress(9_900, 0);
    expect(c.onDeadline(10_000, 0)).toEqual({ action: 'renewed', delayMs: 5_000 });
    c.recordProgress(14_900, 0);
    expect(c.onDeadline(15_000, 0)).toEqual({ action: 'renewed', delayMs: 3_000 });
    c.recordProgress(17_900, 0);
    expect(c.onDeadline(18_000, 0)).toEqual({ action: 'expired' });
  });

  it('ignores progress older than one extension window', () => {
    const c = clock();
    c.recordProgress(1_000, 0);
    expect(c.onDeadline(10_000, 0)).toEqual({ action: 'expired' });
  });

  it('never renews a final-only channel', () => {
    const c = clock({ renewable: false });
    c.recordProgress(9_900, 0);
    expect(c.onDeadline(10_000, 0)).toEqual({ action: 'expired' });
  });

  it('reports the first progress only once', () => {
    const c = clock();
    expect(c.recordProgress(1, 11)).toBe(true);
    expect(c.recordProgress(2, 12)).toBe(false);
    expect(c.activity).toMatchObject({ firstProgressAt: 11, lastProgressAt: 12 });
  });
});

describe('ProgressScanner', () => {
  const scanner = () => new ProgressScanner((line) => (line.startsWith('ev:') ? [line] : []));

  it('counts only complete lines and joins split chunks', () => {
    const s = scanner();
    expect(s.scan('ev:a\nev:')).toBe(1);
    expect(s.scan('b\n')).toBe(1);
  });

  it('deduplicates repeated events', () => {
    const s = scanner();
    expect(s.scan('ev:a\nev:a\nnoise\n')).toBe(1);
    expect(s.scan('ev:a\n')).toBe(0);
  });

  it('drops an oversized partial line instead of growing without bound', () => {
    const s = scanner();
    expect(s.scan('x'.repeat(1024 * 1024 + 1))).toBe(0);
    expect(s.scan('ev:a\n')).toBe(1);
  });
});
