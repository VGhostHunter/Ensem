import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { AGENT_ROLES, inModelScopes, projectRoleAllows, redactSecrets, redactUnknown } from '@ensem/shared';
import type {
  AgentRole,
  CallAttempt,
  CallRecord,
  InvocationScope,
  QualityEntry,
  Project,
  Requirement,
} from '@ensem/shared';
import { getChatThreadRow, insertMessageRow, listMessagesRows } from './chats-repo.ts';
import { readDelegationRow } from './delegations-repo.ts';
import { settleCallInTx } from './call-attempts.ts';
import { writeEventRow } from './events-repo.ts';
import { mapCall, mapScore } from './mappers.ts';
import { getProjectRow } from './projects-repo.ts';
import { getRequirementRow, updateRequirementInTx } from './requirements-repo.ts';
import { ownedByScope } from './scope.ts';
import { DispatchChangedError, inImmediateTx, isStoredOwnerAlive, workspaceProcessAlive } from './tx.ts';
import type {
  InsertCallInput,
  InsertCallOptions,
  InsertQualityScoreInput,
  ReserveInvocationOptions,
  UpdateCallPatch,
} from './types.ts';

export { insertMessageRow, listMessagesRows };

interface ReservationRow {
  id: string;
  project_id: string | null;
  thread_id: string | null;
  requirement_id: string | null;
  model_id: string;
  role: string;
  round: number;
  owner_id: string;
  state: string;
  launching_at: number | null;
  created_at: number;
  attempt_json: string | null;
}

const RESERVATION_COLUMNS =
  'id, project_id, thread_id, requirement_id, model_id, role, round, owner_id, state, launching_at, created_at, attempt_json';

function matchesReviewCandidate(
  req: Requirement | undefined, phase: 'reviewing' | 'critic', head: string, base: string,
): req is Requirement {
  if (!req || req.phase !== phase) return false;
  const expectedHead = phase === 'critic'
    ? req.approvedCommit ?? req.phasePayload.candidateHeadSha : req.phasePayload.candidateHeadSha;
  const expectedBase = phase === 'critic'
    ? req.approvedBase ?? req.phasePayload.candidateBaseSha : req.phasePayload.candidateBaseSha;
  return expectedHead === head && (expectedBase === undefined || expectedBase === base);
}

function readReviewAttempt(attempt: Partial<CallAttempt>) {
  const { phase, candidateHeadSha: head, candidateBaseSha: base } = attempt;
  if ((phase !== 'reviewing' && phase !== 'critic') || head === undefined || base === undefined) return undefined;
  return { phase, head, base };
}

function rememberReviewLaunchInTx(db: DatabaseSync, row: ReservationRow): void {
  if (!row.requirement_id || !row.attempt_json) return;
  const candidate = readReviewAttempt(JSON.parse(row.attempt_json) as CallAttempt);
  if (!candidate) return;
  const req = getRequirementRow(db, row.requirement_id);
  if (!matchesReviewCandidate(req, candidate.phase, candidate.head, candidate.base) || req.projectId !== row.project_id) return;
  const key = candidate.phase === 'critic' ? 'attemptedCritics' : 'attemptedReviewers';
  const attempted = req.phasePayload[key] ?? [];
  if (attempted.includes(row.model_id)) return;
  updateRequirementInTx(db, req.id, {
    phasePayload: { ...req.phasePayload, candidateBaseSha: candidate.base, [key]: [...attempted, row.model_id] },
  });
}

function hasLaunchIntent(row: ReservationRow): boolean {
  return row.state !== 'reserved' || row.launching_at !== null;
}

