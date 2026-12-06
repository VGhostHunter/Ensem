import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { DEFAULT_CHAT_CALL_BUDGET, matchesChatMembershipSettings, redactSecrets, redactUnknown } from '@ensem/shared';
import type {
  CallRecord,
  ChatMessage,
  ChatScope,
  ChatThread,
  ChatTurn,
  ConfirmedDecision,
  IncubationRecord,
} from '@ensem/shared';
import { settleCallInTx } from './call-attempts.ts';
import { findBlockingIncubationId, findRunningChatTurnId } from './incubation-admission.ts';
import {
  encodeScope,
  mainForModels,
  mapCall,
  mapChatThread,
  mapChatTurn,
  mapIncubation,
  mapMessage,
  normalizeDirPath,
} from './mappers.ts';
import { getProjectRow } from './projects-repo.ts';
import { writeEventRow } from './events-repo.ts';
import { DispatchChangedError, inImmediateTx, isStoredOwnerAlive } from './tx.ts';
import type {
  ClaimChatTurnInput,
  ClaimChatTurnResult,
  CommitChatTurnSlotInput,
  CommitChatTurnSlotResult,
  InsertChatThreadInput,
  InsertIncubationInput,
  InsertMessageInput,
  ListMessagesOptions,
  StopChatTurnResult,
  UpdateChatThreadPatch,
  UpdateIncubationPatch,
} from './types.ts';

/** 群聊当前状态不允许该操作（如转立项时线程已归档，或已绑定另一个项目）。 */
export class ChatThreadStateError extends Error {
  readonly threadId: string;
  constructor(threadId: string, message: string) {
    super(message);
    this.name = 'ChatThreadStateError';
    this.threadId = threadId;
  }
}

/** `confirmedDecisions` 来源未通过写事务强校验（缺失来源、非用户消息 seq 或未答复/跨群收件箱条目）。 */
export class ChatDecisionProvenanceError extends Error {
  readonly threadId: string;
  constructor(threadId: string, message: string) {
    super(message);
    this.name = 'ChatDecisionProvenanceError';
    this.threadId = threadId;
  }
}

function validateConfirmedDecisionsInTx(
  db: DatabaseSync,
  threadId: string,
  linkedProjectId: string | null | undefined,
  decisions: readonly ConfirmedDecision[],
): ConfirmedDecision[] {
  if (decisions.length === 0) return [];
  const scopeKey = encodeScope({ threadId });
  const msgStmt = db.prepare('SELECT sender FROM messages WHERE scope_key = ? AND seq = ?');
  const inboxStmt = db.prepare('SELECT status, thread_id, project_id FROM inbox_items WHERE id = ?');
  const validated: ConfirmedDecision[] = [];

  for (const raw of decisions) {
    const rec = raw as unknown as Record<string, unknown>;
    const question = typeof rec.question === 'string' ? rec.question.trim() : '';
    const answer = typeof rec.answer === 'string' ? rec.answer.trim() : '';
    if (!question || !answer) {
      throw new ChatDecisionProvenanceError(
        threadId,
        'Confirmed decision requires non-empty question and answer',
      );
    }

    const hasSeq = rec.userMessageSeq !== undefined && rec.userMessageSeq !== null;
    const hasInbox = rec.inboxItemId !== undefined && rec.inboxItemId !== null;
    if ((hasSeq && hasInbox) || (!hasSeq && !hasInbox)) {
      throw new ChatDecisionProvenanceError(
        threadId,
        'Confirmed decision must specify exactly one of userMessageSeq or inboxItemId',
      );
    }

    if (hasSeq) {
      const seq = Number(rec.userMessageSeq);
      if (!Number.isInteger(seq) || seq < 1) {
        throw new ChatDecisionProvenanceError(
          threadId,
          `Invalid userMessageSeq (${String(rec.userMessageSeq)}) on thread ${threadId}`,
        );
      }
      const msgRow = msgStmt.get(scopeKey, seq) as { sender?: string } | undefined;
      if (!msgRow || msgRow.sender !== 'user') {
        throw new ChatDecisionProvenanceError(
          threadId,
          `Confirmed decision userMessageSeq=${seq} does not reference a committed user message in thread ${threadId}`,
        );
      }
      validated.push({
        question: redactSecrets(question),
        answer: redactSecrets(answer),
        userMessageSeq: seq,
      });
    } else {
      const itemId = typeof rec.inboxItemId === 'string' ? rec.inboxItemId.trim() : '';
      if (!itemId) {
        throw new ChatDecisionProvenanceError(
          threadId,
          `Invalid inboxItemId on thread ${threadId}`,
        );
      }
      const inboxRow = inboxStmt.get(itemId) as
        | { status?: string; thread_id?: string | null; project_id?: string | null }
        | undefined;
      const matchesScope = Boolean(
        inboxRow &&
          (inboxRow.thread_id === threadId ||
            (inboxRow.thread_id === null &&
              linkedProjectId &&
              inboxRow.project_id === linkedProjectId)),
      );
      if (!inboxRow || inboxRow.status !== 'answered' || !matchesScope) {
        throw new ChatDecisionProvenanceError(
          threadId,
          `Confirmed decision inboxItemId=${itemId} does not reference an answered inbox item for thread ${threadId}`,
        );
      }
      validated.push({
        question: redactSecrets(question),
        answer: redactSecrets(answer),
        inboxItemId: itemId,
      });
    }
  }
  return validated;
}

