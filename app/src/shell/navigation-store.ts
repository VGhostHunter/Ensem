import type { ChatThread, Project } from '@ensem/shared';

export type SelectedView =
  | { kind: 'project'; projectId: string; settings?: true | 'commands' | 'models'; requirementId?: string }
  | { kind: 'chat'; threadId: string }
  | { kind: 'new-chat' }
  | { kind: 'overview' }
  | null;

/**
 * Resolves the effective browsing target while strictly preserving the window's
 * current `selectedView` across external `projects.changed` / `chat.updated` refreshes.
 * The shell renders an unavailable state when a selected ID is missing.
 */
export function resolveEffectiveView(
  current: SelectedView,
  projects: readonly Project[],
  chats: readonly ChatThread[],
): SelectedView {
  if (current) return current;
  const active = projects.find((p) => p.status === 'active');
  if (active) return { kind: 'project', projectId: active.id };
  if (projects[0]) return { kind: 'project', projectId: projects[0].id };
  if (chats[0]) return { kind: 'chat', threadId: chats[0].id };
  return null;
}
