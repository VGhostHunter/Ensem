import { execFileSync } from 'node:child_process';
import { uptime } from 'node:os';
import type { DatabaseSync } from 'node:sqlite';
import { types } from 'node:util';
import type { DiscussionQaEntry } from '@ensem/shared';

export class DispatchChangedError extends Error {}

type DisallowPromise<T> = [T] extends [never]
  ? unknown
  : T extends PromiseLike<unknown>
    ? never
    : unknown;

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

/**
 * 在 SQLite 连接上以 `BEGIN IMMEDIATE` 独占写锁执行原子事务。
 * 重入时使用保存点，允许外层捕获错误并继续自己的事务。
 * 回调必须同步，声明为 async 的函数在执行前拒绝。
 */
export function inImmediateTx<T>(db: DatabaseSync, fn: () => T & DisallowPromise<T>): T {
  if (types.isAsyncFunction(fn)) throw new TypeError('inImmediateTx callback must be synchronous');
  const nested = db.isTransaction;
  db.exec(nested ? 'SAVEPOINT ensem_nested' : 'BEGIN IMMEDIATE');
  try {
    const out = fn() as T;
    if (isPromiseLike(out)) {
      if (types.isPromise(out)) void out.catch(() => {});
      throw new TypeError('inImmediateTx callback must be synchronous (Promise returned)');
    }
    if (db.isTransaction) {
      db.exec(nested ? 'RELEASE ensem_nested' : 'COMMIT');
    }
    return out;
  } catch (err) {
    if (db.isTransaction) {
      db.exec(nested ? 'ROLLBACK TO ensem_nested; RELEASE ensem_nested' : 'ROLLBACK');
    }
    throw err;
  }
}

const STALE_NON_PID_CLAIM_TTL_MS = 120_000;
const LIVE_IN_PROCESS_OWNERS = new Set<string>();
// Legacy custom IDs only need a tombstone while their last claim can be fresh.
const CLOSED_IN_PROCESS_OWNERS = new Map<string, number>();

export interface ProcessBirthProbe {
  pidBirthMs?: (pid: number) => number | undefined;
  bootTimeMs?: () => number | undefined;
}

const processBirthProbes = new WeakMap<DatabaseSync, ProcessBirthProbe>();

export function setProcessBirthProbe(db: DatabaseSync, probe: ProcessBirthProbe): void {
  processBirthProbes.set(db, probe);
}

export function registerLiveOwner(ownerId: string): void {
  CLOSED_IN_PROCESS_OWNERS.delete(ownerId);
  LIVE_IN_PROCESS_OWNERS.add(ownerId);
}

export function unregisterLiveOwner(ownerId: string): void {
  if (!LIVE_IN_PROCESS_OWNERS.delete(ownerId)) return;
  if (!ownerId.startsWith(`pid:${process.pid}:orch-`)) {
    const now = Date.now();
    for (const [id, deadline] of CLOSED_IN_PROCESS_OWNERS) {
      if (deadline > now) break;
      CLOSED_IN_PROCESS_OWNERS.delete(id);
    }
    CLOSED_IN_PROCESS_OWNERS.set(ownerId, now + STALE_NON_PID_CLAIM_TTL_MS);
  }
}

function readPidBirthMs(pid: number): number | undefined {
  const start = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
    encoding: 'utf8', env: { LC_ALL: 'C', TZ: 'UTC' }, timeout: 1_000, stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  return start ? Date.parse(`${start} GMT`) : undefined;
}

function readBootTimeMs(): number {
  return Date.now() - uptime() * 1_000;
}