/** 按成员合并：`null` 删除该成员，未出现的成员保持不变。 */
function mergeMemberMap<V>(
  current: Readonly<Record<string, V>>,
  patch: Readonly<Record<string, V | null>> | undefined,
): Record<string, V> {
  const next: Record<string, V> = { ...current };
  for (const [member, value] of Object.entries(patch ?? {})) {
    if (value === null) delete next[member];
    else next[member] = value;
  }
  return next;
}

function retainParticipantsOnly<V>(
  map: Readonly<Record<string, V>>,
  participants: readonly string[],
): Record<string, V> {
  const allowed = new Set(participants);
  const next: Record<string, V> = {};
  for (const [member, value] of Object.entries(map)) {
    if (allowed.has(member)) next[member] = value;
  }
  return next;
}

function queuesEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function insertMessageInTx(db: DatabaseSync, input: InsertMessageInput): ChatMessage {
  const createdAt = input.createdAt ?? Date.now();
  const scopeKey = encodeScope(input.scope);
  const threadId =
    input.scope !== 'lobby' && 'threadId' in input.scope ? input.scope.threadId : null;
  const seqRow = db
    .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM messages WHERE scope_key = ?')
    .get(scopeKey) as { next_seq: number };
  const seq = Number(seqRow.next_seq);
  db.prepare(
    `INSERT INTO messages (id, scope_key, thread_id, seq, sender, role_tag, text, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    scopeKey,
    threadId,
    seq,
    input.sender,
    input.roleTag ?? null,
    redactSecrets(input.text),
    createdAt,
  );
  const row = db
    .prepare('SELECT * FROM messages WHERE id = ?')
    .get(input.id) as Record<string, unknown>;
  return mapMessage(row);
}

export function insertMessageRow(db: DatabaseSync, input: InsertMessageInput): ChatMessage {
  return inImmediateTx(db, () => insertMessageInTx(db, input));
}

export function listMessagesRows(
  db: DatabaseSync,
  scope: ChatScope,
  opts?: ListMessagesOptions,
): ChatMessage[] {
  const scopeKey = encodeScope(scope);
  if (opts?.throughSeq !== undefined) {
    const rows = db.prepare(
      'SELECT * FROM messages WHERE scope_key = ? AND seq > ? AND seq <= ? ORDER BY seq ASC, created_at ASC, id ASC',
    ).all(scopeKey, opts.afterSeq ?? 0, opts.throughSeq) as Array<Record<string, unknown>>;
    return rows.map(mapMessage);
  }
  const rows = (
    opts?.afterSeq !== undefined
      ? db
          .prepare(
            'SELECT * FROM messages WHERE scope_key = ? AND seq > ? ORDER BY seq ASC, created_at ASC, id ASC',
          )
          .all(scopeKey, opts.afterSeq)
      : db
          .prepare('SELECT * FROM messages WHERE scope_key = ? ORDER BY seq ASC, created_at ASC, id ASC')
          .all(scopeKey)
  ) as Array<Record<string, unknown>>;
  return rows.map(mapMessage);
}

export function getChatContextBacklogRow(db: DatabaseSync, threadId: string, memberId: string): {
  ranges: Array<{ fromSeq: number; toSeq: number }>;
  historyChars: number;
} {
  const event = db.prepare(
    `SELECT payload_json FROM events WHERE type = 'chat.context.omitted'
     AND json_extract(payload_json, '$.threadId') = ?
     AND json_extract(payload_json, '$.memberId') = ? ORDER BY rowid DESC LIMIT 1`,
  ).get(threadId, memberId) as { payload_json: string } | undefined;
  const payload = event ? JSON.parse(event.payload_json) as { ranges: Array<{ fromSeq: number; toSeq: number }> } : undefined;
  const stats = db.prepare(
    `SELECT COALESCE(SUM(length(text) + length(sender) + length(CAST(seq AS TEXT)) +
      CASE WHEN role_tag IS NULL THEN 4 ELSE length(role_tag) + 7 END + 2), 0) AS chars
     FROM messages WHERE scope_key = ?`,
  ).get(encodeScope({ threadId })) as { chars: number };
  return { ranges: payload?.ranges ?? [], historyChars: Math.max(0, stats.chars - 2) };
}

export function getChatThreadRow(db: DatabaseSync, id: string): ChatThread | undefined {
  const row = db.prepare('SELECT * FROM chat_threads WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? mapChatThread(row) : undefined;
}

export function listChatThreadsRows(db: DatabaseSync): ChatThread[] {
  const rows = db
    .prepare('SELECT * FROM chat_threads ORDER BY updated_at DESC, created_at DESC, id ASC')
    .all() as Array<Record<string, unknown>>;
  return rows.map(mapChatThread);
}

export function insertChatThreadRow(db: DatabaseSync, input: InsertChatThreadInput): ChatThread {
  return inImmediateTx(db, () => {
    const id = input.id ?? randomUUID();
    const createdAt = input.createdAt ?? Date.now();
    const updatedAt = input.updatedAt ?? createdAt;
    const participants = [...new Set(input.participants)];
    const mainModel = mainForModels(participants, input.mainModel, true);
    const callBudget = Math.max(1, Math.floor(input.callBudget ?? DEFAULT_CHAT_CALL_BUDGET));
    const strictNoToolsOnly = input.strictNoToolsOnly ?? true;
    const sessions = retainParticipantsOnly(input.sessions ?? {}, participants);
    const lastSeenSeq = retainParticipantsOnly(input.lastSeenSeq ?? {}, participants);
    const confirmedDecisions = validateConfirmedDecisionsInTx(
      db,
      id,
      null,
      input.confirmedDecisions ?? [],
    );

    db.prepare(
      `INSERT INTO chat_threads (
        id, title, participants_json, main_model, call_budget, strict_no_tools_only,
        sessions_json, last_seen_seq_json, summary_text, summary_up_to_seq,
        confirmed_decisions_json, exported_up_to_seq, project_id, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'chatting', ?, ?)`,
    ).run(
      id,
      redactSecrets(input.title.trim() || 'Untitled Chat'),
      JSON.stringify(participants),
      mainModel,
      callBudget,
      strictNoToolsOnly ? 1 : 0,
      JSON.stringify(redactUnknown(sessions)),
      JSON.stringify(lastSeenSeq),
      input.summaryText !== undefined ? redactSecrets(input.summaryText) : null,
      input.summaryUpToSeq ?? null,
      JSON.stringify(redactUnknown(confirmedDecisions)),
      Math.max(0, Math.floor(input.exportedUpToSeq ?? 0)),
      createdAt,
      updatedAt,
    );
    return getChatThreadRow(db, id)!;
  });
}

export function updateChatThreadRow(
  db: DatabaseSync,
  id: string,
  patch: UpdateChatThreadPatch,
): ChatThread {
  return inImmediateTx(db, () => {
    const cur = getChatThreadRow(db, id);
    if (!cur) throw new Error(`Chat thread not found: ${id}`);
    if (cur.status === 'archived') {
      throw new ChatThreadStateError(id, `Chat thread is archived: ${id}`);
    }
    if (patch.expectedSettings && !matchesChatMembershipSettings(cur, patch.expectedSettings)) {
      throw new ChatThreadStateError(id, 'Chat settings were updated by another client. Reopen settings to try again.');
    }
    if ('projectId' in (patch as Record<string, unknown>)) {
      throw new ChatThreadStateError(
        id,
        `Use convertChatThreadToProject to bind a project to thread ${id}`,
      );
    }
    let nextStatus = cur.status;
    if (patch.status !== undefined) {
      if (patch.status !== 'chatting' && patch.status !== 'incubating') {
        throw new ChatThreadStateError(
          id,
          `Invalid status transition via updateChatThread on ${id}: ${String(patch.status)}`,
        );
      }
      if (cur.status === 'converted') {
        throw new ChatThreadStateError(
          id,
          `Converted chat thread ${id} cannot revert to ${patch.status}`,
        );
      }
      nextStatus = patch.status;
    }

    const nextParticipants =
      patch.participants !== undefined ? [...new Set(patch.participants)] : cur.participants;
    const nextMain =
      patch.mainModel !== undefined
        ? mainForModels(nextParticipants, patch.mainModel, true)
        : mainForModels(nextParticipants, cur.mainModel, false);
    const nextBudget =
      patch.callBudget !== undefined
        ? Math.max(1, Math.floor(patch.callBudget))
        : cur.callBudget;
    const nextStrict =
      patch.strictNoToolsOnly !== undefined
        ? patch.strictNoToolsOnly
        : Boolean(cur.strictNoToolsOnly);
    const nextSummaryText =
      patch.summaryText === null
        ? null
        : patch.summaryText !== undefined
          ? redactSecrets(patch.summaryText)
          : (cur.summaryText ?? null);
    const nextSummarySeq =
      patch.summaryUpToSeq === null
        ? null
        : patch.summaryUpToSeq !== undefined
          ? patch.summaryUpToSeq
          : (cur.summaryUpToSeq ?? null);
    const mergedSessions = mergeMemberMap(cur.sessions, patch.sessions);
    const mergedLastSeen = mergeMemberMap(cur.lastSeenSeq, patch.lastSeenSeq);
    const nextSessions =
      patch.participants !== undefined
        ? retainParticipantsOnly(mergedSessions, nextParticipants)
        : mergedSessions;
    const nextLastSeen =
      patch.participants !== undefined
        ? retainParticipantsOnly(mergedLastSeen, nextParticipants)
        : mergedLastSeen;
    const updatedAt = patch.updatedAt ?? Date.now();

    const nextConfirmedDecisions =
      patch.confirmedDecisions !== undefined
        ? validateConfirmedDecisionsInTx(db, id, cur.projectId, patch.confirmedDecisions)
        : (cur.confirmedDecisions ?? []);

    db.prepare(
      `UPDATE chat_threads SET
        title = ?, participants_json = ?, main_model = ?, call_budget = ?, strict_no_tools_only = ?,
        sessions_json = ?, last_seen_seq_json = ?, summary_text = ?, summary_up_to_seq = ?,
        confirmed_decisions_json = ?, exported_up_to_seq = ?, status = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      patch.title !== undefined ? redactSecrets(patch.title) : cur.title,
      JSON.stringify(nextParticipants),
      nextMain,
      nextBudget,
      nextStrict ? 1 : 0,
      JSON.stringify(redactUnknown(nextSessions)),
      JSON.stringify(nextLastSeen),
      nextSummaryText,
      nextSummarySeq,
      JSON.stringify(redactUnknown(nextConfirmedDecisions)),
      Math.max(0, Math.floor(patch.exportedUpToSeq ?? cur.exportedUpToSeq ?? 0)),
      nextStatus,
      updatedAt,
      id,
    );
    return getChatThreadRow(db, id)!;
  });
}

