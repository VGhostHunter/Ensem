import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { redactSecrets, redactUnknown } from '@ensem/shared';
import type { DiscussionQaEntry, DiscussionStep, PendingDelegation } from '@ensem/shared';
import { recordAdmissionInTx } from './events-repo.ts';
import { mapRequirement } from './mappers.ts';
import {
  activateProjectInTx,
  getProjectRow,
  readRequestLedgerRow,
  writeRequestLedgerInTx,
} from './projects-repo.ts';
import { inImmediateTx, isStoredOwnerAlive, mergeDiscussionQa, workspaceProcessAlive } from './tx.ts';
import type {
  ClaimNewDelegationOptions,
  DelegationClaimResult,
  ExistingDelegationClaimResult,
} from './types.ts';

export function hasOtherActiveRequirementInTx(
  db: DatabaseSync,
  projectId: string,
  excludeOwnerId: string | undefined,
  now: number,
): boolean {
  const rows = db
    .prepare('SELECT id, claimed_by, claimed_at FROM requirements WHERE project_id = ? AND merged = 0')
    .all(projectId) as Array<{ id: string; claimed_by: string | null; claimed_at: number | null }>;
  for (const r of rows) {
    if (excludeOwnerId && r.claimed_by === excludeOwnerId) continue;
    if (
      workspaceProcessAlive(db, r.id) ||
      isStoredOwnerAlive(db, r.claimed_by ?? undefined, r.claimed_at ?? undefined, now)
    ) {
      return true;
    }
  }
  return false;
}

export function readDelegationRow(
  db: DatabaseSync,
  projectId: string,
): PendingDelegation | undefined {
  const row = db.prepare('SELECT * FROM delegations WHERE project_id = ? AND closed = 0').get(projectId) as
    | Record<string, unknown>
    | undefined;
  if (!row) return undefined;
  const stepRows = db
    .prepare('SELECT step_key, step_json FROM discussion_steps WHERE delegation_id = ? ORDER BY rowid ASC')
    .all(String(row.id)) as Array<{ step_key: string; step_json: string }>;
  const discussionSteps: Record<string, DiscussionStep> = {};
  for (const step of stepRows) {
    discussionSteps[step.step_key] = JSON.parse(step.step_json) as DiscussionStep;
  }
  return {
    id: String(row.id),
    topic: String(row.topic),
    strictCritic: Number(row.strict_critic) !== 0,
    qaHistory: JSON.parse(String(row.qa_history_json)) as DiscussionQaEntry[],
    ...(row.plan !== null ? { plan: String(row.plan) } : {}),
    ...(row.effective_main_id !== null ? { effectiveMainId: String(row.effective_main_id) } : {}),
    ...(stepRows.length > 0 ? { discussionSteps } : {}),
    ...(row.owner_id !== null ? { ownerId: String(row.owner_id) } : {}),
    ...(row.claimed_at !== null ? { claimedAt: Number(row.claimed_at) } : {}),
  };
}

export function closeDelegationInTx(db: DatabaseSync, id: string): void {
  db.prepare('DELETE FROM discussion_steps WHERE delegation_id = ?').run(id);
  db.prepare(`
    UPDATE delegations SET closed = 1, topic = '', strict_critic = 0, plan = NULL,
      effective_main_id = NULL, qa_history_json = '[]', owner_id = NULL, claimed_at = NULL
    WHERE id = ? AND closed = 0
  `).run(id);
}