function knownTime(read: () => number | undefined): number | undefined {
  try {
    const value = read();
    return Number.isFinite(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function isOsPidAlive(pid: number, claimedAt: number | undefined, pidBirthMs: (pid: number) => number | undefined): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EPERM') return false;
  }
  if (claimedAt === undefined) return true;
  // Old CLI claims have no instance ID. A process born after the claim cannot own it.
  // ps reports whole seconds. Keep ambiguous and inaccessible live processes protected.
  const startedAt = knownTime(() => pidBirthMs(pid));
  return startedAt === undefined || startedAt <= claimedAt;
}

export function isClaimOwnerAlive(
  claimedBy: string | undefined,
  claimedAt: number | undefined,
  now: number = Date.now(),
  pidBirthMs = readPidBirthMs,
): boolean {
  if (!claimedBy) return false;
  if (LIVE_IN_PROCESS_OWNERS.has(claimedBy)) return true;
  const closedUntil = CLOSED_IN_PROCESS_OWNERS.get(claimedBy);
  if (closedUntil !== undefined) {
    if (now < closedUntil) return false;
    CLOSED_IN_PROCESS_OWNERS.delete(claimedBy);
  }

  const pidMatch = /^pid:(\d+):/.exec(claimedBy);
  if (pidMatch?.[1]) {
    const pid = Number(pidMatch[1]);
    if (pid === process.pid) {
      if (claimedBy.startsWith(`pid:${process.pid}:orch-`)) {
        return LIVE_IN_PROCESS_OWNERS.has(claimedBy);
      }
      return claimedAt === undefined || now - claimedAt < STALE_NON_PID_CLAIM_TTL_MS;
    }
    return isOsPidAlive(pid, claimedAt, pidBirthMs);
  }

  return claimedAt === undefined || now - claimedAt < STALE_NON_PID_CLAIM_TTL_MS;
}

export function isStoredOwnerAlive(db: DatabaseSync, owner: string | undefined, claimedAt?: number, now = Date.now()): boolean {
  const instance = owner && /^pid:\d+:orch-[^:]+:daemon:(.+)$/.exec(owner)?.[1];
  if (instance) {
    const current = db.prepare("SELECT value FROM schema_meta WHERE key = 'daemon_instance'").get();
    if (current?.value !== instance) return false;
  }
  return isClaimOwnerAlive(owner, claimedAt, now, processBirthProbes.get(db)?.pidBirthMs);
}

const PGID_BIRTH_SKEW_TOLERANCE_MS = 2_000;

function queryLeaderBirthMs(pgid: number, probe?: ProcessBirthProbe): number | undefined {
  // The process leader and system boot time are independently available on restricted hosts.
  const startedAt = knownTime(() => (probe?.pidBirthMs ?? readPidBirthMs)(pgid));
  const bootedAt = knownTime(probe?.bootTimeMs ?? readBootTimeMs);
  if (startedAt === undefined) return bootedAt;
  return bootedAt === undefined ? startedAt : Math.max(startedAt, bootedAt);
}

export function workspaceProcessAlive(
  db: DatabaseSync,
  requirementId: string,
  getPgidBirthMs?: (pgid: number) => number | undefined,
): boolean {
  const row = db
    .prepare(
      `SELECT wp.pgid, COALESCE(wp.registered_at, r.claimed_at) AS registered_at
       FROM workspace_processes wp
       LEFT JOIN requirements r ON r.id = wp.requirement_id
       WHERE wp.requirement_id = ?`,
    )
    .get(requirementId) as { pgid: number; registered_at: number | null } | undefined;
  if (!row) return false;

  const deleteStaleRow = (): false => {
    db.prepare('DELETE FROM workspace_processes WHERE requirement_id = ? AND pgid = ?').run(
      requirementId,
      row.pgid,
    );
    return false;
  };

  try {
    process.kill(-row.pgid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
      return deleteStaleRow();
    }
    // EPERM falls through: another user's process group owns this pgid; verify birth time below.
  }

  if (row.registered_at !== null && row.registered_at !== undefined) {
    const birthMs = getPgidBirthMs ? getPgidBirthMs(row.pgid) : queryLeaderBirthMs(row.pgid, processBirthProbes.get(db));
    if (
      birthMs !== undefined &&
      Number.isFinite(birthMs) &&
      birthMs > Number(row.registered_at) + PGID_BIRTH_SKEW_TOLERANCE_MS
    ) {
      return deleteStaleRow();
    }
  }
  return true;
}

export function mergeDiscussionQa(
  existing: readonly DiscussionQaEntry[] | undefined,
  incoming: readonly DiscussionQaEntry[],
): DiscussionQaEntry[] {
  const merged: DiscussionQaEntry[] = [];
  const indexByNorm = new Map<string, number>();
  const indexByItemId = new Map<string, number>();

  for (const entry of [...(existing ?? []), ...incoming]) {
    const q = entry.question.trim();
    if (!q) continue;
    const norm = q.toLowerCase();
    const prevIdx =
      (entry.inboxItemId !== undefined ? indexByItemId.get(entry.inboxItemId) : undefined) ??
      indexByNorm.get(norm);
    const nextEntry: DiscussionQaEntry = {
      question: q,
      answer: entry.answer,
      ...(entry.inboxItemId !== undefined ? { inboxItemId: entry.inboxItemId } : {}),
    };
    if (prevIdx !== undefined) {
      const prev = merged[prevIdx]!;
      merged[prevIdx] = {
        question: q,
        answer: entry.answer,
        ...((entry.inboxItemId ?? prev.inboxItemId) !== undefined
          ? { inboxItemId: entry.inboxItemId ?? prev.inboxItemId }
          : {}),
      };
      indexByNorm.set(norm, prevIdx);
      if (merged[prevIdx]!.inboxItemId) {
        indexByItemId.set(merged[prevIdx]!.inboxItemId!, prevIdx);
      }
    } else {
      const idx = merged.length;
      indexByNorm.set(norm, idx);
      if (nextEntry.inboxItemId) {
        indexByItemId.set(nextEntry.inboxItemId, idx);
      }
      merged.push(nextEntry);
    }
  }
  return merged;
}