function promoteReservationToInterruptedCallInTx(db: DatabaseSync, row: ReservationRow): void {
  // With launch intent but no surviving confirmation, recovery counts the same
  // possibly started invocation for both budget and review exclusions.
  if (row.state === 'reserved') rememberReviewLaunchInTx(db, row);
  const callId = `interrupted-${row.id}`;
  const safeRole: AgentRole =
    row.role === 'writer' ||
    row.role === 'reviewer' ||
    row.role === 'critic' ||
    row.role === 'main' ||
    row.role === 'discussant'
      ? row.role
      : 'main';
  settleCallInTx(
    db,
    {
      id: callId,
      projectId: row.project_id,
      ...(row.thread_id ? { threadId: row.thread_id } : {}),
      requirementId: row.requirement_id ?? null,
      modelId: row.model_id || 'unknown',
      role: safeRole,
      round: Math.max(1, Number(row.round ?? 1)),
      verdict: 'interrupted',
      durationMs: 0,
    },
    [row.id],
    'interrupted',
  );
}

export function reconcileInvocationsInTx(
  db: DatabaseSync,
  scope: InvocationScope,
  now: number,
): { aliveCount: number; promotedCount: number } {
  const owned = ownedByScope(scope);
  const resRows = db
    .prepare(
      `SELECT ${RESERVATION_COLUMNS}
       FROM call_reservations WHERE ${owned.sql}`,
    )
    .all(owned.param) as unknown as ReservationRow[];

  let aliveCount = 0;
  let promotedCount = 0;
  const deleteStmt = db.prepare('DELETE FROM call_reservations WHERE id = ?');
  for (const row of resRows) {
    if (isStoredOwnerAlive(db, row.owner_id, row.created_at, now)) {
      aliveCount += 1;
    } else if (!hasLaunchIntent(row)) {
      deleteStmt.run(row.id);
    } else {
      promoteReservationToInterruptedCallInTx(db, row);
      promotedCount += 1;
    }
  }
  return { aliveCount, promotedCount };
}

export function reconcileProjectInvocationsInTx(
  db: DatabaseSync,
  projectId: string,
  now: number,
): { aliveCount: number; promotedCount: number } {
  return reconcileInvocationsInTx(db, { projectId }, now);
}

export function reconcileInvocationsRow(db: DatabaseSync, scope: InvocationScope): number {
  const now = Date.now();
  return inImmediateTx(db, () => reconcileInvocationsInTx(db, scope, now).promotedCount);
}

export function reconcileProjectInvocationsRow(db: DatabaseSync, projectId: string): number {
  return reconcileInvocationsRow(db, { projectId });
}

export function countCallsRow(db: DatabaseSync, scope: InvocationScope): number {
  const owned = ownedByScope(scope);
  const row = db
    .prepare(`SELECT COALESCE(SUM(invocations), 0) AS n FROM calls WHERE ${owned.sql}`)
    .get(owned.param) as { n: number };
  return Number(row.n);
}

export function countProjectCallsRow(db: DatabaseSync, projectId: string): number {
  return countCallsRow(db, { projectId });
}

function projectModelDenial(
  project: Project,
  dispatch?: Pick<ReserveInvocationOptions, 'modelId' | 'role' | 'actualModel' | 'channel'>,
): string | undefined {
  if (dispatch?.modelId !== undefined && !project.allowedModels.includes(dispatch.modelId)) {
    return 'Model removed from project before dispatch: ' + dispatch.modelId;
  }
  if (dispatch?.role && dispatch.modelId && !projectRoleAllows(project, dispatch.role, dispatch.modelId)) {
    return 'Model removed from project role before dispatch: ' + dispatch.modelId;
  }
  const scopes = project.config.modelScopes;
  if (scopes && (!dispatch?.modelId || !dispatch.channel || !dispatch.actualModel ||
    !inModelScopes(dispatch.channel, dispatch.actualModel, scopes))) return 'Model channel or version outside project permissions';
  return undefined;
}

