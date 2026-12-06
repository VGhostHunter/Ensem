import type { ZodType } from 'zod';
import type {
  CallAttempt,
  Channel,
  ChannelChatIsolation,
  ChatReadScope,
  ChatSandboxCapability,
  ModelId,
  ModelProfile,
  RenewalPolicy,
} from '@ensem/shared';

export type Sandbox = 'read-only' | 'workspace-write' | 'none';

export type RunErrorKind =
  | 'not_installed'
  | 'not_logged_in'
  | 'model_unavailable'
  | 'rate_limited'
  | 'usage_limit'
  | 'timeout'
  | 'aborted'
  | 'schema_invalid'
  | 'budget_exhausted'
  | 'failed';

export interface InvocationActivity {
  firstOutputAt?: number | null;
  firstProgressAt?: number;
  lastProgressAt?: number;
  extensions: number;
  deadlineAt: number;
}

export interface InvocationLease {
  renewalPolicy?: RenewalPolicy;
  /** Persist the intent immediately before allowing the CLI process to start. */
  beginLaunch?: () => void;
  /** Called only after the OS confirms the CLI was spawned. */
  confirmLaunch?: () => void;
  /** Release a reservation when the runner knows no CLI process was started. */
  releaseUnstarted?: () => void;
  progress: (activity: InvocationActivity) => void;
  finish: (outcome: RunErrorKind | 'succeeded', diagnostic?: string) => void;
}

export interface RunRequest<T = unknown> {
  profile: ModelProfile;
  prompt: string;
  cwd: string;
  timeoutMs: number;
  renewalPolicy?: RenewalPolicy;
  sandbox: Sandbox;
  /** 群聊请求显式置为 true，保留各通道会话持久化供后续增量续聊。 */
  persistSession?: boolean;
  /** 为 true 时仅放行三条会话路径均强制无工具的通道（strict-no-tools）。 */
  strictNoToolsOnly?: boolean;
  schema?: ZodType<T>;
  resumeSessionId?: string;
  signal?: AbortSignal;
  registerWorkspaceProcess?: (pgid: number) => void;
  /** 每次真正启动子进程前（含格式修复重试）的预算额度预留钩子；返回 false 时拒绝启动。 */
  reserveInvocation?: (
    meta?: Pick<
      CallAttempt,
      | 'actualModel'
      | 'reasoningEffort'
      | 'channel'
      | 'resumedSession'
      | 'promptChars'
      | 'incrementalChars'
      | 'cumulativeHistoryChars'
    > & { modelId?: ModelId },
  ) => boolean | InvocationLease;
}

export interface RunResult<T = unknown> {
  ok: boolean;
  text: string;
  json?: T;
  sessionId?: string;
  durationMs: number;
  exitCode: number | null;
  costUsd?: number;
  /** 实际启动 CLI 子进程的次数（正常 1 次，触发格式修复重试时为 2 次）。 */
  invocations?: number;
  launchUnconfirmed?: true;
  error?: RunErrorKind;
  diagnostic?: string;
  retryAfterMs?: number;
  resetAt?: number;
}

export interface AgentRunner {
  canWrite?(channel: Channel): boolean;
  chatIsolation?(channel: Channel): ChannelChatIsolation;
  canUseInChat?(channel: Channel, opts?: { strictNoToolsOnly?: boolean }): boolean;
  run<T = unknown>(req: RunRequest<T>, onChunk?: (s: string) => void): Promise<RunResult<T>>;
}

export interface BuiltInvocation {
  cmd: string;
  args: string[];
  stdin?: string;
  env?: Record<string, string>;
  cleanup?: () => void;
}

export type StructuredOutputCapability = 'native' | 'prompt';
export type UsageCapability = 'cost_usd' | 'tokens_only' | 'none';
export type InterruptCapability = 'process_group';

export interface ChannelCapabilities {
  /** 是否已通过真机沙箱探针验证并允许担任 workspace-write 写手；缺省一律拒绝写入。 */
  readonly write: boolean;
  /** 是否支持跨轮次原生会话续接。 */
  readonly resume: boolean;
  /** 结构化输出实现方式（原生 CLI Schema 参数 vs 提示词硬约束）。 */
  readonly structuredOutput: StructuredOutputCapability;
  /** 用量与费用遥测粒度。 */
  readonly usage: UsageCapability;
  /** 子进程中断与强杀机制。 */
  readonly interrupt: InterruptCapability;
  /** 群聊模式下的工具隔离能力与已实测读取范围。 */
  readonly chat: {
    readonly sandbox: ChatSandboxCapability;
    readonly readScope: ChatReadScope;
  };
}

export interface ChannelAdapter {
  readonly capabilities: ChannelCapabilities;
  build(req: RunRequest<unknown>): BuiltInvocation;
  extractStreamChunk?(rawChunk: string): string;
  extractProgressKeys?(rawChunk: string): string[];
  parse(stdout: string, stderr: string, exitCode: number | null): Partial<RunResult<unknown>>;
}
