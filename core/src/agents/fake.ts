import { formatChatReadScope, invocationModel, parseOutput } from '@ensem/shared';
import type { Channel, ChannelChatIsolation, ModelId } from '@ensem/shared';
import { defaultAdapters } from './runner.ts';
import type { AgentRunner, RunErrorKind, RunRequest, RunResult } from './runner.ts';

export type FakeStep =
  | string
  | {
      text?: string;
      json?: unknown;
      sessionId?: string;
      costUsd?: number;
      durationMs?: number;
      onRun?: (req: RunRequest<unknown>) => void | Promise<void>;
    }
  | {
      error: RunErrorKind;
      text?: string;
      diagnostic?: string;
      retryAfterMs?: number;
      resetAt?: number;
      durationMs?: number;
      onRun?: (req: RunRequest<unknown>) => void | Promise<void>;
    };

export class FakeRunner implements AgentRunner {
  readonly #queues = new Map<ModelId, FakeStep[]>();
  readonly calls: Array<RunRequest<unknown>> = [];

  constructor(script: Record<ModelId, FakeStep[]>) {
    for (const [modelId, steps] of Object.entries(script)) {
      this.#queues.set(modelId, [...steps]);
    }
  }

  enqueue(modelId: ModelId, ...steps: FakeStep[]): void {
    const q = this.#queues.get(modelId) ?? [];
    q.push(...steps);
    this.#queues.set(modelId, q);
  }

  canWrite(channel: Channel): boolean {
    return defaultAdapters()[channel]?.capabilities?.write === true;
  }

  chatIsolation(channel: Channel): ChannelChatIsolation {
    const chat = defaultAdapters()[channel]?.capabilities?.chat;
    const chatSandboxCapability = chat?.sandbox ?? 'read-only-tools';
    const chatReadScope = chat?.readScope ?? 'unverified';
    return {
      chatSandboxCapability,
      chatReadScope,
      readScopeLabel: formatChatReadScope(chatReadScope),
    };
  }

  canUseInChat(channel: Channel, opts?: { strictNoToolsOnly?: boolean }): boolean {
    if (!opts?.strictNoToolsOnly) return true;
    return this.chatIsolation(channel).chatSandboxCapability === 'strict-no-tools';
  }

  async run<T = unknown>(req: RunRequest<T>, onChunk?: (s: string) => void): Promise<RunResult<T>> {
    if (req.strictNoToolsOnly && !this.canUseInChat(req.profile.channel, { strictNoToolsOnly: true })) {
      return {
        ok: false,
        text: `Channel "${req.profile.channel}" does not enforce strict-no-tools across chat session paths.`,
        durationMs: 0,
        exitCode: null,
        invocations: 0,
        error: 'failed',
      };
    }
    const canceled: RunResult<T> = { ok: false, error: 'aborted', text: 'Invocation aborted',
      durationMs: 0, exitCode: null, invocations: 0 };
    if (req.signal?.aborted) return canceled;
    const reservation = req.reserveInvocation?.(invocationModel(req.profile)) ?? true;
    if (!reservation) {
      return {
        ok: false,
        text: 'Project call budget exhausted before invocation',
        durationMs: 0,
        exitCode: null,
        invocations: 0,
        error: 'budget_exhausted',
      };
    }
    const lease = typeof reservation === 'object' ? reservation : undefined;
    if (req.signal?.aborted) {
      lease?.releaseUnstarted?.();
      return canceled;
    }
    lease?.beginLaunch?.();
    lease?.confirmLaunch?.();
    const started = Date.now();
    const policy = lease?.renewalPolicy ?? req.renewalPolicy;
    lease?.progress({ extensions: 0, deadlineAt: started + (policy ? policy.initialSeconds * 1000 : req.timeoutMs) });
    try {
      const result = await this.#runStep(req, onChunk);
      if (result.diagnostic) {
        lease?.finish(result.error ?? 'succeeded', result.diagnostic);
      } else {
        lease?.finish(result.error ?? 'succeeded');
      }
      return result;
    } catch (error) {
      lease?.finish('failed');
      throw error;
    }
  }

  async #runStep<T = unknown>(req: RunRequest<T>, onChunk?: (s: string) => void): Promise<RunResult<T>> {
    this.calls.push(req as RunRequest<unknown>);
    const q = this.#queues.get(req.profile.id);
    const step = q?.shift();
    if (step === undefined) {
      throw new Error(`FakeRunner: no scripted reply remaining for model "${req.profile.id}"`);
    }

    if (typeof step === 'string') {
      onChunk?.(step);
      if (req.schema) {
        const parsed = parseOutput(req.schema, step);
        if (!parsed.ok) {
          return {
            ok: false,
            text: step,
            durationMs: 1,
            exitCode: 0,
            error: 'schema_invalid',
            diagnostic: `Schema validation failed: ${parsed.error}`,
          };
        }
        return { ok: true, text: step, json: parsed.data, durationMs: 1, exitCode: 0 };
      }
      return { ok: true, text: step, durationMs: 1, exitCode: 0 };
    }

    await step.onRun?.(req as RunRequest<unknown>);
    if ('error' in step) {
      return {
        ok: false,
        text: step.text ?? step.error,
        durationMs: step.durationMs ?? 1,
        exitCode: 1,
        error: step.error,
        ...(step.diagnostic !== undefined ? { diagnostic: step.diagnostic } : {}),
        ...(step.retryAfterMs !== undefined ? { retryAfterMs: step.retryAfterMs } : {}),
        ...(step.resetAt !== undefined ? { resetAt: step.resetAt } : {}),
      };
    }

    const text = step.text ?? (step.json !== undefined ? JSON.stringify(step.json) : '');
    if (text) onChunk?.(text);

    if (req.schema) {
      const candidate = step.json !== undefined ? step.json : text;
      const parsed = parseOutput(req.schema, candidate);
      if (!parsed.ok) {
        return {
          ok: false,
          text,
          durationMs: step.durationMs ?? 1,
          exitCode: 0,
          error: 'schema_invalid',
          diagnostic: `Schema validation failed: ${parsed.error}`,
          ...(step.sessionId !== undefined ? { sessionId: step.sessionId } : {}),
          ...(step.costUsd !== undefined ? { costUsd: step.costUsd } : {}),
        };
      }
      return {
        ok: true,
        text,
        json: parsed.data,
        durationMs: step.durationMs ?? 1,
        exitCode: 0,
        ...(step.sessionId !== undefined ? { sessionId: step.sessionId } : {}),
        ...(step.costUsd !== undefined ? { costUsd: step.costUsd } : {}),
      };
    }

    return {
      ok: true,
      text,
      durationMs: step.durationMs ?? 1,
      exitCode: 0,
      ...(step.json !== undefined ? { json: step.json as T } : {}),
      ...(step.sessionId !== undefined ? { sessionId: step.sessionId } : {}),
      ...(step.costUsd !== undefined ? { costUsd: step.costUsd } : {}),
    };
  }
}