export function reserveInvocationRow(
  db: DatabaseSync,
  scope: InvocationScope,
  ownerId: string,
  opts?: ReserveInvocationOptions,
): string | null {
  const now = Date.now();
  if ('threadId' in scope) {
    return inImmediateTx(db, () => {
      const thread = getChatThreadRow(db, scope.threadId);
      if (!thread) throw new Error(`Chat thread not found: ${scope.threadId}`);
      if (thread.status === 'archived') {
        throw new DispatchChangedError('Chat thread archived before dispatch');
      }
      if (opts?.modelId !== undefined && !thread.participants.includes(opts.modelId)) {
        throw new DispatchChangedError(
          'Model removed from chat thread before dispatch: ' + opts.modelId,
        );
      }
      const project = thread.projectId ? getProjectRow(db, thread.projectId) : undefined;
      const denied = project && projectModelDenial(project, opts);
      if (denied) throw new DispatchChangedError(denied);
      const { aliveCount } = reconcileInvocationsInTx(db, { threadId: thread.id }, now);
      const persisted = countCallsRow(db, { threadId: thread.id });
      if (persisted + aliveCount >= thread.callBudget) {
        return null;
      }

      const reservationId = randomUUID();
      const attempt: CallAttempt = {
        id: reservationId,
        outcome: 'running',
        startedAt: now,
        extensions: 0,
        ...(opts?.phase ? { phase: opts.phase } : {}),
        ...(opts?.actualModel ? { actualModel: opts.actualModel } : {}),
        ...(opts?.reasoningEffort ? { reasoningEffort: opts.reasoningEffort } : {}),
        ...(opts?.channel ? { channel: opts.channel } : {}),
        ...(opts?.resumedSession !== undefined ? { resumedSession: opts.resumedSession } : {}),
        ...(opts?.promptChars !== undefined ? { promptChars: opts.promptChars } : {}),
        ...(opts?.incrementalChars !== undefined ? { incrementalChars: opts.incrementalChars } : {}),
        ...(opts?.cumulativeHistoryChars !== undefined
          ? { cumulativeHistoryChars: opts.cumulativeHistoryChars }
          : {}),
      };
      db.prepare(
        `INSERT INTO call_reservations (id, project_id, thread_id, requirement_id, model_id, role, round, owner_id, state, created_at, attempt_json)
         VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        reservationId,
        thread.projectId ?? null,
        thread.id,
        opts?.modelId ?? 'unknown',
        opts?.role ?? 'discussant',
        Math.max(1, opts?.round ?? 1),
        ownerId,
        opts?.state ?? 'dispatched',
        now,
        JSON.stringify(attempt),
      );
      return reservationId;
    });
  }

  const projectId = scope.projectId;
  return inImmediateTx(db, () => {
    const proj = getProjectRow(db, projectId);
    if (!proj) throw new Error(`Project not found: ${projectId}`);

    if (proj.status !== 'active') throw new DispatchChangedError('Project paused before dispatch');
    const denied = projectModelDenial(proj, opts);
    if (denied) throw new DispatchChangedError(denied);
    const { aliveCount } = reconcileProjectInvocationsInTx(db, projectId, now);
    const persisted = countProjectCallsRow(db, projectId);
    if (persisted + aliveCount >= proj.config.callBudget) {
      return null;
    }

    const reservationId = randomUUID();
    const candidate = opts?.reviewCandidate;
    const req = opts?.requirementId ? getRequirementRow(db, opts.requirementId) : undefined;
    const phase = req?.phase ?? opts?.phase;
    if (candidate) {
      const expectedPhase = candidate.phase ?? 'reviewing';
      const roleLabel = expectedPhase === 'critic' ? 'Critic' : 'Reviewer';
      if (
        !matchesReviewCandidate(req, expectedPhase, candidate.headSha, candidate.baseSha) ||
        req.projectId !== projectId ||
        req.claimedBy !== ownerId ||
        !opts.modelId ||
        workspaceProcessAlive(db, req.id)
      ) {
        throw new DispatchChangedError(
          `${expectedPhase === 'critic' ? 'Critic' : 'Review'} candidate or workspace ownership changed before dispatch`,
        );
      }
      const attemptedKey = expectedPhase === 'critic' ? 'attemptedCritics' : 'attemptedReviewers';
      const attempted = req.phasePayload[attemptedKey] ?? [];
      const pending = db.prepare(`
        SELECT 1 FROM call_reservations WHERE project_id = ? AND requirement_id = ? AND state = 'reserved'
      `).get(projectId, req.id);
      if (pending) throw new DispatchChangedError(`${roleLabel} launch already reserved`);
      if (candidate.repair) {
        if (attempted.at(-1) !== opts.modelId) {
          throw new DispatchChangedError(`${roleLabel} changed before schema repair`);
        }
      } else if (attempted.length >= 2 || attempted.includes(opts.modelId)) {
        throw new DispatchChangedError(`${roleLabel} already dispatched or candidate retry limit reached`);
      } else if (opts.state !== 'reserved') {
        // Older callers can record a lease for a process that is already started.
        updateRequirementInTx(db, req.id, {
          phasePayload: {
            ...req.phasePayload,
            candidateBaseSha: candidate.baseSha,
            [attemptedKey]: [...attempted, opts.modelId],
          },
        });
      }
    }
    const attempt: CallAttempt = {
      id: reservationId,
      outcome: 'running',
      startedAt: now,
      extensions: 0,
      ...(phase ? { phase } : {}),
      ...(opts?.actualModel ? { actualModel: opts.actualModel } : {}),
      ...(opts?.reasoningEffort ? { reasoningEffort: opts.reasoningEffort } : {}),
      ...(opts?.channel ? { channel: opts.channel } : {}),
      ...(opts?.resumedSession !== undefined ? { resumedSession: opts.resumedSession } : {}),
      ...(candidate
        ? { candidateHeadSha: candidate.headSha, candidateBaseSha: candidate.baseSha }
        : {}),
    };
    db.prepare(
      `INSERT INTO call_reservations (id, project_id, thread_id, requirement_id, model_id, role, round, owner_id, state, created_at, attempt_json)
       VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      reservationId,
      projectId,
      opts?.requirementId ?? null,
      opts?.modelId ?? 'unknown',
      opts?.role ?? 'main',
      Math.max(1, opts?.round ?? 1),
      ownerId,
      opts?.state ?? 'dispatched',
      now,
      JSON.stringify(attempt),
    );
    return reservationId;
  });
}

export function reserveProjectInvocationRow(
  db: DatabaseSync,
  projectId: string,
  ownerId: string,
  opts?: ReserveInvocationOptions,
): string | null {
  return reserveInvocationRow(db, { projectId }, ownerId, opts);
}

export function releaseProjectInvocationsRow(
  db: DatabaseSync,
  reservationIds: readonly string[],
): void {
  if (reservationIds.length === 0) return;
  inImmediateTx(db, () => {
    const stmt = db.prepare('DELETE FROM call_reservations WHERE id = ?');
    for (const id of reservationIds) {
      stmt.run(id);
    }
  });
}

export function beginInvocationLaunchRow(db: DatabaseSync, id: string): boolean {
  return inImmediateTx(db, () => {
    const reservation = db.prepare(
      `SELECT ${RESERVATION_COLUMNS}
        FROM call_reservations WHERE id = ? AND state = 'reserved' AND launching_at IS NULL`,
    ).get(id) as ReservationRow | undefined;
    if (!reservation) return false;
    const thread = reservation.thread_id ? getChatThreadRow(db, String(reservation.thread_id)) : undefined;
    if (reservation.thread_id && (!thread || thread.status === 'archived' ||
      (reservation.model_id !== 'unknown' && !thread.participants.includes(String(reservation.model_id))))) return false;
    const projectId = thread ? thread.projectId : reservation.project_id;
    if (projectId) {
      const project = getProjectRow(db, String(projectId));
      if (!project || (!thread && project.status !== 'active')) return false;
      const role = AGENT_ROLES.find(value => value === reservation.role);
      const attempt = JSON.parse(String(reservation.attempt_json ?? '{}')) as Partial<CallAttempt>;
      const candidate = readReviewAttempt(attempt);
      if (candidate) {
        const req = reservation.requirement_id ? getRequirementRow(db, reservation.requirement_id) : undefined;
        if (!matchesReviewCandidate(req, candidate.phase, candidate.head, candidate.base) ||
          req.projectId !== projectId || req.claimedBy !== reservation.owner_id) return false;
      }
      const modelId = String(reservation.model_id);
      if (projectModelDenial(project, {
        ...(modelId !== 'unknown' || project.allowedModels.includes(modelId) ? { modelId } : {}),
        ...(role ? { role } : {}),
        ...(attempt.actualModel ? { actualModel: attempt.actualModel } : {}),
        ...(attempt.channel ? { channel: attempt.channel } : {}),
      })) return false;
    }
    db.prepare('UPDATE call_reservations SET launching_at = ? WHERE id = ?').run(Date.now(), id);
    return true;
  });
}

export function confirmInvocationLaunchRow(db: DatabaseSync, id: string): boolean {
  return inImmediateTx(db, () => {
    const launched = db.prepare(
      `UPDATE call_reservations SET state = 'dispatched', launching_at = NULL,
       attempt_json = json_set(attempt_json, '$.startedAt', ?)
       WHERE id = ? AND state = 'reserved' AND launching_at IS NOT NULL
       RETURNING ${RESERVATION_COLUMNS}`,
    ).get(Date.now(), id) as ReservationRow | undefined;
    if (!launched) return false;
    rememberReviewLaunchInTx(db, launched);
    return true;
  });
}

export function releaseUnstartedInvocationRow(db: DatabaseSync, id: string): void {
  db.prepare("DELETE FROM call_reservations WHERE id = ? AND state = 'reserved'").run(id);
}

export function finalizeInterruptedInvocationsRow(
  db: DatabaseSync,
  reservationIds: readonly string[],
): number {
  if (reservationIds.length === 0) return 0;
  return inImmediateTx(db, () => {
    let promoted = 0;
    const selectStmt = db.prepare(
      `SELECT ${RESERVATION_COLUMNS} FROM call_reservations WHERE id = ?`,
    );
    const deleteStmt = db.prepare('DELETE FROM call_reservations WHERE id = ?');
    for (const id of reservationIds) {
      const row = selectStmt.get(id) as ReservationRow | undefined;
      if (!row) continue;
      if (!hasLaunchIntent(row)) {
        deleteStmt.run(row.id);
      } else {
        promoteReservationToInterruptedCallInTx(db, row);
        promoted += 1;
      }
    }
    return promoted;
  });
}

export function releaseOwnerInvocationsRow(db: DatabaseSync, ownerId: string): void {
  inImmediateTx(db, () => {
    const rows = db
      .prepare(
        `SELECT ${RESERVATION_COLUMNS} FROM call_reservations WHERE owner_id = ?`,
      )
      .all(ownerId) as unknown as ReservationRow[];
    const deleteStmt = db.prepare('DELETE FROM call_reservations WHERE id = ?');
    for (const row of rows) {
      if (!hasLaunchIntent(row)) {
        deleteStmt.run(row.id);
      } else {
        promoteReservationToInterruptedCallInTx(db, row);
      }
    }
  });
}

export function countBudgetUsageRow(db: DatabaseSync, scope: InvocationScope): number {
  const now = Date.now();
  const persisted = countCallsRow(db, scope);
  const owned = ownedByScope(scope);
  const resRows = db
    .prepare(`SELECT ${RESERVATION_COLUMNS} FROM call_reservations WHERE ${owned.sql}`)
    .all(owned.param) as unknown as ReservationRow[];
  let pendingCount = 0;
  for (const row of resRows) {
    if (hasLaunchIntent(row) || isStoredOwnerAlive(db, row.owner_id, row.created_at, now)) {
      pendingCount += 1;
    }
  }
  return persisted + pendingCount;
}

export function countProjectBudgetUsageRow(db: DatabaseSync, projectId: string): number {
  return countBudgetUsageRow(db, { projectId });
}

export function insertCallRow(
  db: DatabaseSync,
  input: InsertCallInput,
  opts?: InsertCallOptions,
): CallRecord {
  const createdAt = input.createdAt ?? Date.now();
  const releaseIds = opts?.releaseReservationIds ?? [];

  const doInsert = () => {
    settleCallInTx(db, { ...input, createdAt }, releaseIds);
    if ((input.role === 'writer' || input.role === 'reviewer') && input.requirementId) {
      workspaceProcessAlive(db, input.requirementId);
    }
    const checkpoint = opts?.discussion;
    if (checkpoint && input.projectId) {
      const delegation = readDelegationRow(db, input.projectId);
      if (delegation?.id === checkpoint.delegationId && delegation.ownerId === checkpoint.ownerId) {
        db.prepare(
          `INSERT INTO discussion_steps (delegation_id, step_key, step_json) VALUES (?, ?, ?)
           ON CONFLICT(delegation_id, step_key) DO UPDATE SET step_json = excluded.step_json`,
        ).run(checkpoint.delegationId, checkpoint.key, JSON.stringify(redactUnknown(checkpoint.step)));
      }
    }
    const reqTx = opts?.requirement;
    if (reqTx) {
      const curReq = getRequirementRow(db, reqTx.id);
      if (curReq && !curReq.merged && curReq.claimedBy === reqTx.expectedOwnerId) {
        if (reqTx.callVerdict) {
          db.prepare('UPDATE calls SET verdict = ? WHERE id = ?').run(
            reqTx.callVerdict.verdict,
            reqTx.callVerdict.callId,
          );
        }
        if (reqTx.score) {
          const sc = reqTx.score;
          db.prepare(
            `INSERT INTO scores (id, requirement_id, model_id, score, reason, rated_by, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            sc.id,
            sc.requirementId,
            sc.modelId,
            sc.score,
            redactSecrets(sc.reason),
            sc.by,
            sc.createdAt ?? createdAt,
          );
        }
        if (reqTx.event) {
          const ev = reqTx.event;
          writeEventRow(db, { ...ev, createdAt: ev.createdAt ?? createdAt });
        }
        if (reqTx.events) {
          for (const ev of reqTx.events) {
            writeEventRow(db, { ...ev, createdAt: ev.createdAt ?? createdAt });
          }
        }
        updateRequirementInTx(db, reqTx.id, reqTx.patch);
      }
    }
  };

  if (releaseIds.length > 0 || opts?.discussion || opts?.requirement) {
    inImmediateTx(db, doInsert);
  } else {
    doInsert();
  }

  const row = db.prepare('SELECT * FROM calls WHERE id = ?').get(input.id) as Record<
    string,
    unknown
  >;
  return mapCall(row);
}

export function updateCallRow(db: DatabaseSync, id: string, patch: UpdateCallPatch): void {
  const row = db.prepare('SELECT * FROM calls WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  if (!row) throw new Error(`Call not found: ${id}`);
  const cur = mapCall(row);
  db.prepare(
    'UPDATE calls SET verdict = ?, duration_ms = ?, invocations = ?, cost_usd = ?, session_id = ? WHERE id = ?',
  ).run(
    patch.verdict ?? cur.verdict ?? null,
    patch.durationMs ?? cur.durationMs,
    patch.invocations ?? cur.invocations ?? 1,
    patch.costUsd ?? cur.costUsd ?? null,
    patch.sessionId ?? cur.sessionId ?? null,
    id,
  );
}

export function listCallsRows(db: DatabaseSync, requirementId: string, includeRunning = false): CallRecord[] {
  if (includeRunning) {
    // A reservation becomes a call in one write transaction. Read both in the same snapshot.
    const rows = db
      .prepare(
        `SELECT id, project_id, thread_id, requirement_id, model_id, role, round, verdict, duration_ms,
          invocations, cost_usd, session_id, created_at, attempts_json FROM calls WHERE requirement_id = ?
        UNION ALL
        SELECT id, project_id, thread_id, requirement_id, model_id, role, round, NULL,
          max(0, coalesce(json_extract(attempt_json, '$.endedAt'), ?) -
            coalesce(json_extract(attempt_json, '$.startedAt'), created_at)), 1, NULL, NULL, created_at,
          CASE WHEN attempt_json IS NULL THEN '[]' ELSE json_array(json(attempt_json)) END
        FROM call_reservations WHERE requirement_id = ? AND state = 'dispatched' ORDER BY round, created_at`,
      )
      .all(requirementId, Date.now(), requirementId);
    return rows.map(mapCall);
  }
  const rows = db
    .prepare('SELECT * FROM calls WHERE requirement_id = ? ORDER BY round ASC, created_at ASC, rowid ASC')
    .all(requirementId) as Array<Record<string, unknown>>;
  return rows.map(mapCall);
}

export function listUnconfirmedCallsRows(
  db: DatabaseSync, scope: InvocationScope, requirementId?: string,
): CallRecord[] {
  const owned = ownedByScope(scope);
  const rows = db.prepare(
    `SELECT * FROM calls WHERE ${owned.sql} AND id LIKE 'interrupted-%'
      ${requirementId === undefined ? '' : 'AND requirement_id = ?'}
      AND EXISTS (SELECT 1 FROM json_each(attempts_json) WHERE json_extract(value, '$.launchUnconfirmed') = 1)
      ORDER BY rowid DESC`,
  ).all(owned.param, ...(requirementId === undefined ? [] : [requirementId]));
  return rows.map(mapCall);
}

/**
 * 归因历史：项目自有调用 + 转立项后带 `project_id` 归因链接的群聊调用。仅供统计与展示
 * （`summarizeCallHistory` 按 `calls.id` 去重）；预算与对账一律用 `ownedByScope` 的归属口径。
 */
export function listProjectCallsRows(db: DatabaseSync, projectId: string, since = 0): CallRecord[] {
  const rows = db
    .prepare('SELECT * FROM calls WHERE project_id = ? AND created_at >= ? ORDER BY created_at ASC, rowid ASC')
    .all(projectId, since) as Array<Record<string, unknown>>;
  return rows.map(mapCall);
}

export function listThreadCallsRows(db: DatabaseSync, threadId: string): CallRecord[] {
  const rows = db
    .prepare('SELECT * FROM calls WHERE thread_id = ? ORDER BY created_at ASC, rowid ASC')
    .all(threadId) as Array<Record<string, unknown>>;
  return rows.map(mapCall);
}

export function insertQualityScoreRow(
  db: DatabaseSync,
  input: InsertQualityScoreInput,
): QualityEntry {
  const createdAt = input.createdAt ?? Date.now();
  db.prepare(
    `INSERT INTO scores (id, requirement_id, model_id, score, reason, rated_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.requirementId,
    input.modelId,
    input.score,
    redactSecrets(input.reason),
    input.by,
    createdAt,
  );
  const row = db.prepare('SELECT * FROM scores WHERE id = ?').get(input.id) as Record<
    string,
    unknown
  >;
  return mapScore(row);
}

export function listQualityScoresRows(db: DatabaseSync, requirementId: string): QualityEntry[] {
  const rows = db
    .prepare('SELECT * FROM scores WHERE requirement_id = ? ORDER BY created_at ASC, rowid ASC')
    .all(requirementId) as Array<Record<string, unknown>>;
  return rows.map(mapScore);
}

export function listProjectQualityScoresRows(db: DatabaseSync, projectId: string): QualityEntry[] {
  const rows = db
    .prepare(
      `SELECT s.* FROM scores s
       INNER JOIN requirements r ON r.id = s.requirement_id
       WHERE r.project_id = ?
       ORDER BY s.created_at ASC, s.rowid ASC`,
    )
    .all(projectId) as Array<Record<string, unknown>>;
  return rows.map(mapScore);
}
