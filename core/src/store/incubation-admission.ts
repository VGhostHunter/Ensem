import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { normalizeDirPath } from './mappers.ts';
import { inImmediateTx, isStoredOwnerAlive } from './tx.ts';
import type { ClaimIncubationAdmissionInput, ClaimIncubationAdmissionResult } from './types.ts';

interface IncubationAdmissionRow {
  thread_id: string;
  target_dir: string;
  incubation_id: string;
  owner_id: string;
  claimed_at: number;
}

function findActiveIncubationByThread(db: DatabaseSync, threadId: string) {
  return db.prepare(`
    SELECT id, owner_id, claimed_at FROM incubations
    WHERE thread_id = ? AND stage NOT IN ('completed', 'failed')
  `).get(threadId) as { id: string; owner_id: string | null; claimed_at: number | null } | undefined;
}

export function findRunningChatTurnId(db: DatabaseSync, threadId: string): string | undefined {
  const turn = db.prepare("SELECT id FROM chat_turns WHERE thread_id = ? AND status = 'running'")
    .get(threadId) as { id: string } | undefined;
  return turn?.id;
}

export function releaseIncubationAdmissionRow(db: DatabaseSync, threadId: string, ownerId: string): void {
  db.prepare('DELETE FROM incubation_admissions WHERE thread_id = ? AND owner_id = ?')
    .run(threadId, ownerId);
}

function keepLiveAdmission(db: DatabaseSync, row: IncubationAdmissionRow): boolean {
  if (isStoredOwnerAlive(db, row.owner_id, row.claimed_at)) return true;
  releaseIncubationAdmissionRow(db, row.thread_id, row.owner_id);
  return false;
}

function readAdmission(db: DatabaseSync, key: 'thread_id' | 'target_dir', value: string) {
  return db.prepare(`SELECT * FROM incubation_admissions WHERE ${key} = ?`)
    .get(value) as IncubationAdmissionRow | undefined;
}

function findLiveAdmission(db: DatabaseSync, key: 'thread_id' | 'target_dir', value: string) {
  const row = readAdmission(db, key, value);
  return row && keepLiveAdmission(db, row) ? row : undefined;
}

export function readLiveIncubationAdmissionId(db: DatabaseSync, threadId: string): string | undefined {
  const row = readAdmission(db, 'thread_id', threadId);
  return row && isStoredOwnerAlive(db, row.owner_id, row.claimed_at) ? row.incubation_id : undefined;
}

/** Call under the thread mutation transaction, including any stale claim cleanup. */
export function findBlockingIncubationId(db: DatabaseSync, threadId: string): string | undefined {
  return findActiveIncubationByThread(db, threadId)?.id ??
    findLiveAdmission(db, 'thread_id', threadId)?.incubation_id;
}

export function claimIncubationAdmissionRow(
  db: DatabaseSync,
  input: ClaimIncubationAdmissionInput,
): ClaimIncubationAdmissionResult {
  const { threadId, ownerId, expectedIncubationId } = input;
  const targetDir = normalizeDirPath(input.targetDir);

  return inImmediateTx(db, () => {
    const thread = db.prepare('SELECT status FROM chat_threads WHERE id = ?').get(threadId);
    if (!thread) return { status: 'not_found' };
    if (thread.status === 'archived') return { status: 'archived' };

    const turnId = findRunningChatTurnId(db, threadId);
    if (turnId) return { status: 'turn_busy', turnId };

    const liveThreadClaim = findLiveAdmission(db, 'thread_id', threadId);
    if (liveThreadClaim) {
      return { status: 'thread_busy', incubationId: liveThreadClaim.incubation_id };
    }
    const activeIncubation = findActiveIncubationByThread(db, threadId);
    if (activeIncubation && (
      activeIncubation.id !== expectedIncubationId ||
      isStoredOwnerAlive(db, activeIncubation.owner_id ?? undefined, activeIncubation.claimed_at ?? undefined)
    )) {
      return { status: 'thread_busy', incubationId: activeIncubation.id };
    }
    if (!activeIncubation && expectedIncubationId !== undefined) {
      return { status: 'thread_busy', incubationId: expectedIncubationId };
    }

    const activeTarget = db.prepare(`
      SELECT id FROM incubations WHERE target_dir = ? AND thread_id != ? AND stage NOT IN ('completed', 'failed')
    `).get(targetDir, threadId) as { id: string } | undefined;
    const busyTargetId = activeTarget?.id ?? findLiveAdmission(db, 'target_dir', targetDir)?.incubation_id;
    if (busyTargetId) return { status: 'target_dir_busy', incubationId: busyTargetId };

    const incubationId = expectedIncubationId ?? randomUUID();
    db.prepare(`
      INSERT INTO incubation_admissions (thread_id, target_dir, incubation_id, owner_id, claimed_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(threadId, targetDir, incubationId, ownerId, Date.now());
    return { status: 'claimed', incubationId };
  });
}

export function reapIncubationAdmissionRows(db: DatabaseSync): void {
  inImmediateTx(db, () => {
    const claims = db.prepare('SELECT * FROM incubation_admissions').all() as unknown as IncubationAdmissionRow[];
    for (const claim of claims) keepLiveAdmission(db, claim);
  });
}
