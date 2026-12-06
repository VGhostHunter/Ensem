import type { ChatThread } from './types.ts';

export const DEFAULT_CHAT_CALL_BUDGET = 40;

export type ChatMembershipSettings = Pick<ChatThread, 'participants' | 'mainModel' | 'callBudget'> & {
  strictNoToolsOnly: boolean;
};

export function chatMembershipSettings(thread: ChatThread): ChatMembershipSettings {
  return {
    participants: [...thread.participants],
    mainModel: thread.mainModel,
    callBudget: thread.callBudget,
    strictNoToolsOnly: thread.strictNoToolsOnly ?? true,
  };
}

export function matchesChatMembershipSettings(thread: ChatThread, expected: ChatMembershipSettings): boolean {
  return thread.mainModel === expected.mainModel &&
    thread.callBudget === expected.callBudget &&
    (thread.strictNoToolsOnly ?? true) === expected.strictNoToolsOnly &&
    thread.participants.length === expected.participants.length &&
    thread.participants.every((id, index) => id === expected.participants[index]);
}
