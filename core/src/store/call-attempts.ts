import type { DatabaseSync } from 'node:sqlite';
import type { CallAttempt, CallOutcome } from '@ensem/shared';
import type { InsertCallInput } from './types.ts';

/** Both normal completion and planning's atomic split settle the same budget reservations. */
export function settleCallInTx(
  db: DatabaseSync,
  input: InsertCallInput,
  ids: readonly string[],
  unfinishedOutcome: CallOutcome = 'unknown',
): void {
  const endedAt = input.createdAt ?? Date.now();
  const threadId = input.threadId ?? null;
  let projectId = input.projectId || null;
  if (projectId === null && threadId !== null) {
    const linked = db
      .prepare('SELECT project_id FROM chat_threads WHERE id = ?')
      .get(threadId) as { project_id: string | null } | undefined;
    if (linked?.project_id) {
      projectId = linked.project_id;
    }
  }

  const attempts: CallAttempt[] = [];
  const read = db.prepare('SELECT state, launching_at, attempt_json FROM call_reservations WHERE id = ?');
  const remove = db.prepare('DELETE FROM call_reservations WHERE id = ?');
  for (const id of ids) {
    const row = read.get(id);
    if (!row) {
      // Shutdown can reconcile a dispatch before its child finishes unwinding.
      const recovered = db
        .prepare(
          `DELETE FROM calls WHERE id = ? AND project_id IS ? AND thread_id IS ? AND requirement_id IS ?
           RETURNING attempts_json`,
        )
        .get('interrupted-' + id, projectId, threadId, input.requirementId);
      if (typeof recovered?.attempts_json === 'string') {
        attempts.push(...(JSON.parse(recovered.attempts_json) as CallAttempt[]));
      }
      continue;
    }
    const raw = row.attempt_json;
    if (typeof raw === 'string' && (row.state === 'dispatched' || row.launching_at !== null)) {
      const attempt: CallAttempt = JSON.parse(raw);
      if (row.state === 'reserved') {
        attempt.launchUnconfirmed = true;
        attempt.startedAt = Number(row.launching_at);
        attempt.outcome = 'unknown';
        attempt.endedAt = endedAt;
      } else if (attempt.outcome === 'running') {
        attempt.outcome = unfinishedOutcome;
        attempt.endedAt = endedAt;
      }
      attempts.push(attempt);
    }
    remove.run(id);
  }
  db.prepare(
    `INSERT INTO calls
      (id, project_id, thread_id, requirement_id, model_id, role, round, verdict, duration_ms, invocations, cost_usd, session_id, created_at, attempts_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    projectId,
    threadId,
    input.requirementId,
    input.modelId,
    input.role,
    input.round,
    input.verdict ?? null,
    input.durationMs,
    Math.max(0, input.invocations ?? 1),
    input.costUsd ?? null,
    input.sessionId ?? null,
    endedAt,
    JSON.stringify(attempts),
  );
}
