import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { redactSecrets, redactUnknown } from '@ensem/shared';
import type {
  InboxItem,
  InboxKind,
  InboxReason,
  InboxStatus,
  InvocationScope,
  ProjectConfig,
  Requirement,
  RequirementPhase,
  RequirementPhasePayload,
} from '@ensem/shared';
import { classifyAnswer, resolveBudgetOutcome } from '../answer.ts';
import { countBudgetUsageRow } from './budget-telemetry-repo.ts';
import { getChatThreadRow } from './chats-repo.ts';
import { readDelegationRow } from './delegations-repo.ts';
import { writeEventRow } from './events-repo.ts';
import { mapInboxItem } from './mappers.ts';
import { getProjectRow } from './projects-repo.ts';
import { normalizeScope, ownedByScope } from './scope.ts';
import {
  getRequirementRow,
  isRequirementActivelyClaimedRow,
  releaseRequirementClaimInTx,
  updateRequirementInTx,
} from './requirements-repo.ts';
import { DispatchChangedError, inImmediateTx, isStoredOwnerAlive, mergeDiscussionQa } from './tx.ts';
import type {
  ConsumeBudgetResult,
  ConsumeDelegationAnswerResult,
  ConsumeInboxAndTransitionInput,
  ConsumeInboxAndTransitionResult,
  InsertInboxItemInput,
  InsertInboxItemOptions,
  RecoverInboxInput,
  RecoverInboxResult,
  Store,
  UpdateInboxItemPatch,
  UpdateRequirementPatch,
} from './types.ts';

function sanitizeAnswer(answer: string | boolean): string | boolean {
  return typeof answer === 'string' ? redactSecrets(answer) : answer;
}

