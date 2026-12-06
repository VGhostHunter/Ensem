import { settleCallInTx } from './call-attempts.ts';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { RequirementPhaseSchema, redactSecrets, redactUnknown } from '@ensem/shared';
import type {
  CallVerdict,
  Requirement,
  RequirementPhase,
  RequirementPhasePayload,
  RequirementStatus,
} from '@ensem/shared';
import { isRefusedApproval } from '../answer.ts';
import { closeDelegationInTx, hasOtherActiveRequirementInTx, readDelegationRow } from './delegations-repo.ts';
import { recordAdmissionInTx, writeEventRow } from './events-repo.ts';
import {
  deriveRequirementTitle,
  fastPlanJson,
  isModelPlanAllowed,
  matchesFastPlan,
  normalizeFastPlan,
} from './fast-plan.ts';
import { mapInboxItem, mapRequirement } from './mappers.ts';
import {
  activateProjectInTx,
  getProjectRow,
  readRequestLedgerRow,
  writeRequestLedgerInTx,
} from './projects-repo.ts';
import { DispatchChangedError, inImmediateTx, isStoredOwnerAlive, workspaceProcessAlive } from './tx.ts';
import type {
  CommitRequirementSplitInput,
  EnqueueFastRequirementInput,
  EnqueueFastRequirementResult,
  InboxRequirementClaim,
  InsertEventInput,
  InsertRequirementInput,
  UpdateRequirementPatch,
} from './types.ts';