export function archiveChatThreadRow(db: DatabaseSync, id: string): ChatThread {
  const now = Date.now();
  return inImmediateTx(db, () => {
    const cur = getChatThreadRow(db, id);
    if (!cur) throw new Error(`Chat thread not found: ${id}`);
    if (cur.status === 'archived') return cur;
    if (cur.status === 'incubating' || findBlockingIncubationId(db, id)) {
      throw new ChatThreadStateError(
        id,
        `Cannot archive chat thread ${id} while incubation is in progress`,
      );
    }
    db.prepare(
      "UPDATE chat_turns SET status = 'stopped', owner_id = NULL, claimed_at = NULL, updated_at = ? WHERE thread_id = ? AND status = 'running'",
    ).run(now, id);
    db.prepare("UPDATE chat_threads SET status = 'archived', updated_at = ? WHERE id = ?").run(
      now,
      id,
    );
    return getChatThreadRow(db, id)!;
  });
}

export function deleteChatThreadRow(db: DatabaseSync, id: string): void {
  inImmediateTx(db, () => {
    const cur = getChatThreadRow(db, id);
    if (!cur) return;
    if (cur.status === 'converted' || cur.projectId) {
      throw new ChatThreadStateError(
        id,
        `Cannot delete converted chat thread ${id} linked to project ${cur.projectId ?? 'unknown'}; archive it instead`,
      );
    }
    if (findBlockingIncubationId(db, id)) {
      throw new ChatThreadStateError(id, `Cannot delete chat thread ${id} while incubation is in progress`);
    }
    db.prepare('DELETE FROM chat_threads WHERE id = ?').run(id);
  });
}