export function getInboxItemRow(db: DatabaseSync, id: string): InboxItem | undefined {
  const row = db.prepare('SELECT * FROM inbox_items WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? mapInboxItem(row) : undefined;
}

export function countVisiblePendingInboxRows(db: DatabaseSync): number {
  const row = db.prepare(`
    SELECT COUNT(*) AS count FROM inbox_items AS item
    LEFT JOIN chat_threads AS thread ON thread.id = item.thread_id
    LEFT JOIN projects AS project ON project.id = item.project_id
    WHERE item.status = 'pending'
      AND CASE WHEN item.thread_id IS NOT NULL THEN thread.status <> 'archived'
               ELSE project.id IS NOT NULL END
  `).get() as { count: number };
  return row.count;
}

// Draft recovery stores a human-readable answer and records its typed action
// atomically in events. Consult the same record for existing and new databases.
export function listRequirementFeedbackRows(db: DatabaseSync, projectId: string, requirementId: string): InboxItem[] {
  const owned = ownedByScope({ projectId });
  return db.prepare(`
    SELECT * FROM inbox_items WHERE ${owned.sql} AND requirement_id = ?
      AND status = 'answered' AND consumed_at IS NOT NULL
      AND id NOT IN (
        SELECT json_extract(payload_json, '$.inboxItemId') FROM events
        WHERE project_id = ? AND requirement_id = ? AND type = 'requirement.recovered'
          AND json_type(payload_json, '$.inboxItemId') = 'text'
      )
    ORDER BY created_at ASC, id ASC
  `).all(owned.param, requirementId, projectId, requirementId).map(mapInboxItem);
}

export function listInboxItemsRows(
  db: DatabaseSync,
  scopeOrProjectId: string | InvocationScope,
  status?: InboxStatus,
): InboxItem[] {
  const owned = ownedByScope(normalizeScope(scopeOrProjectId));
  const rows = (
    status !== undefined
      ? db
          .prepare(
            `SELECT * FROM inbox_items WHERE ${owned.sql} AND status = ? ORDER BY created_at ASC, id ASC`,
          )
          .all(owned.param, status)
      : db
          .prepare(`SELECT * FROM inbox_items WHERE ${owned.sql} ORDER BY created_at ASC, id ASC`)
          .all(owned.param)
  ) as Array<Record<string, unknown>>;
  return rows.map(mapInboxItem);
}

export function insertInboxItemRow(
  db: DatabaseSync,
  input: InsertInboxItemInput,
  opts?: string | InsertInboxItemOptions,
): InboxItem {
  const createdAt = input.createdAt ?? Date.now();
  const reason: InboxReason = input.reason ?? 'other';
  const releaseOwnerId = typeof opts === 'string' ? opts : opts?.releaseOwnerId;
  const expectedOwnerId = typeof opts === 'string' ? undefined : opts?.expectedOwnerId;
  const reqPayloadPatch = typeof opts === 'string' ? undefined : opts?.requirementPayloadPatch;
  const abandoned = typeof opts === 'string' ? undefined : opts?.blockAbandonedRequirement;
  const safeAnswer = input.answer !== undefined ? sanitizeAnswer(input.answer) : undefined;
  const classification =
    input.answer !== undefined
      ? input.answerKind !== undefined
        ? {
            kind: input.answerKind,
            ...(input.answerDelta !== undefined ? { delta: input.answerDelta } : {}),
            ...(input.answerBudget !== undefined ? { budget: input.answerBudget } : {}),
          }
        : classifyAnswer({ kind: input.kind, reason }, input.answer)
      : undefined;

  inImmediateTx(db, () => {
    const threadId = input.threadId || null;
    let projectId = input.projectId || null;
    if (projectId === null && threadId !== null) {
      const linked = db
        .prepare('SELECT project_id FROM chat_threads WHERE id = ?')
        .get(threadId) as { project_id: string | null } | undefined;
      if (linked?.project_id) {
        projectId = linked.project_id;
      }
    }
    if (projectId === null && threadId === null) {
      throw new Error('Inbox item requires projectId or threadId');
    }

    db.prepare(
      `INSERT INTO inbox_items (
        id, project_id, thread_id, incubation_id, design_version, requirement_id, delegation_id,
        kind, reason, from_model, text, context, status, answer_json, answer_kind, answer_delta,
        answer_budget, created_at, answered_at, consumed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.id,
      projectId,
      threadId,
      input.incubationId ?? null,
      input.designVersion ?? null,
      input.requirementId ?? null,
      input.delegationId ?? null,
      input.kind,
      reason,
      input.from,
      redactSecrets(input.text),
      input.context !== undefined ? redactSecrets(input.context) : null,
      input.status,
      safeAnswer !== undefined ? JSON.stringify(safeAnswer) : null,
      classification?.kind ?? null,
      classification?.delta ?? null,
      classification?.budget ?? null,
      createdAt,
      input.answeredAt ?? null,
      input.consumedAt ?? null,
    );
    if (abandoned && input.requirementId) {
      const cur = getRequirementRow(db, input.requirementId);
      if (
        !cur || cur.projectId !== projectId || cur.merged ||
        cur.status !== abandoned.status || cur.phase !== abandoned.phase ||
        cur.claimedBy !== abandoned.claimedBy || cur.claimedAt !== abandoned.claimedAt ||
        isRequirementActivelyClaimedRow(db, cur.id) ||
        !releaseRequirementClaimInTx(db, cur.id, 'blocked', cur.claimedBy)
      ) {
        throw new DispatchChangedError('Requirement changed before recovery escalation');
      }
    } else if (releaseOwnerId && input.requirementId) {
      if (!releaseRequirementClaimInTx(db, input.requirementId, 'blocked', releaseOwnerId)) {
        throw new DispatchChangedError('Requirement ownership changed before escalation');
      }
    } else if (
      input.requirementId &&
      input.status === 'pending' &&
      (input.kind === 'question' || input.kind === 'approval')
    ) {
      const curReq = getRequirementRow(db, input.requirementId);
      if (
        expectedOwnerId !== undefined &&
        (!curReq || curReq.merged || curReq.claimedBy !== expectedOwnerId)
      ) {
        throw new DispatchChangedError('Requirement ownership changed before awaiting user');
      }
      if (curReq && !curReq.merged) {
        const mergedPayload: RequirementPhasePayload = {
          ...curReq.phasePayload,
          ...(reqPayloadPatch ?? {}),
        };
        const nextPayload: RequirementPhasePayload = {
          ...mergedPayload,
          pendingInboxId: input.id,
          waitingKind: input.kind,
          ...(input.kind === 'question'
            ? {
                resumePhase:
                  mergedPayload.resumePhase ??
                  (curReq.phase !== 'awaiting_user' &&
                  curReq.phase !== 'blocked' &&
                  curReq.phase !== 'done'
                    ? curReq.phase
                    : 'writing'),
              }
            : {}),
        };
        updateRequirementInTx(db, input.requirementId, {
          status: 'blocked',
          phase: 'awaiting_user',
          phasePayload: nextPayload,
        });
      }
    }
  });
  return getInboxItemRow(db, input.id)!;
}

export function updateInboxItemRow(
  db: DatabaseSync,
  id: string,
  patch: UpdateInboxItemPatch,
): void {
  const cur = getInboxItemRow(db, id);
  if (!cur) throw new Error(`Inbox item not found: ${id}`);
  const nextStatus = patch.status ?? cur.status;
  const nextAnswer = patch.answer !== undefined ? sanitizeAnswer(patch.answer) : cur.answer;
  const nextAnsweredAt =
    patch.answeredAt ?? cur.answeredAt ?? (nextStatus === 'answered' ? Date.now() : undefined);
  const nextConsumedAt =
    patch.consumedAt === null
      ? null
      : patch.consumedAt !== undefined
        ? patch.consumedAt
        : (cur.consumedAt ?? null);
  const classification =
    patch.answer !== undefined
      ? classifyAnswer(cur, patch.answer)
      : cur.answerKind !== undefined
        ? {
            kind: cur.answerKind,
            ...(cur.answerDelta !== undefined ? { delta: cur.answerDelta } : {}),
            ...(cur.answerBudget !== undefined ? { budget: cur.answerBudget } : {}),
          }
        : undefined;
  if (patch.text !== undefined && patch.text !== cur.text) {
    db.prepare('UPDATE inbox_items SET text = ? WHERE id = ?').run(redactSecrets(patch.text), id);
  }
  db.prepare(
    'UPDATE inbox_items SET status = ?, answer_json = ?, answer_kind = ?, answer_delta = ?, answer_budget = ?, answered_at = ?, consumed_at = ? WHERE id = ?',
  ).run(
    nextStatus,
    nextAnswer !== undefined ? JSON.stringify(nextAnswer) : null,
    classification?.kind ?? null,
    classification?.delta ?? null,
    classification?.budget ?? null,
    nextAnsweredAt ?? null,
    nextConsumedAt,
    id,
  );
}

export function answerInboxItemRow(
  db: DatabaseSync,
  id: string,
  answer: string | boolean,
  answeredAt: number = Date.now(),
): boolean {
  const cur = getInboxItemRow(db, id);
  if (!cur) throw new Error(`Inbox item not found: ${id}`);
  const classification = classifyAnswer(cur, answer);
  const safeAnswer = sanitizeAnswer(answer);
  const res = db
    .prepare(
      "UPDATE inbox_items SET status = 'answered', answer_json = ?, answer_kind = ?, answer_delta = ?, answer_budget = ?, answered_at = ? WHERE id = ? AND status = 'pending'",
    )
    .run(
      JSON.stringify(safeAnswer),
      classification.kind,
      classification.delta ?? null,
      classification.budget ?? null,
      answeredAt,
      id,
    );
  return Number(res.changes) === 1;
}

/** A recovery action resolves the escalation and changes its requirement in one transaction. */
export function recoverInboxRow(
  db: DatabaseSync,
  input: RecoverInboxInput,
  computePatch: Parameters<Store['recoverInbox']>[1],
): RecoverInboxResult {
  return inImmediateTx(db, () => {
    const item = getInboxItemRow(db, input.itemId);
    const project = getProjectRow(db, input.projectId);
    if (!item || !project || item.projectId !== project.id) {
      return { ok: false, reason: 'not_found', message: 'Inbox item not found in the selected project.' };
    }
    const req = item.requirementId ? getRequirementRow(db, item.requirementId) : undefined;
    if (
      item.kind !== 'escalation' ||
      (item.reason !== 'other' && item.reason !== 'writer_launch_unconfirmed' && item.reason !== 'writer_blocked') ||
      item.status !== 'pending' ||
      !req || req.projectId !== project.id || req.merged || req.status !== 'blocked' ||
      req.phase !== 'blocked' || req.phasePayload.pendingInboxId || req.phasePayload.waitingKind ||
      (req.phasePayload.pendingQuestions?.length ?? 0) > 0 ||
      (!req.phasePayload.manualDraft && (req.phasePayload.resumePhase ?? 'writing') !== 'writing')
    ) {
      return { ok: false, reason: 'not_recoverable', message: 'This item is not a pending draft recovery escalation.' };
    }
    if (isRequirementActivelyClaimedRow(db, req.id)) {
      return { ok: false, reason: 'busy', message: 'The requirement still has an active owner or worktree process.' };
    }
    const otherItem = db.prepare(
      'SELECT id FROM inbox_items WHERE requirement_id = ? AND id <> ? AND consumed_at IS NULL LIMIT 1',
    ).get(req.id, item.id);
    if (otherItem) {
      return { ok: false, reason: 'not_recoverable', message: 'Resolve the other outstanding inbox items for this requirement first.' };
    }

    const patch = computePatch(req, project);
    if (!patch) {
      return { ok: false, reason: 'invalid_writer', message: 'The requested writer is unavailable or ineligible for this requirement.' };
    }
    const answer = input.action.kind === 'submit_draft'
      ? 'Submit current worktree draft for validation'
      : `Assign replacement writer: ${input.action.modelId}`;
    const now = Date.now();
    if (!answerInboxItemRow(db, item.id, answer, now)) {
      throw new DispatchChangedError('Inbox item changed before recovery');
    }
    db.prepare('UPDATE inbox_items SET consumed_at = ? WHERE id = ?').run(now, item.id);
    updateRequirementInTx(db, req.id, patch);
    writeEventRow(db, {
      id: randomUUID(),
      projectId: project.id,
      requirementId: req.id,
      type: 'requirement.recovered',
      payload: { inboxItemId: item.id, action: input.action },
      createdAt: now,
    });
    return { ok: true, item: getInboxItemRow(db, item.id)!, requirement: getRequirementRow(db, req.id)! };
  });
}

export function consumeAnsweredInboxItemsRow(
  db: DatabaseSync,
  scopeOrProjectId: string | InvocationScope,
  opts?: { requirementId?: string; kind?: InboxKind; itemId?: string },
): InboxItem[] {
  const now = Date.now();
  const owned = ownedByScope(normalizeScope(scopeOrProjectId));
  return inImmediateTx(db, () => {
    const clauses = [owned.sql, "status = 'answered'", 'consumed_at IS NULL'];
    const params: Array<string | number> = [owned.param];
    if (opts?.requirementId !== undefined) {
      clauses.push('requirement_id = ?');
      params.push(opts.requirementId);
    }
    if (opts?.kind !== undefined) {
      clauses.push('kind = ?');
      params.push(opts.kind);
    }
    if (opts?.itemId !== undefined) {
      clauses.push('id = ?');
      params.push(opts.itemId);
    }

    const rows = db
      .prepare(
        `SELECT * FROM inbox_items WHERE ${clauses.join(' AND ')} ORDER BY answered_at ASC, created_at ASC`,
      )
      .all(...params) as Array<Record<string, unknown>>;

    if (rows.length > 0) {
      const updateStmt = db.prepare(
        'UPDATE inbox_items SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL',
      );
      for (const r of rows) {
        updateStmt.run(now, String(r.id));
      }
    }
    return rows.map((r) => mapInboxItem({ ...r, consumed_at: now }));
  });
}

function findRemainingPendingInboxInTx(
  db: DatabaseSync,
  requirementId: string,
): { id: string; kind: InboxKind } | undefined {
  return db
    .prepare(
      `SELECT id, kind FROM inbox_items
       WHERE requirement_id = ? AND status = 'pending'
       ORDER BY CASE WHEN kind IN ('approval', 'question') THEN 0 ELSE 1 END, created_at ASC, id ASC
       LIMIT 1`,
    )
    .get(requirementId) as { id: string; kind: InboxKind } | undefined;
}

export function consumeInboxAndTransitionRow(
  db: DatabaseSync,
  input: ConsumeInboxAndTransitionInput,
): ConsumeInboxAndTransitionResult {
  const now = Date.now();
  return inImmediateTx(db, () => {
    const item = getInboxItemRow(db, input.itemId);
    const req = getRequirementRow(db, input.requirementId);
    const applicable =
      item &&
      req &&
      item.requirementId === req.id &&
      item.status === 'answered' &&
      item.consumedAt === undefined &&
      !req.merged &&
      (input.online
        ? req.claimedBy === input.ownerId
        : !isRequirementActivelyClaimedRow(db, req.id, input.ownerId));
    if (!applicable) {
      return { consumed: false };
    }

    const plan = input.computePlan(req, item);

    db.prepare('UPDATE inbox_items SET consumed_at = ? WHERE id = ?').run(now, input.itemId);
    if (plan.callVerdict) {
      db.prepare('UPDATE calls SET verdict = ? WHERE id = ?').run(
        plan.callVerdict.verdict,
        plan.callVerdict.callId,
      );
    }

    let escalation: InboxItem | undefined;
    if (plan.followUpEscalation) {
      const safeText = redactSecrets(plan.followUpEscalation.text);
      const existing = listInboxItemsRows(db, req.projectId, 'pending').find(
        (it) =>
          it.kind === 'escalation' &&
          (it.requirementId ?? null) === req.id &&
          (it.delegationId ?? null) === null &&
          it.text === safeText,
      );
      if (existing) {
        escalation = existing;
      } else {
        const escId = randomUUID();
        db.prepare(
          `INSERT INTO inbox_items (id, project_id, thread_id, incubation_id, design_version, requirement_id, delegation_id, kind, reason, from_model, text, context, status, answer_json, answer_kind, answer_delta, answer_budget, created_at, answered_at, consumed_at)
           VALUES (?, ?, NULL, NULL, NULL, ?, NULL, 'escalation', ?, ?, ?, ?, 'pending', NULL, NULL, NULL, NULL, ?, NULL, NULL)`,
        ).run(
          escId,
          req.projectId,
          req.id,
          plan.followUpEscalation.reason ?? 'other',
          plan.followUpEscalation.from,
          safeText,
          plan.followUpEscalation.context !== undefined
            ? redactSecrets(plan.followUpEscalation.context)
            : null,
          now,
        );
        escalation = getInboxItemRow(db, escId);
      }
    }

    let finalPatch: UpdateRequirementPatch = plan.patch;
    let stillBlocked = false;
    if (
      !plan.followUpEscalation &&
      plan.patch.status !== 'blocked' &&
      plan.patch.status !== 'done'
    ) {
      const remaining = findRemainingPendingInboxInTx(db, req.id);
      if (remaining) {
        stillBlocked = true;
        const basePayload = plan.patch.phasePayload ?? req.phasePayload;
        if (remaining.kind === 'approval' || remaining.kind === 'question') {
          const heldPayload: RequirementPhasePayload = {
            ...basePayload,
            pendingInboxId: remaining.id,
            waitingKind: remaining.kind,
          };
          finalPatch = {
            ...plan.patch,
            status: 'blocked',
            claimedBy: null,
            claimedAt: null,
            phase: 'awaiting_user',
            phasePayload: heldPayload,
          };
        } else {
          const resumeTarget: RequirementPhase =
            plan.patch.phase && plan.patch.phase !== 'blocked' && plan.patch.phase !== 'done'
              ? plan.patch.phase
              : (basePayload.resumePhase ?? 'writing');
          finalPatch = {
            ...plan.patch,
            status: 'blocked',
            claimedBy: null,
            claimedAt: null,
            phase: 'blocked',
            phasePayload: { ...basePayload, resumePhase: resumeTarget },
          };
        }
      }
    }

    updateRequirementInTx(db, req.id, finalPatch);

    return {
      consumed: true,
      ...(escalation ? { escalation } : {}),
      ...(stillBlocked ? { stillBlocked: true } : {}),
    };
  });
}

export function consumeInboxAnswerIntoDelegationRow(
  db: DatabaseSync,
  projectId: string,
  itemId: string,
  opts?: { expectedOwnerId?: string; delegationId?: string },
): ConsumeDelegationAnswerResult {
  const now = Date.now();
  const owned = ownedByScope({ projectId });
  return inImmediateTx(db, () => {
    const row = db
      .prepare(`SELECT * FROM inbox_items WHERE id = ? AND ${owned.sql}`)
      .get(itemId, owned.param) as Record<string, unknown> | undefined;
    if (!row) {
      return { consumed: false };
    }
    const item = mapInboxItem(row);
    if (item.status !== 'answered') {
      return { consumed: false, item };
    }

    const proj = getProjectRow(db, projectId);
    const pd = readDelegationRow(db, projectId);
    if (!proj || !pd) {
      return { consumed: false, item };
    }
    if (opts?.expectedOwnerId !== undefined && pd.ownerId !== opts.expectedOwnerId) {
      return { consumed: false, item, ...(pd.qaHistory ? { qaHistory: pd.qaHistory } : {}) };
    }
    if ((opts?.delegationId !== undefined && opts.delegationId !== pd.id) ||
        (item.delegationId != null && item.delegationId !== pd.id)) {
      return { consumed: false, item, ...(pd.qaHistory ? { qaHistory: pd.qaHistory } : {}) };
    }

    if (item.consumedAt !== undefined) {
      return { consumed: false, item, ...(pd.qaHistory ? { qaHistory: pd.qaHistory } : {}) };
    }

    const upd = db
      .prepare(
        "UPDATE inbox_items SET consumed_at = ? WHERE id = ? AND status = 'answered' AND consumed_at IS NULL",
      )
      .run(now, itemId);
    if (Number(upd.changes) !== 1) {
      return { consumed: false, item, ...(pd.qaHistory ? { qaHistory: pd.qaHistory } : {}) };
    }

    const rawAns = item.answer !== undefined ? String(item.answer).trim() : '';
    const nextQa = rawAns
      ? mergeDiscussionQa(pd.qaHistory, [
          { question: item.text, answer: rawAns, inboxItemId: item.id },
        ])
      : mergeDiscussionQa(pd.qaHistory, []);
    db.prepare('UPDATE delegations SET qa_history_json = ? WHERE id = ?').run(
      JSON.stringify(redactUnknown(nextQa)),
      pd.id!,
    );

    return {
      consumed: true,
      item: { ...item, consumedAt: now },
      qaHistory: nextQa,
    };
  });
}

/** Apply approved roundtable budgets while the caller holds the turn admission transaction. */
export function consumeAnsweredChatBudgetsInTx(db: DatabaseSync, threadId: string, itemId?: string): void {
  const rows = db.prepare(`
    SELECT id FROM inbox_items
    WHERE thread_id = ? AND reason = 'budget' AND kind = 'escalation'
      AND incubation_id IS NULL AND status = 'answered' AND consumed_at IS NULL
      AND (? IS NULL OR id = ?)
    ORDER BY created_at, id
  `).all(threadId, itemId ?? null, itemId ?? null) as { id: string }[];
  for (const { id } of rows) {
    consumeBudgetEscalationAnswerRow(db, { threadId }, id);
  }
}

export function consumeBudgetEscalationAnswerRow(
  db: DatabaseSync,
  scopeOrProjectId: string | InvocationScope,
  itemId: string,
  excludeActiveOwnerId?: string,
  computeRequirementPatch?: (
    req: Requirement,
    ctx: {
      remainingPending: Pick<InboxItem, 'id' | 'kind'> | undefined;
      hasUnconsumedSlotAnswer: boolean;
    },
  ) => UpdateRequirementPatch,
): ConsumeBudgetResult {
  const now = Date.now();
  const scope = normalizeScope(scopeOrProjectId);
  const owned = ownedByScope(scope);
  const answeredOwnedItem = `SELECT * FROM inbox_items WHERE id = ? AND ${owned.sql} AND status = 'answered' AND consumed_at IS NULL`;
  if ('threadId' in scope) {
    return inImmediateTx(db, () => {
      const row = db.prepare(answeredOwnedItem).get(itemId, owned.param) as
        | Record<string, unknown>
        | undefined;
      if (!row) {
        return { status: 'skipped' };
      }
      const item = mapInboxItem(row);
      const thread = getChatThreadRow(db, scope.threadId);
      if (!thread) {
        return { status: 'skipped' };
      }

      const upd = db
        .prepare(
          "UPDATE inbox_items SET consumed_at = ? WHERE id = ? AND status = 'answered' AND consumed_at IS NULL",
        )
        .run(now, itemId);
      if (Number(upd.changes) !== 1) {
        return { status: 'skipped' };
      }

      const used = countBudgetUsageRow(db, { threadId: scope.threadId });
      const resolution = resolveBudgetOutcome(thread.callBudget, used, item);
      if (!resolution.authorized) {
        return {
          status: 'unauthorized',
          currentBudget: resolution.currentBudget,
          item: { ...item, consumedAt: now },
        };
      }

      if (resolution.nextBudget > thread.callBudget) {
        db.prepare('UPDATE chat_threads SET call_budget = ?, updated_at = ? WHERE id = ?').run(
          resolution.nextBudget,
          now,
          scope.threadId,
        );
      }

      return { status: 'applied', nextBudget: resolution.nextBudget };
    });
  }

  const projectId = scope.projectId;
  return inImmediateTx(db, () => {
    const row = db.prepare(answeredOwnedItem).get(itemId, owned.param) as
      | Record<string, unknown>
      | undefined;
    if (!row) {
      return { status: 'skipped' };
    }
    const item = mapInboxItem(row);
    const proj = getProjectRow(db, projectId);
    if (!proj) {
      return { status: 'skipped' };
    }

    const upd = db
      .prepare(
        "UPDATE inbox_items SET consumed_at = ? WHERE id = ? AND status = 'answered' AND consumed_at IS NULL",
      )
      .run(now, itemId);
    if (Number(upd.changes) !== 1) {
      return { status: 'skipped' };
    }

    const used = countBudgetUsageRow(db, { projectId });
    const resolution = resolveBudgetOutcome(proj.config.callBudget, used, item);
    if (!resolution.authorized) {
      return {
        status: 'unauthorized',
        currentBudget: resolution.currentBudget,
        item: { ...item, consumedAt: now },
      };
    }

    if (resolution.nextBudget > proj.config.callBudget) {
      const nextCfg: ProjectConfig = {
        ...proj.config,
        callBudget: resolution.nextBudget,
      };
      db.prepare('UPDATE projects SET config_json = ? WHERE id = ?').run(
        JSON.stringify(nextCfg),
        projectId,
      );
    }

    if (item.requirementId) {
      const bReq = getRequirementRow(db, item.requirementId);
      if (bReq && !bReq.merged && bReq.status !== 'done') {
        const activelyClaimedElsewhere = Boolean(
          bReq.claimedBy &&
            bReq.claimedBy !== excludeActiveOwnerId &&
            isStoredOwnerAlive(db, bReq.claimedBy, bReq.claimedAt, now),
        );
        if (!activelyClaimedElsewhere) {
          const remaining = findRemainingPendingInboxInTx(db, bReq.id);
          const pendingSlot = bReq.phasePayload.pendingInboxId
            ? getInboxItemRow(db, bReq.phasePayload.pendingInboxId)
            : undefined;
          const hasUnconsumedSlotAnswer = Boolean(
            pendingSlot && pendingSlot.status === 'answered' && pendingSlot.consumedAt === undefined,
          );
          if (computeRequirementPatch) {
            updateRequirementInTx(
              db,
              bReq.id,
              computeRequirementPatch(bReq, {
                remainingPending: remaining,
                hasUnconsumedSlotAnswer,
              }),
            );
          } else {
            updateRequirementInTx(db, bReq.id, {
              status: remaining ? 'blocked' : 'pending',
              claimedBy: null,
              claimedAt: null,
            });
          }
        }
      }
    }

    return { status: 'applied', nextBudget: resolution.nextBudget };
  });
}
