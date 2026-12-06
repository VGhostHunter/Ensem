import type { InvocationScope } from '@ensem/shared';

/**
 * 记录归属的唯一定义（calls / call_reservations / inbox_items 共用）。
 *
 * 一行只属于一个作用域：
 * - `thread_id` 非空：属于群聊。转立项后写入或回填的 `project_id` 只是「归因链接」，供历史与费用统计
 *   （如 `listProjectCalls`）使用，**不改变归属**。
 * - `thread_id` 为空：属于 `project_id` 指向的项目。
 *
 * 所有按作用域取行的查询（预算、对账、收件箱的列出与消费）都必须经此谓词，
 * 否则群聊遗留的预算答复、预约会被项目流程误读、误消费或占用项目额度。
 */
export interface OwnedByScope {
  /** 可直接拼进 WHERE 的片段，只含一个 `?` 占位。 */
  readonly sql: string;
  readonly param: string;
}

export function ownedByScope(scope: InvocationScope): OwnedByScope {
  return 'threadId' in scope
    ? { sql: 'thread_id = ?', param: scope.threadId }
    : { sql: '(project_id = ? AND thread_id IS NULL)', param: scope.projectId };
}

/** 兼容旧签名：裸字符串视作项目作用域。 */
export function normalizeScope(scopeOrProjectId: string | InvocationScope): InvocationScope {
  return typeof scopeOrProjectId === 'string' ? { projectId: scopeOrProjectId } : scopeOrProjectId;
}
