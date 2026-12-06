import type { ChatThread, ModelId } from '@ensem/shared';
import type { Store } from '../store/types.ts';
import { prepareMemberChatPrompt } from './chat-context.ts';

export function readMemberChatPrompt(
  store: Store,
  thread: ChatThread,
  memberId: ModelId,
  maxBackfillChars: number,
  forceBackfill = false,
) {
  const seenSeq = thread.lastSeenSeq[memberId] ?? 0;
  if (forceBackfill || !thread.sessions[memberId] || seenSeq <= 0) {
    return prepareMemberChatPrompt({
      thread, memberId, maxBackfillChars, forceBackfill,
      allMessages: store.listMessages({ threadId: thread.id }),
    });
  }
  const backlog = store.getChatContextBacklog(thread.id, memberId);
  const messages = backlog.ranges.flatMap((range) => store.listMessages(
    { threadId: thread.id }, { afterSeq: range.fromSeq - 1, throughSeq: Math.min(range.toSeq, seenSeq) },
  ));
  messages.push(...store.listMessages({ threadId: thread.id }, { afterSeq: seenSeq }));
  return prepareMemberChatPrompt({
    thread, memberId, maxBackfillChars, allMessages: messages,
    includeSeenMessages: true, cumulativeHistoryChars: backlog.historyChars,
  });
}