export function getChatTurnRow(db: DatabaseSync, id: string): ChatTurn | undefined {
  const row = db.prepare('SELECT * FROM chat_turns WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? mapChatTurn(row) : undefined;
}

export function listChatTurnsRows(db: DatabaseSync, threadId: string): ChatTurn[] {
  const rows = db
    .prepare('SELECT * FROM chat_turns WHERE thread_id = ? ORDER BY created_at ASC, id ASC')
    .all(threadId) as Array<Record<string, unknown>>;
  return rows.map(mapChatTurn);
}

/** 建轮时冻结的发言队列必须非空、无重复，且全部是当前群成员。 */
function validateTurnQueue(
  participants: readonly string[],
  queue: readonly string[],
): { reason: 'empty' | 'duplicate_member' | 'not_participant'; modelId?: string } | undefined {
  if (queue.length === 0) return { reason: 'empty' };
  const seen = new Set<string>();
  for (const modelId of queue) {
    if (!participants.includes(modelId)) return { reason: 'not_participant', modelId };
    if (seen.has(modelId)) return { reason: 'duplicate_member', modelId };
    seen.add(modelId);
  }
  return undefined;
}

export function claimChatTurnRow(
  db: DatabaseSync,
  threadId: string,
  input: ClaimChatTurnInput,
): ClaimChatTurnResult {
  const requestId = input.requestId.trim();
  if (!requestId) {
    throw new Error('Chat turn requestId must not be empty');
  }
  const safeText = redactSecrets(input.text);
  const now = input.createdAt ?? Date.now();

  return inImmediateTx(db, () => {
    const thread = getChatThreadRow(db, threadId);
    if (!thread) return { status: 'not_found' };

    const existingRow = db
      .prepare('SELECT * FROM chat_turns WHERE thread_id = ? AND request_id = ?')
      .get(threadId, requestId) as Record<string, unknown> | undefined;
    if (existingRow) {
      const existingTurn = mapChatTurn(existingRow);
      const msgRow = db
        .prepare('SELECT * FROM messages WHERE id = ?')
        .get(existingTurn.userMessageId) as Record<string, unknown> | undefined;
      const existingMessage = msgRow ? mapMessage(msgRow) : undefined;
      if (
        !existingMessage ||
        existingMessage.text !== safeText ||
        !queuesEqual(existingTurn.queue, input.queue)
      ) {
        return { status: 'request_id_conflict', existingTurn };
      }
      return { status: 'deduplicated', turn: existingTurn, userMessage: existingMessage };
    }

    if (thread.status === 'archived') return { status: 'archived' };

    const queueProblem = validateTurnQueue(thread.participants, input.queue);
    if (queueProblem) return { status: 'invalid_queue', ...queueProblem };

    const activeTurnId = findRunningChatTurnId(db, threadId);
    if (activeTurnId) {
      return { status: 'busy', activeTurnId };
    }

    const activeIncubationId = findBlockingIncubationId(db, threadId);
    if (activeIncubationId) {
      return { status: 'busy', activeTurnId: `incubation:${activeIncubationId}` };
    }

    const userMessage = insertMessageInTx(db, {
      id: input.userMessageId ?? randomUUID(),
      scope: { threadId },
      sender: 'user',
      text: safeText,
      createdAt: now,
    });
    const turnId = input.id ?? randomUUID();
    db.prepare(
      `INSERT INTO chat_turns (
        id, thread_id, request_id, user_message_id, queue_json, next_index,
        status, owner_id, claimed_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 0, 'running', ?, ?, ?, ?)`,
    ).run(
      turnId,
      threadId,
      requestId,
      userMessage.id,
      JSON.stringify(input.queue),
      input.ownerId ?? null,
      input.ownerId ? now : null,
      now,
      now,
    );
    db.prepare('UPDATE chat_threads SET updated_at = ? WHERE id = ?').run(now, threadId);
    return { status: 'created', turn: getChatTurnRow(db, turnId)!, userMessage };
  });
}

export function commitChatTurnSlotRow(
  db: DatabaseSync,
  input: CommitChatTurnSlotInput,
): CommitChatTurnSlotResult {
  const now = input.updatedAt ?? Date.now();
  const releaseIds = input.releaseReservationIds ?? [];

  return inImmediateTx(db, () => {
    let settledCall: CallRecord | undefined;
    if (input.call) {
      settleCallInTx(db, { ...input.call, createdAt: input.call.createdAt ?? now }, releaseIds);
      const callRow = db
        .prepare('SELECT * FROM calls WHERE id = ?')
        .get(input.call.id) as Record<string, unknown>;
      settledCall = mapCall(callRow);
    } else if (releaseIds.length > 0) {
      const delStmt = db.prepare('DELETE FROM call_reservations WHERE id = ?');
      for (const resId of releaseIds) delStmt.run(resId);
    }

    const curTurn = getChatTurnRow(db, input.turnId);
    if (!curTurn) {
      return {
        committed: false,
        reason: 'not_found',
        ...(settledCall ? { call: settledCall } : {}),
      };
    }
    if (curTurn.status !== 'running') {
      return {
        committed: false,
        reason: 'not_running',
        turn: curTurn,
        ...(settledCall ? { call: settledCall } : {}),
      };
    }
    if (curTurn.ownerId !== input.expectedOwnerId) {
      return {
        committed: false,
        reason: 'owner_mismatch',
        turn: curTurn,
        ...(settledCall ? { call: settledCall } : {}),
      };
    }
    if (curTurn.nextIndex !== input.expectedNextIndex) {
      return {
        committed: false,
        reason: 'slot_mismatch',
        turn: curTurn,
        ...(settledCall ? { call: settledCall } : {}),
      };
    }

    let insertedMessage: ChatMessage | undefined;
    if (input.message) {
      insertedMessage = insertMessageInTx(db, {
        id: input.message.id ?? randomUUID(),
        scope: { threadId: curTurn.threadId },
        sender: input.message.sender,
        ...(input.message.roleTag ? { roleTag: input.message.roleTag } : {}),
        text: input.message.text,
        createdAt: input.message.createdAt ?? now,
      });
    }

    const nextIndex = input.expectedNextIndex + 1;
    const isCompleted = nextIndex >= curTurn.queue.length;
    const nextStatus = isCompleted ? 'completed' : 'running';

    const updateRes = db
      .prepare(
        `UPDATE chat_turns
         SET next_index = ?, status = ?, owner_id = ?, claimed_at = ?, updated_at = ?
         WHERE id = ? AND status = 'running' AND next_index = ? AND owner_id IS ?`,
      )
      .run(
        nextIndex,
        nextStatus,
        isCompleted ? null : curTurn.ownerId ?? null,
        isCompleted ? null : curTurn.claimedAt ?? null,
        now,
        curTurn.id,
        input.expectedNextIndex,
        input.expectedOwnerId,
      );
    if (updateRes.changes !== 1) {
      return {
        committed: false,
        reason: 'slot_mismatch',
        ...(getChatTurnRow(db, curTurn.id) ? { turn: getChatTurnRow(db, curTurn.id)! } : {}),
        ...(settledCall ? { call: settledCall } : {}),
      };
    }

    const thread = getChatThreadRow(db, curTurn.threadId);
    if (thread) {
      const targetMember = input.memberId ?? input.message?.sender;
      const isActiveMember = Boolean(targetMember && thread.participants.includes(targetMember));
      const nextSessions = { ...thread.sessions };
      const nextLastSeen = { ...thread.lastSeenSeq };
      if (isActiveMember && targetMember) {
        if (input.sessionId === null) delete nextSessions[targetMember];
        else if (input.sessionId !== undefined) nextSessions[targetMember] = input.sessionId;
        const seenSeq = input.lastSeenSeq ?? insertedMessage?.seq;
        if (seenSeq !== undefined) {
          nextLastSeen[targetMember] = Math.max(nextLastSeen[targetMember] ?? 0, seenSeq);
        }
      }
      db.prepare(
        'UPDATE chat_threads SET sessions_json = ?, last_seen_seq_json = ?, updated_at = ? WHERE id = ?',
      ).run(
        JSON.stringify(redactUnknown(nextSessions)),
        JSON.stringify(nextLastSeen),
        now,
        thread.id,
      );
      if (isActiveMember && targetMember && input.omittedRanges !== undefined) {
        writeEventRow(db, {
          id: randomUUID(), projectId: thread.projectId ?? null, type: 'chat.context.omitted',
          payload: { threadId: thread.id, memberId: targetMember, ranges: input.omittedRanges }, createdAt: now,
        });
      }
    }

    return {
      committed: true,
      turn: getChatTurnRow(db, curTurn.id)!,
      ...(insertedMessage ? { message: insertedMessage } : {}),
      ...(settledCall ? { call: settledCall } : {}),
    };
  });
}

export function stopChatTurnRow(
  db: DatabaseSync,
  threadId: string,
  turnId: string,
  expectedOwnerId?: string,
): StopChatTurnResult {
  const now = Date.now();
  return inImmediateTx(db, () => {
    const cur = getChatTurnRow(db, turnId);
    if (!cur || cur.threadId !== threadId) {
      return { stopped: false };
    }
    if (
      cur.status !== 'running' ||
      (expectedOwnerId !== undefined && cur.ownerId !== expectedOwnerId)
    ) {
      return { stopped: false, turn: cur };
    }
    if (expectedOwnerId !== undefined) {
      db.prepare(
        "UPDATE chat_turns SET status = 'stopped', owner_id = NULL, claimed_at = NULL, updated_at = ? WHERE id = ? AND thread_id = ? AND status = 'running' AND owner_id = ?",
      ).run(now, turnId, threadId, expectedOwnerId);
    } else {
      db.prepare(
        "UPDATE chat_turns SET status = 'stopped', owner_id = NULL, claimed_at = NULL, updated_at = ? WHERE id = ? AND thread_id = ? AND status = 'running'",
      ).run(now, turnId, threadId);
    }
    return { stopped: true, turn: getChatTurnRow(db, turnId)! };
  });
}

export function reclaimRunningChatTurnRow(
  db: DatabaseSync,
  turnId: string,
  nextOwnerId: string,
): ChatTurn | null {
  const now = Date.now();
  return inImmediateTx(db, () => {
    const cur = getChatTurnRow(db, turnId);
    if (!cur || cur.status !== 'running') return null;
    if (
      cur.ownerId &&
      cur.ownerId !== nextOwnerId &&
      isStoredOwnerAlive(db, cur.ownerId, cur.claimedAt ?? cur.createdAt, now)
    ) {
      return null;
    }
    db.prepare(
      "UPDATE chat_turns SET owner_id = ?, claimed_at = ?, updated_at = ? WHERE id = ? AND status = 'running'",
    ).run(nextOwnerId, now, now, turnId);
    return getChatTurnRow(db, turnId) ?? null;
  });
}

export function getIncubationRow(db: DatabaseSync, id: string): IncubationRecord | undefined {
  const row = db.prepare('SELECT * FROM incubations WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? mapIncubation(row) : undefined;
}

export function listIncubationsRows(db: DatabaseSync, threadId?: string): IncubationRecord[] {
  const rows = (
    threadId !== undefined
      ? db
          .prepare('SELECT * FROM incubations WHERE thread_id = ? ORDER BY created_at ASC, id ASC')
          .all(threadId)
      : db.prepare('SELECT * FROM incubations ORDER BY created_at ASC, id ASC').all()
  ) as Array<Record<string, unknown>>;
  return rows.map(mapIncubation);
}

export function insertIncubationRow(
  db: DatabaseSync,
  input: InsertIncubationInput,
): IncubationRecord {
  const id = input.id ?? randomUUID();
  const createdAt = input.createdAt ?? Date.now();
  const updatedAt = input.updatedAt ?? createdAt;
  const normalizedTargetDir = normalizeDirPath(input.targetDir);

  db.prepare(
    `INSERT INTO incubations (
      id, thread_id, request_id, project_id, target_dir, slug, stage,
      strict_critic, allow_init, design_version, approved_design_version, pending_inbox_id,
      design_path, plan_path, design_spec, implementation_plan, dissent_json, commit_sha, options_json,
      owner_id, claimed_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.threadId,
    input.requestId ?? null,
    input.projectId ?? null,
    normalizedTargetDir,
    input.slug,
    input.stage ?? 'designing',
    input.strictCritic ? 1 : 0,
    input.allowInit ? 1 : 0,
    Math.max(1, Math.floor(input.designVersion ?? 1)),
    input.approvedDesignVersion ?? null,
    input.pendingInboxId ?? null,
    input.designPath ?? null,
    input.planPath ?? null,
    input.designSpec !== undefined ? redactSecrets(input.designSpec) : null,
    input.implementationPlan !== undefined ? redactSecrets(input.implementationPlan) : null,
    JSON.stringify((input.dissent ?? []).map((d) => redactSecrets(d))),
    input.commitSha ?? null,
    input.options !== undefined ? JSON.stringify(redactUnknown(input.options)) : null,
    input.ownerId ?? null,
    input.claimedAt ?? null,
    createdAt,
    updatedAt,
  );
  return getIncubationRow(db, id)!;
}

export function updateIncubationRow(
  db: DatabaseSync,
  id: string,
  patch: UpdateIncubationPatch,
): IncubationRecord {
  return inImmediateTx(db, () => {
    const cur = getIncubationRow(db, id);
    if (!cur) throw new Error(`Incubation not found: ${id}`);
    if (patch.expectedOwnerId !== undefined) {
      const stillOwned =
        cur.stage !== 'completed' &&
        cur.stage !== 'failed' &&
        (cur.ownerId ?? null) === patch.expectedOwnerId;
      if (!stillOwned) {
        throw new DispatchChangedError(
          `Incubation ${id} ownership or terminal state changed before update`,
        );
      }
    }
    const updatedAt = patch.updatedAt ?? Date.now();
    const nextProjectId =
      patch.projectId !== undefined ? patch.projectId : (cur.projectId ?? null);
    const nextApproved =
      patch.approvedDesignVersion === null
        ? null
        : (patch.approvedDesignVersion ?? cur.approvedDesignVersion ?? null);
    const nextPendingInbox =
      patch.pendingInboxId !== undefined ? patch.pendingInboxId : (cur.pendingInboxId ?? null);
    const nextDesignPath =
      patch.designPath === null ? null : (patch.designPath ?? cur.designPath ?? null);
    const nextPlanPath =
      patch.planPath === null ? null : (patch.planPath ?? cur.planPath ?? null);
    const nextDesignSpec =
      patch.designSpec === null
        ? null
        : patch.designSpec !== undefined
          ? redactSecrets(patch.designSpec)
          : (cur.designSpec ?? null);
    const nextPlan =
      patch.implementationPlan === null
        ? null
        : patch.implementationPlan !== undefined
          ? redactSecrets(patch.implementationPlan)
          : (cur.implementationPlan ?? null);
    const nextCommitSha =
      patch.commitSha === null ? null : (patch.commitSha ?? cur.commitSha ?? null);
    const nextOptionsJson =
      patch.options === null
        ? null
        : patch.options !== undefined
          ? JSON.stringify(redactUnknown(patch.options))
          : cur.options !== undefined
            ? JSON.stringify(cur.options)
            : null;
    const nextOwner = patch.ownerId === null ? null : (patch.ownerId ?? cur.ownerId ?? null);
    const nextClaimedAt =
      patch.claimedAt === null ? null : (patch.claimedAt ?? cur.claimedAt ?? null);

    db.prepare(
      `UPDATE incubations SET
        project_id = ?, stage = ?, strict_critic = ?, allow_init = ?, design_version = ?,
        approved_design_version = ?, pending_inbox_id = ?, design_path = ?, plan_path = ?,
        design_spec = ?, implementation_plan = ?, dissent_json = ?, commit_sha = ?, options_json = ?,
        owner_id = ?, claimed_at = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      nextProjectId,
      patch.stage ?? cur.stage,
      (patch.strictCritic ?? cur.strictCritic) ? 1 : 0,
      (patch.allowInit ?? cur.allowInit) ? 1 : 0,
      patch.designVersion ?? cur.designVersion,
      nextApproved,
      nextPendingInbox,
      nextDesignPath,
      nextPlanPath,
      nextDesignSpec,
      nextPlan,
      JSON.stringify((patch.dissent ?? cur.dissent).map((d) => redactSecrets(d))),
      nextCommitSha,
      nextOptionsJson,
      nextOwner,
      nextClaimedAt,
      updatedAt,
      id,
    );
    return getIncubationRow(db, id)!;
  });
}