function readInboxItemById(db: DatabaseSync, id: string) {
  const row = db.prepare('SELECT * FROM inbox_items WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? mapInboxItem(row) : undefined;
}

export function getRequirementRow(db: DatabaseSync, id: string): Requirement | undefined {
  const row = db.prepare('SELECT * FROM requirements WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? mapRequirement(row) : undefined;
}

export function listRequirementsRows(db: DatabaseSync, projectId: string): Requirement[] {
  const rows = db
    .prepare('SELECT * FROM requirements WHERE project_id = ? ORDER BY ord ASC, created_at ASC')
    .all(projectId) as Array<Record<string, unknown>>;
  return rows.map(mapRequirement);
}

function encodeHandoffJson(fields: {
  targetFiles?: readonly string[];
  relatedTests?: readonly string[];
  constraints?: readonly string[];
}): string | null {
  const clean = (arr?: readonly string[]) =>
    (arr ?? []).map((s) => redactSecrets(s.trim())).filter(Boolean);
  const targetFiles = clean(fields.targetFiles);
  const relatedTests = clean(fields.relatedTests);
  const constraints = clean(fields.constraints);
  if (targetFiles.length === 0 && relatedTests.length === 0 && constraints.length === 0) {
    return null;
  }
  return JSON.stringify({
    ...(targetFiles.length > 0 ? { targetFiles } : {}),
    ...(relatedTests.length > 0 ? { relatedTests } : {}),
    ...(constraints.length > 0 ? { constraints } : {}),
  });
}

export function insertRequirementRow(
  db: DatabaseSync,
  input: InsertRequirementInput,
): Requirement {
  const createdAt = input.createdAt ?? Date.now();
  // 阶段值是流程状态机的入口，必须在写入边界校验；schema 不再用 CHECK 枚举钉死流程。
  const defaultPhase: RequirementPhase = RequirementPhaseSchema.parse(
    input.phase ??
      (input.merged || input.status === 'done'
        ? 'done'
        : input.criticApprovedCommit && input.approvedCommit === input.criticApprovedCommit
          ? 'publishing'
          : input.approvedCommit
            ? 'critic'
            : input.status === 'blocked'
              ? 'blocked'
              : 'writing'),
  );
  const phasePayload =
    input.phasePayload ?? (defaultPhase === 'blocked' ? { resumePhase: 'writing' } : {});
  const handoffJson = encodeHandoffJson({
    ...(input.targetFiles !== undefined ? { targetFiles: input.targetFiles } : {}),
    ...(input.relatedTests !== undefined ? { relatedTests: input.relatedTests } : {}),
    ...(input.constraints !== undefined ? { constraints: input.constraints } : {}),
  });
  db.prepare(
    `INSERT INTO requirements (id, project_id, title, detail, kind, acceptance_json, handoff_json, high_risk, strict_critic, approved_commit, critic_approved_commit, delegation_id, split_index, status, phase, phase_payload_json, ord, merged, created_at, model_plan_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.projectId,
    redactSecrets(input.title),
    redactSecrets(input.detail ?? ''),
    input.kind ?? 'code',
    JSON.stringify(redactUnknown(input.acceptance ?? [])),
    handoffJson,
    input.highRisk ? 1 : 0,
    input.strictCritic ? 1 : 0,
    input.approvedCommit ?? null,
    input.criticApprovedCommit ?? null,
    input.delegationId ?? null,
    input.splitIndex ?? null,
    input.status,
    defaultPhase,
    JSON.stringify(redactUnknown(phasePayload)),
    input.ord,
    input.merged ? 1 : 0,
    createdAt,
    input.modelPlan === undefined ? null : JSON.stringify(input.modelPlan),
  );
  return getRequirementRow(db, input.id)!;
}

export function enqueueFastRequirementRow(
  db: DatabaseSync,
  projectId: string,
  input: EnqueueFastRequirementInput,
): EnqueueFastRequirementResult {
  const now = Date.now();
  return inImmediateTx(db, () => {
    const cur = getProjectRow(db, projectId);
    if (!cur) throw new Error(`Project not found: ${projectId}`);
    const safeDetail = redactSecrets(input.detail);
    const plan = normalizeFastPlan({
      ...(input.explicitTitle !== undefined ? { title: input.explicitTitle } : {}),
      ...(input.kind !== undefined ? { kind: input.kind } : {}),
      ...(input.acceptance !== undefined ? { acceptance: input.acceptance } : {}),
      ...(input.modelPlan !== undefined ? { modelPlan: input.modelPlan } : {}),
    });
    const resolvedTitle =
      input.title !== undefined
        ? redactSecrets(input.title)
        : deriveRequirementTitle(safeDetail, plan.title);

    let reqKey: string | undefined;
    if (input.requestId !== undefined) {
      reqKey = input.requestId.trim();
      if (!reqKey) {
        return { ok: false, reason: 'invalid_request_id' };
      }

      const ledger = readRequestLedgerRow(db, reqKey);
      if (ledger) {
        if (
          ledger.projectId !== projectId ||
          ledger.mode !== 'fast' ||
          ledger.requestText !== safeDetail ||
          ledger.strictCritic !== Boolean(input.strictCritic) ||
          !matchesFastPlan(ledger.planJson, plan)
        ) {
          return { ok: false, reason: 'request_id_conflict' };
        }
        const dupRows = db
          .prepare(
            'SELECT * FROM requirements WHERE project_id = ? AND delegation_id = ? ORDER BY split_index ASC, ord ASC',
          )
          .all(projectId, reqKey) as Array<Record<string, unknown>>;
        if (dupRows.length > 0) {
          const firstReq = mapRequirement(dupRows[0]!);
          if (!firstReq.merged && firstReq.status !== 'done') {
            const existingDel = readDelegationRow(db, projectId);
            if (existingDel) {
              const otherAlive = Boolean(
                existingDel.ownerId &&
                  existingDel.ownerId !== input.ownerId &&
                  isStoredOwnerAlive(db, existingDel.ownerId, existingDel.claimedAt, now),
              );
              return {
                ok: false,
                reason: otherAlive ? 'active_delegation' : 'pending_delegation',
                existing: existingDel,
              };
            }
            if (hasOtherActiveRequirementInTx(db, projectId, input.ownerId, now)) {
              const selfActive =
                workspaceProcessAlive(db, firstReq.id) ||
                (firstReq.claimedBy !== undefined &&
                  firstReq.claimedBy !== input.ownerId &&
                  isStoredOwnerAlive(db, firstReq.claimedBy, firstReq.claimedAt, now));
              return {
                ok: false,
                reason: 'active_requirement',
                ...(selfActive ? { sameRequest: true } : {}),
              };
            }
          } else if (isRequirementActivelyClaimedRow(db, firstReq.id, input.ownerId)) {
            return { ok: false, reason: 'active_requirement', sameRequest: true };
          }
          let pausedProjectIds: string[] = [];
          if (
            !firstReq.merged &&
            firstReq.status !== 'done' &&
            cur.status !== 'active' &&
            input.activateIfPaused
          ) {
            pausedProjectIds = activateProjectInTx(db, projectId);
          }
          if (!(firstReq.merged && firstReq.status === 'done')) {
            recordAdmissionInTx(db, projectId, input.admissionEvent);
          }
          return {
            ok: true,
            requirement: firstReq,
            deduplicated: true,
            pausedProjectIds,
          };
        }
      }

      const otherDel = db.prepare('SELECT 1 FROM delegations WHERE id = ? LIMIT 1').get(reqKey);
      const otherReq = db
        .prepare('SELECT 1 FROM requirements WHERE delegation_id = ? LIMIT 1')
        .get(reqKey);
      if (otherDel || otherReq) {
        return { ok: false, reason: 'request_id_conflict' };
      }
    }

    const existing = readDelegationRow(db, projectId);
    if (existing) {
      const otherAlive = Boolean(
        existing.ownerId &&
          existing.ownerId !== input.ownerId &&
          isStoredOwnerAlive(db, existing.ownerId, existing.claimedAt, now),
      );
      return {
        ok: false,
        reason: otherAlive ? 'active_delegation' : 'pending_delegation',
        existing,
      };
    }

    if (!isModelPlanAllowed(plan.modelPlan, cur.allowedModels)) {
      throw new Error('Model plan contains a model not allowed by the project');
    }
    if (hasOtherActiveRequirementInTx(db, projectId, input.ownerId, now)) {
      return { ok: false, reason: 'active_requirement' };
    }

    let pausedProjectIds: string[] = [];
    if (cur.status !== 'active') {
      if (input.activateIfPaused) {
        pausedProjectIds = activateProjectInTx(db, projectId);
      } else if (input.requireActive) {
        return { ok: false, reason: 'project_paused' };
      }
    }

    if (reqKey !== undefined) {
      writeRequestLedgerInTx(db, {
        requestId: reqKey,
        projectId,
        mode: 'fast',
        requestText: safeDetail,
        strictCritic: Boolean(input.strictCritic),
        planJson: fastPlanJson(plan),
        createdAt: now,
      });
    }

    const ordRow = db
      .prepare('SELECT COALESCE(MAX(ord), 0) AS max_ord FROM requirements WHERE project_id = ?')
      .get(projectId) as { max_ord: number };
    const nextOrd = Number(ordRow.max_ord ?? 0) + 1;
    const reqId = input.id ?? randomUUID();

    db.prepare(
      `INSERT INTO requirements (id, project_id, title, detail, kind, acceptance_json, high_risk, strict_critic, approved_commit, critic_approved_commit, delegation_id, split_index, status, phase, phase_payload_json, ord, merged, created_at, model_plan_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      reqId,
      projectId,
      resolvedTitle,
      safeDetail,
      plan.kind,
      JSON.stringify(plan.acceptance),
      input.highRisk ? 1 : 0,
      input.strictCritic ? 1 : 0,
      null,
      null,
      reqKey ?? null,
      reqKey !== undefined ? 0 : null,
      'pending',
      'writing',
      '{}',
      nextOrd,
      0,
      now,
      plan.modelPlan === undefined ? null : JSON.stringify(plan.modelPlan),
    );
    recordAdmissionInTx(db, projectId, input.admissionEvent);
    return {
      ok: true,
      requirement: getRequirementRow(db, reqId)!,
      deduplicated: false,
      pausedProjectIds,
    };
  });
}

export function commitRequirementSplitRow(
  db: DatabaseSync,
  input: CommitRequirementSplitInput,
): Requirement[] {
  const now = Date.now();
  return inImmediateTx(db, () => {
    const proj = getProjectRow(db, input.projectId);
    if (!proj) throw new Error(`Project not found: ${input.projectId}`);

    if (input.call) {
      settleCallInTx(db, input.call, input.releaseReservationIds ?? []);
    } else if (input.releaseReservationIds?.length) {
      const release = db.prepare('DELETE FROM call_reservations WHERE id = ?');
      for (const id of input.releaseReservationIds) release.run(id);
    }

    const existingPd = readDelegationRow(db, input.projectId);
    if (input.expectedDelegationOwnerId !== undefined) {
      const validOwner =
        proj.status === 'active' &&
        existingPd !== undefined &&
        existingPd.ownerId === input.expectedDelegationOwnerId &&
        (input.delegationId === undefined || existingPd.id === input.delegationId);
      if (!validOwner) {
        // 铁律：调用账务与预约核销必须提交入账，但在失锁或项目暂停时绝不插入孤儿需求、绝不删除他人的委托。
        if (db.isTransaction) {
          db.exec('COMMIT');
        }
        throw new DispatchChangedError(
          'Delegation ownership or project active status changed before split commit',
        );
      }
    }

    if (input.delegationId) {
      const existingRows = db
        .prepare(
          'SELECT * FROM requirements WHERE project_id = ? AND delegation_id = ? ORDER BY split_index ASC, ord ASC',
        )
        .all(input.projectId, input.delegationId) as Array<Record<string, unknown>>;
      if (existingRows.length > 0) {
        return existingRows.map(mapRequirement);
      }
    }

    const inheritStrict = Boolean(input.keepStrictCritic || existingPd?.strictCritic);
    const createdIds: string[] = [];

    if (input.items.length > 0) {
      // Preserve the paid planning call and pending delegation if permissions changed during planning.
      if (input.items.some(item => !isModelPlanAllowed(item.modelPlan, proj.allowedModels))) return [];
      const ordRow = db
        .prepare('SELECT COALESCE(MAX(ord), 0) AS max_ord FROM requirements WHERE project_id = ?')
        .get(input.projectId) as { max_ord: number };
      const baseOrd = Number(ordRow.max_ord ?? 0);

      const insertStmt = db.prepare(
        `INSERT INTO requirements (id, project_id, title, detail, kind, acceptance_json, handoff_json, high_risk, strict_critic, approved_commit, critic_approved_commit, delegation_id, split_index, status, ord, merged, created_at, model_plan_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      for (let i = 0; i < input.items.length; i++) {
        const item = input.items[i]!;
        const reqId = item.id ?? randomUUID();
        const handoffJson = encodeHandoffJson({
          ...(item.targetFiles !== undefined ? { targetFiles: item.targetFiles } : {}),
          ...(item.relatedTests !== undefined ? { relatedTests: item.relatedTests } : {}),
          ...(item.constraints !== undefined ? { constraints: item.constraints } : {}),
        });
        insertStmt.run(
          reqId,
          input.projectId,
          redactSecrets(item.title),
          redactSecrets(item.detail ?? ''),
          item.kind ?? 'code',
          JSON.stringify(redactUnknown(item.acceptance ?? [])),
          handoffJson,
          item.highRisk ? 1 : 0,
          inheritStrict ? 1 : 0,
          null,
          null,
          input.delegationId ?? null,
          input.delegationId !== undefined ? i : null,
          'pending',
          baseOrd + i + 1,
          0,
          now + i,
          item.modelPlan ? JSON.stringify(item.modelPlan) : null,
        );
        createdIds.push(reqId);
      }
    }

    if (
      createdIds.length > 0 &&
      existingPd !== undefined &&
      (input.delegationId === undefined || existingPd.id === input.delegationId) &&
      (input.expectedDelegationOwnerId === undefined ||
        existingPd.ownerId === input.expectedDelegationOwnerId)
    ) {
      closeDelegationInTx(db, existingPd.id!);
    }

    return createdIds
      .map((id) => getRequirementRow(db, id))
      .filter((r): r is Requirement => r !== undefined);
  });
}

export function updateRequirementInTx(
  db: DatabaseSync,
  id: string,
  patch: UpdateRequirementPatch,
): void {
  const sets: string[] = [];
  const params: Array<string | number | null> = [];
  const add = (column: string, value: string | number | null): void => {
    sets.push(`${column} = ?`);
    params.push(value);
  };
  if (patch.title !== undefined) add('title', redactSecrets(patch.title));
  if (patch.detail !== undefined) add('detail', redactSecrets(patch.detail));
  if (patch.kind !== undefined) add('kind', patch.kind);
  if (patch.acceptance !== undefined) {
    add('acceptance_json', JSON.stringify(redactUnknown(patch.acceptance)));
  }
  if (
    patch.targetFiles !== undefined ||
    patch.relatedTests !== undefined ||
    patch.constraints !== undefined
  ) {
    const cur = getRequirementRow(db, id);
    const nextTargetFiles = patch.targetFiles ?? cur?.targetFiles;
    const nextRelatedTests = patch.relatedTests ?? cur?.relatedTests;
    const nextConstraints = patch.constraints ?? cur?.constraints;
    add(
      'handoff_json',
      encodeHandoffJson({
        ...(nextTargetFiles !== undefined ? { targetFiles: nextTargetFiles } : {}),
        ...(nextRelatedTests !== undefined ? { relatedTests: nextRelatedTests } : {}),
        ...(nextConstraints !== undefined ? { constraints: nextConstraints } : {}),
      }),
    );
  }
  if (patch.highRisk !== undefined) add('high_risk', patch.highRisk ? 1 : 0);
  if (patch.strictCritic !== undefined) add('strict_critic', patch.strictCritic ? 1 : 0);
  if (patch.modelPlan !== undefined) add('model_plan_json', JSON.stringify(patch.modelPlan));
  if (patch.approvedCommit !== undefined) {
    add('approved_commit', patch.approvedCommit);
    if (patch.approvedCommit === null) {
      add('approved_base', null);
    } else if (patch.approvedBase !== undefined) {
      add('approved_base', patch.approvedBase);
    } else {
      sets.push('approved_base = CASE WHEN approved_commit = ? THEN approved_base ELSE NULL END');
      params.push(patch.approvedCommit);
    }
  } else if (patch.approvedBase !== undefined) {
    sets.push('approved_base = CASE WHEN approved_commit IS NOT NULL THEN ? ELSE NULL END');
    params.push(patch.approvedBase);
  }
  if (patch.writerModel !== undefined) add('writer_model', patch.writerModel);
  if (patch.writerSessionId !== undefined) add('writer_session', patch.writerSessionId);
  if (patch.criticApprovedCommit !== undefined) add('critic_approved_commit', patch.criticApprovedCommit);
  if (patch.claimedBy !== undefined) add('claimed_by', patch.claimedBy);
  if (patch.claimedAt !== undefined) add('claimed_at', patch.claimedAt);
  if (patch.status !== undefined) add('status', patch.status);
  if (patch.phase !== undefined) add('phase', RequirementPhaseSchema.parse(patch.phase));
  if (patch.phasePayload !== undefined) {
    add('phase_payload_json', JSON.stringify(redactUnknown(patch.phasePayload)));
  }
  if (patch.ord !== undefined) add('ord', patch.ord);
  if (patch.merged !== undefined) add('merged', patch.merged ? 1 : 0);
  if (sets.length === 0) {
    if (!getRequirementRow(db, id)) throw new Error(`Requirement not found: ${id}`);
    return;
  }
  const res = db
    .prepare(`UPDATE requirements SET ${sets.join(', ')} WHERE id = ?`)
    .run(...params, id);
  if (Number(res.changes) === 0) throw new Error(`Requirement not found: ${id}`);
}

export function transitionRequirementRow(
  db: DatabaseSync,
  id: string,
  expectedOwnerId: string,
  patch: UpdateRequirementPatch,
  opts?: { callVerdict?: { callId: string; verdict: CallVerdict }; event?: InsertEventInput },
): boolean {
  return inImmediateTx(db, () => {
    const cur = getRequirementRow(db, id);
    if (!cur || cur.merged || cur.claimedBy !== expectedOwnerId) {
      return false;
    }
    if (opts?.callVerdict) {
      db.prepare('UPDATE calls SET verdict = ? WHERE id = ?').run(
        opts.callVerdict.verdict,
        opts.callVerdict.callId,
      );
    }
    if (opts?.event) writeEventRow(db, opts.event);
    updateRequirementInTx(db, id, patch);
    return true;
  });
}

export function appendRequirementInterruptNoteRow(
  db: DatabaseSync,
  id: string,
  note: string,
): void {
  const trimmed = note.trim();
  if (!trimmed) return;
  const safe = redactSecrets(trimmed);
  inImmediateTx(db, () => {
    const cur = getRequirementRow(db, id);
    if (!cur || cur.merged) {
      return;
    }
    const notes = [...(cur.phasePayload.interruptNotes ?? []), safe];
    const nextPayload: RequirementPhasePayload = {
      ...cur.phasePayload,
      interruptNotes: notes,
    };
    updateRequirementInTx(db, id, { phasePayload: nextPayload });
  });
}

export function claimRequirementRow(
  db: DatabaseSync,
  id: string,
  ownerId: string,
  inbox?: string | InboxRequirementClaim,
): boolean {
  const now = Date.now();
  return inImmediateTx(db, () => {
    const cur = getRequirementRow(db, id);
    if (!cur || cur.merged || cur.status === 'done' || workspaceProcessAlive(db, id)) {
      return false;
    }

    if (inbox !== undefined) {
      const item = readInboxItemById(db, typeof inbox === 'string' ? inbox : inbox.itemId);
      if (
        item?.requirementId !== id ||
        item.consumedAt !== undefined ||
        (typeof inbox === 'string'
          ? item.status !== 'answered' || !isRefusedApproval(item)
          : cur.status !== 'blocked' || !inbox.canClaim(cur, item))
      ) {
        return false;
      }
    }
    if (cur.status === 'blocked' && inbox === undefined) {
      return false;
    }
    if (cur.claimedBy && cur.claimedBy !== ownerId) {
      if (isStoredOwnerAlive(db, cur.claimedBy, cur.claimedAt, now)) {
        return false;
      }
    }

    const res = db
      .prepare(
        `UPDATE requirements
         SET status = ?, claimed_by = ?, claimed_at = ?
         WHERE id = ? AND merged = 0`,
      )
      .run(inbox === undefined ? 'running' : 'blocked', ownerId, now, id);
    return Number(res.changes) === 1;
  });
}

export function withActiveClaimRow(
  db: DatabaseSync,
  id: string,
  ownerId: string,
  operation: () => boolean,
): boolean {
  return inImmediateTx(db, () => {
    const req = getRequirementRow(db, id);
    const active =
      req &&
      !req.merged &&
      req.claimedBy === ownerId &&
      getProjectRow(db, req.projectId)?.status === 'active';
    return Boolean(active) && !workspaceProcessAlive(db, id) && operation();
  });
}

export function registerWorkspaceProcessRow(
  db: DatabaseSync,
  id: string,
  ownerId: string,
  pgid: number,
): boolean {
  return withActiveClaimRow(db, id, ownerId, () => {
    db.prepare(
      'INSERT OR REPLACE INTO workspace_processes (requirement_id, pgid, registered_at) VALUES (?, ?, ?)',
    ).run(id, pgid, Date.now());
    return true;
  });
}

export function ownsRequirementClaimRow(db: DatabaseSync, id: string, ownerId: string): boolean {
  const cur = getRequirementRow(db, id);
  return Boolean(cur && !cur.merged && cur.claimedBy === ownerId);
}

export function isRequirementActivelyClaimedRow(
  db: DatabaseSync,
  id: string,
  excludeOwnerId?: string,
): boolean {
  const cur = getRequirementRow(db, id);
  if (!cur || cur.merged || (excludeOwnerId && cur.claimedBy === excludeOwnerId)) return false;
  return isStoredOwnerAlive(db, cur.claimedBy, cur.claimedAt) || workspaceProcessAlive(db, id);
}

export function releaseRequirementClaimInTx(
  db: DatabaseSync,
  id: string,
  nextStatus?: RequirementStatus,
  expectedOwnerId?: string,
): boolean {
  const cur = getRequirementRow(db, id);
  if (!cur) return false;
  if (expectedOwnerId !== undefined && cur.claimedBy !== expectedOwnerId) {
    return false;
  }
  const targetStatus = nextStatus ?? cur.status;
  const sets = ['status = ?', 'claimed_by = NULL', 'claimed_at = NULL'];
  const params: Array<string | number | null> = [targetStatus];
  if (targetStatus === 'done') {
    sets.push("phase = 'done'", "phase_payload_json = '{}'");
  } else if (targetStatus === 'blocked' && cur.phase !== 'done') {
    const pendingSlotItem = cur.phasePayload.pendingInboxId
      ? readInboxItemById(db, cur.phasePayload.pendingInboxId)
      : undefined;
    const keepAwaiting =
      cur.phase === 'awaiting_user' &&
      pendingSlotItem !== undefined &&
      (pendingSlotItem.status === 'pending' || pendingSlotItem.consumedAt === undefined);
    if (!keepAwaiting) {
      const resumePhase: RequirementPhase =
        cur.phasePayload.resumePhase ??
        (cur.phase !== 'blocked' && cur.phase !== 'awaiting_user' ? cur.phase : 'writing');
      const nextPayload: RequirementPhasePayload = { ...cur.phasePayload, resumePhase };
      sets.push("phase = 'blocked'", 'phase_payload_json = ?');
      params.push(JSON.stringify(redactUnknown(nextPayload)));
    }
  }
  const sql =
    expectedOwnerId !== undefined
      ? `UPDATE requirements SET ${sets.join(', ')} WHERE id = ? AND claimed_by = ?`
      : `UPDATE requirements SET ${sets.join(', ')} WHERE id = ?`;
  const res = db
    .prepare(sql)
    .run(...(expectedOwnerId !== undefined ? [...params, id, expectedOwnerId] : [...params, id]));
  return Number(res.changes) === 1;
}

export function releaseRequirementClaimRow(
  db: DatabaseSync,
  id: string,
  nextStatus?: RequirementStatus,
  expectedOwnerId?: string,
): boolean {
  return inImmediateTx(db, () => releaseRequirementClaimInTx(db, id, nextStatus, expectedOwnerId));
}

const RECOVERABLE_PUBLICATION = `merged = 0 AND status IN ('pending', 'running') AND phase = 'publishing'
  AND approved_commit <> '' AND approved_commit = critic_approved_commit
  AND NOT EXISTS (SELECT 1 FROM inbox_items WHERE requirement_id = requirements.id AND status = 'pending')`;

export function listUnrecordedPublications(db: DatabaseSync, projectId: string) {
  return db.prepare(
    `SELECT id, approved_commit AS commitSha FROM requirements WHERE project_id = ? AND ${RECOVERABLE_PUBLICATION}`,
  ).all(projectId) as Array<{ id: string; commitSha: string }>;
}

export function recordRecoveredPublication(db: DatabaseSync, id: string, commitSha: string): boolean {
  return inImmediateTx(db, () => {
    // Git checks run outside the SQLite transaction. Revalidate ownership and the approved SHA.
    const current = db.prepare(
      `SELECT id FROM requirements WHERE id = ? AND approved_commit = ? AND ${RECOVERABLE_PUBLICATION}`,
    ).get(id, commitSha);
    if (!current || isRequirementActivelyClaimedRow(db, id)) return false;
    updateRequirementInTx(db, id, {
      status: 'done',
      phase: 'done',
      phasePayload: {},
      merged: true,
      claimedBy: null,
      claimedAt: null,
    });
    return true;
  });
}

export function requeueInterruptedRequirements(db: DatabaseSync, projectId: string): number {
  return inImmediateTx(db, () => {
    const rows = db.prepare(
      "SELECT id, status FROM requirements WHERE project_id = ? AND merged = 0 AND (status = 'running' OR claimed_by IS NOT NULL)",
    ).all(projectId) as Array<{ id: string; status: string }>;
    let count = 0;
    const clearOwner = db.prepare('UPDATE requirements SET claimed_by = NULL, claimed_at = NULL WHERE id = ?');
    for (const { id, status } of rows) {
      if (isRequirementActivelyClaimedRow(db, id)) continue;
      if (status === 'running') {
        if (releaseRequirementClaimInTx(db, id, 'pending')) count++;
      } else {
        // A crashed inbox waiter can be blocked and still own a lease. Preserve the pending question.
        clearOwner.run(id);
      }
    }
    return count;
  });
}
