import type { QualityRater, QualityScoreValue } from '@ensem/shared';

export interface QualityRatingItem {
  score: QualityScoreValue;
  reason: string;
  by: QualityRater;
}

export function computeAutoScore(rejections: number): number {
  return Math.min(5, Math.max(1, 5 - rejections));
}

export function computeFinalScore(
  autoScore: number,
  quality: readonly QualityRatingItem[],
): number {
  const userEntries = quality.filter((q) => q.by === 'user');
  if (userEntries.length > 0) {
    return userEntries[userEntries.length - 1]!.score;
  }

  const peerEntries = quality.filter((q) => q.by !== 'user');
  if (peerEntries.length === 0) {
    return autoScore;
  }
  const sum = autoScore + peerEntries.reduce((acc, item) => acc + item.score, 0);
  return sum / (1 + peerEntries.length);
}

export function computeQualityOnlyScore(
  quality: ReadonlyArray<{ score: number; by: string }>,
): number {
  const userEntries = quality.filter((q) => q.by === 'user');
  if (userEntries.length > 0) {
    return userEntries[userEntries.length - 1]!.score;
  }
  const sum = quality.reduce((acc, item) => acc + item.score, 0);
  return sum / quality.length;
}