export function writeDelegationInTx(
  db: DatabaseSync,
  projectId: string,
  pd: PendingDelegation,
  createdAt: number,
): PendingDelegation {
  const current = db.prepare('SELECT id FROM delegations WHERE project_id = ? AND closed = 0').get(projectId) as
    | { id: string }
    | undefined;
  const id = pd.id ?? current?.id ?? randomUUID();
  if (current && current.id !== id) {
    closeDelegationInTx(db, current.id);
  }
  const params = [
    redactSecrets(pd.topic),
    pd.strictCritic ? 1 : 0,
    pd.plan !== undefined ? redactSecrets(pd.plan) : null,
    pd.effectiveMainId ?? null,
    JSON.stringify(redactUnknown(pd.qaHistory ?? [])),
    pd.ownerId ?? null,
    pd.claimedAt ?? null,
  ];
  if (current && current.id === id) {
    db.prepare(
      `UPDATE delegations
       SET topic = ?, strict_critic = ?, plan = ?, effective_main_id = ?, qa_history_json = ?, owner_id = ?, claimed_at = ?
       WHERE id = ?`,
    ).run(...params, id);
  } else {
    db.prepare(
      `INSERT INTO delegations (topic, strict_critic, plan, effective_main_id, qa_history_json, owner_id, claimed_at, id, project_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(...params, id, projectId, createdAt);
  }
  db.prepare('DELETE FROM discussion_steps WHERE delegation_id = ?').run(id);
  const insertStep = db.prepare(
    'INSERT INTO discussion_steps (delegation_id, step_key, step_json) VALUES (?, ?, ?)',
  );
  for (const [key, step] of Object.entries(pd.discussionSteps ?? {})) {
    insertStep.run(id, key, JSON.stringify(redactUnknown(step)));
  }
  return { ...pd, id };
}

export function putDelegationRow(
  db: DatabaseSync,
  projectId: string,
  delegation: PendingDelegation,
): PendingDelegation {
  return inImmediateTx(db, () => {
    if (!getProjectRow(db, projectId)) throw new Error(`Project not found: ${projectId}`);
    return writeDelegationInTx(db, projectId, delegation, Date.now());
  });
}

export function claimNewDelegationRow(
  db: DatabaseSync,
  projectId: string,
  delegation: PendingDelegation,
  opts?: ClaimNewDelegationOptions,
): DelegationClaimResult {
  const now = Date.now();
  return inImmediateTx(db, () => {
    const cur = getProjectRow(db, projectId);
    if (!cur) throw new Error(`Project not found: ${projectId}`);
    const existing = readDelegationRow(db, projectId);
    const safeTopic = redactSecrets(delegation.topic);

    if (opts?.explicitRequestId) {
      const reqKey = delegation.id?.trim() ?? '';
      if (!reqKey) {
        return { ok: false, reason: 'invalid_request_id' };
      }

      const ledger = readRequestLedgerRow(db, reqKey);
      if (ledger) {
        if (
          ledger.projectId !== projectId ||
          ledger.mode !== 'discussion' ||
          ledger.requestText !== safeTopic
        ) {
          return { ok: false, reason: 'request_id_conflict' };
        }
        if (existing && existing.id === reqKey) {
          const otherAlive = Boolean(
            existing.ownerId &&
              existing.ownerId !== delegation.ownerId &&
              isStoredOwnerAlive(db, existing.ownerId, existing.claimedAt, now),
          );
          return {
            ok: false,
            reason: otherAlive ? 'active_delegation' : 'pending_delegation',
            existing,
            sameRequest: true,
          };
        }
        const splitRows = db
          .prepare(
            'SELECT * FROM requirements WHERE project_id = ? AND delegation_id = ? ORDER BY split_index ASC, ord ASC',
          )
          .all(projectId, reqKey) as Array<Record<string, unknown>>;
        const mappedSplit = splitRows.map(mapRequirement);
        const allDone =
          mappedSplit.length > 0 && mappedSplit.every((r) => r.status === 'done' && r.merged);
        if (!allDone) {
          if (existing) {
            const otherAlive = Boolean(
              existing.ownerId &&
                existing.ownerId !== delegation.ownerId &&
                isStoredOwnerAlive(db, existing.ownerId, existing.claimedAt, now),
            );
            return {
              ok: false,
              reason: otherAlive ? 'active_delegation' : 'pending_delegation',
              existing,
            };
          }
          if (hasOtherActiveRequirementInTx(db, projectId, delegation.ownerId, now)) {
            return {
              ok: false,
              reason: 'active_requirement',
              sameRequest: true,
            };
          }
        }
        return {
          ok: false,
          reason: 'already_split',
          requirements: mappedSplit,
          sameRequest: true,
        };
      }

      const otherDel = db.prepare('SELECT 1 FROM delegations WHERE id = ? LIMIT 1').get(reqKey);
      const otherReq = db
        .prepare('SELECT 1 FROM requirements WHERE delegation_id = ? LIMIT 1')
        .get(reqKey);
      if (otherDel || otherReq) {
        return { ok: false, reason: 'request_id_conflict' };
      }
    }

    if (hasOtherActiveRequirementInTx(db, projectId, delegation.ownerId, now)) {
      return {
        ok: false,
        reason: 'active_requirement',
        ...(existing !== undefined ? { existing } : {}),
      };
    }

    if (existing) {
      const otherAlive = Boolean(
        existing.ownerId &&
          existing.ownerId !== delegation.ownerId &&
          isStoredOwnerAlive(db, existing.ownerId, existing.claimedAt, now),
      );
      return {
        ok: false,
        reason: otherAlive ? 'active_delegation' : 'pending_delegation',
        existing,
      };
    }

    let pausedProjectIds: string[] = [];
    if (cur.status !== 'active') {
      if (opts?.activateIfPaused) {
        pausedProjectIds = activateProjectInTx(db, projectId);
      } else if (opts?.requireActive) {
        return { ok: false, reason: 'project_paused' };
      }
    }

    const finalId = opts?.explicitRequestId
      ? delegation.id!.trim()
      : (delegation.id ?? randomUUID());
    if (opts?.explicitRequestId) {
      writeRequestLedgerInTx(db, {
        requestId: finalId,
        projectId,
        mode: 'discussion',
        requestText: safeTopic,
        strictCritic: Boolean(delegation.strictCritic),
        createdAt: now,
      });
    }

    writeDelegationInTx(
      db,
      projectId,
      {
        ...delegation,
        id: finalId,
        strictCritic: Boolean(delegation.strictCritic),
        qaHistory: mergeDiscussionQa([], delegation.qaHistory ?? []),
        claimedAt: now,
      },
      now,
    );
    recordAdmissionInTx(db, projectId, opts?.admissionEvent);
    return { ok: true, delegation: readDelegationRow(db, projectId)!, pausedProjectIds };
  });
}

export function claimExistingDelegationRow(
  db: DatabaseSync,
  projectId: string,
  ownerId: string,
  opts?: { requireActive?: boolean },
): ExistingDelegationClaimResult {
  const now = Date.now();
  return inImmediateTx(db, () => {
    const cur = getProjectRow(db, projectId);
    if (!cur) throw new Error(`Project not found: ${projectId}`);

    const existing = readDelegationRow(db, projectId);
    if (!existing) {
      return { ok: false, reason: 'none' };
    }
    if (opts?.requireActive && cur.status !== 'active') {
      return { ok: false, reason: 'project_paused', existing };
    }
    if (hasOtherActiveRequirementInTx(db, projectId, ownerId, now)) {
      return { ok: false, reason: 'active_requirement', existing };
    }
    if (
      existing.ownerId &&
      existing.ownerId !== ownerId &&
      isStoredOwnerAlive(db, existing.ownerId, existing.claimedAt, now)
    ) {
      return { ok: false, reason: 'active_delegation', existing };
    }

    db.prepare('UPDATE delegations SET owner_id = ?, claimed_at = ? WHERE id = ?').run(
      ownerId,
      now,
      existing.id!,
    );
    return { ok: true, delegation: readDelegationRow(db, projectId)! };
  });
}

export function updatePendingDelegationRow(
  db: DatabaseSync,
  projectId: string,
  expectedOwnerId: string,
  updater: (cur: PendingDelegation) => PendingDelegation | null,
): boolean {
  return inImmediateTx(db, () => {
    if (!getProjectRow(db, projectId)) throw new Error(`Project not found: ${projectId}`);
    const existing = readDelegationRow(db, projectId);
    if (!existing || existing.ownerId !== expectedOwnerId) {
      return false;
    }
    const nextPd = updater(existing);
    if (nextPd === null) {
      closeDelegationInTx(db, existing.id!);
    } else {
      writeDelegationInTx(db, projectId, { ...nextPd, id: existing.id! }, Date.now());
    }
    return true;
  });
}

export function isDelegationActivelyClaimedRow(
  db: DatabaseSync,
  projectId: string,
  excludeOwnerId?: string,
): boolean {
  const pd = readDelegationRow(db, projectId);
  if (!pd?.ownerId) return false;
  if (excludeOwnerId && pd.ownerId === excludeOwnerId) return false;
  return isStoredOwnerAlive(db, pd.ownerId, pd.claimedAt);
}