export function convertChatThreadToProjectRow(
  db: DatabaseSync,
  threadId: string,
  projectId: string,
): ChatThread {
  const now = Date.now();
  return inImmediateTx(db, () => {
    const thread = getChatThreadRow(db, threadId);
    if (!thread) throw new Error(`Chat thread not found: ${threadId}`);
    const project = getProjectRow(db, projectId);
    if (!project) throw new Error(`Project not found: ${projectId}`);
    if (thread.status === 'archived') {
      throw new ChatThreadStateError(threadId, `Chat thread is archived: ${threadId}`);
    }
    if (thread.projectId && thread.projectId !== projectId) {
      throw new ChatThreadStateError(
        threadId,
        `Chat thread ${threadId} is already bound to project ${thread.projectId}`,
      );
    }
    // 重试（如孵化在转立项后崩溃重放）幂等：已转到同一项目则原样返回。
    if (thread.status === 'converted') return thread;

    db.prepare(
      "UPDATE chat_threads SET project_id = ?, status = 'converted', updated_at = ? WHERE id = ?",
    ).run(projectId, now, threadId);
    db.prepare('UPDATE calls SET project_id = ? WHERE thread_id = ? AND project_id IS NULL').run(
      projectId,
      threadId,
    );
    db.prepare(
      'UPDATE call_reservations SET project_id = ? WHERE thread_id = ? AND project_id IS NULL',
    ).run(projectId, threadId);
    db.prepare(
      'UPDATE inbox_items SET project_id = ? WHERE thread_id = ? AND project_id IS NULL',
    ).run(projectId, threadId);
    db.prepare(
      'UPDATE incubations SET project_id = ?, updated_at = ? WHERE thread_id = ? AND project_id IS NULL',
    ).run(projectId, now, threadId);

    return getChatThreadRow(db, threadId)!;
  });
}
